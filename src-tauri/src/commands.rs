//! Tauri commands - the entire surface the frontend can reach.
//!
//! Rust does capture, files and history. It never touches an annotation.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{
    AppHandle, Emitter, Manager, Runtime, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    Window,
};

use crate::capture::{permission, LogicalRegion, MonitorInfo, ScreenCapture};
use crate::hotkey;
use crate::ocr::{self, RecognizedLine, TextRecognizer};
use crate::settings::{self, Settings};
use crate::storage::{self, CaptureMeta, GalleryItem, GalleryPage};

/// Window label of the fullscreen region-selection overlay.
pub const OVERLAY_LABEL: &str = "region-overlay";
pub const MAIN_LABEL: &str = "main";

/// Give a window's webview keyboard focus, not just the frame around it.
///
/// `WebviewWindow::set_focus` forwards to the *window* half of the pair -
/// on Windows that raises and activates the frame (`SetForegroundWindow`)
/// without moving keyboard focus into the WebView2 child control, so key
/// events still never reach the page. The `Webview` half, reached through
/// `AsRef`, has its own `set_focus` that focuses the control itself. Call
/// both: the window needs raising, the webview needs the actual focus.
pub fn focus_webview<R: Runtime>(window: &WebviewWindow<R>) {
    let _ = window.set_focus();
    let webview: &tauri::webview::Webview<R> = window.as_ref();
    let _ = webview.set_focus();
}
/// Draws the outline around the area a scrolling capture is watching.
///
/// A window of its own because one window cannot be both. It has to cover the
/// monitor to draw a frame anywhere on it, and a window covering the monitor
/// would swallow the very scrolling the capture is waiting for - so it is made
/// click-through. Click-through applies to the whole window, though, which is
/// why the Stop button cannot live here and stays in the picker's window.
pub const SCROLL_OUTLINE_LABEL: &str = "scroll-outline";

/// Emitted after a capture lands in the gallery, so the main window can open it.
const CAPTURE_CREATED: &str = "capture://created";
/// Emitted when macOS refuses screen capture, so the UI can offer a way out.
const PERMISSION_DENIED: &str = "capture://permission-denied";
/// Emitted after the retention sweep removed something, carrying how many.
///
/// The sweep is the one thing here that deletes the user's own work without
/// being asked, so it reports itself: a library that had quietly shrunk would be
/// indistinguishable from one that had lost captures to a bug.
const CAPTURES_SWEPT: &str = "capture://swept";

/// How long to wait after the window has *actually* been hidden.
///
/// This covers only the compositor recompositing a frame or two once the window
/// is gone - not the far larger uncertainty of *when* the hide takes effect,
/// which `drain_main_thread` removes.
///
/// Windows' DWM is slower to drop a hidden window from the composited screen than
/// macOS's window server, and a value that is plenty on one is too short on the
/// other: 90ms left the app's own window in Windows screenshots. Tuned per
/// platform rather than set to the larger value everywhere, so a full-screen
/// capture on macOS is not needlessly delayed. Bump the Windows figure if a
/// capture there still catches the window.
#[cfg(target_os = "windows")]
const COMPOSITOR_SETTLE: Duration = Duration::from_millis(320);
#[cfg(not(target_os = "windows"))]
const COMPOSITOR_SETTLE: Duration = Duration::from_millis(90);

/// A scrolling capture in progress.
///
/// Held in the backend rather than the frontend because the frames never need
/// to cross the IPC boundary: the UI's whole job is to say "take another one
/// now", and shipping a few megabytes of pixels each way to add a strip of rows
/// would cost far more than the capture itself.
pub struct ScrollCapture {
    pub stitcher: crate::stitch::Stitcher,
    /// The rectangle every frame is taken from, in logical virtual-desktop
    /// coordinates - fixed for the run, because the stitcher can only join
    /// frames that are the same size and in the same place.
    pub region: LogicalRegion,
    pub scale_factor: f32,
    pub origin: (f64, f64),
}

pub struct AppState {
    pub capture: Box<dyn ScreenCapture>,
    pub recognizer: Box<dyn TextRecognizer>,
    pub settings: Mutex<Settings>,
    /// The scrolling capture being built, if one is running.
    pub scroll: Mutex<Option<ScrollCapture>>,
    /// The screen as it looked the moment the selection overlay opened.
    ///
    /// The region is cut from this rather than grabbed again on mouse-up, so the
    /// overlay's own dimming can never end up in the screenshot. Waiting for the
    /// compositor to finish hiding the overlay is guesswork; this removes the
    /// race instead of trying to out-wait it.
    pub pending_frame: Mutex<Option<crate::capture::Capture>>,
    /// Whether opening the region overlay hid the main window.
    ///
    /// A region capture from the toolbar has the app's own window in front, so
    /// it must go before the frame is grabbed - the same as a full-screen
    /// capture. A successful capture surfaces it again through `finish_capture`;
    /// this flag is what lets a *cancel* put it back too, and only when we were
    /// the ones who hid it.
    pub hid_main_for_region: std::sync::atomic::AtomicBool,
}

/// Settings plus the runtime facts the UI needs to explain itself.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    pub capture_region_hotkey: Option<String>,
    /// False when a hotkey is configured but the OS refused it - typically
    /// because another app already owns that combination.
    pub hotkey_registered: bool,
    pub default_hotkey: String,
    pub auto_copy_to_clipboard: bool,
    /// Days of history kept, or `None` when captures are kept forever.
    pub keep_days: Option<u32>,
}

/// `anyhow` errors do not implement `Serialize`, and the frontend only ever shows
/// these as text anyway.
fn to_string_err<T>(result: anyhow::Result<T>) -> Result<T, String> {
    result.map_err(|e| format!("{e:#}"))
}

