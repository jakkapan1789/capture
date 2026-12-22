//! Persisted user settings.
//!
//! Stored as `<app-data>/settings.json`, separate from the gallery so clearing
//! history never touches preferences.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::Result;
use serde::{Deserialize, Serialize};

/// Default region-capture hotkey.
///
/// Deliberately not Cmd+Shift+3/4/5 - those are taken by macOS's own screenshot
/// tools and registration would just fail.
pub const DEFAULT_HOTKEY: &str = "CommandOrControl+Shift+2";

/// How long captures are kept, in days, unless the user says otherwise.
///
/// A capture is ~1.35MB, effectively all of it the original PNG - measured on a
/// real gallery, where the PNGs were 98.6% of the bytes. At a working rate of
/// twenty a day that is about 10GB a year, which is a lot to leave on a laptop
/// nobody asked. Ninety days is long enough that a screenshot anyone still cares
/// about has been dealt with, and short enough to keep the library to roughly a
/// gigabyte and a half.
pub const DEFAULT_KEEP_DAYS: u32 = 90;

/// How many favourite colours are kept.
///
/// Not limited by the toolbar: it shows the first few and the rest open in a
/// grid (`FavoriteColors.tsx`, which repeats this number). The cap is only there
/// so a list kept growing for years stays something a person can scan.
pub const MAX_FAVORITE_COLORS: usize = 32;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Accelerator for region capture, or `None` when the hotkey is switched off.
    pub capture_region_hotkey: Option<String>,
    /// Copy every new capture to the clipboard as soon as it is taken.
    ///
    /// Off by default: the clipboard is shared with everything else the user is
    /// doing, and silently replacing what is in it is not a thing to opt someone
    /// into.
    pub auto_copy_to_clipboard: bool,
    /// Retire captures older than this many days, or `None` to keep them all.
    ///
    /// On by default, which is the one preference here that removes the user's
    /// own data - so two things make it safe rather than merely convenient.
    /// Retired captures are moved into the Deleted folder like every other
    /// delete in this app (see `storage::delete_items`), so a sweep is
    /// recoverable and never unlinks anything; and the sweep says
    /// what it did rather than happening silently, because a library that
    /// quietly shrank would be indistinguishable from one that lost captures.
    pub keep_days: Option<u32>,
    /// Where captures are kept, when the user has picked somewhere other than
    /// the default library folder. `None` means the default.
    ///
    /// Changing it does not move anything: captures already taken stay where
    /// they are, and choosing the old folder again brings them back. That is
    /// also why this file cannot live in the folder it names - see
    /// `commands::settings_path`.
    pub capture_folder: Option<PathBuf>,
    /// Colours the user keeps to hand, as `#rrggbb`, in display order - newest
    /// and most recently picked from the full list first. The first few are
    /// swatches in the editor's toolbar.
    pub favorite_colors: Vec<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            capture_region_hotkey: Some(DEFAULT_HOTKEY.to_string()),
            auto_copy_to_clipboard: false,
            keep_days: Some(DEFAULT_KEEP_DAYS),
            capture_folder: None,
            favorite_colors: Vec::new(),
        }
    }
}

/// A partial update. Every field is optional, so the frontend can change one
/// preference without having to send - and risk clobbering - the others.
///
/// The hotkey is deliberately not here: setting it can fail, and it has to be
/// rolled back when it does, which is a different shape of operation.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PreferencesPatch {
    pub auto_copy_to_clipboard: Option<bool>,
    /// Two nested options, because the value being patched is itself optional
    /// and the two "nothings" mean opposite things: an absent field is "leave
    /// retention alone", while an explicit `null` is "keep captures forever".
    ///
    /// Plain `Option<Option<u32>>` cannot express that - serde reads `null`
    /// straight into the *outer* option, so "keep forever" would arrive looking
    /// exactly like "no change" and silently do nothing. `present` only runs
    /// when the field is actually there, which is what separates them.
    #[serde(default, deserialize_with = "present")]
    pub keep_days: Option<Option<u32>>,
    /// The whole list, replacing the stored one. Cleaned by
    /// [`clean_favorite_colors`] on the way in.
    pub favorite_colors: Option<Vec<String>>,
}

