/**
 * Keep a capture's gallery thumbnail in sync with what it actually looks like.
 *
 * `save_capture` writes a thumbnail once, from the raw captured frame. Rust
 * knows nothing about annotations, so that file never changes again on its
 * own - a capture the user has marked up still shows its original,
 * undecorated thumbnail in the history strip. The frontend is the only thing
 * that can fix this: it already knows how to rasterise the stage (see
 * `exportBlob` and `rasterizeRegion` in Editor.tsx), so it produces the
 * finished JPEG and Rust just stores it.
 */

import { useEffect } from "react";
import type { MutableRefObject, RefObject } from "react";
import type Konva from "konva";

import { saveCaptureThumbnail } from "../lib/ipc";
import type { Annotation } from "../lib/types";
import { withoutCutChrome } from "./cutChrome";

/**
 * How long to wait, after the last edit, before regenerating the thumbnail.
 *
 * Deliberately much longer than the 600ms autosave delay: the thumbnail is
 * decoration, the annotations are the data, and the two must never compete
 * for the same debounce window while the user is actively working.
 */
const THUMBNAIL_DEBOUNCE = 2500;

/**
 * Longest edge of a regenerated thumbnail, in pixels.
 *
 * Matches `THUMB_MAX_EDGE` in storage.rs, so a thumbnail regenerated after an
 * edit is sized the same as the one `save_capture` wrote from the raw frame.
 */
const THUMB_MAX_EDGE = 320;

/** JPEG quality to encode at. Matches `THUMB_QUALITY` in storage.rs. */
const THUMB_QUALITY = 0.8;

interface UseCaptureThumbnailOptions {
  captureId: string;
  // Nullable, matching what `useRef<T>(null)` produces in the editor: both are
  // read inside the timer, where the stage may already have gone.
  stageRef: RefObject<Konva.Stage | null>;
  overlayLayerRef: RefObject<Konva.Layer | null>;
  selectedIds: string[];
  annotations: Annotation[];
  dirty: MutableRefObject<boolean>;
}

/**
 * Regenerate a capture's thumbnail from the live Konva stage, on a long
 * debounce after the last annotation change.
 *
 * Two things a naive version of this would get wrong:
 *
 * - Rasterising while something is selected. An arrow's endpoint handles are
 *   drawn on the *content* layer (see SPEC.md), so hiding the overlay layer
 *   alone does not keep them out of the output - `exportBlob` and
 *   `rasterizeRegion` clear the selection through `flushSync` first. Doing
 *   that on a timer firing every 2.5s while the user is working would
 *   visibly clear their selection out from under them. So this effect skips
 *   the run entirely while `selectedIds` is non-empty, and lists it as a
 *   dependency so deselecting reschedules the run - with nothing selected
 *   there are no handles to leak, and `flushSync` is never needed at all.
 * - Rasterising at full size and downscaling. `stage.toCanvas()` already
 *   produces the cropped, annotated composition; asking for a `pixelRatio`
 *   that lands the longest edge at `THUMB_MAX_EDGE` gets a thumbnail-sized
 *   image directly, exactly as `rasterizeRegion` reads the scale off the
 *   stage rather than trusting state that may be stale.
 *
 * A failure here is never allowed to surface to the user or interrupt
 * anything else: the thumbnail is decoration, not data, so errors are logged
 * and swallowed the same way the autosave in Editor.tsx does.
 */
export function useCaptureThumbnail({
  captureId,
  stageRef,
  overlayLayerRef,
  selectedIds,
  annotations,
  dirty,
}: UseCaptureThumbnailOptions): void {
  useEffect(() => {
    // Nothing selected is the precondition for skipping `flushSync` entirely
    // - see the doc comment above. Listing `selectedIds` as a dependency is
    // what makes deselecting reschedule this rather than leaving it skipped
    // until the next edit.
    if (selectedIds.length > 0) return;
    // Never run on mount, or after switching to a capture that has not been
    // touched this session - there is nothing new for the thumbnail to show.
    if (!dirty.current) return;

    const timer = setTimeout(() => {
      const stage = stageRef.current;
      if (!stage) return;

      const overlay = overlayLayerRef.current;
      overlay?.hide();

      try {
        // `stage.width()`/`height()` are the on-screen, fit-to-window
        // dimensions; `toCanvas` renders the stage's actual current
        // transform (crop, zoom, everything) at `pixelRatio` times that
        // size. Choosing `pixelRatio` so the longest *on-screen* edge lands
        // on `THUMB_MAX_EDGE` therefore lands the longest *output* edge
        // there too, regardless of the capture's native resolution or the
        // current fit-to-window zoom.
        const longestOnScreenEdge = Math.max(stage.width(), stage.height());
        if (longestOnScreenEdge <= 0) return;
        const pixelRatio = THUMB_MAX_EDGE / longestOnScreenEdge;

        // A cut-out's marching-ants outline is drawn on the content layer, so
        // hiding the overlay does not remove it - and the strip would show a
        // dashed rectangle that is not in the picture.
        const canvas = withoutCutChrome(stage, () => stage.toCanvas({ pixelRatio }));
        canvas.toBlob(
          (blob) => {
            if (!blob) return;
            void saveCaptureThumbnail(captureId, blob).catch((error) => {
              console.error("thumbnail refresh failed", error);
            });
          },
          "image/jpeg",
          THUMB_QUALITY,
        );
      } catch (error) {
        console.error("thumbnail refresh failed", error);
      } finally {
        overlay?.show();
      }
    }, THUMBNAIL_DEBOUNCE);

    return () => clearTimeout(timer);
  }, [captureId, annotations, selectedIds, dirty]);
}
