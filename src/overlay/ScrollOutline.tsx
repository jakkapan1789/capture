/**
 * What is shown over the screen while a scrolling capture runs: the area being
 * captured, framed, with everything around it dimmed.
 *
 * Its own window, covering the monitor and click-through, so the scrolling this
 * exists to show still reaches the app underneath. That is also why the Stop
 * button is not here - click-through is all or nothing per window, so the
 * controls stay in the picker's window, which shrinks down to a bar.
 *
 * Nothing here reveals the window. It is created hidden, because on Windows a
 * new WebView2 window is an opaque black rectangle until its first paint, and
 * Rust shows it on a timer. Having this component ask to be shown once it had
 * painted - the pattern the main window uses - left it invisible for good:
 * `requestAnimationFrame` needs a surface that is being composited, and a hidden
 * window has none.
 */

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

declare global {
  interface Window {
    __SCROLL_OUTLINE__?: {
      /**
       * The area being captured, in this window's own coordinates.
       *
       * Already grown by the frame's clearance on every side, so neither the
       * dimming nor the frame can touch a pixel that is being captured -
       * anything they covered would be baked into every frame of the result.
       */
      hole: Rect;
      /** Where the controls bar sits, so the dimming can leave it alone. */
      controls: Rect;
    };
  }
}

/** A rectangle as an SVG subpath, wound so `evenodd` treats it as a hole. */
function subpath({ x, y, width, height }: Rect): string {
  return `M${x} ${y}H${x + width}V${y + height}H${x}Z`;
}

export default function ScrollOutline() {
  const marks = window.__SCROLL_OUTLINE__;
  if (!marks) return null;

  const { hole, controls } = marks;

  return (
    <>
      {/*
        One shape with two holes punched in it, rather than panels arranged
        around the gaps. Four panels are enough for one rectangle and were what
        this did at first; a second rectangle to avoid - the controls bar, which
        the dimming was covering - turns arranging panels into rectangle
        subtraction. An even-odd fill states the holes directly and does not care
        where they are or whether they overlap.
      */}
      <svg className="scroll-scrim" aria-hidden="true">
        <path fillRule="evenodd" d={`M0 0H100000V100000H0Z ${subpath(hole)} ${subpath(controls)}`} />
      </svg>

      <div
        className="scroll-outline"
        style={{ left: hole.x, top: hole.y, width: hole.width, height: hole.height }}
      />
    </>
  );
}
