/**
 * The fullscreen region-selection overlay.
 *
 * Runs in its own transparent, borderless, always-on-top window. It reports the
 * drag in CSS pixels relative to this window; Rust adds the window's own origin to
 * get virtual-desktop coordinates, because only Rust knows where the window sits.
 *
 * What it draws is a *frozen* screenshot, taken before this window existed, not
 * the live screen showing through. That frame is the one the capture is cut
 * from, so drawing it is the only way the selection can show what the result
 * will contain - and on Windows the two really do differ, because opening this
 * window takes focus and closes whatever menu the user was capturing.
 *
 * The window appears first and the frame fills in behind the scrim a moment
 * later. It must not be the other way round: held back until the image was
 * painted, the picker never appeared at all.
 */

import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  addScrollFrame,
  beginScrollCapture,
  cancelScrollCapture,
  captureRegion,
  closeRegionOverlay,
  finishScrollCapture,
  readPendingFrame,
  type Region,
} from "../lib/ipc";
import ScrollCaptureBar from "./ScrollCaptureBar";

/** Ignore stray clicks and accidental micro-drags. */
const MIN_DRAG = 4;

declare global {
  interface Window {
    /** Set by the initialization script Rust attaches when opening this window. */
    __SCROLL_CAPTURE__?: boolean;
  }
}

/**
 * Whether this picker is choosing the area for a scrolling capture.
 *
 * Planted by Rust as an initialization script, which runs before any of this
 * bundle does, so reading it once at module scope is safe. The overlay is its
 * own webview, so there is no shared state to keep in step and no stale flag
 * that could make the next ordinary capture behave strangely.
 *
 * It was a query string first. That silently never arrived - `WebviewUrl::App`
 * takes a *path*, so `index.html?scroll=1` names a file rather than passing a
 * parameter - and every scrolling capture quietly behaved like an ordinary one.
 */
const SCROLLING = window.__SCROLL_CAPTURE__ === true;

interface DragState {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
}

function toRegion(drag: DragState): Region {
  return {
    x: Math.min(drag.startX, drag.currentX),
    y: Math.min(drag.startY, drag.currentY),
    width: Math.abs(drag.currentX - drag.startX),
    height: Math.abs(drag.currentY - drag.startY),
  };
}

export default function RegionOverlay() {
  const [drag, setDrag] = useState<DragState | null>(null);
  // Guards against a second capture being fired while the first is in flight -
  // the window is still up during the pre-capture settle delay.
  const capturing = useRef(false);
  /**
   * Set once a scrolling capture has started, at which point this window has
   * been shrunk to the controls bar and is no longer a picker at all.
   */
  const [scrolling, setScrolling] = useState(false);

  const overlayRef = useRef<HTMLDivElement>(null);
  /** Object URL of the frozen screen, once it has arrived. */
  const [frame, setFrame] = useState<string | null>(null);

  const cancel = useCallback(() => {
    // A scrolling capture owns backend state and has taken the main window's
    // place on screen, so it cannot just close the window - the backend has to
    // drop the half-built image and give the main window back.
    if (SCROLLING) void cancelScrollCapture();
    else void closeRegionOverlay();
  }, []);

  // Fetch the frozen screen and paint it as soon as it arrives.
  //
  // Nothing waits for it: this window is already on screen, under the scrim that
  // covers everything until a drag starts, so the frame lands *under* the
  // dimming rather than replacing a view of the live desktop. Holding the window
  // back until the image had been decoded is what this did first, and the
  // picker then never appeared at all - see `AppState::pending_frame_png`.
  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;

    void (async () => {
      try {
        const png = await readPendingFrame();
        if (cancelled) return;
        url = URL.createObjectURL(png);
        setFrame(url);
      } catch (error) {
        // A see-through picker is a worse picker, not a broken one: the drag
        // and the capture behind it work either way.
        console.error("could not read the frozen screen", error);
      }
    })();

    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, []);

  // Make sure keystrokes reach us. The window must hold keyboard focus and a
  // focusable element in it must be focused, or the window-level keydown below
  // is missed until the user clicks - which is what stopped Escape from
  // cancelling. Backs up the Rust-side set_focus rather than trusting it alone.
  useEffect(() => {
    void getCurrentWindow().setFocus().catch(() => {});
    overlayRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cancel]);

  const onPointerDown = (event: React.PointerEvent) => {
    if (capturing.current) return;
    setDrag({
      startX: event.clientX,
      startY: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
    });
  };

  const onPointerMove = (event: React.PointerEvent) => {
    setDrag((previous) =>
      previous
        ? { ...previous, currentX: event.clientX, currentY: event.clientY }
        : previous,
    );
  };

  const onPointerUp = async () => {
    if (!drag || capturing.current) return;
    const region = toRegion(drag);
    setDrag(null);

    if (region.width < MIN_DRAG || region.height < MIN_DRAG) {
      cancel();
      return;
    }

    capturing.current = true;
    try {
      if (SCROLLING) {
        await beginScrollCapture(region);
        setScrolling(true);
      } else {
        await captureRegion(region);
      }
    } catch (error) {
      console.error("region capture failed", error);
      cancel();
    }
  };

  // Once the capture is running this window is the controls bar, not a picker:
  // it has been resized and moved clear of the area, and everything below -
  // the scrims, the drag handling - describes a window that no longer exists.
  if (scrolling) {
    return (
      <ScrollCaptureBar
        onFrame={addScrollFrame}
        onStop={finishScrollCapture}
        onCancel={cancelScrollCapture}
      />
    );
  }

  const region = drag ? toRegion(drag) : null;

  return (
    <div
      ref={overlayRef}
      className="overlay"
      tabIndex={-1}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={() => void onPointerUp()}
    >
      {/* The screen as the capture will see it. Sized to the window rather than
          to its own pixels: the frame is physical pixels of this monitor and the
          window is that monitor, so `fill` maps it back one CSS pixel per
          logical pixel with no aspect change to make. */}
      {frame ? <img className="overlay-frame" src={frame} alt="" draggable={false} /> : null}

      {/* Four panels around the selection rather than one dimmed layer with a
          hole punched in it - no compositing tricks, no seams. */}
      {region ? (
        <>
          <div className="scrim" style={{ inset: `0 0 auto 0`, height: region.y }} />
          <div
            className="scrim"
            style={{ top: region.y + region.height, bottom: 0, left: 0, right: 0 }}
          />
          <div
            className="scrim"
            style={{ top: region.y, height: region.height, left: 0, width: region.x }}
          />
          <div
            className="scrim"
            style={{
              top: region.y,
              height: region.height,
              left: region.x + region.width,
              right: 0,
            }}
          />
          <div
            className="selection"
            style={{
              left: region.x,
              top: region.y,
              width: region.width,
              height: region.height,
            }}
          />
          <div
            className="selection-size"
            style={{ left: region.x, top: Math.max(region.y - 26, 4) }}
          >
            {Math.round(region.width)} x {Math.round(region.height)}
          </div>
        </>
      ) : (
        <>
          <div className="scrim" style={{ inset: 0 }} />
          <div className="overlay-hint">Drag to select a region &middot; Esc to cancel</div>
        </>
      )}
    </div>
  );
}