/// Run a command's work off the main thread.
///
/// A **synchronous** `#[tauri::command]` runs on the main thread, so every file
/// read, write and trash operation inside one stalls the event loop that is
/// drawing the UI - which is why `recognize_text` was already written as an
/// async command around `spawn_blocking`, and why `open_region_overlay` has to
/// be. The file-backed gallery commands have the same problem in smaller
/// pieces, paid constantly: listing walks every capture's JSON on every
/// refresh, a capture open reads a multi-megabyte PNG, and a batch delete hands
/// a few hundred paths to the Shell and waits.
///
/// Writes are **not** routed through here. Two `save_annotations` calls landing
/// on different pool threads could interleave their `fs::write`s and tear the
/// file; on the main thread they are strictly ordered, and the annotations are
/// the one thing in this app that cannot be re-derived.
async fn off_thread<T, F>(work: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| format!("background work did not finish: {error}"))?
}

/// Product names this app has shipped under, newest first.
///
/// The storage root is named after the product, so renaming the product moves
/// it. Every name it has ever had has to stay listed here or the library
/// written under that name becomes unreachable - to the user, indistinguishable
/// from having lost every capture they ever took.
///
/// Newest first because the search below stops at the first folder it finds: a
/// user who has both "Capture" and "FITS Capture" lying around should be given
/// back the one they were most recently working in.
const PREVIOUS_PRODUCT_NAMES: &[&str] = &["FITS Capture", "Capture"];

/// Bundle identifiers this app has shipped under, newest first.
///
/// Needed for the same reason as [`PREVIOUS_PRODUCT_NAMES`], and easier to miss.
/// `app_data_dir()` is named after the identifier in the *current* config, so
/// changing the identifier does not merely stop finding the old folder - it
/// silently starts looking for one that has never existed. A library still
/// sitting under a previous identifier would become unreachable, which to the
/// user is indistinguishable from every capture having been deleted.
const PREVIOUS_IDENTIFIERS: &[&str] = &["com.fits.capture", "com.jakkapanpakeerat.capture"];

/// Where everything this app owns lives.
///
/// Named after the product rather than the bundle identifier: Tauri's
/// `app_data_dir()` returns a folder named after the identifier, which put the
/// author's name in a path users see. `<data dir>/Crab` is what someone
/// browsing their own files would expect to find.
fn storage_root<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let name = app
        .config()
        .product_name
        .clone()
        .unwrap_or_else(|| "Crab".to_string());

    let data_dir = app
        .path()
        .data_dir()
        .map_err(|e| format!("could not resolve the data directory: {e}"))?;
    let root = data_dir.join(name);

    // Move an existing library over the first time, rather than appearing to
    // have lost everything. Only ever when the new location is still absent, so
    // this can never overwrite anything.
    //
    // Three kinds of old location are looked for: the identifier-named folder
    // Tauri hands out by default, the folder named after a product name this app
    // used to have, and the folder named after an identifier it used to have.
    // The last two are what a rename needs - without them, changing the product
    // name or the identifier silently points the app at an empty directory.
    //
    // Newest candidate first, because the loop stops at the first one it finds:
    // the product-name folders came after the identifier-named ones, so a
    // library in both places should be picked up from the more recent.
    if !root.exists() {
        let previous_locations = app
            .path()
            .app_data_dir()
            .into_iter()
            .chain(PREVIOUS_PRODUCT_NAMES.iter().map(|name| data_dir.join(name)))
            .chain(PREVIOUS_IDENTIFIERS.iter().map(|id| data_dir.join(id)));

        for previous in previous_locations {
            if !previous.exists() || previous == root {
                continue;
            }
            if let Err(error) = std::fs::rename(&previous, &root) {
                eprintln!(
                    "could not move {} to {}: {error}",
                    previous.display(),
                    root.display()
                );
            }
            // Whether it moved or failed, stop here: on success there is nothing
            // left to look for, and on failure a second attempt would only move
            // a different old library on top of the one that just refused.
            break;
        }
    }

    Ok(root)
}

fn gallery_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(storage_root(app)?.join("gallery"))
}

#[tauri::command]
pub fn list_monitors(state: State<'_, AppState>) -> Result<Vec<MonitorInfo>, String> {
    to_string_err(state.capture.list_monitors())
}

/// Open the fullscreen, transparent, always-on-top selection overlay.
///
/// The overlay covers the monitor under the cursor, which is where the user is
/// looking. TODO(windows): with multiple monitors this only lets you select within
/// one display; a true virtual-desktop-spanning overlay needs per-OS work.
///
/// Shared by the toolbar button and the global hotkey.
///
/// Must **not** be called from the main thread: see `open_region_overlay`.
pub fn show_region_overlay<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    show_overlay(app, false)
}

/// The same picker, told it is choosing the area for a scrolling capture.
///
/// The mode travels in the URL rather than in shared state: the overlay is its
/// own webview and reads it once at load, so there is nothing to keep in step
/// and no way for a stale flag to make the next ordinary capture behave oddly.
pub fn show_scroll_overlay<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    show_overlay(app, true)
}

