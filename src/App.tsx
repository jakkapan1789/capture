import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { writeImage } from "@tauri-apps/plugin-clipboard-manager";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";

/**
 * The editor is loaded on demand, and with it Konva.
 *
 * Konva is 324KB of a 573KB bundle, and nothing on screen needs it until a
 * capture is opened - the app starts with nothing open, and the region-selection
 * overlay, which runs the same bundle in its own window, never uses it at all.
 * Loading it eagerly meant every cold start and every press of the capture
 * hotkey parsed it first.
 */
const Editor = lazy(() => import("./editor/Editor"));
import DeleteCapturesDialog from "./gallery/DeleteCapturesDialog";
import GalleryStrip from "./gallery/GalleryStrip";
import AboutDialog from "./about/AboutDialog";
import PermissionDialog from "./PermissionDialog";
import CaptureActions from "./CaptureActions";
import {
  CAPTURE_CREATED,
  MENU_ABOUT,
  PERMISSION_DENIED,
  PERMISSION_DENIED_ERROR,
  captureMonitor,
  deleteGalleryItem,
  deleteGalleryItems,
  listGallery,
  listMonitors,
  loadGalleryItem,
  openRegionOverlay,
  openScrollOverlay,
  captureFilePath,
  enhanceCapture,
  getSettings,
  readCaptureImage,
  type CaptureMeta,
  type SettingsView,
} from "./lib/ipc";
import { loadImageFromBlob } from "./lib/images";
import type { Annotation } from "./lib/types";
import RegionOverlay from "./overlay/RegionOverlay";
import ScrollOutline from "./overlay/ScrollOutline";
import SettingsDialog from "./settings/SettingsDialog";

/** Every window loads the same bundle; the label decides which app it gets. */
const OVERLAY_LABEL = "region-overlay";
const SCROLL_OUTLINE_LABEL = "scroll-outline";

/**
 * Objects copied with Copy / Cmd+C.
 *
 * Lives here rather than in the editor because the editor is remounted for every
 * capture - keeping it there meant copying something and then switching pictures
 * silently emptied the clipboard, which is exactly when you most want to paste.
 */
export interface ObjectClipboard {
  annotations: Annotation[];
  /** Pixels for any session-only images among them, keyed by their id. */
  images: Map<string, CanvasImageSource>;
}

interface OpenCapture {
  meta: CaptureMeta;
  image: HTMLImageElement;
  annotations: Annotation[];
}

