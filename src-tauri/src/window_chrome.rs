//! Windows title bar colours.
//!
//! Windows draws the caption itself, and with `"theme": "Dark"` it picks a dark
//! grey close enough to the app's own background that the two run together -
//! the window looks like it has no title bar at all, and there is no visible
//! edge between the app and whatever is behind it. Tauri has no API for this;
//! the only way to set it is DWM's window attributes, which is Win32 rather
//! than WinRT.
//!
//! These attributes arrived in Windows 11 (build 22000). On Windows 10 the call
//! fails and the caption keeps the theme default, which is exactly the current
//! behaviour - so the failure is ignored rather than reported.

/// The caption's own background: darker than the app body, so the title bar
/// reads as a frame around the window rather than as more window.
const CAPTION: u32 = 0x0B0C10;
/// Title text, matching the app's `--text`.
const CAPTION_TEXT: u32 = 0xE8EAED;
/// The window's outer border, matching the app's `--line`.
const CAPTION_BORDER: u32 = 0x33373F;

/// `COLORREF` is `0x00BBGGRR` - blue in the high byte, red in the low one.
///
/// Passing an `#RRGGBB` literal straight through swaps red and blue, which is
/// the classic way to get a title bar in a colour nobody chose.
#[cfg(target_os = "windows")]
const fn colorref(rgb: u32) -> windows::Win32::Foundation::COLORREF {
    windows::Win32::Foundation::COLORREF(
        ((rgb & 0x0000FF) << 16) | (rgb & 0x00FF00) | ((rgb & 0xFF0000) >> 16),
    )
}

/// Paint the title bar so it is distinguishable from the app's own surface.
#[cfg(target_os = "windows")]
pub fn style_title_bar<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    use windows::Win32::Foundation::{COLORREF, HWND};
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR,
    };

    let Ok(handle) = window.hwnd() else {
        return;
    };
    // Rebuilt from the raw pointer rather than passed straight through: Tauri
    // may be compiled against a different release of the `windows` crate, in
    // which case its `HWND` is a distinct type from ours despite being the same
    // handle underneath.
    let hwnd = HWND(handle.0 as _);

    let apply = |attribute, colour: COLORREF| {
        // Safety: `hwnd` is a live window handle owned by Tauri for as long as
        // this window exists, and the attribute is a `COLORREF` passed with its
        // own size - which is what every one of these three attributes expects.
        unsafe {
            // Ignored on purpose: Windows 10 does not know these attributes and
            // returns an error, and the default caption is a fine outcome.
            let _ = DwmSetWindowAttribute(
                hwnd,
                attribute,
                std::ptr::addr_of!(colour).cast(),
                std::mem::size_of::<COLORREF>() as u32,
            );
        }
    };

    apply(DWMWA_CAPTION_COLOR, colorref(CAPTION));
    apply(DWMWA_TEXT_COLOR, colorref(CAPTION_TEXT));
    apply(DWMWA_BORDER_COLOR, colorref(CAPTION_BORDER));
}