fn show_overlay<R: Runtime>(app: &AppHandle<R>, scrolling: bool) -> Result<(), String> {
    // Check before the overlay appears: being asked to drag a region and only
    // then being told it was refused is a waste of the user's time. The hotkey
    // path has no dialog of its own, so surface it on the main window.
    if let Err(error) = permission::ensure() {
        surface_main_window(app);
        let _ = app.emit_to(MAIN_LABEL, PERMISSION_DENIED, ());
        return Err(error);
    }

    if let Some(existing) = app.get_webview_window(OVERLAY_LABEL) {
        existing.show().map_err(|e| e.to_string())?;
        focus_webview(&existing);
        return Ok(());
    }

    // Ask Tauri (not xcap) for the geometry here: we need physical pixels in the
    // window manager's own coordinate space, which is exactly what it reports.
    let cursor = app.cursor_position().map_err(|e| e.to_string())?;
    let monitor = app
        .monitor_from_point(cursor.x, cursor.y)
        .map_err(|e| e.to_string())?
        .or_else(|| app.primary_monitor().ok().flatten())
        .ok_or_else(|| "no monitor available for the overlay".to_string())?;

    let position = *monitor.position();
    let size = *monitor.size();

    // Take our own window out of shot before grabbing. Triggered from the
    // toolbar the app is in front, so the frame - which the selected region is
    // cut from - would otherwise contain it.
    hide_main_for_region(app);

    // Grab the screen *now*, while nothing of ours is covering it.
    let scale = monitor.scale_factor();
    let cursor_logical = (cursor.x / scale, cursor.y / scale);
    let frame = to_string_err(
        app.state::<AppState>()
            .capture
            .capture_monitor_at(cursor_logical),
    )?;
    *app.state::<AppState>()
        .pending_frame
        .lock()
        .map_err(|e| e.to_string())? = Some(frame);


    // Set before any of the app's own scripts run, which is what makes it safe
    // for the overlay to read it once at module scope.
    //
    // Not a query string on the URL, which is what this did first and why
    // scrolling captures silently behaved like ordinary ones: `WebviewUrl::App`
    // takes a `PathBuf` - "the path portion of an app URL", in Tauri's own words
    // - so `index.html?scroll=1` is a *filename*, not a page with a query. The
    // overlay loaded, found no flag, and took the ordinary path.
    let mode_script = format!("window.__SCROLL_CAPTURE__ = {scrolling};");

    let window = WebviewWindowBuilder::new(app, OVERLAY_LABEL, WebviewUrl::App("index.html".into()))
        .initialization_script(&mode_script)
        .title("Select a region")
        .position(position.x as f64, position.y as f64)
        .inner_size(size.width as f64, size.height as f64)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .focused(true)
        .build()
        .map_err(|e| e.to_string())?;

    // `.position()`/`.inner_size()` on the builder are logical; we were handed
    // physical values, so set them again explicitly now that the window exists.
    window
        .set_position(position)
        .and_then(|_| window.set_size(size))
        .map_err(|e| e.to_string())?;

    // Grab keyboard focus explicitly, and last. A transparent, borderless
    // overlay does not reliably take focus on Windows from `.focused(true)`
    // alone, setting the position and size just above can reset it, and the main
    // window was hidden moments before - all of which can leave the overlay
    // without focus. Without it the webview never sees the Escape keydown, so the
    // overlay cannot be cancelled without clicking it first.
    focus_webview(&window);

    Ok(())
}

/// Must stay `async`.
///
/// A synchronous command runs on the main thread, and creating a WebView2 window
/// from there deadlocks on Windows - the window creation waits for the event
/// loop that the command is itself blocking. Tauri documents this on
/// `WebviewWindowBuilder::new`. It happens to work on macOS, which is exactly
/// why it went unnoticed.
#[tauri::command]
pub async fn open_region_overlay<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    show_region_overlay(&app)
}

#[tauri::command]
pub async fn close_region_overlay<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    if let Some(overlay) = app.get_webview_window(OVERLAY_LABEL) {
        overlay.close().map_err(|e| e.to_string())?;
    }
    // Cancelling has to undo the hide the overlay did on the way in.
    restore_main_for_region(&app);
    // Drop the frame; keeping it would waste a screen-sized buffer until the
    // next capture, and it would be stale by then anyway.
    if let Ok(mut pending) = state.pending_frame.lock() {
        *pending = None;
    }
    Ok(())
}

/// Capture a dragged region and file it in the gallery.
///
/// `region` arrives in **logical pixels relative to the calling window** - that is
/// what a browser mouse event gives you. Converting to virtual-desktop coordinates
/// needs the window's own origin, which only this layer knows.
#[tauri::command]
pub async fn capture_region<R: Runtime>(
    app: AppHandle<R>,
    window: Window<R>,
    state: State<'_, AppState>,
    region: LogicalRegion,
) -> Result<CaptureMeta, String> {
    permission::ensure()?;

    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let origin = window.outer_position().map_err(|e| e.to_string())?;

    // Tauri reports window position in physical pixels; the drag is logical.
    let virtual_region = LogicalRegion {
        x: origin.x as f64 / scale + region.x,
        y: origin.y as f64 / scale + region.y,
        width: region.width,
        height: region.height,
    };

    if let Some(overlay) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = overlay.close();
    }

    // Cut from the frame taken before the overlay appeared. Falling back to a
    // fresh grab keeps things working if the overlay was somehow opened without
    // one - at the cost of the dimming possibly showing up.
    let frame = state
        .pending_frame
        .lock()
        .map_err(|e| e.to_string())?
        .take();

    let result = match frame {
        Some(frame) => crate::capture::crop(&frame, virtual_region),
        None => state.capture.capture_region(virtual_region),
    };

    let capture = to_string_err(result)?;
    finish_capture(&app, capture)
}

/// Wait until the app's main thread has processed everything queued so far.
///
/// Window operations from a background thread - `hide()` here - are posted to
/// the event loop and run later on the main thread; the call returns without
/// waiting. Posting a task after one and awaiting it means that task runs after
/// the hide, on the same FIFO queue, so by the time this returns the hide has
/// executed. This is the part that was actually racing, not the compositor.
/// Blocking twin of [`drain_main_thread`], for callers that are not async.
///
/// `show_region_overlay` is sync and runs off the main thread, so it waits on a
/// plain channel rather than a future.
fn drain_main_thread_blocking<R: Runtime>(app: &AppHandle<R>) {
    let (tx, rx) = std::sync::mpsc::channel();
    if app
        .run_on_main_thread(move || {
            let _ = tx.send(());
        })
        .is_ok()
    {
        let _ = rx.recv();
    }
}

/// Take the app's own window out of shot, and remember that we did.
///
/// Hides, then waits for the hide to actually take effect - the same barrier and
/// settle a full-screen capture uses - so the grab that follows is clean.
fn hide_main_for_region<R: Runtime>(app: &AppHandle<R>) {
    let Some(main) = app.get_webview_window(MAIN_LABEL) else {
        return;
    };
    if main.hide().is_ok() {
        app.state::<AppState>()
            .hid_main_for_region
            .store(true, std::sync::atomic::Ordering::Relaxed);
        drain_main_thread_blocking(app);
        std::thread::sleep(COMPOSITOR_SETTLE);
    }
}

