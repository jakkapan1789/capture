/**
 * The controls shown while a scrolling capture is running.
 *
 * This is the region picker's own window after Rust has shrunk it and moved it
 * clear of the area being captured - which is why it is a bar floating over the
 * screen rather than anything in the main window: the main window is hidden,
 * and bringing it back would put it in front of the very page being scrolled.
 *
 * The user scrolls by hand; this asks the backend for a frame on a timer and
 * shows how tall the picture has grown. The frames themselves never come here.
 */

import { useEffect, useRef, useState } from "react";

import { CheckIcon, CrossIcon } from "../lib/icons";
import type { ScrollProgress, ScrollReason } from "../lib/ipc";

/**
 * What to say when frames stop joining on.
 *
 * One message for all three was why "scrolling capture does not work in this
 * application" was as far as anyone could get: the causes are unrelated and so
 * is what the user can do next. Only `exact` has nothing to report.
 */
const TROUBLE: Partial<Record<ScrollReason, string>> = {
  repeats: "Rows here look identical - try including more of the window",
  // A redrawn page is joined on approximately now, so one that still gets here
  // has usually moved too far between frames to be placed.
  redrawn: "This app redraws as it scrolls - try scrolling more slowly",
  changed: "This area is changing on its own, not scrolling",
};

/**
 * How often to take a frame.
 *
 * Fast enough that an ordinary scroll flick still overlaps the previous frame -
 * lose the overlap and the stitcher has nothing to line up against, and the
 * content in between is simply missing from the finished image.
 *
 * It was 300ms, which is comfortable when a grab takes a few milliseconds. A
 * grab is a whole-monitor capture though, and on a large display that is not
 * cheap: fall behind and the *effective* interval is however long the capture
 * takes, which is exactly when the overlap is lost. Asking more often costs CPU
 * during the seconds a capture is running and buys back the margin. The guard
 * below means a slow machine simply takes frames as fast as it can rather than
 * queueing them up.
 */
const FRAME_INTERVAL = 180;

interface Props {
  onFrame: () => Promise<ScrollProgress>;
  onStop: () => Promise<unknown>;
  onCancel: () => Promise<unknown>;
}

export default function ScrollCaptureBar({ onFrame, onStop, onCancel }: Props) {
  const [height, setHeight] = useState(0);
  const [trouble, setTrouble] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);

  /**
   * True while a frame is being taken.
   *
   * The interval must not stack: a grab that runs long would otherwise have a
   * second one queued behind it, and two captures of the same region racing
   * each other push frames into the stitcher out of order.
   */
  const busy = useRef(false);
  const stopped = useRef(false);

  useEffect(() => {
    const timer = setInterval(() => {
      if (busy.current || stopped.current) return;
      busy.current = true;
      void onFrame()
        .then((progress) => {
          setHeight(progress.height);
          // Sticky rather than momentary: the gap is in the finished picture
          // whatever happens next, so it should not blink out of sight a third
          // of a second later. A later frame may fail differently, and the newer
          // reason is the more useful one to be looking at.
          const said = TROUBLE[progress.reason];
          if (progress.lost && said) setTrouble(said);
        })
        .catch((error) => console.error("scrolling capture frame failed", error))
        .finally(() => {
          busy.current = false;
        });
    }, FRAME_INTERVAL);

    return () => clearInterval(timer);
  }, [onFrame]);

  const stop = () => {
    if (stopped.current) return;
    stopped.current = true;
    setStopping(true);
    void onStop().catch((error) => {
      console.error("could not finish the scrolling capture", error);
      void onCancel();
    });
  };

  const cancel = () => {
    stopped.current = true;
    void onCancel();
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
      if (event.key === "Enter") stop();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  return (
    <div className="scroll-bar">
      <div className="scroll-bar-status">
        <strong>{stopping ? "Saving…" : "Scroll the page"}</strong>
        <span>{trouble ?? `${height}px captured \u00b7 Esc to cancel`}</span>
      </div>

      <button type="button" className="btn icon-only" onClick={cancel} title="Cancel (Esc)">
        <CrossIcon />
      </button>
      <button
        type="button"
        className="btn primary"
        onClick={stop}
        disabled={stopping}
        title="Finish and save (Enter)"
      >
        <CheckIcon />
        <span>Stop</span>
      </button>
    </div>
  );
}
