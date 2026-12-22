import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { writeImage } from "@tauri-apps/plugin-clipboard-manager";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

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
import AllCapturesPage from "./gallery/AllCapturesPage";
import DeleteCapturesDialog from "./gallery/DeleteCapturesDialog";
import GalleryStrip from "./gallery/GalleryStrip";
import AboutDialog from "./about/AboutDialog";
import PermissionDialog from "./PermissionDialog";
import CaptureActions from "./CaptureActions";
import {
  CAPTURE_CREATED,
  MENU_ABOUT,
  CAPTURES_SWEPT,
  PERMISSION_DENIED,
  PERMISSION_DENIED_ERROR,
  captureMonitor,
  deleteCapturesBefore,
  deleteGalleryItem,
  listGallery,
  listMonitors,
  loadGalleryItem,
  openRegionOverlay,
  openScrollOverlay,
  captureFilePath,
  enhanceCapture,
  getSettings,
  readCaptureImage,
  setCaptureFolder,
  type CaptureMeta,
  type SettingsView,
  updatePreferences,
} from "./lib/ipc";
import { loadImageFromBlob } from "./lib/images";
import type { Annotation } from "./lib/types";
import RegionOverlay from "./overlay/RegionOverlay";
import ScrollOutline from "./overlay/ScrollOutline";
import SettingsPage from "./settings/SettingsPage";

/** Every window loads the same bundle; the label decides which app it gets. */
const OVERLAY_LABEL = "region-overlay";
const SCROLL_OUTLINE_LABEL = "scroll-outline";

/** How many decoded capture images to keep cached at once. */
const IMAGE_CACHE_LIMIT = 8;

/**
 * How many captures the history strip asks for, and how many more each "Show
 * more" adds.
 *
 * This is a fetch size, not a slice: the backend orders the gallery by file
 * name and only opens the captures it is going to return, so a history of
 * thousands costs a directory scan plus this many reads. See SPEC.md.
 */
const PAGE_SIZE = 60;