/// Favourite colours as they are kept: `#rrggbb` in lower case, each once, and
/// no more than [`MAX_FAVORITE_COLORS`].
///
/// The list arrives from the frontend and is drawn straight into a `style`
/// attribute, so anything that is not a plain hex colour is dropped here rather
/// than trusted. Lower case so `#FF0000` and `#ff0000` are one favourite, not
/// two swatches that look the same.
pub fn clean_favorite_colors(colors: Vec<String>) -> Vec<String> {
    let mut kept: Vec<String> = Vec::new();
    for color in colors {
        let color = color.trim().to_ascii_lowercase();
        let is_hex = color.len() == 7
            && color.starts_with('#')
            && color[1..].chars().all(|c| c.is_ascii_hexdigit());
        if is_hex && !kept.contains(&color) {
            kept.push(color);
        }
    }
    kept.truncate(MAX_FAVORITE_COLORS);
    kept
}

fn present<'de, D>(deserializer: D) -> Result<Option<Option<u32>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<u32>::deserialize(deserializer)?))
}

impl Settings {
    pub fn apply(&mut self, patch: PreferencesPatch) {
        if let Some(value) = patch.auto_copy_to_clipboard {
            self.auto_copy_to_clipboard = value;
        }
        if let Some(value) = patch.keep_days {
            self.keep_days = value;
        }
        if let Some(value) = patch.favorite_colors {
            self.favorite_colors = clean_favorite_colors(value);
        }
    }

    /// The moment before which captures should be swept, in epoch milliseconds.
    ///
    /// `None` when retention is off, or when the window is so wide it predates
    /// the epoch - which would otherwise underflow into a cutoff far in the
    /// future and take the whole gallery with it.
    pub fn sweep_cutoff(&self, now_millis: u64) -> Option<u64> {
        const DAY_MILLIS: u64 = 24 * 60 * 60 * 1000;
        let days = self.keep_days?;
        now_millis.checked_sub(u64::from(days) * DAY_MILLIS)
    }
}

