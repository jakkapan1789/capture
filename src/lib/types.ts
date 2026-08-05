/**
 * The annotation model.
 *
 * Two rules hold this together:
 *
 * 1. Annotations are *data*, never pixels. They live beside the original PNG in a
 *    JSON file and are re-hydrated as editable objects when a capture is reopened.
 * 2. All coordinates are in **image pixel space** - the physical pixels of the
 *    captured PNG, not screen or CSS pixels. The stage is scaled to fit the
 *    viewport, so the same numbers stay correct at any zoom and export at full
 *    resolution without a conversion step.
 */

export type Tool =
  | "select"
  | "ocr"
  | "scan"
  | "arrow"
  | "line"
  | "rect"
  | "roundRect"
  | "highlight"
  | "ellipse"
  | "bubble"
  | "star"
  | "hexagon"
  | "text"
  | "step"
  | "blur"
  | "crop"
  | "cut";

/**
 * The tools that draw a shape, in the order the toolbar's shape menu shows them.
 *
 * They share a menu because they are one choice made twice - "draw something"
 * and then "which something" - and because a flat row of every tool had grown
 * past what the toolbar could hold. Arrow is deliberately *not* here: it is the
 * most-used tool by a wide margin, and putting it behind a menu would cost a
 * click on almost every capture.
 *
 * Kept beside the `Tool` union rather than in the toolbar, because `Editor` also
 * needs to know which tools draw a shape - see the colour control and the
 * remembered shape.
 */
export const SHAPE_TOOLS = [
  "line",
  "rect",
  "roundRect",
  "ellipse",
  "bubble",
  "highlight",
  "star",
  "hexagon",
] as const satisfies readonly Tool[];

export type ShapeTool = (typeof SHAPE_TOOLS)[number];

export function isShapeTool(tool: Tool): tool is ShapeTool {
  return (SHAPE_TOOLS as readonly Tool[]).includes(tool);
}

