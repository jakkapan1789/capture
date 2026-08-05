import { useEffect, useState } from "react";

import { BackIcon, CrabMark } from "../lib/icons";
import { appInfo, thirdPartyNotices, type AppInfo } from "../lib/ipc";

const AUTHOR = "Jakkapan Pakeerat";
const TAGLINE = "Screen capture with annotations you can always re-edit.";

/**
 * The handful of dependencies worth naming on screen.
 *
 * Not the attribution itself - that is THIRD-PARTY-NOTICES.md, generated from
 * the real dependency graph and bundled with the app, which is what MIT and
 * Apache-2.0 actually require. This list is the readable summary in front of it:
 * three hundred crates in a dialog is not something anyone reads, and a summary
 * that pretended to be the whole list would be worse than none.
 *
 * `xcap` and `tao` are Apache-2.0 with no permissive alternative, which is why
 * they are called out by name rather than folded into "Tauri" - `tao` is the
 * windowing crate every Tauri app links, and its licence is not the dual one the
 * rest of Tauri offers.
 */
const NOTICES: { name: string; version: string; licence: string }[] = [
  { name: "Tauri", version: "2", licence: "Apache-2.0 OR MIT" },
  { name: "tao", version: "0.35", licence: "Apache-2.0" },
  { name: "xcap", version: "0.9.7", licence: "Apache-2.0" },
  { name: "image", version: "0.25", licence: "MIT OR Apache-2.0" },
  { name: "global-hotkey", version: "0.8", licence: "Apache-2.0 OR MIT" },
  { name: "React", version: "19", licence: "MIT" },
  { name: "Konva / react-konva", version: "10", licence: "MIT" },
  { name: "zxing-cpp (via zxing-wasm)", version: "3.1.2", licence: "Apache-2.0" },
  { name: "zint (via zxing-wasm)", version: "3.1.2", licence: "BSD-3-Clause" },
];

const OS_NAMES: Record<string, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
};

interface Props {
  onClose: () => void;
  /**
   * Return to whatever opened this, when there is something to return to.
   *
   * Present when About was reached from Settings, absent when it came from the
   * application menu - there is no settings dialog behind it then, and a Back
   * button that dumped you somewhere you had not been would be a lie.
   */
  onBack?: () => void;
}

export default function AboutDialog({ onClose, onBack }: Props) {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [notices, setNotices] = useState(false);
  /**
   * The bundled licence texts: `null` until asked for, a string once loaded, an
   * error message if the resource is missing.
   *
   * Loaded on demand rather than with the rest of About - it is half a megabyte
   * of text that almost nobody opens, and paying for it on every About would be
   * paying for it on every launch of the settings dialog behind it.
   */
  const [fullText, setFullText] = useState<string | null>(null);
  const [loadingText, setLoadingText] = useState(false);

  useEffect(() => {
    void appInfo().then(setInfo).catch(() => setInfo(null));
  }, []);

  const showFullText = () => {
    if (fullText !== null || loadingText) return;
    setLoadingText(true);
    void thirdPartyNotices()
      .then(setFullText)
      .catch((error: unknown) => setFullText(`Could not load the licence texts: ${String(error)}`))
      .finally(() => setLoadingText(false));
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Escape follows the same path as the footer button, so it never skips
      // a step the user would expect to land on.
      if (event.key === "Escape") (onBack ?? onClose)();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, onBack]);

  const platform = info
    ? `${OS_NAMES[info.os] ?? info.os} ${info.arch} · Tauri ${info.tauriVersion}`
    : "";

  return (
    <div className="modal-backdrop">
      <div
        className="modal about"
        role="dialog"
        aria-modal="true"
        aria-label={`About ${info?.name ?? "Crab"}`}
      >
        <button type="button" className="modal-close about-close" onClick={onClose} title="Close">
          &times;
        </button>

        <header className="about-header">
          <div className="about-mark" aria-hidden="true">
            <CrabMark size={38} />
          </div>
          <div className="about-identity">
            <h2>{info?.name ?? "Crab"}</h2>
            <p className="about-version">Version {info?.version ?? "..."}</p>
            <p className="about-tagline">{TAGLINE}</p>
          </div>
        </header>

        <dl className="about-facts">
          <div>
            <dt>Made by</dt>
            <dd>{AUTHOR}</dd>
          </div>
          <div>
            <dt>Licence</dt>
            <dd>MIT — free to use, modify and share</dd>
          </div>
          <div>
            <dt>Platform</dt>
            <dd>{platform || "..."}</dd>
          </div>
        </dl>

        <div className="about-notices">
          <button
            type="button"
            className="link-btn disclosure"
            onClick={() => setNotices((shown) => !shown)}
            aria-expanded={notices}
          >
            <span className={notices ? "disclosure-caret open" : "disclosure-caret"}>›</span>
            Third-party licences
          </button>

          {notices && (
            <>
              <ul>
                {NOTICES.map((notice) => (
                  <li key={notice.name}>
                    <span>
                      {notice.name} <em>{notice.version}</em>
                    </span>
                    <span className="about-licence">{notice.licence}</span>
                  </li>
                ))}
              </ul>

              {/* The list above is a summary. This is the attribution itself:
                  every package, with the licence text each one is offered under,
                  which is what MIT and Apache-2.0 require to be handed on. */}
              {fullText === null ? (
                <button type="button" className="link-btn" onClick={showFullText} disabled={loadingText}>
                  {loadingText ? "Loading…" : "Show the full licence text for every package"}
                </button>
              ) : (
                <pre className="about-notice-text">{fullText}</pre>
              )}
            </>
          )}
        </div>

        {/* One right-aligned action. The author is credited in "Made by" above,
            so the copyright line that used to sit here was saying it twice. */}
        <footer className="modal-footer">
          {onBack ? (
            <button type="button" className="btn" onClick={onBack}>
              <BackIcon size={15} />
              Back
            </button>
          ) : (
            <button type="button" className="btn" onClick={onClose}>
              Close
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