function CaptureApp() {
  const [items, setItems] = useState<CaptureMeta[]>([]);
  const [open, setOpen] = useState<OpenCapture | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cleanUpOpen, setCleanUpOpen] = useState(false);
  /**
   * Whether About is open, and whether Settings is waiting behind it.
   *
   * Reached from Settings it should hand back to Settings; reached from the
   * application menu there is nothing behind it, and the dialog offers Close
   * instead of a Back button that would open something the user never opened.
   */
  const [about, setAbout] = useState<null | "standalone" | "from-settings">(null);
  const [permissionOpen, setPermissionOpen] = useState(false);
  const [clipboard, setClipboard] = useState<ObjectClipboard>({
    annotations: [],
    images: new Map(),
  });
  /**
   * The capture being loaded, highlighted immediately on click.
   *
   * Without this the history item only lights up once the PNG has been read,
   * decoded and drawn, so a click feels like it did nothing for a moment.
   */
  const [pendingId, setPendingId] = useState<string | null>(null);

  /**
   * Preferences, mirrored here because the capture path needs them.
   *
   * Held in a ref as well: the `capture://created` listener is registered once
   * and would otherwise capture the value that was current when it was set up,
   * so toggling auto-copy would not take effect until the next reload.
   */
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const settingsRef = useRef<SettingsView | null>(null);
  settingsRef.current = settings;

  useEffect(() => {
    void getSettings()
      .then(setSettings)
      .catch((error) => console.error("could not read settings", error));
  }, []);

  const flash = useCallback((message: string) => {
    setStatus(message);
    setTimeout(() => setStatus(null), 2600);
  }, []);

  /**
   * Captures already dropped from the strip whose files are still being removed.
   *
   * A listing that races a delete would otherwise put a capture back on screen
   * moments after it was removed, because its files are still on disk.
   */
  const deletingRef = useRef<Set<string>>(new Set());

  const refresh = useCallback(async () => {
    const listed = await listGallery();
    setItems(listed.filter((item) => !deletingRef.current.has(item.id)));
  }, []);

  const openCapture = useCallback(
    async (id: string) => {
      setPendingId(id);
      try {
        const [item, blob] = await Promise.all([loadGalleryItem(id), readCaptureImage(id)]);
        const image = await loadImageFromBlob(blob);
        setOpen({ meta: item.meta, image, annotations: item.annotations ?? [] });
      } catch (error) {
        console.error("could not open capture", error);
        flash(`Could not open capture: ${error}`);
      } finally {
        setPendingId(null);
      }
    },
    [flash],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /**
   * Put a capture's original PNG on the clipboard.
   *
   * The original rather than a flattened render: at the moment a capture is
   * taken there is nothing annotated yet, and reading the file avoids waiting
   * for the editor to mount and rasterise.
   */
  const copyCaptureToClipboard = useCallback(
    async (id: string) => {
      try {
        const blob = await readCaptureImage(id);
        await writeImage(new Uint8Array(await blob.arrayBuffer()));
        return true;
      } catch (error) {
        console.error("auto-copy failed", error);
        return false;
      }
    },
    [],
  );

  // Rust announces a new capture once it is safely on disk.
  useEffect(() => {
    const unlisten = listen<CaptureMeta>(CAPTURE_CREATED, (event) => {
      void refresh();
      void openCapture(event.payload.id);

      if (settingsRef.current?.autoCopyToClipboard) {
        void copyCaptureToClipboard(event.payload.id).then((ok) =>
          flash(ok ? "Captured and copied to clipboard" : "Captured - copy to clipboard failed"),
        );
      }
    });
    return () => {
      void unlisten.then((off) => off());
    };
  }, [refresh, openCapture, copyCaptureToClipboard, flash]);

  // The macOS app menu's About item is the standard entry point; Windows has no
  // menu bar here, which is why Settings also links to it.
  useEffect(() => {
    const unlisten = listen(PERMISSION_DENIED, () => setPermissionOpen(true));
    return () => {
      void unlisten.then((off) => off());
    };
  }, []);

  useEffect(() => {
    const unlisten = listen(MENU_ABOUT, () => setAbout("standalone"));
    return () => {
      void unlisten.then((off) => off());
    };
  }, []);

  /** True when a failed capture was actually macOS refusing permission. */
  const handledPermission = useCallback((error: unknown) => {
    if (!String(error).includes(PERMISSION_DENIED_ERROR)) return false;
    setPermissionOpen(true);
    return true;
  }, []);

  const onCaptureRegion = async () => {
    try {
      await openRegionOverlay();
    } catch (error) {
      if (!handledPermission(error)) flash(`Could not start region capture: ${error}`);
    }
  };

  const onCaptureScrolling = async () => {
    try {
      await openScrollOverlay();
    } catch (error) {
      if (!handledPermission(error)) flash(`Could not start scrolling capture: ${error}`);
    }
  };

  const onCaptureScreen = async () => {
    try {
      const monitors = await listMonitors();
      const target = monitors.find((monitor) => monitor.isPrimary) ?? monitors[0];
      if (!target) throw new Error("no monitors detected");
      await captureMonitor(target.id);
    } catch (error) {
      if (!handledPermission(error)) flash(`Capture failed: ${error}`);
    }
  };

  /**
   * Take captures off screen first, remove their files afterwards.
   *
   * The removal goes through the OS trash, which is a Shell file operation
   * costing real milliseconds - waiting on it before repainting is what made
   * deleting a large selection feel like a hang. Nothing on screen depends on
   * the result, so the strip updates now and the files follow.
   *
   * The reconciling `refresh` at the end is what makes a failed delete visible:
   * the capture reappears, under a message saying why.
   */
  const removeCaptures = useCallback(
    (ids: string[], remove: () => Promise<unknown>) => {
      const gone = new Set(ids);
      ids.forEach((id) => deletingRef.current.add(id));
      setItems((current) => current.filter((item) => !gone.has(item.id)));
      // Close the editor if the capture it was showing is now gone.
      setOpen((current) => (current && gone.has(current.meta.id) ? null : current));

      void (async () => {
        try {
          await remove();
        } catch (error) {
          flash(`Delete failed: ${error}`);
        } finally {
          ids.forEach((id) => deletingRef.current.delete(id));
          await refresh();
        }
      })();
    },
    [refresh, flash],
  );

  const onDelete = useCallback(
    (id: string) => {
      removeCaptures([id], () => deleteGalleryItem(id));
    },
    [removeCaptures],
  );

  const onCopy = async (blob: Blob) => {
    try {
      await writeImage(new Uint8Array(await blob.arrayBuffer()));
      flash("Copied to clipboard");
    } catch (error) {
      flash(`Copy failed: ${error}`);
    }
  };

  const onEnhanceCapture = useCallback(
    (id: string) => {
      void (async () => {
        try {
          // The backend files the enhanced copy and emits CAPTURE_CREATED, which
          // the listener above opens - so there is nothing to do with the result
          // here but report it.
          await enhanceCapture(id);
          flash("Enhanced copy added to history");
        } catch (error) {
          // The common "already large enough" case comes back as a plain string;
          // show it as-is rather than dressing it up as a failure.
          flash(String(error).replace(/^"|"$/g, ""));
        }
      })();
    },
    [flash],
  );

  const onSave = async (blob: Blob) => {
    try {
      const path = await save({
        title: "Export PNG",
        defaultPath: `${open?.meta.id ?? "capture"}.png`,
        filters: [{ name: "PNG image", extensions: ["png"] }],
      });
      if (!path) return;
      await writeFile(path, new Uint8Array(await blob.arrayBuffer()));
      flash(`Saved to ${path}`);
    } catch (error) {
      flash(`Save failed: ${error}`);
    }
  };

  /**
   * Which capture is open, as a ref.
   *
   * Read inside `handleOpen` so that callback keeps a stable identity - putting
   * `open` in its dependencies would defeat memoising the history strip.
   */
  const openIdRef = useRef<string | null>(null);
  openIdRef.current = open?.meta.id ?? null;

  // Stable identities keep the memoised history strip from re-rendering while
  // you annotate.
  const handleOpen = useCallback(
    (id: string) => {
      // Clicking the capture that is already open closes it. Unmounting the
      // editor is also what flushes any annotation edits still in its autosave
      // debounce, so nothing is lost on the way out.
      if (openIdRef.current === id) {
        setOpen(null);
        return;
      }
      void openCapture(id);
    },
    [openCapture],
  );
  const handleDelete = onDelete;
  const handleCleanUp = useCallback(() => setCleanUpOpen(true), []);

  /** Copy a capture's original PNG - no annotations - straight to the clipboard. */
  const handleCopyImage = useCallback(
    (id: string) => {
      void (async () => {
        try {
          const blob = await readCaptureImage(id);
          await writeImage(new Uint8Array(await blob.arrayBuffer()));
          flash("Copied to clipboard");
        } catch (error) {
          flash(`Copy failed: ${error}`);
        }
      })();
    },
    [flash],
  );

  const handleReveal = useCallback(
    (id: string) => {
      void (async () => {
        try {
          await revealItemInDir(await captureFilePath(id));
        } catch (error) {
          flash(`Could not show the file: ${error}`);
        }
      })();
    },
    [flash],
  );

  // Resolves as soon as the captures are off screen, so the clean-up dialog
  // closes on the click rather than after a few hundred files have been moved.
  const deleteMany = useCallback(
    async (ids: string[]) => {
      removeCaptures(ids, () => deleteGalleryItems(ids));
      flash(ids.length > 1 ? `Deleted ${ids.length} captures` : "Deleted 1 capture");
    },
    [removeCaptures, flash],
  );

  const captureActions = (
    <CaptureActions
      onCaptureRegion={() => void onCaptureRegion()}
      onCaptureScreen={() => void onCaptureScreen()}
      onCaptureScrolling={() => void onCaptureScrolling()}
      onOpenSettings={() => setSettingsOpen(true)}
    />
  );

  return (
    <div className="app">

      <div className="app-body">
        <GalleryStrip
          items={items}
          activeId={pendingId ?? open?.meta.id ?? null}
          onOpen={handleOpen}
          onDelete={handleDelete}
          onCleanUp={handleCleanUp}
          onCopyImage={handleCopyImage}
          onRevealInFolder={handleReveal}
        />

        {open ? (
          <Suspense
            fallback={
              /* The same shell the editor renders, so opening a capture does not
                 flash an empty window while the chunk arrives. */
              <main className="editor">
                <div className="toolbar">
                  <div className="toolbar-spacer" />
                  {captureActions}
                </div>
                <div className="empty-state" />
              </main>
            }
          >
          <Editor
            key={open.meta.id}
            meta={open.meta}
            image={open.image}
            initialAnnotations={open.annotations}
            onCopy={onCopy}
            onSave={onSave}
            onEnhance={() => onEnhanceCapture(open.meta.id)}
            status={status}
            onNotify={flash}
            actions={captureActions}
            clipboard={clipboard}
            onClipboardChange={setClipboard}
          />
          </Suspense>
        ) : (
          <main className="editor">
            {/* Same single row as the editor's toolbar, so the capture buttons
                never move between the two states. */}
            <div className="toolbar">
              <div className="toolbar-spacer" />
              {status && <span className="status">{status}</span>}
              {captureActions}
            </div>
            <div className="empty-state">
              <h1>Nothing open</h1>
              <p>Take a capture, or pick one from the history on the left.</p>
            </div>
          </main>
        )}
      </div>

      {settingsOpen && (
        <SettingsDialog
          onClose={() => setSettingsOpen(false)}
          onSettingsChange={setSettings}
          onShowAbout={() => {
            setSettingsOpen(false);
            setAbout("from-settings");
          }}
        />
      )}

      {about && (
        <AboutDialog
          onClose={() => setAbout(null)}
          onBack={
            about === "from-settings"
              ? () => {
                  setAbout(null);
                  setSettingsOpen(true);
                }
              : undefined
          }
        />
      )}

      {permissionOpen && <PermissionDialog onClose={() => setPermissionOpen(false)} />}

      {cleanUpOpen && (
        <DeleteCapturesDialog
          items={items}
          onDelete={deleteMany}
          onClose={() => setCleanUpOpen(false)}
        />
      )}
    </div>
  );
}