interface BaseAnnotation {
  id: string;
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ArrowAnnotation extends BaseAnnotation {
  type: "arrow";
  /** Tail and head, relative to `x`/`y`, as `[x1, y1, x2, y2]`. */
  points: [number, number, number, number];
  stroke: string;
  strokeWidth: number;
  /**
   * Whether the head is drawn. A plain line is the same object without one.
   *
   * Absent means `"end"`, so every arrow saved before the line tool existed
   * still reopens as an arrow. That default is why this is optional rather than
   * required - the alternative was rewriting old files on load, which the
   * non-destructive model exists to avoid.
   *
   * A line reuses the arrow rather than being its own type because everything
   * that makes an arrow work - the two endpoint handles, the hit area along the
   * shaft, the drag behaviour - is exactly what a line needs too.
   */
  heads?: "end" | "none";
}

export interface RectAnnotation extends BaseAnnotation {
  type: "rect";
  width: number;
  height: number;
  stroke: string;
  strokeWidth: number;
  /**
   * Corner rounding in image pixels. Absent means the box tool's own slight
   * rounding, which is what every box drawn before the rounded-box tool has.
   */
  cornerRadius?: number;
}

/**
 * A highlighter stroke: a translucent filled box drawn over content.
 *
 * Rendered with a multiply blend so it tints what is under it - text stays dark
 * and readable rather than being washed out - exactly like a real highlighter
 * pen. Its own colour, kept separate from the shape colour, because a red
 * highlighter is nobody's idea of one.
 */
export interface HighlightAnnotation extends BaseAnnotation {
  type: "highlight";
  width: number;
  height: number;
  fill: string;
}

/**
 * An outlined ellipse.
 *
 * Stored as a top-left box like [`RectAnnotation`], not as a centre and radii,
 * so dragging, the marquee and the transformer all treat it the same way as
 * every other box. `EllipseShape` converts to Konva's centre-based model when it
 * draws, and converts straight back.
 */
export interface EllipseAnnotation extends BaseAnnotation {
  type: "ellipse";
  width: number;
  height: number;
  stroke: string;
  strokeWidth: number;
}

/**
 * A star or a regular polygon, stored as a top-left box.
 *
 * One type rather than one per silhouette: both are the same object - an
 * outline inscribed in a box - differing only in where the vertices fall, and
 * `PolygonShape` is where that difference lives. Adding a pentagon later is a
 * line in that file, not a new annotation type, a new case in every switch and
 * a new thing for old files to not know about.
 *
 * Boxed like [`EllipseAnnotation`] so drag, marquee selection and the
 * transformer treat it exactly as they treat every other box.
 */
export interface PolygonAnnotation extends BaseAnnotation {
  type: "polygon";
  width: number;
  height: number;
  shape: "star" | "hexagon";
  stroke: string;
  strokeWidth: number;
}

/**
 * A speech bubble: a rounded box with a tail below its lower-left corner.
 *
 * The tail's size and position are derived from the box rather than stored, so
 * this stays a plain box to everything that moves or resizes it. It carries no
 * text of its own - the text tool already does that better than a second,
 * lesser text implementation trapped inside a shape would.
 */
export interface BubbleAnnotation extends BaseAnnotation {
  type: "bubble";
  width: number;
  height: number;
  stroke: string;
  strokeWidth: number;
}

export interface TextAnnotation extends BaseAnnotation {
  type: "text";
  text: string;
  /**
   * Width of the text box, in image pixels, when one was dragged out.
   *
   * Paint's model: drag a box and the text wraps inside it. Absent when the tool
   * was simply clicked, which places a label that grows with what is typed - the
   * common case for a short caption, and the one Paint makes you size by hand.
   * Absent on anything saved before boxes existed, which is the same behaviour.
   */
  boxWidth?: number;
  /**
   * Colour of the plate behind the text, or absent for none.
   *
   * Paint's Opaque/Transparent choice. On a busy screenshot an opaque plate is
   * the difference between a caption you can read and one lost in the picture.
   */
  background?: string;
  /**
   * Size in **logical** pixels, i.e. the number the user picked.
   *
   * Unlike every other measurement in this file, this is not in image pixels.
   * The editor multiplies by the capture's scale factor when rendering, so "16"
   * looks the same on a Retina capture as on a 1x one. A stored image-pixel size
   * would silently mean something different on every display.
   */
  fontSize: number;
  fill: string;
}

/**
 * A numbered badge. The displayed digit is derived from the badge's position
 * among the other step annotations (see `stepNumbers`), which is what makes
 * deleting or reordering renumber the rest for free.
 */
export interface StepAnnotation extends BaseAnnotation {
  type: "step";
  radius: number;
  fill: string;
  /**
   * An anchor for the running count, not a stored label.
   *
   * Absent, this badge is just "one more than the previous one" like every
   * other. Set, the count restarts from this value at this badge and keeps
   * incrementing from there for the ones after it - which is what lets a
   * presentation that continues on a later page pick up at, say, 3 without
   * three invisible badges before it. Deleting or reordering still renumbers
   * everything else around it exactly as before.
   */
  number?: number;
}

export interface BlurAnnotation extends BaseAnnotation {
  type: "blur";
  width: number;
  height: number;
  mode: "blur" | "pixelate";
  /** Blur radius, or pixel block size when `mode` is `"pixelate"`. */
  strength: number;
}

/**
 * The visible bounds of the capture.
 *
 * Cropping is stored, never applied: the PNG on disk keeps every pixel, and this
 * rectangle just decides what the stage shows and what export rasterizes. That is
 * what lets a crop be widened again, or removed entirely, weeks later.
 *
 * At most one of these exists per capture; the editor enforces that.
 */
export interface CropAnnotation {
  type: "crop";
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Where an image object's pixels come from.
 *
 * `capture` is a piece of the screenshot itself, so it costs nothing to store -
 * it is just a rectangle into pixels we already have, and it survives a reload.
 *
 * `external` is a paste from the clipboard or another capture. Those pixels live
 * only in memory for the session and are flattened at export; see
 * `persistableAnnotations`.
 */
export type ImageSource =
  | {
      kind: "capture";
      /**
       * Which capture the pixels belong to.
       *
       * Without this a cut-out means "this rectangle of whatever is open",
       * so copying one into a different capture silently re-cut the new
       * picture at the same coordinates. Optional only for annotations saved
       * before it existed, where the owning capture is the right answer.
       */
      captureId?: string;
      crop: Rect;
    }
  | {
      /**
       * A flattened snapshot, stored as its own PNG beside the capture.
       *
       * Cut takes the picture *as it looks* - screenshot plus whatever
       * annotations were over it - which is what Paint does and what makes the
       * tool useful once a capture has been marked up. That cannot be expressed
       * as a rectangle into the original, so these pixels are the one thing in
       * the app that is genuinely flattened before export. Everything the piece
       * was cut from is still an editable object underneath it.
       */
      kind: "piece";
      captureId: string;
      pieceId: string;
      /**
       * Where the cut was taken from.
       *
       * A piece starts exactly over its source, so until it is dragged it is
       * showing the picture back to itself. Knowing the origin is what lets an
       * untouched cut be abandoned rather than left as a no-op pair of objects
       * that cancel each other out.
       */
      origin: { x: number; y: number };
      /**
       * The white rectangle left behind, so the pair can be abandoned together.
       *
       * Absent on a copy pasted elsewhere: that copy did not cut anything where
       * it landed, so there is no hole of its own to withdraw.
       */
      holeId?: string;
    }
  | { kind: "external" };

/**
 * A solid rectangle. Used as the white hole a Cut leaves behind.
 *
 * Still non-destructive: the screenshot underneath is untouched, this just paints
 * over it, so deleting the hole brings the original pixels back.
 */
export interface FillAnnotation extends BaseAnnotation {
  type: "fill";
  width: number;
  height: number;
  fill: string;
}

export interface ImageAnnotation extends BaseAnnotation {
  type: "image";
  width: number;
  height: number;
  source: ImageSource;
}

export type Annotation =
  | ArrowAnnotation
  | RectAnnotation
  | HighlightAnnotation
  | EllipseAnnotation
  | PolygonAnnotation
  | BubbleAnnotation
  | TextAnnotation
  | StepAnnotation
  | BlurAnnotation
  | FillAnnotation
  | ImageAnnotation
  | CropAnnotation;

export const ACCENT = "#ff3b30";

/** Default highlighter colour - a warm yellow that reads well under multiply. */
export const HIGHLIGHT_COLOR = "#ffd400";

/**
 * Font for text annotations.
 *
 * Named once because it has to be identical in two places that measure text
 * independently: Konva draws the committed annotation on a canvas, and a real
 * `<textarea>` shows it while it is being typed. Konva's own default is Arial,
 * while the textarea was inheriting the UI font - so the words visibly changed
 * shape and width the moment you finished editing them.
 */
export const ANNOTATION_FONT =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

/** Line height, again shared so a second line lands in the same place in both. */
export const ANNOTATION_LINE_HEIGHT = 1.25;

/** Breathing room between the words and the edge of an opaque plate, logical px. */
export const TEXT_PADDING = 5;

/** The plate colour. White, because the text itself is usually a bright accent. */
export const TEXT_BACKGROUND = "#ffffff";

/** Default text size, in logical pixels. */
export const DEFAULT_FONT_SIZE = 16;

export const FONT_SIZES = [12, 14, 16, 20, 24, 32, 48, 64];

/** Bounds of the blur/pixelate strength slider - a plain, unitless 1-100 scale. */
export const BLUR_LEVEL_MIN = 1;
export const BLUR_LEVEL_MAX = 100;

/**
 * `BlurAnnotation.strength` stays in image pixels - see that field - so a
 * capture saved before this slider existed keeps rendering exactly as it did.
 * These two helpers are the one place that converts between it and the plain
 * 1-100 level the toolbar shows, in both directions.
 *
 * `unit * 0.6` is chosen so level 20 reproduces the old fixed default of
 * `12 * unit`.
 */
export function blurStrength(level: number, unit: number): number {
  return level * unit * 0.6;
}

/** The inverse of `blurStrength`, for showing a stored value back on the slider. */
export function blurLevel(strength: number, unit: number): number {
  const level = Math.round(strength / (unit * 0.6));
  return Math.min(BLUR_LEVEL_MAX, Math.max(BLUR_LEVEL_MIN, level));
}

/** Which field carries an annotation's colour, or null if it has none. */
function colorField(annotation: Annotation): "stroke" | "fill" | null {
  switch (annotation.type) {
    case "arrow":
    case "rect":
    case "ellipse":
    case "polygon":
    case "bubble":
      return "stroke";
    case "highlight":
    case "text":
    case "step":
    case "fill":
      return "fill";
    default:
      return null;
  }
}

export function colorOf(annotation: Annotation): string | null {
  const field = colorField(annotation);
  return field ? ((annotation as unknown as Record<string, string>)[field] ?? null) : null;
}

export function colorPatch(annotation: Annotation, color: string): Partial<Annotation> | null {
  const field = colorField(annotation);
  return field ? ({ [field]: color } as Partial<Annotation>) : null;
}

export function createId(): string {
  return Math.random().toString(36).slice(2, 10);
}

/**
 * Badge numbers, keyed by annotation id.
 *
 * Derived from array order rather than stored, so removing the second of five
 * badges leaves 1-2-3-4 rather than a gap. A badge's own `number`, when set,
 * restarts the running count at that badge rather than replacing the
 * derivation entirely - so the badges after it still shift down for free when
 * something earlier is deleted.
 */
export function stepNumbers(annotations: Annotation[]): Map<string, number> {
  const numbers = new Map<string, number>();
  let next = 1;
  for (const annotation of annotations) {
    if (annotation.type !== "step") continue;
    if (annotation.number !== undefined) next = annotation.number;
    numbers.set(annotation.id, next);
    next += 1;
  }
  return numbers;
}

/** True for objects whose pixels exist only in memory for this session. */
export function isSessionOnly(annotation: Annotation): boolean {
  return annotation.type === "image" && annotation.source.kind === "external";
}

/**
 * Ids of the cut-out pixel files these annotations still refer to.
 *
 * Sent with every save so the backend can delete the rest: undo, delete and
 * plain overwriting all orphan a piece file, and only the frontend knows which
 * ones are still live.
 */
export function livePieceIds(annotations: Annotation[]): string[] {
  return annotations.flatMap((annotation) =>
    annotation.type === "image" && annotation.source.kind === "piece"
      ? [annotation.source.pieceId]
      : [],
  );
}

/**
 * Annotations that are safe to write to disk.
 *
 * Pasted images are dropped: the JSON has no pixels to point at, so persisting
 * them would rehydrate as blank objects on the next open. Dropping them is the
 * agreed behaviour - paste, then export.
 */
export function persistableAnnotations(annotations: Annotation[]): Annotation[] {
  return annotations.filter((annotation) => !isSessionOnly(annotation));
}

/**
 * True when a cut-out is still sitting exactly where it was cut from.
 *
 * The hole is part of the test, not just the position. What this identifies is
 * a *fresh cut nobody has done anything with* - a piece showing the picture back
 * to itself over the white rectangle it just made - so that clicking away can
 * withdraw the pair and leave the capture as it was.
 *
 * A piece with no hole was never that. A copy pasted from one is the obvious
 * case: nothing was cut where it landed, so there is no pair to withdraw, and
 * without this check dragging such a copy onto the coordinates the original was
 * cut from would silently delete it on the next click.
 */
export function isUnmovedPiece(annotation: Annotation): boolean {
  if (annotation.type !== "image" || annotation.source.kind !== "piece") return false;
  const { origin, holeId } = annotation.source;
  if (!holeId) return false;
  return annotation.x === origin.x && annotation.y === origin.y;
}

export function findCrop(annotations: Annotation[]): CropAnnotation | undefined {
  return annotations.find((annotation): annotation is CropAnnotation => annotation.type === "crop");
}

/** Crop is document state, not an object you can select or drag around. */
export function isSelectable(annotation: Annotation): boolean {
  return annotation.type !== "crop";
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
  );
}
