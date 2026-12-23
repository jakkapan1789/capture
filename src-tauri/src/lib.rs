mod capture;
mod enhance;
mod commands;
mod hotkey;
mod ocr;
mod settings;
mod stitch;
mod storage;
#[cfg(target_os = "windows")]
mod window_chrome;

use std::sync::Mutex;

use tauri::{Emitter, Manager};

/// Menu item id and the event it raises, kept together so they cannot drift.
#[cfg(target_os = "macos")]
const MENU_ABOUT: &str = "about";
const MENU_ABOUT_EVENT: &str = "menu://about";

use commands::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // See `install_menu`: the stock menu claims the very shortcuts this app
        // needs to receive itself.
        .enable_macos_default_menu(false)
        .manage(AppState {
            capture: capture::create_capture(),
            recognizer: ocr::create_recognizer(),
            settings: Mutex::new(settings::Settings::default()),
            scroll: Mutex::new(None),
            pending_frame: Mutex::new(None),
            pending_frame_png: Mutex::new(None),
            hid_main_for_region: std::sync::atomic::AtomicBool::new(false),
        })
        .setup(|app| {
            let handle = app.handle().clone();
            install_menu(app)?;

            let stored = settings::load(&commands::settings_path(&handle)?);

            // A hotkey another app already owns must not stop startup. The setting
            // is kept either way so the UI can show it as unregistered and let the
            // user pick a different one.
            if let Err(error) = hotkey::apply(&handle, stored.capture_region_hotkey.as_deref()) {
                eprintln!("could not register the saved hotkey: {error}");
            }

            *app.state::<AppState>()
                .settings
                .lock()
                .expect("settings mutex poisoned during setup") = stored;

            // Retention housekeeping, off the main thread: it scans the gallery
            // directory and may move a batch of files into the Deleted folder, and
            // neither belongs on the thread that is trying to draw the window.
            // It runs after the settings are in place, because it reads them.
            let sweep = handle.clone();
            tauri::async_runtime::spawn(async move {
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    commands::sweep_expired(&sweep);
                })
                .await;
            });

            if let Some(window) = app.get_webview_window("main") {
                // Title carries the version, built from the config rather than
                // written into it: a literal in `tauri.conf.json` would be a
                // second place to remember on every release, and the one that
                // shows on screen is the one nobody would notice had gone stale.
                let config = app.config();
                if let Some(name) = config.product_name.clone() {
                    let title = match config.version.clone() {
                        Some(version) => format!("{name} {version}"),
                        None => name,
                    };
                    let _ = window.set_title(&title);
                }

                #[cfg(target_os = "windows")]
                window_chrome::style_title_bar(&window);
            }

            // The main window is created hidden and revealed by the frontend
            // once it has painted, which is what keeps an unpainted black frame
            // off the screen at startup. If the frontend never gets that far -
            // a bundle that fails to parse, a throw before the first effect
            // runs - nothing would ever show it, and the app would look like it
            // had not launched at all. Show it anyway after a moment: a flash of
            // empty window is a bad startup, no window is a broken one.
            let reveal = handle.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
                if let Some(window) = reveal.get_webview_window("main") {
                    if !window.is_visible().unwrap_or(true) {
                        let _ = window.show();
                        // Showing is not activating on Windows, and an inactive
                        // window's webview never sees a keystroke - see
                        // `commands::focus_webview` for why plain `set_focus`
                        // is not enough by itself.
                        commands::focus_webview(&window);
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_monitors,
            commands::open_region_overlay,
            commands::close_region_overlay,
            commands::read_pending_frame,
            commands::capture_region,
            commands::capture_monitor,
            commands::open_scroll_overlay,
            commands::begin_scroll_capture,
            commands::add_scroll_frame,
            commands::finish_scroll_capture,
            commands::cancel_scroll_capture,
            commands::read_capture_image,
            commands::enhance_capture,
            commands::read_capture_thumbnail,
            commands::save_annotations,
            commands::save_capture_piece,
            commands::save_capture_thumbnail,
            commands::read_capture_piece,
            commands::list_gallery,
            commands::load_gallery_item,
            commands::delete_gallery_item,
            commands::delete_gallery_items,
            commands::count_captures_before,
            commands::delete_captures_before,
            commands::capture_file_path,
            commands::deleted_folder_path,
            commands::screen_permission_granted,
            commands::text_recognition_available,
            commands::recognize_text,
            commands::app_info,
            commands::third_party_notices,
            commands::get_settings,
            commands::set_capture_hotkey,
            commands::set_capture_folder,
            commands::update_preferences,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// Replace macOS's stock application menu with a minimal one.
///
/// Tauri installs a default menu whose Edit submenu owns Undo, Redo, Cut, Copy,
/// Paste and Select All. On macOS the menu bar consumes those key combinations
/// *before* the webview ever sees them, which quietly breaks two things:
///
/// * the editor's own Cmd+Z / Cmd+C / Cmd+V / Cmd+A handlers, and
/// * the hotkey recorder, which appears to "only accept two keys" because the
///   third key press is swallowed on its way in.
///
/// Dropping the Edit submenu hands those back to the app. App and Window keep
/// their standard items, so Cmd+Q, Cmd+W, Cmd+M and Cmd+H still behave the way
/// every Mac user expects - and those are combinations nobody wants to rebind.
fn install_menu(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(target_os = "macos")]
    {
        use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};

        let handle = app.handle();

        // Taken from the config rather than written out, so renaming the product
        // renames the menu with it. The menu bar is the one place a stale name
        // would sit in front of the user permanently.
        let name = handle
            .config()
            .product_name
            .clone()
            .unwrap_or_else(|| "Crab".to_string());

        let app_menu = Submenu::with_items(
            handle,
            &name,
            true,
            &[
                // A custom item rather than the predefined one: the predefined
                // About opens a native panel, which would mean two different
                // About screens saying different things.
                &MenuItem::with_id(handle, MENU_ABOUT, format!("About {name}"), true, None::<&str>)?,
                &PredefinedMenuItem::separator(handle)?,
                &PredefinedMenuItem::hide(handle, None)?,
                &PredefinedMenuItem::hide_others(handle, None)?,
                &PredefinedMenuItem::show_all(handle, None)?,
                &PredefinedMenuItem::separator(handle)?,
                &PredefinedMenuItem::quit(handle, None)?,
            ],
        )?;

        let window_menu = Submenu::with_items(
            handle,
            "Window",
            true,
            &[
                &PredefinedMenuItem::minimize(handle, None)?,
                &PredefinedMenuItem::close_window(handle, None)?,
            ],
        )?;

        app.set_menu(Menu::with_items(handle, &[&app_menu, &window_menu])?)?;
        app.on_menu_event(|app, event| {
            if event.id() == MENU_ABOUT {
                let _ = app.emit_to(commands::MAIN_LABEL, MENU_ABOUT_EVENT, ());
            }
        });
    }

    // Other platforms get no menu bar at all; the app is a single toolbar.
    #[cfg(not(target_os = "macos"))]
    let _ = app;

    Ok(())
}