/**
 * Objects copied with Copy / Cmd+C.
 *
 * Lives here rather than in the editor, so it survives switching pictures or
 * closing the editor entirely - copying something and then switching is
 * exactly when you most want to still be able to paste it.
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
  /** The window of the history the strip is showing, newest first. */
  const [items, setItems] = useState<CaptureMeta[]>([]);
  /** How many captures exist in all, which is more than `items` holds. */
  const [total, setTotal] = useState(0);
  /** How many the strip is currently asking for; "Show more" raises it. */
  const [limit, setLimit] = useState(PAGE_SIZE);
  /**
   * Whether the last fetch came back short of what it asked for.
   *
   * The end of the history, in other words - and a more reliable signal than
   * comparing against `total`, which counts capture files rather than captures
   * that could actually be read. One unreadable file would otherwise leave a
   * "Show more" on screen that could never bring anything back.
   */
  const [reachedEnd, setReachedEnd] = useState(false);
  const [open, setOpen] = useState<OpenCapture | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [cleanUpOpen, setCleanUpOpen] = useState(false);
  /** Whether the all-captures grid is showing in place of the editor. */
  const [viewAll, setViewAll] = useState(false);
  /**
   * Whether About is open. Opened from Settings it sits over the Settings page,
   * which stays open underneath, so closing it returns there by itself.
   */
  const [about, setAbout] = useState(false);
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

  /**
   * Replace the favourite colours. Applied on screen at once and then saved;
   * the saved view comes back cleaned, so it is what the toolbar ends up
   * showing. A failed save puts the list back as it was.
   */
  const changeFavoriteColors = useCallback(async (colors: string[]) => {
    const before = settingsRef.current;
    setSettings((current) => (current ? { ...current, favoriteColors: colors } : current));
    try {
      setSettings(await updatePreferences({ favoriteColors: colors }));
    } catch (error) {
      console.error("could not save favourite colours", error);
      setSettings(before);
    }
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

  /**
   * Decoded images for recently opened captures, so switching back to one
   * already looked at this session skips reading and decoding its PNG again -
   * for a tall scrolling capture that file can be tens of megabytes, and
   * paying for it again on every switch was the bulk of what made the gallery
   * feel slow.
   *
   * Safe to keep around unconditionally: a capture's original PNG never
   * changes after it is written (annotations and cut pieces live in separate
   * files - see CLAUDE.md), so nothing here ever needs invalidating, only
   * bounding. A `Map` preserves insertion order, and re-inserting on every hit
   * moves an entry to the end, which is what makes the first key the oldest.
   */
  const imageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const cacheImage = useCallback((id: string, image: HTMLImageElement) => {
    const cache = imageCacheRef.current;
    cache.delete(id);
    cache.set(id, image);
    if (cache.size > IMAGE_CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }, []);

  /**
   * How many captures to ask for, read through a ref.
   *
   * `refresh` is on the capture-created listener and several callbacks, so
   * keeping it referentially stable matters more than reading `limit` directly
   * would gain - taking it as a dependency would re-subscribe that listener
   * every time the window grew.
   */
  const limitRef = useRef(limit);
  limitRef.current = limit;

  const refresh = useCallback(async () => {
    const page = await listGallery(limitRef.current);
    setItems(page.items.filter((item) => !deletingRef.current.has(item.id)));
    setTotal(page.total);
    // Measured against what was asked for, not against what survived the
    // filter above, or a delete in flight would read as the end of the history.
    setReachedEnd(page.items.length < limitRef.current);
  }, []);

  /**
   * Point new captures at another folder, and show that folder's history.
   *
   * The open capture is closed first, and given a moment to finish closing: its
   * last save goes out as the editor unmounts, and it has to reach the backend
   * while the old folder - the one the capture is actually in - is still current.
   */
  const changeCaptureFolder = useCallback(
    async (folder: string | null) => {
      flushSync(() => {
        setOpen(null);
        setPendingId(null);
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      const view = await setCaptureFolder(folder);
      setSettings(view);
      // Ids are only unique within a folder, and the cache is keyed by id.
      imageCacheRef.current.clear();
      setLimit(PAGE_SIZE);
      await refresh();
      flash(
        view.captureFolderIsDefault
          ? "Saving captures to the default folder"
          : "Captures folder changed",
      );
      return view;
    },
    [refresh, flash],
  );

  const showMore = useCallback(() => {
    setLimit((current) => current + PAGE_SIZE);
  }, []);

  const openCapture = useCallback(
    async (id: string) => {
      setPendingId(id);
      try {
        const cached = imageCacheRef.current.get(id);
        const [item, image] = await Promise.all([
          loadGalleryItem(id),
          cached ?? readCaptureImage(id).then(loadImageFromBlob),
        ]);
        cacheImage(id, image);
        setOpen({ meta: item.meta, image, annotations: item.annotations ?? [] });
      } catch (error) {
        console.error("could not open capture", error);
        flash(`Could not open capture: ${error}`);
      } finally {
        setPendingId(null);
      }
    },
    [flash, cacheImage],
  );

  // On mount, and again whenever "Show more" widens the window - the extra
  // captures come from the backend rather than from a longer slice of a list
  // already in hand.
  useEffect(() => {
    void refresh();
  }, [refresh, limit]);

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

  // Retention housekeeping says what it did. This is the only thing that
  // removes the user's captures without being asked, so a library that had
  // quietly shrunk would be indistinguishable from one that lost them to a bug.
  useEffect(() => {
    const unlisten = listen<number>(CAPTURES_SWEPT, (event) => {
      const gone = event.payload;
      flash(
        gone === 1
          ? "Moved 1 capture past the age limit to the Deleted folder"
          : `Moved ${gone} captures past the age limit to the Deleted folder`,
      );
      void refresh();
    });
    return () => {
      void unlisten.then((off) => off());
    };
  }, [flash, refresh]);

  useEffect(() => {
    const unlisten = listen(MENU_ABOUT, () => setAbout(true));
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
   * The removal moves every file of every capture into the Deleted folder,
   * which costs real milliseconds on a large selection - waiting on it before
   * repainting is what made deleting one feel like a hang. Nothing on screen depends on
   * the result, so the strip updates now and the files follow.
   *
   * The reconciling `refresh` at the end is what makes a failed delete visible:
   * the capture reappears, under a message saying why.
   */
  const removeCaptures = useCallback(
    (ids: string[], remove: () => Promise<unknown>) => {
      const gone = new Set(ids);
      ids.forEach((id) => deletingRef.current.add(id));
      ids.forEach((id) => imageCacheRef.current.delete(id));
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

  /** Read the same way, and for the same reason, as `openIdRef` above. */
  const viewAllRef = useRef(viewAll);
  viewAllRef.current = viewAll;

  // Stable identities keep the memoised history strip from re-rendering while
  // you annotate.
  const handleOpen = useCallback(
    (id: string) => {
      // While the all-captures page is up it covers the editor, so a click in
      // the strip means "show me this one" and has to leave that page. It must
      // not fall through to the toggle below either: closing the editor from
      // here would dismiss the page to reveal nothing behind it.
      if (viewAllRef.current) {
        setViewAll(false);
        if (openIdRef.current !== id) void openCapture(id);
        return;
      }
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

  /**
   * Delete everything taken before a cutoff, `null` meaning the whole history.
   *
   * Rust decides what that covers, because the frontend only holds the window
   * the strip is showing - filtering that would make "everything" quietly mean
   * "the sixty on screen". The ids passed to `removeCaptures` are therefore
   * just the visible part of what is going: enough to take them off screen at
   * once and to keep a racing refresh from putting them back, while the
   * reconciling refresh afterwards accounts for the rest.
   */
  const deleteBefore = useCallback(
    async (cutoff: number | null, expected: number) => {
      const doomed = items
        .filter((item) => cutoff === null || item.createdAt < cutoff)
        .map((item) => item.id);
      removeCaptures(doomed, () => deleteCapturesBefore(cutoff));
      flash(expected === 1 ? "Deleted 1 capture" : `Deleted ${expected} captures`);
    },
    [items, removeCaptures, flash],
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
          total={total}
          canShowMore={!reachedEnd && items.length < total}
          onShowMore={showMore}
          activeId={pendingId ?? open?.meta.id ?? null}
          onOpen={handleOpen}
          onDelete={handleDelete}
          onCleanUp={handleCleanUp}
          onViewAll={() => setViewAll(true)}
          onCopyImage={handleCopyImage}
          onRevealInFolder={handleReveal}
        />

        {viewAll ? (
          <AllCapturesPage
            total={total}
            onOpen={handleOpen}
            onDelete={handleDelete}
            onClose={() => setViewAll(false)}
          />
        ) : open ? (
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
            favoriteColors={settings?.favoriteColors ?? []}
            onFavoriteColorsChange={(colors) => void changeFavoriteColors(colors)}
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
        <SettingsPage
          onClose={() => setSettingsOpen(false)}
          covered={about}
          onSettingsChange={setSettings}
          onCaptureFolderChange={changeCaptureFolder}
          onShowAbout={() => setAbout(true)}
        />
      )}

      {about && (
        <AboutDialog onClose={() => setAbout(false)} />
      )}

      {permissionOpen && <PermissionDialog onClose={() => setPermissionOpen(false)} />}

      {cleanUpOpen && (
        <DeleteCapturesDialog
          total={total}
          onDelete={deleteBefore}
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
    //
    // Both `setFocus` calls matter, and one is not the other repeated. The
    // `Window` one raises and activates the OS frame; on Windows that alone
    // leaves the WebView2 control itself unfocused, so keydown still never
    // arrives. The `Webview` one moves focus into the control.
    const reveal = () => {
      const window = getCurrentWindow();
      const webview = getCurrentWebview();
      void window
        .show()
        .then(() => window.setFocus())
        .then(() => webview.setFocus())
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
