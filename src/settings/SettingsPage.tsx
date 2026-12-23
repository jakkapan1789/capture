import { useCallback, useEffect, useState } from "react";

import { buildAccelerator, formatAccelerator, isModifierCode, MAX_KEYS } from "../lib/hotkey";
import {
  deletedFolderPath,
  getSettings,
  setCaptureHotkey,
  updatePreferences,
  type PreferencesPatch,
  type SettingsView,
} from "../lib/ipc";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import Select from "../components/Select";
import Toggle from "../components/Toggle";
import { BackIcon, FolderIcon, InfoIcon } from "../lib/icons";

/**
 * Retention windows offered, in days. `0` stands for "keep everything".
 *
 * A sentinel rather than `null` in the option value because the Select works in
 * strings and a real `null` would have to survive a round trip through one; the
 * conversion back happens in one place, on change.
 */
const KEEP_OPTIONS = [
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "180", label: "6 months" },
  { value: "365", label: "1 year" },
  { value: "0", label: "Keep everything" },
];

interface Props {
  onClose: () => void;
  /**
   * Something is open on top of this page - About, reached from its footer - so
   * Escape belongs to that and must not also take the user out of Settings.
   */
  covered?: boolean;
  onShowAbout: () => void;
  /**
   * Announces every saved change, so the rest of the app can act on a preference
   * without polling for it. Auto-copy is read on the capture path.
   */
  onSettingsChange?: (settings: SettingsView) => void;
  /**
   * Switch the captures folder. The app does it rather than this dialog, because
   * the open capture has to be closed first - its last save belongs in the
   * folder it came from - and the history has to be reloaded from the new one.
   */
  onCaptureFolderChange: (folder: string | null) => Promise<SettingsView>;
}

/**
 * Settings, as a page of its own rather than a dialog over the editor.
 *
 * Laid out like the Windows Snipping Tool's settings: it takes over the whole
 * window, groups sit in cards down a centred column, and a back arrow in the
 * header returns to where the user was. It covers the app instead of replacing
 * it, so a capture open in the editor stays mounted underneath - its undo
 * history and any edit still waiting on autosave survive a trip to Settings.
 */
