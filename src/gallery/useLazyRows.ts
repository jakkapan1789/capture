/**
 * Which rows of a scrolling list have come near the viewport, so their images
 * can be fetched on demand rather than all at once.
 *
 * Shared by the history strip and the all-captures page: both list every
 * capture the user has, and reading a thumbnail per row on mount would be one
 * IPC call, one blob and one object URL each, whether or not the row is ever
 * looked at.
 *
 * Deliberately a scroll listener over `offsetTop` rather than an
 * `IntersectionObserver`. One listener for a list beats one observer per row,
 * it behaves the same everywhere, and observers turned out to be silent in the
 * headless environment this project verifies frontend behaviour in - which
 * would have left the history blank while looking like a code bug. See
 * CLAUDE.md.
 *
 * Rows are identified by a `data-capture-id` attribute, which the caller puts
 * on whatever element wraps each row.
 */

import { useCallback, useEffect, useRef, useState } from "react";

/** Rows within this many pixels of the scrollport start loading their image. */
const PRELOAD_MARGIN = 300;
/** Milliseconds between visibility recalculations while scrolling. */
const SCROLL_THROTTLE = 80;

export function useLazyRows<T>(items: T[]) {
  const scrollRef = useRef<HTMLDivElement>(null);

  /**
   * Rows that have come near the viewport at least once.
   *
   * Sticky: a row that scrolls back out keeps its image rather than flickering
   * it away and re-reading the file the moment you scroll back.
   */
  const [armed, setArmed] = useState<Set<string>>(new Set());

  const measure = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;

    const top = scroller.scrollTop - PRELOAD_MARGIN;
    const bottom = scroller.scrollTop + scroller.clientHeight + PRELOAD_MARGIN;

    setArmed((current) => {
      let next: Set<string> | null = null;
      for (const row of scroller.querySelectorAll<HTMLElement>("[data-capture-id]")) {
        const id = row.dataset.captureId;
        if (!id || current.has(id)) continue;
        if (row.offsetTop + row.offsetHeight >= top && row.offsetTop <= bottom) {
          next ??= new Set(current);
          next.add(id);
        }
      }
      return next ?? current;
    });
  }, []);

  // One listener for the whole list, throttled on a timer rather than on
  // `requestAnimationFrame`: a frame callback only runs when the page actually
  // paints, and this must keep working regardless.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;

    let timer = 0;
    const schedule = () => {
      if (timer) return;
      timer = window.setTimeout(() => {
        timer = 0;
        measure();
      }, SCROLL_THROTTLE);
    };

    measure();
    scroller.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      if (timer) clearTimeout(timer);
      scroller.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [measure]);

  // Newly rendered rows need measuring too, not just scrolling ones.
  useEffect(() => {
    measure();
  }, [measure, items]);

  return { scrollRef, armed, measure };
}