/// Give the window back if a region capture hid it and did not otherwise return
/// it - i.e. on cancel.
fn restore_main_for_region<R: Runtime>(app: &AppHandle<R>) {
    if app
        .state::<AppState>()
        .hid_main_for_region
        .swap(false, std::sync::atomic::Ordering::Relaxed)
    {
        surface_main_window(app);
    }
}

async fn drain_main_thread<R: Runtime>(app: &AppHandle<R>) {
    let (tx, rx) = tokio::sync::oneshot::channel();
    if app
        .run_on_main_thread(move || {
            let _ = tx.send(());
        })
        .is_ok()
    {
        let _ = rx.await;
    }
}

#[tauri::command]
pub async fn capture_monitor<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    monitor_id: u32,
) -> Result<CaptureMeta, String> {
    permission::ensure()?;

    // Get the main window out of the shot before capturing its own screen.
    let main = app.get_webview_window(MAIN_LABEL);
    if let Some(main) = &main {
        main.hide().map_err(|e| e.to_string())?;
        // `hide()` from this thread only *queues* the hide on the event loop and
        // returns; a fixed sleep afterwards was racing the main thread getting to
        // it. Draining the main thread first guarantees the window is actually
        // gone before the compositor settle even begins.
        drain_main_thread(&app).await;
        tokio::time::sleep(COMPOSITOR_SETTLE).await;
    }

    let result = state.capture.capture_monitor(monitor_id);

    if main.is_some() {
        surface_main_window(&app);
    }

    let capture = to_string_err(result)?;
    finish_capture(&app, capture)
}

/// Bring the main window to the front, whatever state it was left in.
///
/// A capture usually happens while another application is focused - especially
/// from the global hotkey - so `show()` alone is not enough: the window may also
/// be minimised, and showing a minimised window leaves it minimised.
fn surface_main_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(main) = app.get_webview_window(MAIN_LABEL) else {
        return;
    };
    let _ = main.unminimize();
    let _ = main.show();
    focus_webview(&main);
}

/* ---------- scrolling capture ---------- */

/// What one frame of a scrolling capture did, for the UI to report.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollProgress {
    /// Rows added by this frame. Zero means the picture had not moved.
    pub added: u32,
    /// Total height of the image so far, in physical pixels.
    pub height: u32,
    /// True when the frames no longer overlapped, so content was skipped. The
    /// capture keeps going - the user can scroll back - but they should be told.
    pub lost: bool,
    /// How this frame was joined on, or why it was not.
    ///
    /// Carried all the way out to the bar on screen. Which of the failures is
    /// happening decides what can be done about it, and the only place that can
    /// be established is the machine and the application it fails on.
    pub reason: crate::stitch::Diagnosis,
}

/// Size of the floating bar the picker becomes once the area is chosen.
const SCROLL_BAR_SIZE: (f64, f64) = (300.0, 56.0);
/// How far down the monitor the bar sits, matching `.overlay-hint`'s own `top`.
const SCROLL_BAR_TOP: f64 = 40.0;

/// Where the controls sit: centred at the top of the monitor, always.
///
/// The same place the picker's "Drag to select a region" hint was a moment ago,
/// so the controls appear where the eye already is rather than somewhere new.
/// Fixed rather than fitted around the area, which is the point: a bar that
/// moves with the selection is a control the user has to find again each time.
fn scroll_bar_position(monitor: LogicalRegion) -> (f64, f64) {
    let (bar_w, _) = SCROLL_BAR_SIZE;
    (
        monitor.x + (monitor.width - bar_w) / 2.0,
        monitor.y + SCROLL_BAR_TOP,
    )
}

/// How far outside the captured rectangle the frame sits, in logical pixels.
///
/// Outside, not on it. Every pixel the frame covered would be inside the frames
/// being grabbed, and a line the app drew itself would be stitched down the
/// finished image as though it had been part of the page.
const SCROLL_OUTLINE_CLEARANCE: f64 = 3.0;

/// How long the outline window is left hidden after being created.
///
/// Long enough for WebView2 to have painted the transparent page into it, since
/// an unpainted one is an opaque black rectangle sitting over the picture.
const OUTLINE_REVEAL: Duration = Duration::from_millis(250);