export default function SettingsPage({
  onClose,
  covered = false,
  onShowAbout,
  onSettingsChange,
  onCaptureFolderChange,
}: Props) {
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [recording, setRecording] = useState(false);
  /** Modifiers shown live while the user is still holding keys down. */
  const [held, setHeld] = useState("");
  const [error, setError] = useState<string | null>(null);
  /**
   * Problem with the combination currently held, shown while you hold it.
   *
   * Waiting until release to say "too many keys" would mean discovering the
   * limit only after failing - the one case you cannot fix by pressing more.
   */
  const [liveIssue, setLiveIssue] = useState<string | null>(null);
  /**
   * Which async operation is in flight, if any.
   *
   * A single shared `saving` boolean meant every control disabled on every
   * write - toggling auto-copy would flash "Reset to default" and "Disable"
   * even though neither is touched by that request. Naming which group is
   * busy lets each control disable only for the operation that concerns it.
   */
  const [busy, setBusy] = useState<"hotkey" | "preference" | "folder" | null>(null);
  /** Kept apart from `error`, which is shown beside the shortcut. */
  const [folderError, setFolderError] = useState<string | null>(null);

  /**
   * Record a settings view, in the one place every read and write funnels
   * through.
   *
   * Reporting on *load* as well as on save matters: the app keeps its own copy
   * to decide things like auto-copy, and if the two ever disagree the app acts
   * on a value the user cannot see. Opening this dialog now reconciles them.
   */
  const applyView = useCallback(
    (view: SettingsView) => {
      setSettings(view);
      onSettingsChange?.(view);
    },
    [onSettingsChange],
  );

  useEffect(() => {
    void getSettings()
      .then(applyView)
      .catch((cause) => setError(`Could not load settings: ${cause}`));
  }, [applyView]);

  /**
   * Reveal the Deleted folder, where every deleted capture is moved.
   *
   * The app never erases a capture itself - see `storage::delete_items` - so this
   * is how the user gets the space back: they empty the folder in their own file
   * manager.
   */
  const showDeletedFolder = useCallback(async () => {
    setFolderError(null);
    try {
      await revealItemInDir(await deletedFolderPath());
    } catch (cause) {
      setFolderError(`Could not open the Deleted folder: ${cause}`);
    }
  }, []);

  const setPreference = useCallback(
    async (patch: PreferencesPatch) => {
      setBusy("preference");
      setError(null);
      try {
        applyView(await updatePreferences(patch));
      } catch (cause) {
        setError(String(cause));
      } finally {
        setBusy(null);
      }
    },
    [applyView],
  );

  const changeFolder = useCallback(
    async (folder: string | null) => {
      setBusy("folder");
      setFolderError(null);
      try {
        applyView(await onCaptureFolderChange(folder));
      } catch (cause) {
        setFolderError(String(cause));
      } finally {
        setBusy(null);
      }
    },
    [applyView, onCaptureFolderChange],
  );

  const chooseFolder = useCallback(async () => {
    let picked: string | null;
    try {
      picked = await open({
        directory: true,
        defaultPath: settings?.captureFolder,
        title: "Choose where to keep captures",
      });
    } catch (cause) {
      setFolderError(String(cause));
      return;
    }
    // Cancelled, or the same folder again: nothing to do.
    if (!picked || picked === settings?.captureFolder) return;
    await changeFolder(picked);
  }, [changeFolder, settings?.captureFolder]);

  const commit = useCallback(async (accelerator: string | null) => {
    setBusy("hotkey");
    setError(null);
    try {
      applyView(await setCaptureHotkey(accelerator));
    } catch (cause) {
      // The backend re-registers the previous hotkey on failure, so the old one
      // is still live - say so rather than leaving the user guessing.
      setError(String(cause));
    } finally {
      setBusy(null);
      setRecording(false);
      setHeld("");
    }
  }, [applyView]);

  /**
   * Key capture, committed on release rather than on the first non-modifier key.
   *
   * Committing on keydown locks in whatever is held at that instant, which breaks
   * the common case of reaching for a three-key combination and not pressing the
   * modifiers first: pressing A before Shift would save "Cmd+A" and stop
   * listening. Holding builds the combination up; letting go saves it.
   *
   * Runs in the capture phase so the editor's single-letter tool shortcuts never
   * see these keystrokes.
   */
  useEffect(() => {
    if (!recording) return;

    // The main (non-modifier) key currently held, and the best complete
    // combination seen while the keys were down.
    let mainCode: string | null = null;
    let candidate: string | null = null;
    let issue: string | null = null;

    const reset = () => {
      mainCode = null;
      candidate = null;
      issue = null;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      // Ignore auto-repeat while a key is held down.
      if (event.repeat) return;

      if (event.key === "Escape") {
        setRecording(false);
        setHeld("");
        setLiveIssue(null);
        reset();
        return;
      }

      if (!isModifierCode(event.code)) mainCode = event.code;

      const result = buildAccelerator(event, mainCode);
      setHeld(result.preview);

      if (result.kind === "accelerator") {
        candidate = result.accelerator;
        issue = null;
        setLiveIssue(null);
      } else if (result.kind === "invalid") {
        candidate = null;
        issue = result.message;
        // Only complain live once a real key is down; "add a modifier" while
        // they are still reaching for one would just be noise.
        setLiveIssue(mainCode ? result.message : null);
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();

      if (candidate) {
        setLiveIssue(null);
        void commit(candidate);
        reset();
        return;
      }

      // Releasing a lone modifier is not a mistake - keep listening.
      if (!mainCode) return;

      // Letting a key go can bring an over-long combination back within the
      // limit. The keyup event's modifier flags describe what is *still* held,
      // so rebuilding from it is exactly the right thing to save.
      const retry = buildAccelerator(event, mainCode);
      if (retry.kind === "accelerator") {
        setLiveIssue(null);
        void commit(retry.accelerator);
        reset();
        return;
      }

      if (issue) {
        setError(issue);
        setHeld("");
        setLiveIssue(null);
        reset();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, [recording, commit]);

  // Escape goes back, but only when not mid-recording and nothing is on top.
  useEffect(() => {
    if (recording || covered) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [recording, covered, onClose]);

  const hotkey = settings?.captureRegionHotkey ?? null;

  const chipLabel = recording
    ? held || "Listening..."
    : hotkey
      ? formatAccelerator(hotkey)
      : "Disabled";

  return (
    <div className="settings-page" role="dialog" aria-modal="true" aria-label="Settings">
      <header className="settings-page-header">
        <button
          type="button"
          className="settings-back"
          onClick={onClose}
          disabled={recording}
          title="Back (Esc)"
          aria-label="Back"
        >
          <BackIcon size={16} />
        </button>
        <h2>Settings</h2>
      </header>

      <div className="settings-page-scroll">

        <section className="setting-group">
          <h3 className="setting-group-title">Shortcut</h3>

          <div className="setting">
            <div className="setting-text">
              <strong>Capture region</strong>
              <span>Works even when Capture is in the background.</span>
            </div>

            <button
              type="button"
              className={recording ? "hotkey-chip recording" : "hotkey-chip"}
              onClick={() => {
                setError(null);
                setLiveIssue(null);
                setRecording(true);
                setHeld("");
              }}
              disabled={busy === "hotkey"}
              title={
                hotkey
                  ? `${formatAccelerator(hotkey)} - click, then hold the new combination and let go`
                  : "Click, then hold the combination you want and let go"
              }
              aria-label="Change the capture region shortcut"
            >
              {chipLabel}
            </button>
          </div>

          {/* One fixed-height slot for every message this dialog can show. They
              are mutually exclusive in practice, and reserving the space stops
              the dialog from growing and shrinking under the pointer. */}
          <div className="setting-message">
            {error ? (
              <p className="setting-error">{error}</p>
            ) : recording && liveIssue ? (
              <p className="setting-hint warn">{liveIssue}</p>
            ) : recording ? (
              <p className="setting-hint">{`Hold up to ${MAX_KEYS} keys, then let go.`}</p>
            ) : settings && hotkey && !settings.hotkeyRegistered ? (
              // Saved but refused by the OS - usually another app owns it.
              <p className="setting-warning">
                This shortcut is not active. Another application is probably using it.
              </p>
            ) : (
              <p className="setting-hint">Click the shortcut to change it.</p>
            )}
          </div>

          {/* Beside the shortcut they act on. In the footer they read as
              applying to the whole page, which is wrong now there is more than
              one preference on it. */}
          <div className="setting-actions">
            <button
              type="button"
              className="btn"
              disabled={busy === "hotkey" || !settings || hotkey === settings.defaultHotkey}
              onClick={() => settings && void commit(settings.defaultHotkey)}
            >
              Reset to default
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy === "hotkey" || !hotkey}
              onClick={() => void commit(null)}
            >
              Disable
            </button>
          </div>
        </section>

        <section className="setting-group">
          <h3 className="setting-group-title">Capture</h3>

          <div className="setting">
            <div className="setting-text">
              <strong>Copy to clipboard automatically</strong>
              <span>Every new capture is copied the moment it is taken.</span>
            </div>

            <Toggle
              label="Copy every new capture to the clipboard"
              checked={settings?.autoCopyToClipboard ?? false}
              disabled={busy === "preference" || !settings}
              onChange={(checked) => void setPreference({ autoCopyToClipboard: checked })}
            />
          </div>
        </section>

        <section className="setting-group">
          <h3 className="setting-group-title">Storage</h3>

          <div className="setting">
            <div className="setting-text">
              <strong>Keep captures for</strong>
              <span>
                Older ones are moved to the Deleted folder when the app starts.
              </span>
            </div>

            <Select
              className="field-select"
              value={String(settings?.keepDays ?? 0)}
              options={KEEP_OPTIONS}
              disabled={busy === "preference" || !settings}
              onChange={(value) =>
                // `0` is this control's way of saying "forever"; the backend
                // wants a real null, and treats an absent field as "no change".
                void setPreference({ keepDays: value === "0" ? null : Number(value) })
              }
              label="How long to keep captures"
            />
          </div>

          <div className="setting">
            <div className="setting-text">
              <strong>Captures folder</strong>
              <span className="setting-path" title={settings?.captureFolder}>
                {settings?.captureFolder ?? "..."}
              </span>
              <span>
                New captures are saved here. Changing it moves nothing - captures
                already taken stay in their folder and come back if you choose it
                again.
              </span>
            </div>

            <button
              type="button"
              className="btn"
              disabled={!settings}
              onClick={() => settings && void revealItemInDir(settings.captureFolder)}
              title="Open this folder in the file manager"
            >
              <FolderIcon size={15} />
              Show
            </button>
          </div>

          {folderError ? (
            <div className="setting-message">
              <p className="setting-error">{folderError}</p>
            </div>
          ) : null}

          <div className="setting-actions">
            <button
              type="button"
              className="btn"
              disabled={busy === "folder" || !settings || settings.captureFolderIsDefault}
              onClick={() => void changeFolder(null)}
            >
              Use default
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy === "folder" || !settings}
              onClick={() => void chooseFolder()}
            >
              Change...
            </button>
          </div>

          <div className="setting">
            <div className="setting-text">
              <strong>Deleted captures</strong>
              <span>
                Deleting only moves a capture into the Deleted folder - nothing is
                erased. Empty that folder yourself to free up space.
              </span>
            </div>

            <button
              type="button"
              className="btn"
              disabled={!settings}
              onClick={() => void showDeletedFolder()}
              title="Open the Deleted folder in the file manager"
            >
              <FolderIcon size={15} />
              Show
            </button>
          </div>
        </section>

        <section className="setting-group">
          <h3 className="setting-group-title">About</h3>

          <div className="setting">
            <div className="setting-text">
              <strong>{__PRODUCT_NAME__}</strong>
              <span>Version, credits and third-party licences.</span>
            </div>

            <button type="button" className="btn" onClick={onShowAbout}>
              <InfoIcon size={15} />
              About
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