export default function App() {
  const label = getCurrentWindow().label;
  const isOverlay = label === OVERLAY_LABEL;
  const isScrollOutline = label === SCROLL_OUTLINE_LABEL;

  /**
   * Suppress the webview's own context menu everywhere.
   *
   * "Reload" and "Inspect Element" are developer affordances that make a desktop
   * app feel like a web page, and reloading would throw away unsaved annotations.
   * Text fields keep theirs, where cut/copy/paste is genuinely wanted; the app's
   * own right-click menus call `preventDefault` themselves and are unaffected.
   */
  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea")) return;
      event.preventDefault();
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, []);

  useEffect(() => {
    // The overlay window must not paint an opaque background over the screen.
    document.body.classList.toggle("transparent", isOverlay || isScrollOutline);
  }, [isOverlay, isScrollOutline]);

  /**
   * Reveal the main window once it has something to show.
   *
   * It is created hidden (`visible: false` in tauri.conf.json). A window shown
   * at creation is on screen before the webview has painted a single frame, and
   * with `macOSPrivateApi` on - which the transparent region overlay needs -
   * that unpainted frame reads as black rather than as the window's background
   * colour. Waiting is what removes the flash; a splash screen would only have
   * covered it, and at the cost of a second window to keep in step.
   *
   * Two frames, not one: the first fires before the paint that follows this
   * commit, the second after it. The overlay window is left alone - it manages
   * its own visibility around a capture.
   *
   * Failing to show would leave the app with no window at all, which is far
   * worse than a flash, so this runs at the top of the tree where nothing above
   * it can throw first, and there is a backstop in `lib.rs` besides.
   */
  useEffect(() => {
    if (isOverlay) return;

    // Focused as well as shown, and this is not belt and braces. On Windows
    // showing a window does not make it the active one, so the webview never
    // receives a keystroke: every shortcut in the editor - Ctrl+C, Ctrl+V, undo,
    // the single-letter tool keys - silently does nothing until the user clicks
    // inside first. The region overlay learned the same lesson (see
    // `show_overlay`), and creating the main window hidden put it on that path.
    const reveal = () => {
      const window = getCurrentWindow();
      void window
        .show()
        .then(() => window.setFocus())
        .catch((error) => console.error("could not show the main window", error));
    };

    // Whichever comes first. The frames are the good case - the second one runs
    // after the paint that follows this commit, so the window appears with
    // something in it. But a hidden window has no surface being composited, and
    // `requestAnimationFrame` may simply never run in one: that is what left the
    // scrolling capture's outline window invisible for good. Here the backstop
    // in `lib.rs` would eventually catch it, two and a half seconds later, which
    // is a startup nobody would call working. The timer closes that gap.
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(reveal);
    });
    const fallback = setTimeout(reveal, 400);

    return () => {
      clearTimeout(fallback);
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [isOverlay]);

  if (isScrollOutline) return <ScrollOutline />;
  return isOverlay ? <RegionOverlay /> : <CaptureApp />;
}