/// Put a frame around the area a scrolling capture is watching.
///
/// Covers the monitor and is click-through, so the scroll it exists to show
/// still reaches whatever is underneath. The rectangle is handed over in this
/// window's own coordinates, since only Rust knows where the window sits.
///
/// The outline is drawn *outside* the rectangle rather than on it. Anywhere the
/// outline touched would be inside the frames being grabbed, and a line the app
/// drew itself would be stitched down the finished image as if it had been part
/// of the page.
fn show_scroll_outline<R: Runtime>(
    app: &AppHandle<R>,
    monitor: LogicalRegion,
    region: LogicalRegion,
    bar: LogicalRegion,
) -> Result<(), String> {
    if app.get_webview_window(SCROLL_OUTLINE_LABEL).is_some() {
        return Ok(());
    }

    // The hole, in the window's own coordinates. Grown by the same clearance the
    // frame is drawn at, which is what stops the dimming from ever reaching a
    // pixel that is being captured: the scrim would otherwise be baked into
    // every frame, not just the first, if this landed even slightly off.
    //
    // Derived from the same logical monitor rectangle the window is placed with,
    // so the two agree by construction rather than by both happening to be
    // right. That is the whole reason this conversion is tolerable here at all -
    // an earlier version measured the window one way and the hole another, and
    // the frame sat nowhere near the drag.
    let hole = LogicalRegion {
        x: region.x - monitor.x - SCROLL_OUTLINE_CLEARANCE,
        y: region.y - monitor.y - SCROLL_OUTLINE_CLEARANCE,
        width: region.width + SCROLL_OUTLINE_CLEARANCE * 2.0,
        height: region.height + SCROLL_OUTLINE_CLEARANCE * 2.0,
    };
    // The controls are cut out too. They are a window of their own sitting under
    // this one, and both are always on top - among windows that are, the last
    // one raised wins, so the backdrop dimmed the Stop button along with the
    // screen. Re-raising the controls was the first attempt and did not hold;
    // leaving a hole where they are does not depend on window order at all.
    let controls = LogicalRegion {
        x: bar.x - monitor.x,
        y: bar.y - monitor.y,
        width: bar.width,
        height: bar.height,
    };

    let script = format!(
        "window.__SCROLL_OUTLINE__ = {{ \
           hole: {{ x: {}, y: {}, width: {}, height: {} }}, \
           controls: {{ x: {}, y: {}, width: {}, height: {} }} \
         }};",
        hole.x, hole.y, hole.width, hole.height,
        controls.x, controls.y, controls.width, controls.height
    );

    // The window *is* the frame, and it is placed at birth rather than moved
    // afterwards. Both matter, and both were learned by getting them wrong.
    //
    // *Is the frame*: it covered the whole monitor at first, with the rectangle
    // passed down to be drawn at the right place inside it - which meant
    // translating virtual-desktop coordinates into the window's own CSS pixels,
    // exactly the conversion this codebase keeps to one place for a reason. It
    // came out misaligned. There is nothing to convert if the window is the
    // rectangle: if the capture is in the right place, so is the outline.
    //
    // *At birth*: the builder takes logical coordinates, which is what a region
    // already is, so this needs no conversion either. Positioning it after
    // creation does: `set_position` converts through the scale factor of the
    // monitor the window is currently on, and a window created hidden at a
    // default position has not landed anywhere meaningful yet. It ended up the
    // wrong size in the wrong place - and being in the wrong place meant it
    // overlapped the area being captured, put a motionless rectangle in every
    // frame, and stopped the stitcher matching anything at all. The capture came
    // out one frame tall.
    let outline = WebviewWindowBuilder::new(
        app,
        SCROLL_OUTLINE_LABEL,
        WebviewUrl::App("index.html".into()),
    )
    .title("Scrolling capture")
    .initialization_script(&script)
    .position(monitor.x, monitor.y)
    .inner_size(monitor.width, monitor.height)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    // Never takes focus: the window the user is scrolling has to keep it, or
    // the wheel and the keyboard go somewhere they were not aimed.
    .focused(false)
    // Hidden until it has painted. On Windows a new WebView2 window is drawn as
    // an opaque black rectangle first, and this one sits over the picture.
    .visible(false)
    .build()
    .map_err(|e| e.to_string())?;

    outline
        .set_ignore_cursor_events(true)
        .map_err(|e| e.to_string())?;

    // Revealed from here, on a timer, rather than by the window telling us it
    // has painted. Asking it to show itself after a frame or two is the pattern
    // the main window uses and it left this one invisible for good: a hidden
    // window has no surface being composited, so `requestAnimationFrame` inside
    // it may never run at all, and nothing was ever going to call `show`.
    //
    // A timer cannot know when the paint happened, so it is set long enough to
    // cover it. Overshooting costs nothing here - the first frame has already
    // been grabbed by this point, so anything still unpainted is a flicker on
    // screen rather than a black band in the picture.
    let reveal = outline.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(OUTLINE_REVEAL).await;
        let _ = reveal.show();
    });

    Ok(())
}

/// Start a scrolling capture of `region`, taking the first frame now.
///
/// The user scrolls by hand and the frontend asks for a frame every so often;
/// see `add_scroll_frame`. Driving the scroll ourselves would need synthetic
/// input, which on macOS means an Accessibility grant most people never give.
///
/// `region` arrives in the picker window's own coordinates, so it is shifted by
/// that window's origin exactly as `capture_region` does. The picker is then
/// shrunk to the controls bar and moved clear of the area, and the compositor is
/// given time to finish before the first frame - unlike an ordinary region
/// capture, this one cannot be cut from a frame taken beforehand, because the
/// whole point is to watch the screen change.
#[tauri::command]
pub async fn begin_scroll_capture<R: Runtime>(
    app: AppHandle<R>,
    window: Window<R>,
    region: LogicalRegion,
) -> Result<(), String> {
    permission::ensure()?;

    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let origin = window.outer_position().map_err(|e| e.to_string())?;
    let virtual_region = LogicalRegion {
        x: origin.x as f64 / scale + region.x,
        y: origin.y as f64 / scale + region.y,
        width: region.width,
        height: region.height,
    };

    let mut placement = None;
    if let Some(overlay) = app.get_webview_window(OVERLAY_LABEL) {
        let monitor = overlay
            .current_monitor()
            .ok()
            .flatten()
            .ok_or_else(|| "no monitor available for the scrolling capture".to_string())?;
        let area = LogicalRegion {
            x: monitor.position().x as f64 / scale,
            y: monitor.position().y as f64 / scale,
            width: monitor.size().width as f64 / scale,
            height: monitor.size().height as f64 / scale,
        };
        let (x, y) = scroll_bar_position(area);
        let _ = overlay.set_size(tauri::LogicalSize::new(SCROLL_BAR_SIZE.0, SCROLL_BAR_SIZE.1));
        let _ = overlay.set_position(tauri::LogicalPosition::new(x, y));

        placement = Some((
            area,
            LogicalRegion { x, y, width: SCROLL_BAR_SIZE.0, height: SCROLL_BAR_SIZE.1 },
        ));
    }

    // The picker filled the screen a moment ago; grabbing before the compositor
    // has finished shrinking it would put the dimming in the first frame, and
    // the first frame is the one every later offset is measured against.
    drain_main_thread_blocking(&app);
    tokio::time::sleep(COMPOSITOR_SETTLE).await;

    let handle = app.clone();
    off_thread(move || {
        let state = handle.state::<AppState>();
        let first = to_string_err(state.capture.capture_region(virtual_region))?;

        let stitcher = to_string_err(crate::stitch::Stitcher::new(first.image))?;
        *state.scroll.lock().map_err(|e| e.to_string())? = Some(ScrollCapture {
            stitcher,
            region: virtual_region,
            scale_factor: first.scale_factor,
            origin: first.origin,
        });
        Ok(())
    })
    .await?;

    // Only now, with the first frame already taken. A freshly created WebView2
    // window is an opaque black rectangle until the webview inside it has
    // painted, and this one is placed over the very area being captured - so
    // built any earlier it went into the first frame as a black band, and every
    // later offset is measured against that frame. It is created hidden too, and
    // reveals itself once it has drawn, which is what keeps the black off the
    // screen rather than merely out of the picture.
    if let Some((area, bar)) = placement {
        show_scroll_outline(&app, area, virtual_region, bar)?;
    }
    Ok(())
}

