import { useRef, useState } from "react";

import ContextMenu from "./components/ContextMenu";
import { CropIcon, GearIcon, MonitorIcon, ScrollCaptureIcon } from "./lib/icons";

/**
 * Capture and settings, at the right of the toolbar.
 *
 * The two capture actions share one button with a dropdown rather than a button
 * each. It is the same two commands, and folding them into one keeps the toolbar
 * narrow enough that the whole window can be - the pair cost the width that a
 * step badge selected over a crop needs, and something had to give.
 */
interface Props {
  onCaptureRegion: () => void;
  onCaptureScreen: () => void;
  onCaptureScrolling: () => void;
  onOpenSettings: () => void;
}

export default function CaptureActions({
  onCaptureRegion,
  onCaptureScreen,
  onCaptureScrolling,
  onOpenSettings,
}: Props) {
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const openMenu = () => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (rect) setMenuAt({ x: rect.left, y: rect.bottom + 4 });
  };

  const run = (action: () => void) => {
    action();
    setMenuAt(null);
  };

  return (
    <div className="btn-group trailing">
      <button
        ref={buttonRef}
        type="button"
        className="icon-btn accent capture-menu-btn"
        onClick={openMenu}
        // Dropped while the menu is open. A native tooltip does not go away when
        // the thing it describes is clicked - it stays until the pointer moves -
        // so hovering, waiting, then clicking left "Capture" floating on top of
        // the menu it had just opened. Removing the attribute dismisses it.
        // `aria-label` carries the name regardless, so nothing is lost.
        title={menuAt ? undefined : "Capture"}
        aria-label="Capture"
        aria-haspopup="menu"
        aria-expanded={menuAt !== null}
      >
        <CropIcon size={18} />
        <svg
          className="capture-menu-caret"
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2.4}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 9.5 12 15.5 18 9.5" />
        </svg>
      </button>

      <button
        type="button"
        className="icon-btn"
        onClick={onOpenSettings}
        title="Settings"
        aria-label="Settings"
      >
        <GearIcon size={18} />
      </button>

      {menuAt && (
        <ContextMenu x={menuAt.x} y={menuAt.y} onClose={() => setMenuAt(null)}>
          <button type="button" role="menuitem" onClick={() => run(onCaptureRegion)}>
            <CropIcon />
            <span>Capture region</span>
          </button>
          <button type="button" role="menuitem" onClick={() => run(onCaptureScreen)}>
            <MonitorIcon />
            <span>Full screen</span>
          </button>
          {/* Named for what it is for rather than for how it works: people look
              for "the one that gets the whole page", not for "stitching". */}
          <button type="button" role="menuitem" onClick={() => run(onCaptureScrolling)}>
            <ScrollCaptureIcon />
            <span>Scrolling page</span>
          </button>
        </ContextMenu>
      )}
    </div>
  );
}