/// Read settings, falling back to defaults.
///
/// A missing or corrupt settings file must never stop the app from starting -
/// the worst case is that preferences reset, which the user can see and fix.
pub fn load(path: &Path) -> Settings {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn save(path: &Path, settings: &Settings) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, serde_json::to_vec_pretty(settings)?)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn favourite_colours_are_cleaned_on_the_way_in() {
        let cleaned = clean_favorite_colors(
            ["#FF0000", "#ff0000", "red", "#12345", "#gggggg", " #00ff00 ", "url(x)"]
                .map(String::from)
                .to_vec(),
        );
        assert_eq!(cleaned, ["#ff0000", "#00ff00"]);

        // Order is kept, and the list is cut at the cap rather than refused.
        let many: Vec<String> = (0..MAX_FAVORITE_COLORS + 5).map(|n| format!("#0000{n:02x}")).collect();
        let cleaned = clean_favorite_colors(many.clone());
        assert_eq!(cleaned, many[..MAX_FAVORITE_COLORS]);
    }

    #[test]
    fn a_settings_file_from_before_favourites_still_loads() {
        let settings: Settings = serde_json::from_str(r#"{"autoCopyToClipboard":true}"#).unwrap();
        assert!(settings.auto_copy_to_clipboard);
        assert!(settings.favorite_colors.is_empty());
    }

    #[test]
    fn falls_back_to_defaults_when_the_file_is_unreadable() {
        let missing = Path::new("/nonexistent/settings.json");
        assert_eq!(
            load(missing).capture_region_hotkey.as_deref(),
            Some(DEFAULT_HOTKEY)
        );
    }

    #[test]
    fn round_trips_and_tolerates_a_disabled_hotkey() {
        let dir = std::env::temp_dir().join(format!("capture-settings-{}", std::process::id()));
        let path = dir.join("settings.json");

        save(&path, &Settings { capture_region_hotkey: None, ..Settings::default() }).unwrap();
        assert_eq!(load(&path).capture_region_hotkey, None);

        save(
            &path,
            &Settings {
                capture_region_hotkey: Some("Alt+Shift+KeyC".into()),
                ..Settings::default()
            },
        )
        .unwrap();
        assert_eq!(
            load(&path).capture_region_hotkey.as_deref(),
            Some("Alt+Shift+KeyC")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remembers_a_chosen_captures_folder() {
        let dir = std::env::temp_dir().join(format!("capture-folder-{}", std::process::id()));
        let path = dir.join("settings.json");
        let chosen = PathBuf::from("/Volumes/Shared/Screenshots");

        save(&path, &Settings { capture_folder: Some(chosen.clone()), ..Settings::default() }).unwrap();
        assert_eq!(load(&path).capture_folder, Some(chosen));

        save(&path, &Settings { capture_folder: None, ..Settings::default() }).unwrap();
        assert_eq!(load(&path).capture_folder, None, "going back to the default is remembered too");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn garbage_json_does_not_panic() {
        let dir = std::env::temp_dir().join(format!("capture-bad-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        fs::write(&path, b"{ not json at all").unwrap();

        assert_eq!(
            load(&path).capture_region_hotkey.as_deref(),
            Some(DEFAULT_HOTKEY)
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_patch_only_changes_the_field_it_names() {
        let mut settings = Settings {
            capture_region_hotkey: Some("Alt+KeyQ".into()),
            auto_copy_to_clipboard: false,
            keep_days: Some(90),
            capture_folder: Some(PathBuf::from("/somewhere/else")),
            favorite_colors: vec!["#ff0000".into()],
        };

        settings.apply(PreferencesPatch {
            auto_copy_to_clipboard: Some(true),
            ..PreferencesPatch::default()
        });
        assert!(settings.auto_copy_to_clipboard);
        assert_eq!(
            settings.capture_region_hotkey.as_deref(),
            Some("Alt+KeyQ"),
            "the hotkey must survive an unrelated preference change"
        );
        assert_eq!(
            settings.keep_days,
            Some(90),
            "retention must survive an unrelated preference change too"
        );

        assert_eq!(
            settings.capture_folder.as_deref(),
            Some(Path::new("/somewhere/else")),
            "the captures folder must survive an unrelated preference change"
        );
        assert_eq!(
            settings.favorite_colors,
            ["#ff0000"],
            "favourite colours must survive an unrelated preference change"
        );

        settings.apply(PreferencesPatch::default());
        assert!(settings.auto_copy_to_clipboard, "an empty patch changes nothing");
        assert_eq!(settings.keep_days, Some(90));
    }

    /// Settings files written before a preference existed must still load, with
    /// the new field taking its default rather than failing the whole parse.
    #[test]
    fn loads_a_settings_file_that_predates_a_preference() {
        let dir = std::env::temp_dir().join(format!("capture-old-settings-{}", std::process::id()));
        let path = dir.join("settings.json");
        fs::create_dir_all(&dir).unwrap();
        fs::write(&path, br#"{"captureRegionHotkey":"Alt+KeyQ"}"#).unwrap();

        let settings = load(&path);
        assert_eq!(settings.capture_region_hotkey.as_deref(), Some("Alt+KeyQ"));
        assert!(!settings.auto_copy_to_clipboard);
        assert_eq!(
            settings.keep_days,
            Some(DEFAULT_KEEP_DAYS),
            "a file written before retention existed opts into the default"
        );
        assert_eq!(settings.capture_folder, None, "and keeps the default captures folder");

        let _ = fs::remove_dir_all(&dir);
    }

    /// The distinction the double option exists for. Getting this wrong makes
    /// "keep forever" silently do nothing, which is the worst of both: the user
    /// believes they turned the sweep off and it carries on deleting.
    #[test]
    fn an_absent_retention_field_differs_from_an_explicit_null() {
        let mut settings = Settings::default();

        let absent: PreferencesPatch = serde_json::from_str(r#"{"autoCopyToClipboard":true}"#).unwrap();
        settings.apply(absent);
        assert_eq!(
            settings.keep_days,
            Some(DEFAULT_KEEP_DAYS),
            "a patch that does not mention retention must leave it alone"
        );

        let forever: PreferencesPatch = serde_json::from_str(r#"{"keepDays":null}"#).unwrap();
        settings.apply(forever);
        assert_eq!(settings.keep_days, None, "an explicit null turns the sweep off");

        let thirty: PreferencesPatch = serde_json::from_str(r#"{"keepDays":30}"#).unwrap();
        settings.apply(thirty);
        assert_eq!(settings.keep_days, Some(30));
    }

    #[test]
    fn the_sweep_cutoff_is_a_window_back_from_now() {
        const DAY: u64 = 24 * 60 * 60 * 1000;
        let now = 1_700_000_000_000;

        let keeping = Settings { keep_days: Some(90), ..Settings::default() };
        assert_eq!(keeping.sweep_cutoff(now), Some(now - 90 * DAY));

        let forever = Settings { keep_days: None, ..Settings::default() };
        assert_eq!(forever.sweep_cutoff(now), None, "retention off sweeps nothing");

        // A window wider than the clock must not wrap around into a cutoff in
        // the future, which would select the entire gallery.
        let absurd = Settings { keep_days: Some(u32::MAX), ..Settings::default() };
        assert_eq!(absurd.sweep_cutoff(now), None, "an underflow must not delete everything");
    }
}