/// Open the picker in scrolling mode.
#[tauri::command]
pub async fn open_scroll_overlay<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    show_scroll_overlay(&app)
}

/// Take another frame of the running scrolling capture and join it on.
#[tauri::command]
pub async fn add_scroll_frame<R: Runtime>(app: AppHandle<R>) -> Result<ScrollProgress, String> {
    off_thread(move || {
        let state = app.state::<AppState>();
        let mut guard = state.scroll.lock().map_err(|e| e.to_string())?;
        let running = guard
            .as_mut()
            .ok_or_else(|| "no scrolling capture is running".to_string())?;

        let frame = to_string_err(state.capture.capture_region(running.region))?;
        let advance = to_string_err(running.stitcher.push(frame.image))?;

        let (added, lost) = match advance {
            crate::stitch::Advance::Added(rows) => (rows, false),
            crate::stitch::Advance::Unchanged => (0, false),
            crate::stitch::Advance::Lost => (0, true),
        };

        Ok(ScrollProgress {
            added,
            lost,
            height: running.stitcher.height(),
            reason: running.stitcher.diagnosis(),
        })
    })
    .await
}

/// Finish the scrolling capture and file the tall image as a capture of its own.
#[tauri::command]
pub async fn finish_scroll_capture<R: Runtime>(app: AppHandle<R>) -> Result<CaptureMeta, String> {
    close_scroll_windows(&app);

    let handle = app.clone();
    let capture = off_thread(move || {
        let state = handle.state::<AppState>();
        let running = state
            .scroll
            .lock()
            .map_err(|e| e.to_string())?
            .take()
            .ok_or_else(|| "no scrolling capture is running".to_string())?;

        let image = to_string_err(running.stitcher.finish())?;
        Ok(crate::capture::Capture {
            image,
            scale_factor: running.scale_factor,
            origin: running.origin,
        })
    })
    .await?;

    finish_capture(&app, capture)
}

/// Throw away a scrolling capture without saving anything.
///
/// Gives the main window back the way a cancelled region capture does - it was
/// hidden when the picker opened, and nothing else would return it.
#[tauri::command]
pub fn cancel_scroll_capture<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    *app.state::<AppState>()
        .scroll
        .lock()
        .map_err(|e| e.to_string())? = None;

    close_scroll_windows(&app);
    restore_main_for_region(&app);
    Ok(())
}

/// Take down both windows a scrolling capture puts on screen.
fn close_scroll_windows<R: Runtime>(app: &AppHandle<R>) {
    for label in [OVERLAY_LABEL, SCROLL_OUTLINE_LABEL] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.close();
        }
    }
}

/// Save a fresh capture, surface the main window, and announce it.
fn finish_capture<R: Runtime>(
    app: &AppHandle<R>,
    capture: crate::capture::Capture,
) -> Result<CaptureMeta, String> {
    let dir = gallery_dir(app)?;
    let meta = to_string_err(storage::save_capture(
        &dir,
        &capture.image,
        capture.scale_factor,
        capture.origin,
    ))?;

    app.state::<AppState>()
        .hid_main_for_region
        .store(false, std::sync::atomic::Ordering::Relaxed);
    surface_main_window(app);

    let _ = app.emit_to(MAIN_LABEL, CAPTURE_CREATED, &meta);
    Ok(meta)
}

/// Raw PNG bytes for a capture.
///
/// Returns [`tauri::ipc::Response`] so the bytes arrive as an `ArrayBuffer` instead
/// of being inflated into a JSON array of numbers.
#[tauri::command]
pub async fn read_capture_image<R: Runtime>(
    app: AppHandle<R>,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    off_thread(move || {
        let dir = gallery_dir(&app)?;
        to_string_err(storage::read_png(&dir, &id)).map(tauri::ipc::Response::new)
    })
    .await
}

#[tauri::command]
pub async fn read_capture_thumbnail<R: Runtime>(
    app: AppHandle<R>,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    off_thread(move || {
        let dir = gallery_dir(&app)?;
        to_string_err(storage::read_thumb(&dir, &id)).map(tauri::ipc::Response::new)
    })
    .await
}

/// Persist a cut-out's flattened pixels next to its capture.
#[tauri::command]
pub fn save_capture_piece<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    piece_id: String,
    png: Vec<u8>,
) -> Result<(), String> {
    let dir = gallery_dir(&app)?;
    to_string_err(storage::write_piece(&dir, &id, &piece_id, &png))
}

/// Replace a capture's thumbnail with one the frontend rasterised from the live
/// stage.
///
/// The thumbnail `save_capture` writes comes from the raw frame, so it goes
/// stale the moment a capture is annotated. Rust has no idea what an arrow is,
/// so it cannot regenerate this itself - the frontend already knows how to
/// rasterise the stage for `exportBlob`, and sends the finished JPEG down here.
#[tauri::command]
pub fn save_capture_thumbnail<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    jpeg: Vec<u8>,
) -> Result<(), String> {
    let dir = gallery_dir(&app)?;
    to_string_err(storage::write_thumb(&dir, &id, &jpeg))
}

#[tauri::command]
pub async fn read_capture_piece<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    piece_id: String,
) -> Result<tauri::ipc::Response, String> {
    off_thread(move || {
        let dir = gallery_dir(&app)?;
        to_string_err(storage::read_piece(&dir, &id, &piece_id)).map(tauri::ipc::Response::new)
    })
    .await
}

/// Save annotations, and drop any piece file they no longer refer to.
///
/// `pieces` is the ids still in use. Rust deliberately knows nothing about the
/// annotation model, so it cannot work that out for itself - the caller states
/// it, and this is the one place where files and annotations are reconciled.
#[tauri::command]
pub fn save_annotations<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    annotations: serde_json::Value,
    pieces: Vec<String>,
) -> Result<(), String> {
    let dir = gallery_dir(&app)?;
    to_string_err(storage::save_annotations(&dir, &id, annotations))?;
    to_string_err(storage::prune_pieces(&dir, &id, &pieces))
}

