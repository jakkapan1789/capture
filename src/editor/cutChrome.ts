import type Konva from "konva";

/**
 * Marking for the marching-ants outline drawn around a cut-out.
 *
 * The outline says "this rectangle is an object you can move", which is a thing
 * to know while editing and never a thing to appear in the picture. It cannot
 * live on the overlay layer with the rest of the selection chrome, though: it
 * belongs inside the cut-out's own group so that dragging the piece carries the
 * outline with it, and the overlay layer is not moved by that drag.
 *
 * So it sits on the content layer and is hidden by name instead. This is the
 * same trap an arrow's endpoint handles fall into - see SPEC.md and CLAUDE.md
 * on rasterising the stage - except that hiding the overlay layer, which is what
 * catches those, does not catch this.
 */
export const CUT_CHROME = "cut-chrome";

/**
 * Rasterise with the cut-out outlines hidden, and put them back afterwards.
 *
 * Wraps every path that turns the stage into pixels - export, copy, the cut
 * itself, OCR, code scanning and the gallery thumbnail - so there is one place
 * to get this right rather than six places to forget it.
 *
 * Imperative rather than a React flag on purpose: the thumbnail refresh
 * deliberately avoids `flushSync`, so a state-driven version could not cover it.
 */
export function withoutCutChrome<T>(stage: Konva.Stage | null, rasterize: () => T): T {
  const outlines = stage?.find(`.${CUT_CHROME}`) ?? [];
  outlines.forEach((node) => node.hide());
  try {
    return rasterize();
  } finally {
    outlines.forEach((node) => node.show());
  }
}