/// The newest `limit` captures, or every one of them when it is absent.
#[tauri::command]
pub async fn list_gallery<R: Runtime>(
    app: AppHandle<R>,
    limit: Option<usize>,
) -> Result<GalleryPage, String> {
    off_thread(move || {
        let dir = gallery_dir(&app)?;
        to_string_err(storage::list_items(&dir, limit))
    })
    .await
}

/// How many captures a cleanup with this cutoff would remove.
///
/// The count belongs here rather than in the dialog because the dialog only has
/// the captures it was sent, and that is the newest few - see
/// `storage::count_before`.
#[tauri::command]
pub async fn count_captures_before<R: Runtime>(
    app: AppHandle<R>,
    cutoff: Option<u64>,
) -> Result<usize, String> {
    off_thread(move || {
        let dir = gallery_dir(&app)?;
        to_string_err(storage::count_before(&dir, cutoff))
    })
    .await
}

/// Delete every capture taken before `cutoff`; `None` clears the gallery.
#[tauri::command]
pub async fn delete_captures_before<R: Runtime>(
    app: AppHandle<R>,
    cutoff: Option<u64>,
) -> Result<usize, String> {
    off_thread(move || {
        let dir = gallery_dir(&app)?;
        to_string_err(storage::delete_before(&dir, cutoff))
    })
    .await
}

#[tauri::command]
pub async fn load_gallery_item<R: Runtime>(
    app: AppHandle<R>,
    id: String,
) -> Result<GalleryItem, String> {
    off_thread(move || {
        let dir = gallery_dir(&app)?;
        to_string_err(storage::load_item(&dir, &id))
    })
    .await
}

#[tauri::command]
pub async fn delete_gallery_item<R: Runtime>(app: AppHandle<R>, id: String) -> Result<(), String> {
    off_thread(move || {
        let dir = gallery_dir(&app)?;
        to_string_err(storage::delete_item(&dir, &id))
    })
    .await
}

/// Delete several captures at once.
///
/// One command rather than a call per id: a cleanup can span hundreds of
/// captures, and each round trip would otherwise re-resolve the gallery path and
/// re-cross the IPC boundary. The whole set is then removed in one storage call,
/// which is what keeps the directory scan and the trash operation to one each.
///
/// A malformed id is reported but does not abort the batch - it is the one
/// failure that can be told apart before touching the disk, and the rest of a
/// cleanup must not be stranded by it.
#[tauri::command]
pub async fn delete_gallery_items<R: Runtime>(
    app: AppHandle<R>,
    ids: Vec<String>,
) -> Result<usize, String> {
    off_thread(move || {
        let dir = gallery_dir(&app)?;
        let (valid, invalid): (Vec<String>, Vec<String>) =
            ids.into_iter().partition(|id| storage::is_valid_id(id));

        let targets: Vec<&str> = valid.iter().map(String::as_str).collect();
        to_string_err(storage::delete_items(&dir, &targets))?;

        if invalid.is_empty() {
            Ok(valid.len())
        } else {
            Err(format!(
                "deleted {} of {}, invalid ids: {}",
                valid.len(),
                valid.len() + invalid.len(),
                invalid.join(", ")
            ))
        }
    })
    .await
}

/// Where a capture's PNG lives on disk, so the UI can reveal it.
#[tauri::command]
pub fn capture_file_path<R: Runtime>(app: AppHandle<R>, id: String) -> Result<String, String> {
    let dir = gallery_dir(&app)?;
    to_string_err(storage::capture_path(&dir, &id))
        .map(|path| path.to_string_lossy().into_owned())
}

/// Make a small capture readable: a new, upscaled and sharpened copy in the
/// gallery.
///
/// A new capture rather than a change to this one, because the whole app is
/// non-destructive - the original stays exactly as taken, and the readable
/// version is its own history item you can annotate or export. Runs on a
/// blocking thread: resampling a region is milliseconds, but it is real work and
/// does not belong on the event loop.
#[tauri::command]
pub async fn enhance_capture<R: Runtime>(
    app: AppHandle<R>,
    id: String,
) -> Result<CaptureMeta, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = gallery_dir(&app)?;
        let source = to_string_err(storage::load_item(&dir, &id))?;
        let png = to_string_err(storage::read_png(&dir, &id))?;

        let image = to_string_err(
            image::load_from_memory(&png)
                .map(|img| img.to_rgba8())
                .map_err(Into::into),
        )?;

        if !crate::enhance::would_help(image.width(), image.height()) {
            return Err("This capture is already large enough to read.".to_string());
        }

        let scale = crate::enhance::scale_for(image.width(), image.height());
        let enhanced = to_string_err(crate::enhance::enhance(&image))?;

        // The pixels are `scale`x bigger, so annotations drawn on the result
        // should be too - keep them proportional by scaling the stored factor.
        let meta = to_string_err(storage::save_capture(
            &dir,
            &enhanced,
            source.meta.scale_factor * scale,
            (source.meta.origin_x, source.meta.origin_y),
        ))?;

        surface_main_window(&app);
        let _ = app.emit_to(MAIN_LABEL, CAPTURE_CREATED, &meta);
        Ok(meta)
    })
    .await
    .map_err(|error| format!("could not enhance the capture: {error}"))?
}

/// Whether this build can read text from an image at all.
///
/// Lets the toolbar disable the tool up front rather than letting someone drag a
/// region and only then be told it does nothing.
#[tauri::command]
pub fn text_recognition_available(state: State<'_, AppState>) -> bool {
    state.recognizer.available()
}

/// Read text from a PNG.
///
/// Async, and the work runs on a blocking thread: recognition takes ~80-100ms on
/// a region and would otherwise stall the event loop that is drawing the very
/// selection the user just made.
///
/// Low-confidence lines are dropped here rather than in the UI, so every caller
/// gets the same answer - see `ocr::MIN_CONFIDENCE` for where the threshold
/// comes from.
#[tauri::command]
pub async fn recognize_text<R: Runtime>(
    app: AppHandle<R>,
    png: Vec<u8>,
) -> Result<Vec<RecognizedLine>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let mut lines = to_string_err(state.recognizer.recognize(&png))?;
        lines.retain(|line| line.confidence >= ocr::MIN_CONFIDENCE);
        Ok(lines)
    })
    .await
    .map_err(|error| format!("text recognition did not finish: {error}"))?
}

/// Whether this build may capture the screen. Never prompts.
#[tauri::command]
pub fn screen_permission_granted() -> bool {
    permission::granted()
}

/* ---------- about ---------- */

/// Facts about this build, for the About window.
///
/// Read from the compiled binary rather than duplicated in the UI: the version
/// comes from `tauri.conf.json` at build time, so it can never drift out of sync
/// with what was actually shipped.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub tauri_version: String,
    pub os: String,
    pub arch: String,
    /// Where captures and settings live, so the user can go and find them.
    pub storage_dir: String,
}

#[tauri::command]
pub fn app_info<R: Runtime>(app: AppHandle<R>) -> Result<AppInfo, String> {
    let config = app.config();

    Ok(AppInfo {
        name: config.product_name.clone().unwrap_or_else(|| "Crab".into()),
        version: config
            .version
            .clone()
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").into()),
        tauri_version: tauri::VERSION.to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        storage_dir: storage_root(&app)?.to_string_lossy().into_owned(),
    })
}

/// The full text of every third-party licence this app is distributed under.
///
/// Compiled into the binary rather than shipped beside it. It used to be a Tauri
/// resource, which works for the installers but not for the portable build: that
/// is one executable someone copies onto a machine by itself, and a licence text
/// in a file next to it is one the binary can arrive without. MIT and Apache-2.0
/// both only grant their permissions on the condition that their text reaches
/// whoever receives the binary, so it has to be *in* the binary.
///
/// It is still kept out of the frontend - half a megabyte of licence text that
/// only one button in About ever looks at has no business in the JavaScript
/// every window parses at startup. In the executable it costs image size and
/// nothing else; nothing reads it until the button is pressed.
///
/// `include_str!` also makes the file a build dependency, so editing it rebuilds
/// the binary. Regenerate it with `npm run notices` when dependencies change.
const NOTICES: &str = include_str!("../../THIRD-PARTY-NOTICES.md");

#[tauri::command]
pub fn third_party_notices<R: Runtime>(_app: AppHandle<R>) -> Result<String, String> {
    Ok(NOTICES.to_string())
}

/* ---------- settings ---------- */

pub fn settings_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(storage_root(app)?.join("settings.json"))
}

fn view<R: Runtime>(app: &AppHandle<R>, settings: &Settings) -> SettingsView {
    SettingsView {
        hotkey_registered: settings
            .capture_region_hotkey
            .as_deref()
            .map(|accelerator| hotkey::is_registered(app, accelerator))
            .unwrap_or(false),
        capture_region_hotkey: settings.capture_region_hotkey.clone(),
        default_hotkey: settings::DEFAULT_HOTKEY.to_string(),
        auto_copy_to_clipboard: settings.auto_copy_to_clipboard,
        keep_days: settings.keep_days,
    }
}

/// Delete captures older than the retention window, once, at startup.
///
/// Startup rather than on a timer: a sweep that fired while the app was open
/// could delete the capture being edited out from under the editor, and nothing
/// in the gallery is urgent enough to be worth that. Once per launch is also
/// when the user is most likely to connect the notice to what they did.
///
/// Failure is deliberately quiet in the log and invisible in the UI. Not sweeping
/// costs disk space; interrupting a launch with a message about housekeeping the
/// user never asked for is worse.
pub fn sweep_expired<R: Runtime>(app: &AppHandle<R>) {
    let Ok(dir) = gallery_dir(app) else {
        return;
    };

    let cutoff = {
        let state = app.state::<AppState>();
        let Ok(settings) = state.settings.lock() else {
            return;
        };
        settings.sweep_cutoff(storage::now_millis())
    };

    let Some(cutoff) = cutoff else {
        return;
    };

    match storage::delete_before(&dir, Some(cutoff)) {
        Ok(0) => {}
        Ok(removed) => {
            let _ = app.emit_to(MAIN_LABEL, CAPTURES_SWEPT, removed);
        }
        Err(error) => eprintln!("could not sweep old captures: {error}"),
    }
}

/// Change preferences that cannot fail, leaving unnamed ones alone.
#[tauri::command]
pub fn update_preferences<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    patch: settings::PreferencesPatch,
) -> Result<SettingsView, String> {
    let mut settings = state.settings.lock().map_err(|e| e.to_string())?;
    settings.apply(patch);
    to_string_err(settings::save(&settings_path(&app)?, &settings))?;
    Ok(view(&app, &settings))
}

#[tauri::command]
pub fn get_settings<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
) -> Result<SettingsView, String> {
    let settings = state.settings.lock().map_err(|e| e.to_string())?;
    Ok(view(&app, &settings))
}

/// Change (or clear, with `None`) the region-capture hotkey.
///
/// On failure the previous hotkey is re-registered, so a rejected combination
/// never leaves the user with no working shortcut at all.
#[tauri::command]
pub fn set_capture_hotkey<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    hotkey_accelerator: Option<String>,
) -> Result<SettingsView, String> {
    let mut settings = state.settings.lock().map_err(|e| e.to_string())?;
    let previous = settings.capture_region_hotkey.clone();

    if let Err(error) = hotkey::apply(&app, hotkey_accelerator.as_deref()) {
        let _ = hotkey::apply(&app, previous.as_deref());
        return Err(error);
    }

    settings.capture_region_hotkey = hotkey_accelerator;

    // A hotkey that works until restart would be a nasty surprise; report the
    // write failure rather than swallowing it.
    let path = settings_path(&app)?;
    to_string_err(settings::save(&path, &settings))?;

    Ok(view(&app, &settings))
}
