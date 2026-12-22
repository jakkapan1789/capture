/**
 * The annotation editor.
 *
 * The stage works entirely in **image pixel space** and is scaled to fit the
 * viewport. That means annotation coordinates never depend on window size or zoom,
 * and exporting at full resolution is just `pixelRatio: 1 / viewScale`.
 *
 * "Viewport" here means the crop rectangle when one is set, or the whole image
 * otherwise. The content layer is offset by `-viewport.x/-viewport.y`, so cropping
 * changes what you see without touching a single stored coordinate.
 */

import Konva from "konva";
import { writeImage, writeText } from "@tauri-apps/plugin-clipboard-manager";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import {
  Arrow,
  Ellipse,
  Image as KonvaImage,
  Layer,
  Rect,
  Shape,
  Stage,
  Transformer,
} from "react-konva";

import {
  CopyIcon,
  MinusIcon,
  PlusIcon,
  DownloadIcon,
  EnhanceIcon,
  ImageIcon,
  PasteIcon,
  TextPlateIcon,
  TrashIcon,
} from "../lib/icons";
import {
  loadImageFromBlob,
  placeInViewport,
  readClipboardImage,
  toPngBlob,
  type PastedImage,
} from "../lib/images";
import type { ObjectClipboard } from "../App";
import ContextMenu from "../components/ContextMenu";
import { withoutCutChrome } from "./cutChrome";
import { formatLabel, scanCanvas } from "../lib/barcode";
import {
  readCaptureImage,
  readCapturePiece,
  recognizeText,
  textRecognitionAvailable,
  saveAnnotations,
  saveCapturePiece,
  type CaptureMeta,
} from "../lib/ipc";
import {
  ACCENT,
  ANNOTATION_FONT,
  ANNOTATION_LINE_HEIGHT,
  blurLevel,
  blurStrength,
  colorOf,
  colorPatch,
  createId,
  DEFAULT_FONT_SIZE,
  findCrop,
  HIGHLIGHT_COLOR,
  isSelectable,
  isShapeTool,
  isUnmovedPiece,
  persistableAnnotations,
  rectsIntersect,
  stepNumbers,
  TEXT_BACKGROUND,
  TEXT_PADDING,
  type Annotation,
  type BlurAnnotation,
  type Rect as RectBounds,
  type Tool,
} from "../lib/types";
import TextResultDialog from "./TextResultDialog";
import { useCaptureThumbnail } from "./useCaptureThumbnail";
import Toolbar from "./Toolbar";
import ArrowShape from "./shapes/ArrowShape";
import BlurRegion from "./shapes/BlurRegion";
import ImageObject from "./shapes/ImageObject";
import TextShape from "./shapes/TextShape";
import EllipseShape from "./shapes/EllipseShape";
import PolygonShape from "./shapes/PolygonShape";
import BubbleShape, { traceBubble } from "./shapes/BubbleShape";
import StepBadge from "./shapes/StepBadge";
import { useAnnotations } from "./useAnnotations";

/** Shapes small enough to be an accidental click rather than a deliberate drag. */
const MIN_DRAW = 6;

/**
 * Corner radius for the rounded-box tool, in image pixels.
 *
 * A share of the short side rather than a fixed number. Fixed, it would be
 * indistinguishable from the plain box on a large capture and would swallow a
 * small box into a lozenge - and being derived from the box, it needs no
 * `unit` correction the way a constant would.
 */
function roundRectRadius({ width, height }: { width: number; height: number }): number {
  return Math.min(width, height) * 0.28;
}
/** Annotations are written back to disk this long after the last edit. */
const AUTOSAVE_DELAY = 600;
/**
 * Marks the screenshot itself. Uses `name` rather than `id` so it stays clear of
 * the id-based lookup the transformer does for annotations.
 */
const BACKGROUND_NAME = "capture-background";

/**
 * The key a shortcut means, independent of the keyboard layout.
 *
 * `event.key` is the character typed, so with a Thai (or Russian, Greek...)
 * layout active the Z key reports "ผ" and Cmd+Z never matched - every shortcut
 * in the editor silently stopped working. When the key is not a plain ASCII
 * character this falls back to `event.code`, the physical key, which is the same
 * on every layout. ASCII still wins when there is one, so on AZERTY Cmd+Z stays
 * on the key labelled Z rather than moving to where Z sits on a US keyboard.
 */
function shortcutKey(event: KeyboardEvent): string {
  if (event.key.length === 1 && event.key.charCodeAt(0) < 128) {
    return event.key.toLowerCase();
  }
  const { code } = event;
  if (code.startsWith("Key")) return code.slice(3).toLowerCase();
  if (code.startsWith("Digit")) return code.slice(5);
  if (code === "Equal") return "=";
  if (code === "Minus") return "-";
  // Named keys - Escape, Enter, arrows - are the same on every layout.
  return event.key;
}

/**
 * Single-key tool shortcuts.
 *
 * Only the shapes that had a key before the shape menu existed, plus L for the
 * line - the rest of the shapes are reachable from the menu. Handing out five
 * more letters would spend most of what is left of the alphabet on shapes that
 * get picked once in a while, and every letter taken here is one that can never
 * become a shortcut for something used far more.
 */
const SHORTCUTS: Record<string, Tool> = {
  v: "select",
  a: "arrow",
  l: "line",
  r: "rect",
  h: "highlight",
  o: "ellipse",
  t: "text",
  s: "step",
  b: "blur",
  c: "crop",
  x: "cut",
  g: "ocr",
  q: "scan",
};

/**
 * Zoom limits, as multiples of fit-to-window.
 *
 * The floor is the fit itself: zooming out further only surrounds a picture
 * that already fits with more empty space. The ceiling is well past useful on
 * any capture and exists so a runaway trackpad gesture cannot allocate a canvas
 * the size of a wall.
 */
const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
/** One notch of the zoom buttons and the keyboard shortcuts. */
const ZOOM_STEP = 1.25;

/** Annotation types whose selection box the transformer can resize. */
const RESIZABLE = new Set([
  "rect",
  "highlight",
  "ellipse",
  "polygon",
  "bubble",
  "blur",
  "image",
  "fill",
]);

interface Props {
  meta: CaptureMeta;
  image: HTMLImageElement;
  initialAnnotations: Annotation[];
  onCopy: (blob: Blob) => Promise<void>;
  onSave: (blob: Blob) => Promise<void>;
  /** Create a larger, sharper copy of this capture for reading. */
  onEnhance: () => void;
  status: string | null;
  onNotify: (message: string) => void;
  /** Capture and settings buttons, pinned to the far right of the toolbar. */
  actions: ReactNode;
  /** Copied objects, owned by the app so they outlive a capture switch. */
  clipboard: ObjectClipboard;
  onClipboardChange: (clipboard: ObjectClipboard) => void;
  /** The user's saved colours, shown beside the colour picker. */
  favoriteColors: string[];
  onFavoriteColorsChange: (colors: string[]) => void;
}

interface Draft {
  tool: Tool | "marquee";
  startX: number;
  startY: number;
  x: number;
  y: number;
}

function draftBounds(draft: Draft): RectBounds {
  return {
    x: Math.min(draft.startX, draft.x),
    y: Math.min(draft.startY, draft.y),
    width: Math.abs(draft.x - draft.startX),
    height: Math.abs(draft.y - draft.startY),
  };
}

/**
 * A rectangle rounded to whole image pixels.
 *
 * Pointer positions become image coordinates by dividing by `viewScale`, so a
 * dragged rectangle is almost always fractional - 413.27 rather than 413. For a
 * shape that is drawn as vectors this does not matter, but for anything that
 * *copies pixels* it matters twice over: the copy starts part-way into a source
 * pixel, so the browser resamples it and the result comes out soft; and the
 * canvas it lands in is a whole number of pixels while the annotation asking to
 * draw it is not, so it is then rescaled by a fraction of a pixel on top.
 *
 * Snapped, the source offset and the destination size are both integers, and
 * the copy is exact.
 */
function snapToPixels(bounds: RectBounds): RectBounds {
  const x = Math.round(bounds.x);
  const y = Math.round(bounds.y);
  return {
    x,
    y,
    // Rounding the far edge rather than the width keeps the rectangle where it
    // was drawn instead of letting it creep as both edges round independently.
    width: Math.round(bounds.x + bounds.width) - x,
    height: Math.round(bounds.y + bounds.height) - y,
  };
}


export default function Editor({
  meta,
  image,
  initialAnnotations,
  onCopy,
  onSave,
  onEnhance,
  status,
  onNotify,
  actions,
  clipboard,
  onClipboardChange,
  favoriteColors,
  onFavoriteColorsChange,
}: Props) {
  const {
    annotations,
    selectedIds,
    setSelectedIds,
    select,
    dirty,
    load,
    add,
    update,
    remove,
    replaceAll,
    reorderStep,
    undo,
    redo,
    canUndo,
    canRedo,
  } = useAnnotations();

  const [tool, setTool] = useState<Tool>("select");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [fitScale, setFitScale] = useState(1);
  /**
   * How far in the user has zoomed, as a multiple of fit-to-window.
   *
   * Kept apart from `fitScale` rather than folded into it, because the two mean
   * different things and change for different reasons: the fit is recomputed
   * whenever the window resizes, and doing that must not throw away where the
   * user had zoomed to. `viewScale` below is what everything on screen uses.
   *
   * Never below 1. Zooming out past the fit would only add empty space around a
   * picture that already fits.
   */
  const [zoom, setZoom] = useState(1);
  /**
   * Style for newly drawn annotations, and the value the toolbar shows.
   *
   * `fontSize` is in logical pixels; it is multiplied by `unit` at render time so
   * a given number looks the same on any capture.
   */
  const [style, setStyle] = useState({
    color: ACCENT,
    highlightColor: HIGHLIGHT_COLOR,
    fontSize: DEFAULT_FONT_SIZE,
    /** Paint's Opaque/Transparent, remembered for the next text like the rest. */
    textBackground: false,
  });
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    /** Where the click landed in image pixels, so "Paste here" is literal. */
    imageX: number;
    imageY: number;
    targetId: string | null;
  } | null>(null);

  /**
   * Pixels for pasted images, keyed by annotation id.
   *
   * Kept outside the annotation list because it is session state: these never go
   * to disk, so they must not be part of what autosave serialises.
   */
  const [externalImages, setExternalImages] = useState<Map<string, CanvasImageSource>>(
    () => new Map(),
  );

  /**
   * Images of other captures, for cut-outs pasted in from them.
   *
   * A `capture` source is only coordinates, so a piece taken from another
   * screenshot needs that screenshot loaded to draw itself. Cached by capture id
   * and shared by every annotation pointing at it.
   */
  const [sourceImages, setSourceImages] = useState<Map<string, HTMLImageElement>>(
    () => new Map(),
  );
  const loadingSources = useRef(new Set<string>());
  /**
   * Pixels for cut-out pieces, keyed by piece id.
   *
   * A piece cut in this session holds the canvas it was rasterised into; one
   * reopened from disk holds an image element. Konva draws either.
   */
  const [pieceImages, setPieceImages] = useState<Map<string, CanvasImageSource>>(
    () => new Map(),
  );
  const loadingPieces = useRef(new Set<string>());
  /**
   * Whether this build can read text at all.
   *
   * macOS uses Vision; Windows has no implementation yet. Asked once so the
   * toolbar can grey the tool out instead of letting someone drag a region and
   * only then be told it does nothing.
   */
  const [canReadText, setCanReadText] = useState(false);
  /**
   * What OCR or a code scan found, shown for review. Null when the dialog is
   * closed. One piece of state because one dialog serves both - they differ
   * only in what the result is called.
   */
  const [found, setFound] = useState<{ lines: string[]; title: string; hint: string } | null>(
    null,
  );

  useEffect(() => {
    void textRecognitionAvailable()
      .then(setCanReadText)
      .catch(() => setCanReadText(false));
  }, []);

  const containerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<Konva.Stage>(null);
  const contentLayerRef = useRef<Konva.Layer>(null);
  const overlayLayerRef = useRef<Konva.Layer>(null);
  const transformerRef = useRef<Konva.Transformer>(null);

  const crop = findCrop(annotations);
  const cropping = tool === "crop";

  /**
   * What the stage shows. While the crop tool is active we deliberately show the
   * whole image so the crop can be widened again - you cannot re-grow a crop you
   * are not allowed to see outside of.
   */
  const viewport: RectBounds = useMemo(
    () =>
      !cropping && crop
        ? { x: crop.x, y: crop.y, width: crop.width, height: crop.height }
        : { x: 0, y: 0, width: meta.width, height: meta.height },
    [cropping, crop, meta.width, meta.height],
  );

  /**
   * The crop that existed when crop mode was entered, so Cancel has something
   * to restore.
   *
   * Read fresh every render into a plain ref, then snapshotted into a second
   * ref only on the render where `cropping` turns true - putting `crop` itself
   * in that effect's dependency list would re-snapshot on every drag of the
   * box being drawn, which would make Cancel restore the box as it currently
   * stands rather than the one that was there before crop mode opened.
   */
  const cropRef = useRef(crop);
  cropRef.current = crop;
  const cropBeforeRef = useRef<typeof crop>(undefined);
  useEffect(() => {
    if (cropping) cropBeforeRef.current = cropRef.current;
  }, [cropping]);

  /** Commit the box on screen as the crop. The viewport then shrinks to it. */
  const applyCrop = useCallback(() => {
    setTool("select");
  }, []);

  /** Withdraw crop mode, putting back whatever crop existed before it opened. */
  const cancelCrop = useCallback(() => {
    const before = cropBeforeRef.current;
    const withoutCrop = annotations.filter((annotation) => annotation.type !== "crop");
    replaceAll(before ? [...withoutCrop, before] : withoutCrop);
    setTool("select");
  }, [annotations, replaceAll]);

  /**
   * Whether the pointer is over the crop box right now, while cropping.
   *
   * The only thing this drives is the stage cursor, below - a "move" cursor
   * over the box is what tells you it can be dragged, the same signal a plain
   * `draggable` DOM element gets from the browser for free but a Konva shape
   * does not.
   */
  const [cropBoxHovered, setCropBoxHovered] = useState(false);

  const selected = annotations.filter((annotation) => selectedIds.includes(annotation.id));
  const single = selected.length === 1 ? selected[0] : null;
  const numbers = stepNumbers(annotations);

  /**
   * Annotation sizes scale with the capture's DPI.
   *
   * A Retina capture is twice as many pixels for the same visual area, so a
   * fixed 3px arrow would look hairline on it. Deriving from `scaleFactor` keeps
   * annotations looking identical across displays.
   */
  const unit = Math.max(1, meta.scaleFactor);
  const strokeWidth = 3 * unit;

  useEffect(() => {
    load(initialAnnotations);
  }, [meta.id, initialAnnotations, load]);

  /**
   * Everything below used to come back for free from remounting the editor on
   * every capture switch, keyed on `meta.id`. That remount was also rebuilding
   * the whole Konva stage on every switch, which is the expensive part - so
   * the editor now stays mounted across a switch and this resets by hand what
   * a fresh mount used to hand it: session UI state, not the annotations
   * themselves (which `load`, above, already resets on its own).
   */
  useEffect(() => {
    setTool("select");
    setDraft(null);
    setEditingId(null);
    setZoom(1);
    setStyle({
      color: ACCENT,
      highlightColor: HIGHLIGHT_COLOR,
      fontSize: DEFAULT_FONT_SIZE,
      textBackground: false,
    });
    setMenu(null);
    setExternalImages(new Map());
    setFound(null);
    setCropBoxHovered(false);

    const container = containerRef.current;
    if (container) {
      container.scrollLeft = 0;
      container.scrollTop = 0;
    }
  }, [meta.id]);

  /**
   * The zoom at which the capture matches the size it had on screen.
   *
   * A capture is stored in *physical* pixels, so on a 2x display it is twice the
   * pixel dimensions of the area that was actually grabbed. Showing it 1:1 makes
   * everything look inflated to double size; dividing by the scale factor shows
   * it exactly as it looked on screen.
   */
  const naturalScale = 1 / Math.max(1, meta.scaleFactor);

  /**
   * The scale everything on screen is actually drawn at.
   *
   * Every coordinate that crosses between the screen and the picture goes
   * through this one number - the stage, the pointer maths, the stroke widths
   * that must stay a constant thickness, the text editor overlaid on the canvas.
   * `fitScale` alone was that number before there was a zoom, so anywhere it is
   * still used for drawing is a bug waiting to be found.
   */
  const viewScale = fitScale * zoom;

  /**
   * Zoom, keeping the point under the cursor where it is.
   *
   * Anchoring matters more than it sounds: zooming about the centre of a tall
   * capture walks whatever you were looking at off the screen, and on a
   * scrolling capture that can be several screens away by the second step.
   * The scroll position is corrected after the browser has laid the larger
   * canvas out, which is what the frame callback is waiting for.
   */
  /**
   * Ctrl or Cmd plus the wheel zooms; the wheel on its own scrolls.
   *
   * The same division every image editor makes, and the one a trackpad's pinch
   * gesture arrives as - browsers report a pinch as a wheel event with
   * `ctrlKey` set, so pinch-to-zoom works without a line of its own.
   */
  const onCanvasWheel = (event: React.WheelEvent) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    // Exponential, so each notch feels the same size at every zoom level - a
    // fixed step is barely visible when zoomed out and a leap when zoomed in.
    const factor = Math.exp(-event.deltaY / 320);
    zoomAbout(zoom * factor, event.clientX, event.clientY);
  };

  const zoomAbout = useCallback(
    (next: number, clientX?: number, clientY?: number) => {
      const area = containerRef.current;
      const target = Math.min(Math.max(next, MIN_ZOOM), MAX_ZOOM);

      setZoom((current) => {
        if (!area || target === current) return target;

        const rect = area.getBoundingClientRect();
        const anchorX = clientX === undefined ? rect.width / 2 : clientX - rect.left;
        const anchorY = clientY === undefined ? rect.height / 2 : clientY - rect.top;
        const contentX = area.scrollLeft + anchorX;
        const contentY = area.scrollTop + anchorY;
        const ratio = target / current;

        requestAnimationFrame(() => {
          area.scrollLeft = contentX * ratio - anchorX;
          area.scrollTop = contentY * ratio - anchorY;
        });
        return target;
      });
    },
    [],
  );

  // Fit the visible area into the space available, never magnifying past its
  // natural on-screen size.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const apply = (width: number, height: number) => {
      if (width <= 0 || height <= 0) return;
      setFitScale(Math.min(width / viewport.width, height / viewport.height, naturalScale));
    };

    // Measure synchronously first, before the browser paints. Relying on the
    // ResizeObserver's initial callback instead would paint one frame at the
    // previous capture's scale and then correct it - visible as a flinch every
    // time you switch pictures.
    //
    // `clientWidth` includes padding, so subtract it: the padding is space the
    // image must never grow into (see `.canvas-area`).
    const style = getComputedStyle(container);
    apply(
      container.clientWidth -
        (parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)),
      container.clientHeight -
        (parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)),
    );

    // `contentRect` already excludes padding, so later resizes need no maths.
    const observer = new ResizeObserver(([entry]) => {
      apply(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [viewport.width, viewport.height, naturalScale]);

  // Autosave. Annotations are the only thing that changes after a capture, and
  // losing them to a forgotten Ctrl+S would defeat the point of the gallery.
  useEffect(() => {
    if (!dirty.current) return;
    const timer = setTimeout(() => {
      void saveAnnotations(meta.id, persistableAnnotations(annotations)).catch((error) =>
        console.error("autosave failed", error),
      );
    }, AUTOSAVE_DELAY);
    return () => clearTimeout(timer);
  }, [meta.id, annotations, dirty]);

  // Keep the history strip's thumbnail showing what this capture actually looks
  // like. Separate from the autosave above, and far lazier, because the
  // annotations are the data and the thumbnail is only decoration.
  useCaptureThumbnail({
    captureId: meta.id,
    stageRef,
    overlayLayerRef,
    selectedIds,
    annotations,
    dirty,
  });

  /**
   * The debounce timer above is only cleared, never flushed, when it is
   * superseded - so an edit made in the last `AUTOSAVE_DELAY` milliseconds
   * before switching captures would otherwise be silently dropped. This
   * flushes it instead, on the same switch (or on closing the editor).
   *
   * `pending` is kept in step by its own effect rather than assigned inline
   * during render. The editor now stays mounted across a switch, so there is
   * a render with the *new* capture's `meta.id` but the *old* one's
   * `annotations` - state has not caught up yet - and every cleanup in a
   * commit runs before every effect body in it. Writing the ref from render
   * would beat that ordering and leave the flush below reading the new id
   * paired with the old annotations. An effect body, run only once the
   * cleanup just below has already fired, cannot.
   */
  const pending = useRef({ id: meta.id, annotations });
  useEffect(() => {
    pending.current = { id: meta.id, annotations };
  });

  useEffect(() => {
    return () => {
      if (!dirty.current) return;
      void saveAnnotations(
        pending.current.id,
        persistableAnnotations(pending.current.annotations),
      ).catch((error) => console.error("final save failed", error));
    };
  }, [meta.id, dirty]);

  // Keep the transformer bound to the selection. A single rectangular object gets
  // resize handles; a multi-selection only gets a bounding box, because scaling
  // several unrelated shapes at once produces nonsense.
  useEffect(() => {
    const transformer = transformerRef.current;
    const layer = contentLayerRef.current;
    if (!transformer || !layer) return;

    if (cropping) {
      const node = crop ? layer.findOne(`#${crop.id}`) : undefined;
      transformer.nodes(node ? [node] : []);
      transformer.resizeEnabled(true);
      transformer.padding(0);
      transformer.getLayer()?.batchDraw();
      return;
    }

    const nodes = selected
      .filter(isSelectable)
      .map((annotation) => layer.findOne(`#${annotation.id}`))
      .filter((node): node is Konva.Node => Boolean(node));

    const resizable = selected.length === 1 && RESIZABLE.has(selected[0].type);
    // Neither text nor a step badge is resizable, so both used to get no
    // transformer at all - and so no sign of being selected. Attach either for
    // the border alone, with resize off so no anchors appear: just an outline
    // saying "this is the one you picked".
    const singleBorderOnly =
      selected.length === 1 && (selected[0].type === "text" || selected[0].type === "step");
    transformer.nodes(selected.length > 1 || resizable || singleBorderOnly ? nodes : []);
    transformer.resizeEnabled(resizable);
    // Padding only for the border-only case. A shape already has its own
    // outline, and offsetting the transformer border off it just draws a
    // second border beside the first.
    transformer.padding(singleBorderOnly ? 3 : 0);
    transformer.getLayer()?.batchDraw();
  }, [selected, annotations, cropping, crop]);

  /* ---------- pasting ---------- */

  const addPastedImage = useCallback(
    (pasted: PastedImage, at?: { x: number; y: number }) => {
      const id = createId();
      const box = placeInViewport(pasted, viewport, at);

      setExternalImages((previous) => new Map(previous).set(id, pasted.source));
      add({ id, type: "image", source: { kind: "external" }, ...box });
      setTool("select");
    },
    [add, viewport],
  );

  const pasteFromClipboard = useCallback(
    async (at?: { x: number; y: number }) => {
      try {
        const pasted = await readClipboardImage();
        if (!pasted) {
          onNotify("Nothing to paste");
          return;
        }
        addPastedImage(pasted, at);
        // Pasted pixels are session-only, so say so once rather than letting it
        // be discovered after a reload.
        onNotify("Image pasted - it will be flattened on export");
      } catch (error) {
        onNotify(`Paste failed: ${error}`);
      }
    },
    [addPastedImage, onNotify],
  );

  // Fetch any foreign capture a cut-out points at, once each.
  useEffect(() => {
    const wanted = new Set<string>();
    for (const annotation of annotations) {
      if (annotation.type !== "image" || annotation.source.kind !== "capture") continue;
      const id = annotation.source.captureId;
      if (id && id !== meta.id && !sourceImages.has(id) && !loadingSources.current.has(id)) {
        wanted.add(id);
      }
    }
    if (wanted.size === 0) return;

    for (const id of wanted) loadingSources.current.add(id);
    let cancelled = false;

    void (async () => {
      for (const id of wanted) {
        try {
          const image = await loadImageFromBlob(await readCaptureImage(id));
          if (cancelled) return;
          setSourceImages((previous) => new Map(previous).set(id, image));
        } catch (error) {
          // The source capture may since have been deleted; the piece simply
          // will not draw, which ImageObject already handles.
          console.error("could not load source capture", id, error);
        } finally {
          loadingSources.current.delete(id);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [annotations, meta.id, sourceImages]);

  // Fetch the pixels of any cut-out piece, once each. A piece cut in this
  // session is already in the map, so this only runs for a reopened capture.
  useEffect(() => {
    const wanted = new Map<string, string>();
    for (const annotation of annotations) {
      if (annotation.type !== "image" || annotation.source.kind !== "piece") continue;
      const { pieceId, captureId } = annotation.source;
      if (!pieceImages.has(pieceId) && !loadingPieces.current.has(pieceId)) {
        wanted.set(pieceId, captureId);
      }
    }
    if (wanted.size === 0) return;

    for (const pieceId of wanted.keys()) loadingPieces.current.add(pieceId);
    let cancelled = false;

    void (async () => {
      for (const [pieceId, captureId] of wanted) {
        try {
          const image = await loadImageFromBlob(await readCapturePiece(captureId, pieceId));
          if (cancelled) return;
          setPieceImages((previous) => new Map(previous).set(pieceId, image));
        } catch (error) {
          // The file may be gone - a capture deleted from under a copy of its
          // piece. ImageObject renders nothing rather than throwing.
          console.error("could not load cut-out", pieceId, error);
        } finally {
          loadingPieces.current.delete(pieceId);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [annotations, pieceImages]);

  /**
   * Flatten a rectangle of the picture exactly as it currently looks.
   *
   * Cut has to take the annotations with it - cutting a marked-up screenshot and
   * getting bare pixels back is not what the tool appears to do. That means a
   * genuine rasterisation, so the same two precautions as `exportBlob` apply:
   * the overlay layer is hidden, and the selection is cleared through
   * `flushSync` because an arrow's endpoint handles live on the content layer
   * and would otherwise be baked into the piece.
   */
  const rasterizeRegion = useCallback(
    (bounds: RectBounds): HTMLCanvasElement | null => {
      const stage = stageRef.current;
      if (!stage) return null;

      const overlay = overlayLayerRef.current;
      const previousSelection = selectedIds;
      flushSync(() => setSelectedIds([]));
      overlay?.hide();

      try {
        // Read the scale off the stage for the same reason `exportBlob` does:
        // it is what was actually rendered, whatever the state says.
        const scale = stage.scaleX() || 1;
        return withoutCutChrome(stage, () =>
          stage.toCanvas({
            // Konva wants absolute stage coordinates; annotations are in image
            // coordinates, which the viewport offset sits between.
            x: (bounds.x - viewport.x) * scale,
            y: (bounds.y - viewport.y) * scale,
            width: bounds.width * scale,
            height: bounds.height * scale,
            // Undo the fit-to-window scale so the piece is cut at the capture's
            // native resolution rather than at screen resolution.
            pixelRatio: 1 / scale,
          }),
        );
      } finally {
        overlay?.show();
        setSelectedIds(previousSelection);
      }
    },
    [selectedIds, setSelectedIds, viewport.x, viewport.y],
  );

  /**
   * Flatten just the given objects, on a transparent background.
   *
   * What Copy hands to other applications. The in-app clipboard carries live
   * objects, which nothing outside this app can read - so without this a cut
   * copied here pasted fine back into a capture and as nothing anywhere else.
   *
   * Only the objects themselves, not the picture behind them: that is what was
   * selected, and for a cut-out it is exactly the piece. Each node draws itself
   * into the same rectangle, in stacking order, so overlapping objects composite
   * the way they look on the canvas. The same precautions as `rasterizeRegion`
   * keep the selection chrome and the marching ants out of the pixels.
   */
  const rasterizeObjects = useCallback(
    (ids: string[]): HTMLCanvasElement | null => {
      const stage = stageRef.current;
      const layer = contentLayerRef.current;
      if (!stage || !layer) return null;

      const wanted = new Set(ids);
      const previousSelection = selectedIds;
      flushSync(() => setSelectedIds([]));

      try {
        return withoutCutChrome(stage, () => {
          const nodes = annotations
            .filter((annotation) => wanted.has(annotation.id))
            .map((annotation) => layer.findOne(`#${annotation.id}`))
            .filter((node): node is Konva.Node => Boolean(node?.isVisible()));
          if (nodes.length === 0) return null;

          // Bounds in image pixels, widened to whole pixels so a stroke or an
          // arrow head is never clipped by a fraction. A cut-out is already on
          // whole pixels, so it comes out at exactly its own size.
          let left = Infinity;
          let top = Infinity;
          let right = -Infinity;
          let bottom = -Infinity;
          for (const node of nodes) {
            const box = node.getClientRect({ relativeTo: layer });
            left = Math.min(left, box.x);
            top = Math.min(top, box.y);
            right = Math.max(right, box.x + box.width);
            bottom = Math.max(bottom, box.y + box.height);
          }
          left = Math.floor(left);
          top = Math.floor(top);
          const width = Math.ceil(right) - left;
          const height = Math.ceil(bottom) - top;
          if (width <= 0 || height <= 0) return null;

          // Konva wants absolute stage coordinates, which the layer's viewport
          // offset and the fit-to-window scale sit between; `pixelRatio` undoes
          // the scale so the copy is at the capture's native resolution.
          const scale = stage.scaleX() || 1;
          const region = {
            x: (left + layer.x()) * scale,
            y: (top + layer.y()) * scale,
            width: width * scale,
            height: height * scale,
            pixelRatio: 1 / scale,
          };
          if (nodes.length === 1) return nodes[0].toCanvas(region);

          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const context = canvas.getContext("2d");
          if (!context) return null;
          for (const node of nodes) context.drawImage(node.toCanvas(region), 0, 0);
          return canvas;
        });
      } finally {
        setSelectedIds(previousSelection);
      }
    },
    [annotations, selectedIds, setSelectedIds],
  );

  /* ---------- object clipboard ---------- */


  const copySelection = useCallback(
    (ids: string[]) => {
      const items = annotations.filter(
        (annotation) => ids.includes(annotation.id) && isSelectable(annotation),
      );
      if (items.length === 0) return;

      // Carry the pixels of any session-only images along with the objects,
      // otherwise pasting them into another capture yields empty frames.
      const images = new Map<string, CanvasImageSource>();
      for (const item of items) {
        // A cut-out's pixels travel too. Pasted into another capture it needs a
        // file of its own there, and this editor is unmounted the moment the
        // capture changes - so the pixels have to be taken along now.
        const pixels =
          externalImages.get(item.id) ??
          (item.type === "image" && item.source.kind === "piece"
            ? pieceImages.get(item.source.pieceId)
            : undefined);
        if (pixels) images.set(item.id, pixels);
      }

      // Stamp the origin on anything saved before `captureId` existed. Without
      // it the copy would mean "this rectangle of whatever is open" once pasted
      // somewhere else.
      const copies = items.map((item) => {
        const copy = structuredClone(item);
        if (copy.type === "image" && copy.source.kind === "capture" && !copy.source.captureId) {
          copy.source.captureId = meta.id;
        }
        return copy;
      });

      onClipboardChange({ annotations: copies, images });
      const copied = items.length > 1 ? `Copied ${items.length} objects` : "Copied";
      onNotify(copied);

      // The same objects as a picture on the system clipboard, so they paste
      // into other applications too. Pasting back in here still takes the live
      // objects above, which win over the system clipboard. Rasterised now,
      // while the objects are still on screen as they were copied.
      const canvas = rasterizeObjects(items.map((item) => item.id));
      if (!canvas) return;
      canvas.toBlob((blob) => {
        if (!blob) return;
        void blob
          .arrayBuffer()
          .then((buffer) => writeImage(new Uint8Array(buffer)))
          .catch((error) => {
            console.error("could not copy objects to the system clipboard", error);
            onNotify(`${copied} - but not for other apps: ${error}`);
          });
      }, "image/png");
    },
    [
      annotations,
      externalImages,
      pieceImages,
      meta.id,
      onClipboardChange,
      onNotify,
      rasterizeObjects,
    ],
  );

  /**
   * The selected fresh cuts nobody has touched, and the holes they made.
   *
   * A piece still sitting on its own hole is showing the picture back to
   * itself: the capture looks untouched, but it carries two objects that cancel
   * each other out, and a stray drag later would tear a white rectangle into
   * it. Anything that amounts to walking away from such a cut should take the
   * pair with it - clicking elsewhere does, and so does pasting, which is just
   * as much a decision to do something else instead.
   */
  const unmovedCutIds = useCallback((): Set<string> => {
    const doomed = new Set<string>();
    for (const annotation of annotations) {
      if (!selectedIds.includes(annotation.id) || !isUnmovedPiece(annotation)) continue;
      doomed.add(annotation.id);
      if (
        annotation.type === "image" &&
        annotation.source.kind === "piece" &&
        annotation.source.holeId
      ) {
        doomed.add(annotation.source.holeId);
      }
    }
    return doomed;
  }, [annotations, selectedIds]);

  /**
   * Paste the copied objects, with their top-left corner at `at` when given
   * (right-click "Paste here") or nudged off the originals otherwise.
   */
  const pasteObjects = useCallback(
    (at?: { x: number; y: number }) => {
      const items = clipboard.annotations;
      if (items.length === 0) return false;

      const left = Math.min(...items.map((item) => item.x));
      const top = Math.min(...items.map((item) => item.y));
      const nudge = 16 * unit;
      const dx = at ? at.x - left : nudge;
      const dy = at ? at.y - top : nudge;

      const copies: Annotation[] = [];
      const extraImages = new Map<string, CanvasImageSource>();
      const newPieces = new Map<
        string,
        { pixels: CanvasImageSource; width: number; height: number }
      >();

      for (const item of items) {
        const copy = { ...structuredClone(item), id: createId(), x: item.x + dx, y: item.y + dy };
        // A pasted copy of a session-only image needs its own entry in the
        // pixel map, or it would render as nothing.
        if (copy.type === "image" && copy.source.kind === "external") {
          const pixels = clipboard.images.get(item.id);
          if (pixels) extraImages.set(copy.id, pixels);
        }

        // A cut-out pasted into a different capture is re-homed: it gets its
        // own piece file here. Sharing the original would leave it pointing at
        // a file the *other* capture is free to prune the moment its own copy
        // is undone or deleted.
        if (
          copy.type === "image" &&
          copy.source.kind === "piece" &&
          copy.source.captureId !== meta.id
        ) {
          const pixels = clipboard.images.get(item.id);
          if (pixels) {
            const pieceId = createId();
            // Keep the original origin so the copy still reads as lifted, and
            // carry no hole: nothing was cut where this one has landed.
            const { origin } = copy.source;
            copy.source = { kind: "piece", captureId: meta.id, pieceId, origin };
            newPieces.set(pieceId, { pixels, width: copy.width, height: copy.height });
          }
          // Without pixels the original reference is kept: it still draws for as
          // long as that file is there, which beats rendering nothing.
        }

        // Whichever capture it landed in, a pasted copy owns no hole. Cloning
        // the annotation carried `holeId` across, which pointed the copy at the
        // white rectangle the *original* cut left behind - so withdrawing the
        // copy would have taken the original's hole out from under it, exposing
        // a cut the user had not touched. Nothing was cut where a paste lands.
        if (copy.type === "image" && copy.source.kind === "piece") {
          delete copy.source.holeId;
        }

        copies.push(copy as Annotation);
      }

      if (extraImages.size > 0) {
        setExternalImages((previous) => new Map([...previous, ...extraImages]));
      }

      if (newPieces.size > 0) {
        setPieceImages((previous) => {
          const next = new Map(previous);
          for (const [pieceId, piece] of newPieces) next.set(pieceId, piece.pixels);
          return next;
        });
        for (const [pieceId, piece] of newPieces) {
          void toPngBlob(piece.pixels, piece.width, piece.height)
            .then((blob) => blob && saveCapturePiece(meta.id, pieceId, blob))
            .catch((error) => console.error("could not store pasted cut-out", error));
        }
      }
      // Withdraw the untouched cut this paste is stepping away from, in the same
      // mutation that adds the copies - so it is one undo step, and so the paste
      // is not computed against a list a separate `replaceAll` had already
      // changed. Left behind, that cut is an invisible piece over a white hole
      // that only shows itself later, as a frame around something the user never
      // moved.
      const doomed = unmovedCutIds();
      const surviving =
        doomed.size > 0
          ? annotations.filter((annotation) => !doomed.has(annotation.id))
          : annotations;

      replaceAll([...surviving, ...copies]);
      setSelectedIds(copies.map((copy) => copy.id));
      return true;
    },
    [annotations, clipboard, meta.id, replaceAll, setSelectedIds, unit, unmovedCutIds],
  );

  /**
   * One paste action for the menu and Cmd+V.
   *
   * Objects copied in-app win, because that is the more recent and more specific
   * intent. Falling through to the system clipboard is what makes "Copy whole
   * image" - and anything copied from another application - pasteable here,
   * including after switching to a different capture.
   */
  const paste = useCallback(
    (at?: { x: number; y: number }) => {
      if (pasteObjects(at)) return;
      void pasteFromClipboard(at);
    },
    [pasteObjects, pasteFromClipboard],
  );

  /**
   * Withdraw a cut that was made and then left alone, on clicking away from it.
   *
   * The reasoning lives on `unmovedCutIds`; pasting withdraws the same pair for
   * the same reason, and does it inside its own mutation so that the two cannot
   * fight over one `annotations` snapshot.
   *
   * Only ever the piece the click is leaving, and only while it is exactly where
   * it was cut - a piece that has been moved by even a pixel is deliberate work
   * and is left alone. One mutation, so undo restores the pair together.
   */
  const abandonUnmovedCut = useCallback(() => {
    const doomed = unmovedCutIds();
    if (doomed.size === 0) return;
    replaceAll(annotations.filter((annotation) => !doomed.has(annotation.id)));
  }, [annotations, replaceAll, unmovedCutIds]);

  /**
   * Move every selected object by the same offset.
   *
   * One mutation rather than one per object, so a key press is a single undo
   * step however many things are selected - and so a held key does not bury the
   * previous state under a hundred of them.
   */
  const nudge = useCallback(
    (dx: number, dy: number) => {
      const moving = new Set(selectedIds);
      replaceAll(
        annotations.map((annotation) =>
          moving.has(annotation.id) && isSelectable(annotation)
            ? { ...annotation, x: annotation.x + dx, y: annotation.y + dy }
            : annotation,
        ),
      );
    },
    [annotations, selectedIds, replaceAll],
  );

  /**
   * Switch tools the way a person does, which always means dropping the
   * selection.
   *
   * Picking up the arrow tool while a box is still selected left its transform
   * handles on screen over a tool that cannot use them. Internal `setTool` calls
   * stay as they are: finishing a cut deliberately selects what it just made.
   */
  const selectTool = useCallback(
    (next: Tool) => {
      abandonUnmovedCut();
      setTool(next);
      setSelectedIds([]);
    },
    [abandonUnmovedCut, setSelectedIds],
  );

  /* ---------- keyboard ---------- */

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Never steal keys while the text editor or a modal is open. Settings
      // is a page laid over the editor, which stays mounted underneath it, so
      // without this Cmd+Z on the Settings page would undo an edit out of sight.
      if (editingId) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      const target = event.target as HTMLElement | null;
      if (target && ["INPUT", "TEXTAREA"].includes(target.tagName)) return;

      const key = shortcutKey(event);

      // Zoom, on the combinations every other app uses. `=` as well as `+`,
      // because the key is only a plus with Shift held and nobody holds it.
      if (event.metaKey || event.ctrlKey) {
        if (key === "=" || key === "+") {
          event.preventDefault();
          zoomAbout(zoom * ZOOM_STEP);
          return;
        }
        if (key === "-" || key === "_") {
          event.preventDefault();
          zoomAbout(zoom / ZOOM_STEP);
          return;
        }
        if (key === "0") {
          event.preventDefault();
          zoomAbout(1);
          return;
        }
      }

      // Undo/redo. Cmd+Shift+Z is the mac redo; Ctrl+Y is the Windows one.
      if ((event.metaKey || event.ctrlKey) && key === "z") {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && key === "y") {
        event.preventDefault();
        redo();
        return;
      }

      if ((event.metaKey || event.ctrlKey) && key === "c") {
        event.preventDefault();
        copySelection(selectedIds);
        return;
      }

      if ((event.metaKey || event.ctrlKey) && key === "v") {
        event.preventDefault();
        paste();
        return;
      }

      if ((event.metaKey || event.ctrlKey) && key === "a") {
        event.preventDefault();
        setSelectedIds(annotations.filter(isSelectable).map((annotation) => annotation.id));
        return;
      }

      // Confirm or discard the crop box, the way Photos does. Checked ahead of
      // the plain Escape handling below, or leaving crop mode this way would
      // also fall through to clearing the selection and abandoning a cut.
      if (cropping) {
        if (event.key === "Enter") {
          event.preventDefault();
          applyCrop();
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          cancelCrop();
          return;
        }
      }

      if (event.key === "Escape") {
        // Escape dismisses the menu first, before touching the selection.
        if (menu) {
          setMenu(null);
          return;
        }
        abandonUnmovedCut();
        setSelectedIds([]);
        setTool("select");
        return;
      }

      if ((event.key === "Delete" || event.key === "Backspace") && selectedIds.length > 0) {
        event.preventDefault();
        remove(selectedIds);
        return;
      }

      // Arrow keys nudge the selection. Held down they repeat, which is the
      // point: it is how you line something up by eye without fighting the
      // mouse. Shift covers distance.
      const NUDGE: Record<string, [number, number]> = {
        ArrowLeft: [-1, 0],
        ArrowRight: [1, 0],
        ArrowUp: [0, -1],
        ArrowDown: [0, 1],
      };
      const direction = NUDGE[event.key];
      if (direction && selectedIds.length > 0 && !event.metaKey && !event.ctrlKey) {
        // Otherwise the whole page scrolls under the picture.
        event.preventDefault();
        const step = (event.shiftKey ? 10 : 1) * unit;
        nudge(direction[0] * step, direction[1] * step);
        return;
      }

      const shortcut = SHORTCUTS[key];
      if (shortcut && !event.metaKey && !event.ctrlKey) selectTool(shortcut);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    editingId,
    selectedIds,
    menu,
    annotations,
    remove,
    setSelectedIds,
    paste,
    copySelection,
    undo,
    redo,
    nudge,
    selectTool,
    abandonUnmovedCut,
    unit,
    cropping,
    applyCrop,
    cancelCrop,
    zoom,
    zoomAbout,
  ]);

  /* ---------- pointer ---------- */

  /**
   * Pointer position in image pixels.
   *
   * Read off the content layer rather than the stage so the crop offset is
   * already accounted for.
   */
  const pointer = useCallback((): { x: number; y: number } | null => {
    return contentLayerRef.current?.getRelativePointerPosition() ?? null;
  }, []);

  /**
   * The annotation a Konva node belongs to, or null for the background.
   *
   * Walks up the tree because the node under the cursor is often an inner part
   * of a shape - the `Arrow` inside an arrow's Group, or a badge's `Circle` -
   * and only the outermost node carries the annotation id.
   */
  const annotationIdAt = useCallback(
    (node: Konva.Node | null): string | null => {
      const ids = new Set(annotations.filter(isSelectable).map((annotation) => annotation.id));
      for (let current = node; current; current = current.getParent()) {
        const id = current.id();
        if (id && ids.has(id)) return id;
      }
      return null;
    },
    [annotations],
  );

  const onStageMouseDown = (event: Konva.KonvaEventObject<MouseEvent>) => {
    // Konva fires mousedown for every button. Without this, a right-click would
    // begin drawing a shape underneath the context menu, and would clear the
    // selection before the menu had a chance to act on it.
    if (event.evt.button !== 0) return;

    // Selection chrome is not canvas. Transformer anchors live on the overlay
    // layer and carry no annotation id, so without this they fall through to the
    // "empty space" branch below, which clears the selection and detaches the
    // transformer the instant you grab a handle - making resize impossible for
    // every resizable type.
    if (event.target.getLayer() === overlayLayerRef.current) return;

    // The crop box itself is content-layer, not overlay, and while cropping
    // `tool` stays `"crop"` for as long as the box is open to adjustment - so
    // without this, a mousedown meant to *move* the box instead fell through
    // to the `tool !== "select"` branch below and started drawing a brand new
    // crop from that point, replacing the one just drawn with a small one
    // pinned to the click. `annotationIdAt` cannot be reused here: it deliberately
    // excludes the crop annotation, via `isSelectable`, from ordinary click
    // selection. Letting the event through (rather than handling it) is what
    // lets the Rect's own `draggable` take the mousedown as the start of a drag.
    if (cropping && crop) {
      for (let node: Konva.Node | null = event.target; node; node = node.getParent()) {
        if (node.id() === crop.id) return;
      }
    }

    const position = pointer();
    if (!position) return;

    if (tool !== "select") {
      setDraft({ tool, startX: position.x, startY: position.y, x: position.x, y: position.y });
      return;
    }

    const id = annotationIdAt(event.target);
    if (id) {
      select(id, event.evt.shiftKey);
      return;
    }

    // Empty space: start a marquee. Shift keeps whatever is already selected.
    if (!event.evt.shiftKey) {
      abandonUnmovedCut();
      setSelectedIds([]);
    }
    setDraft({ tool: "marquee", startX: position.x, startY: position.y, ...position });
  };

  /** Pointer position in image pixels, from a raw DOM event, clamped to the image.
   *
   * Used while dragging because the pointer routinely leaves the canvas - which
   * is exactly what happens when you drag a crop out to the edge of the picture.
   */
  const toImagePoint = useCallback(
    (event: MouseEvent) => {
      const container = stageRef.current?.container();
      if (!container) return null;
      const rect = container.getBoundingClientRect();
      const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), max);
      return {
        x: clamp((event.clientX - rect.left) / viewScale + viewport.x, meta.width),
        y: clamp((event.clientY - rect.top) / viewScale + viewport.y, meta.height),
      };
    },
    [viewScale, viewport.x, viewport.y, meta.width, meta.height],
  );

  /** Ids of annotations whose rendered bounds intersect `bounds`. */
  const idsWithin = (bounds: RectBounds): string[] => {
    const layer = contentLayerRef.current;
    if (!layer) return [];

    return annotations.filter(isSelectable).reduce<string[]>((ids, annotation) => {
      const node = layer.findOne(`#${annotation.id}`);
      if (!node) return ids;
      // Ask Konva for the real rendered box - it accounts for stroke, arrow
      // heads and text metrics, which we would otherwise have to reimplement.
      const box = node.getClientRect({ relativeTo: layer });
      if (rectsIntersect(bounds, box)) ids.push(annotation.id);
      return ids;
    }, []);
  };

  const finishDraft = (draft: Draft) => {
    const bounds = draftBounds(draft);
    const { startX, startY, x, y } = draft;
    const currentTool = draft.tool;
    setDraft(null);

    if (currentTool === "marquee") {
      const hits = idsWithin(bounds);
      setSelectedIds((previous) => Array.from(new Set([...previous, ...hits])));
      return;
    }

    switch (currentTool) {
      // A line is an arrow with the head turned off - same object, same
      // endpoint handles. See `ArrowAnnotation.heads`.
      case "arrow":
      case "line": {
        if (Math.hypot(x - startX, y - startY) < MIN_DRAW) return;
        add({
          id: createId(),
          type: "arrow",
          x: startX,
          y: startY,
          points: [0, 0, x - startX, y - startY],
          stroke: style.color,
          strokeWidth,
          ...(currentTool === "line" ? { heads: "none" as const } : {}),
        });
        return;
      }
      case "rect": {
        if (bounds.width < MIN_DRAW || bounds.height < MIN_DRAW) return;
        add({ id: createId(), type: "rect", ...bounds, stroke: style.color, strokeWidth });
        return;
      }
      case "roundRect": {
        if (bounds.width < MIN_DRAW || bounds.height < MIN_DRAW) return;
        add({
          id: createId(),
          type: "rect",
          ...bounds,
          stroke: style.color,
          strokeWidth,
          cornerRadius: roundRectRadius(bounds),
        });
        return;
      }
      case "highlight": {
        if (bounds.width < MIN_DRAW || bounds.height < MIN_DRAW) return;
        add({ id: createId(), type: "highlight", ...bounds, fill: style.highlightColor });
        return;
      }
      case "ellipse": {
        if (bounds.width < MIN_DRAW || bounds.height < MIN_DRAW) return;
        add({ id: createId(), type: "ellipse", ...bounds, stroke: style.color, strokeWidth });
        return;
      }
      case "star":
      case "hexagon": {
        if (bounds.width < MIN_DRAW || bounds.height < MIN_DRAW) return;
        add({
          id: createId(),
          type: "polygon",
          ...bounds,
          shape: currentTool,
          stroke: style.color,
          strokeWidth,
        });
        return;
      }
      case "bubble": {
        if (bounds.width < MIN_DRAW || bounds.height < MIN_DRAW) return;
        add({ id: createId(), type: "bubble", ...bounds, stroke: style.color, strokeWidth });
        return;
      }
      case "blur": {
        if (bounds.width < MIN_DRAW || bounds.height < MIN_DRAW) return;
        // Level 20 is the default the slider opens on; see `blurStrength` for
        // why that reproduces the old fixed value.
        add({
          id: createId(),
          type: "blur",
          ...bounds,
          mode: "blur",
          strength: blurStrength(20, unit),
        });
        return;
      }
      case "crop": {
        if (bounds.width < MIN_DRAW || bounds.height < MIN_DRAW) return;
        // Only ever one crop: replace any previous one rather than stacking.
        const id = crop?.id ?? createId();
        replaceAll([
          ...annotations.filter((annotation) => annotation.type !== "crop"),
          { id, type: "crop", ...bounds },
        ]);
        // Stay in crop mode, like Photos does: the box just drawn is a
        // proposal, not yet applied. It can still be dragged and resized from
        // any edge - see the Transformer effect - until Apply or Enter commits
        // it, or Cancel or Escape throws it away and restores whatever crop
        // was there before crop mode was entered.
        return;
      }
      case "cut": {
        if (bounds.width < MIN_DRAW || bounds.height < MIN_DRAW) return;
        // Paint's cut: the piece lifts out and the area it left turns white.
        // The piece starts exactly over its source, so nothing appears to move
        // until you drag it - which is precisely the behaviour being copied.
        //
        // Both objects are added in one call so they are a single undo step, and
        // the hole is appended first so it sits underneath the piece.
        const holeId = createId();
        const pieceId = createId();

        // Snapped to whole image pixels, and the *same* rectangle is used for
        // the raster, the hole and the piece. A cut copies pixels rather than
        // describing a shape, so a fractional rectangle would have it resampled
        // on the way out and rescaled on the way back in - see `snapToPixels`.
        const cut = snapToPixels(bounds);

        // Snapshot *before* the hole and the piece are added, or the cut would
        // contain the white rectangle it is about to leave behind.
        const canvas = rasterizeRegion(cut);
        if (!canvas) return;

        // The canvas is a valid image source in its own right, so the piece
        // draws immediately - no encode, no round trip, no flicker.
        setPieceImages((previous) => new Map(previous).set(pieceId, canvas));
        canvas.toBlob((blob) => {
          if (!blob) return;
          void saveCapturePiece(meta.id, pieceId, blob).catch((error) => {
            // The piece still works for this session; it just will not come
            // back after a reopen, which the user should know about.
            console.error("could not store cut-out", error);
            onNotify("Cut-out could not be saved - it will be lost on reopen");
          });
        }, "image/png");

        replaceAll([
          ...annotations,
          { id: holeId, type: "fill", ...cut, fill: "#ffffff" },
          {
            id: pieceId,
            type: "image",
            ...cut,
            source: {
              kind: "piece",
              captureId: meta.id,
              pieceId,
              origin: { x: cut.x, y: cut.y },
              holeId,
            },
          },
        ]);
        setSelectedIds([pieceId]);
        setTool("select");
        return;
      }
      case "ocr": {
        if (bounds.width < MIN_DRAW || bounds.height < MIN_DRAW) return;

        // Read the picture *as it looks*, like Cut does. Reading the original
        // pixels instead would let OCR see straight through a blur that was put
        // there to hide something - the one place where being faithful to the
        // stored image would be a privacy bug rather than a feature.
        const canvas = rasterizeRegion(bounds);
        if (!canvas) return;

        setTool("select");
        onNotify("Reading text...");
        canvas.toBlob((blob) => {
          if (!blob) return;
          void (async () => {
            // Reading and copying are reported separately. Wrapping both in one
            // catch blamed OCR for a clipboard failure, which sent an entirely
            // correct recognition off to be debugged as a broken one.
            let lines;
            try {
              lines = await recognizeText(blob);
            } catch (error) {
              onNotify(`Could not read text: ${error}`);
              return;
            }

            if (lines.length === 0) {
              onNotify("No text found there");
              return;
            }

            // Shown rather than copied: OCR is good but not perfect, and a
            // mistake handed straight to the clipboard is only discovered after
            // it has been pasted somewhere.
            setFound({
              lines: lines.map((line) => line.text),
              title: "Text found",
              hint: `${lines.length} ${lines.length === 1 ? "line" : "lines"} — edit before copying if anything is wrong`,
            });
          })();
        }, "image/png");
        return;
      }
      case "scan": {
        if (bounds.width < MIN_DRAW || bounds.height < MIN_DRAW) return;

        // Same region treatment as OCR, for the same reason: a code covered by
        // a blur must stay unreadable, and reading the stored pixels instead
        // would decode straight through it.
        const canvas = rasterizeRegion(bounds);
        if (!canvas) return;

        setTool("select");
        onNotify("Scanning...");
        void (async () => {
          let codes;
          try {
            codes = await scanCanvas(canvas);
          } catch (error) {
            onNotify(`Could not scan that: ${error}`);
            return;
          }

          if (codes.length === 0) {
            onNotify("No barcode or QR code found there");
            return;
          }

          const formats = [...new Set(codes.map((code) => formatLabel(code.format)))];
          setFound({
            lines: codes.map((code) => code.text),
            title: codes.length === 1 ? "Code found" : `${codes.length} codes found`,
            // The symbology is worth stating: it is the quickest way to tell a
            // payload that decoded oddly from one that is simply odd.
            hint: `${formats.join(", ")} — check the contents before using them`,
          });
        })();
        return;
      }
      case "step": {
        add({
          id: createId(),
          type: "step",
          x: startX,
          y: startY,
          radius: 18 * unit,
          fill: style.color,
        });
        return;
      }
      case "text": {
        const id = createId();
        // Dragging a box makes the text wrap inside it, the way Paint does.
        // Clicking just places a label that grows with what is typed.
        const dragged = bounds.width >= MIN_DRAW && bounds.height >= MIN_DRAW;
        add({
          id,
          type: "text",
          x: dragged ? bounds.x : startX,
          y: dragged ? bounds.y : startY,
          text: "Text",
          fontSize: style.fontSize,
          fill: style.color,
          ...(style.textBackground ? { background: TEXT_BACKGROUND } : {}),
          ...(dragged ? { boxWidth: bounds.width } : {}),
        });
        setEditingId(id);
        setTool("select");
        return;
      }
      default:
        return;
    }
  };

  /**
   * Track the drag on `window`, not on the stage.
   *
   * Konva only sees events over its own canvas, so releasing the button past the
   * edge of the picture would never finish the shape and would leave the draft
   * stuck on screen. Cropping in particular almost always ends outside the image.
   */
  const finishRef = useRef(finishDraft);
  finishRef.current = finishDraft;
  const toImagePointRef = useRef(toImagePoint);
  toImagePointRef.current = toImagePoint;
  const draftRef = useRef(draft);
  draftRef.current = draft;

  // Registered once, for the whole life of the editor, rather than switched on
  // when a draft appears. Attaching them inside a `draft !== null` effect looks
  // tidier but loses the race: the effect only runs after React has re-rendered
  // from the mousedown, so a quick click - which is the entire interaction for
  // the step and text tools - can deliver its mouseup before they exist.
  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      if (!draftRef.current) return;
      const point = toImagePointRef.current(event);
      if (!point) return;
      setDraft((previous) => (previous ? { ...previous, ...point } : previous));
    };

    const onUp = (event: MouseEvent) => {
      const current = draftRef.current;
      if (!current) return;
      draftRef.current = null;
      const point = toImagePointRef.current(event);
      finishRef.current(point ? { ...current, ...point } : current);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  /* ---------- dragging a multi-selection ---------- */

  /**
   * Konva drags one node at a time, so moving a multi-selection means mirroring
   * the dragged node's delta onto the others. The mirrored nodes are moved
   * imperatively during the drag and only committed to state on drop, which
   * keeps a 20-object drag smooth.
   */
  const groupDrag = useRef<{
    leader: Konva.Node;
    startX: number;
    startY: number;
    followers: { id: string; node: Konva.Node; x: number; y: number }[];
  } | null>(null);

  const onLayerDragStart = (event: Konva.KonvaEventObject<DragEvent>) => {
    const layer = contentLayerRef.current;
    const id = annotationIdAt(event.target);
    if (!layer || !id || selectedIds.length < 2 || !selectedIds.includes(id)) return;

    const leader = layer.findOne(`#${id}`);
    if (!leader) return;

    const followers = selectedIds
      .filter((other) => other !== id)
      .map((other) => {
        const node = layer.findOne(`#${other}`);
        return node ? { id: other, node, x: node.x(), y: node.y() } : null;
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

    groupDrag.current = { leader, startX: leader.x(), startY: leader.y(), followers };
  };

  const onLayerDragMove = () => {
    const drag = groupDrag.current;
    if (!drag) return;

    const dx = drag.leader.x() - drag.startX;
    const dy = drag.leader.y() - drag.startY;
    for (const follower of drag.followers) {
      follower.node.position({ x: follower.x + dx, y: follower.y + dy });
    }
  };

  const onLayerDragEnd = () => {
    const drag = groupDrag.current;
    groupDrag.current = null;
    if (!drag) return;

    const dx = drag.leader.x() - drag.startX;
    const dy = drag.leader.y() - drag.startY;
    for (const follower of drag.followers) {
      update(follower.id, { x: follower.x + dx, y: follower.y + dy } as Partial<Annotation>);
    }
  };

  /**
   * Size the text box to exactly what it contains.
   *
   * A textarea has no intrinsic sizing, so left alone it draws a fixed default
   * rectangle whatever is typed into it. Collapsing it first is what makes
   * `scrollWidth`/`scrollHeight` report the content rather than the box that was
   * already there, so it shrinks as well as grows.
   */
  /** Padding a text annotation draws with, in image pixels. */
  const textPad = (annotation: { background?: string }) =>
    annotation.background ? TEXT_PADDING * unit : 0;

  const fitTextEditor = (node: HTMLTextAreaElement, boxWidth?: number) => {
    // A dragged box keeps the width it was given and only grows downwards, so
    // the wrap points stay where the user put them. A clicked one tracks its
    // content in both directions.
    if (boxWidth === undefined) {
      node.style.width = "0px";
      // A little slack, or the caret sits on the boundary and scrolls the box.
      node.style.width = `${node.scrollWidth + 2}px`;
    }
    node.style.height = "0px";
    node.style.height = `${node.scrollHeight}px`;
  };

  /* ---------- export ---------- */

  /**
   * Flatten the stage to a PNG at the capture's native resolution.
   *
   * This is the only point where annotations stop being objects. The stored PNG
   * and JSON are untouched.
   */
  const exportBlob = useCallback(async (): Promise<Blob> => {
    const stage = stageRef.current;
    if (!stage) throw new Error("stage is not ready");

    const overlay = overlayLayerRef.current;
    const previousSelection = selectedIds;

    // Hiding the overlay layer takes care of the transformer, but an arrow's
    // endpoint handles are drawn on the content layer. `flushSync` forces the
    // deselect to render *before* we rasterize, so they never reach the export.
    //
    // Leaving crop mode matters just as much: while it is active the stage shows
    // the whole image, and exporting from there would silently ignore the crop.
    flushSync(() => {
      setSelectedIds([]);
      setTool("select");
    });
    overlay?.hide();

    try {
      // Read the scale off the stage rather than from `viewScale` state. Leaving
      // crop mode above changes the viewport, and the state that describes it is
      // only recomputed in a layout effect - so `viewScale` can still hold the
      // previous value at this exact moment. `stage.scaleX()` is whatever was
      // actually rendered, which makes the output exactly viewport-sized either way.
      const scale = stage.scaleX() || 1;
      const dataUrl = withoutCutChrome(stage, () =>
        stage.toDataURL({ pixelRatio: 1 / scale, mimeType: "image/png" }),
      );
      const response = await fetch(dataUrl);
      return await response.blob();
    } finally {
      overlay?.show();
      setSelectedIds(previousSelection);
    }
  }, [viewScale, selectedIds, setSelectedIds]);

  const editing = annotations.find(
    (annotation) => annotation.id === editingId && annotation.type === "text",
  );

  const onStageContextMenu = (event: Konva.KonvaEventObject<PointerEvent>) => {
    // Suppress the webview's own menu ("Reload", "Inspect Element", ...).
    event.evt.preventDefault();

    const targetId = annotationIdAt(event.target);
    // Right-clicking a shape selects it too, the way every other editor behaves -
    // otherwise "Delete" in the menu would act on something that isn't highlighted.
    // An existing multi-selection is kept so it can be acted on in one go.
    if (targetId && !selectedIds.includes(targetId)) select(targetId, false);

    const point = pointer() ?? { x: 0, y: 0 };

    setMenu({
      x: event.evt.clientX,
      y: event.evt.clientY,
      imageX: point.x,
      imageY: point.y,
      targetId,
    });
  };

  const runAndClose = (action: (blob: Blob) => Promise<void>) => {
    setMenu(null);
    void exportBlob().then(action);
  };

  /* ---------- style controls ---------- */

  /** Set the colour for anything selected that has one, and for the next shape. */
  // Highlight keeps a separate colour from shapes, so picking green for a
  // highlighter does not turn every future box green too.
  const highlightContext = tool === "highlight" || single?.type === "highlight";

  const applyColor = (color: string) => {
    setStyle((previous) =>
      highlightContext ? { ...previous, highlightColor: color } : { ...previous, color },
    );
    for (const annotation of selected) {
      const patch = colorPatch(annotation, color);
      if (patch) update(annotation.id, patch);
    }
  };

  const applyFontSize = (fontSize: number) => {
    setStyle((previous) => ({ ...previous, fontSize }));
    for (const annotation of selected) {
      if (annotation.type === "text") update(annotation.id, { fontSize });
    }
  };

  /**
   * Set or clear a badge's numbering anchor.
   *
   * Clearing the field removes the override outright. Typing a value removes
   * it too, if that value is exactly what the badge would already show without
   * one - otherwise a badge left untouched at its already-correct number would
   * silently pin it there, immune to an earlier badge being deleted later.
   */
  const setStepNumber = (id: string, value: number | null) => {
    const annotation = annotations.find((candidate) => candidate.id === id);
    if (!annotation || annotation.type !== "step") return;

    if (value === null) {
      update(id, { number: undefined });
      return;
    }

    const natural = stepNumbers(
      annotations.map((candidate) =>
        candidate.id === id && candidate.type === "step"
          ? { ...candidate, number: undefined }
          : candidate,
      ),
    ).get(id);
    update(id, { number: value === natural ? undefined : value });
  };

  /** Set the blur/pixelate strength for the selected region, as a 1-100 level. */
  const applyBlurLevel = (level: number) => {
    if (single?.type === "blur") update(single.id, { strength: blurStrength(level, unit) });
  };

  // Show the controls' current value from the selection when there is one, so the
  // toolbar reflects what you are looking at rather than what you last picked.
  const activeColor =
    (single && colorOf(single)) ?? (highlightContext ? style.highlightColor : style.color);
  const activeFontSize = single?.type === "text" ? single.fontSize : style.fontSize;
  /** The digit the selected badge actually shows, override or not. */
  const activeStepNumber = single?.type === "step" ? numbers.get(single.id) : undefined;
  // The fallback here is never actually shown - Toolbar only reads this while
  // a blur region is the single selection - but the prop still needs a number.
  const activeBlurLevel = single?.type === "blur" ? blurLevel(single.strength, unit) : 20;
  // Every shape tool draws in a colour, so the picker follows the whole group
  // rather than a list that has to be remembered every time a shape is added.
  const showColor =
    ["text", "arrow", "step"].includes(tool) ||
    isShapeTool(tool) ||
    selected.some((annotation) => colorOf(annotation) !== null);
  const showFontSize = tool === "text" || selected.some((a) => a.type === "text");

  const draggableNow = tool === "select";
  const menuDeletable = menu ? menu.targetId !== null || selectedIds.length > 0 : false;

  /**
   * Text objects the menu applies to.
   *
   * The opaque-plate switch lives here rather than in the toolbar. It is a
   * property of one object, it is not needed often enough to hold a permanent
   * slot, and the row had run out of width - the capture buttons were being
   * drawn over the size picker.
   */
  const menuTexts = menu
    ? annotations.filter(
        (annotation): annotation is Extract<Annotation, { type: "text" }> =>
          annotation.type === "text" &&
          (annotation.id === menu.targetId || selectedIds.includes(annotation.id)),
      )
    : [];
  const menuPlateOn = menuTexts.length > 0 && menuTexts.every((a) => a.background !== undefined);

  return (
    <div className="editor">
      <Toolbar
        tool={tool}
        onToolChange={selectTool}
        disabledTools={canReadText ? undefined : ["ocr"]}
        selected={single}
        hasCrop={Boolean(crop)}
        canUndo={canUndo}
        canRedo={canRedo}
        onUndo={undo}
        onRedo={redo}
        showColor={showColor}
        color={activeColor}
        onColorChange={applyColor}
        favoriteColors={favoriteColors}
        onFavoriteColorsChange={onFavoriteColorsChange}
        showFontSize={showFontSize}
        fontSize={activeFontSize}
        onFontSizeChange={applyFontSize}
        onResetCrop={() => crop && remove([crop.id])}
        onApplyCrop={applyCrop}
        onCancelCrop={cancelCrop}
        onReorderStep={(delta) => single && reorderStep(single.id, delta)}
        stepNumber={activeStepNumber}
        onStepNumberChange={(value) => single && setStepNumber(single.id, value)}
        onToggleBlurMode={() =>
          single?.type === "blur" &&
          update(single.id, {
            mode: single.mode === "blur" ? "pixelate" : "blur",
          } as Partial<BlurAnnotation>)
        }
        blurLevel={activeBlurLevel}
        onBlurLevelChange={applyBlurLevel}
        status={status}
        actions={actions}
      />

      {/* Scrollable only once there is something to scroll to. Left scrollable
          at the fit, a scrollbar appearing would shrink the area, which shrinks
          the fit, which removes the scrollbar - a loop the fit maths cannot
          settle out of. */}
      <div
        className={zoom > 1 ? "canvas-area zoomed" : "canvas-area"}
        ref={containerRef}
        onWheel={onCanvasWheel}
      >
        <div className="canvas-frame" style={{ width: viewport.width * viewScale }}>
          <Stage
            ref={stageRef}
            width={viewport.width * viewScale}
            height={viewport.height * viewScale}
            scaleX={viewScale}
            scaleY={viewScale}
            onMouseDown={onStageMouseDown}
            onContextMenu={onStageContextMenu}
            style={{
              cursor:
                cropping && cropBoxHovered
                  ? "move"
                  : tool === "select"
                    ? "default"
                    : "crosshair",
            }}
          >
            {/* The crop offset lives here, so every annotation coordinate stays
                in unchanged image-pixel space. */}
            <Layer
              ref={contentLayerRef}
              x={-viewport.x}
              y={-viewport.y}
              onDragStart={onLayerDragStart}
              onDragMove={onLayerDragMove}
              onDragEnd={onLayerDragEnd}
            >
              <KonvaImage
                name={BACKGROUND_NAME}
                image={image}
                width={meta.width}
                height={meta.height}
              />

              {annotations.map((annotation) => {
                const isSelected = selectedIds.includes(annotation.id);

                switch (annotation.type) {
                  case "arrow":
                    return (
                      <ArrowShape
                        key={annotation.id}
                        annotation={annotation}
                        selected={isSelected && selected.length === 1}
                        draggable={draggableNow}
                        handleRadius={8 * unit}
                        onChange={(patch) => update(annotation.id, patch)}
                      />
                    );
                  case "rect":
                    return (
                      <Rect
                        key={annotation.id}
                        id={annotation.id}
                        x={annotation.x}
                        y={annotation.y}
                        width={annotation.width}
                        height={annotation.height}
                        stroke={annotation.stroke}
                        strokeWidth={annotation.strokeWidth}
                        // The rounded-box tool stores its own radius; a plain
                        // box has none and keeps the slight softening every box
                        // drawn by this app has always had.
                        cornerRadius={annotation.cornerRadius ?? 4 * unit}
                        draggable={draggableNow}
                        onDragEnd={(event) =>
                          update(annotation.id, { x: event.target.x(), y: event.target.y() })
                        }
                        onTransformEnd={(event) => {
                          const node = event.target;
                          const scaleX = node.scaleX();
                          const scaleY = node.scaleY();
                          node.scaleX(1);
                          node.scaleY(1);
                          update(annotation.id, {
                            x: node.x(),
                            y: node.y(),
                            width: Math.max(8, node.width() * scaleX),
                            height: Math.max(8, node.height() * scaleY),
                          });
                        }}
                      />
                    );
                  case "highlight":
                    return (
                      <Rect
                        key={annotation.id}
                        id={annotation.id}
                        x={annotation.x}
                        y={annotation.y}
                        width={annotation.width}
                        height={annotation.height}
                        fill={annotation.fill}
                        opacity={0.5}
                        // Multiply tints what is under the box instead of covering
                        // it, so text stays dark and legible - a real highlighter.
                        globalCompositeOperation="multiply"
                        cornerRadius={2 * unit}
                        draggable={draggableNow}
                        onDragEnd={(event) =>
                          update(annotation.id, { x: event.target.x(), y: event.target.y() })
                        }
                        onTransformEnd={(event) => {
                          const node = event.target;
                          const scaleX = node.scaleX();
                          const scaleY = node.scaleY();
                          node.scaleX(1);
                          node.scaleY(1);
                          update(annotation.id, {
                            x: node.x(),
                            y: node.y(),
                            width: Math.max(8, node.width() * scaleX),
                            height: Math.max(8, node.height() * scaleY),
                          });
                        }}
                      />
                    );
                  case "ellipse":
                    return (
                      <EllipseShape
                        key={annotation.id}
                        annotation={annotation}
                        draggable={draggableNow}
                        onChange={(patch) => update(annotation.id, patch)}
                      />
                    );
                  case "polygon":
                    return (
                      <PolygonShape
                        key={annotation.id}
                        annotation={annotation}
                        draggable={draggableNow}
                        onChange={(patch) => update(annotation.id, patch)}
                      />
                    );
                  case "bubble":
                    return (
                      <BubbleShape
                        key={annotation.id}
                        annotation={annotation}
                        draggable={draggableNow}
                        onChange={(patch) => update(annotation.id, patch)}
                      />
                    );
                  case "text":
                    return (
                      <TextShape
                        key={annotation.id}
                        annotation={annotation}
                        unit={unit}
                        editing={annotation.id === editingId}
                        draggable={draggableNow}
                        onChange={(patch) => update(annotation.id, patch)}
                        onEdit={() => setEditingId(annotation.id)}
                      />
                    );
                  case "step":
                    return (
                      <StepBadge
                        key={annotation.id}
                        annotation={annotation}
                        number={numbers.get(annotation.id) ?? 1}
                        selected={isSelected}
                        draggable={draggableNow}
                        onChange={(patch) => update(annotation.id, patch)}
                      />
                    );
                  case "blur":
                    return (
                      <BlurRegion
                        key={annotation.id}
                        annotation={annotation}
                        image={image}
                        draggable={draggableNow}
                        onChange={(patch) => update(annotation.id, patch)}
                      />
                    );
                  case "fill":
                    return (
                      <Rect
                        key={annotation.id}
                        id={annotation.id}
                        x={annotation.x}
                        y={annotation.y}
                        width={annotation.width}
                        height={annotation.height}
                        fill={annotation.fill}
                        draggable={draggableNow}
                        onDragEnd={(event) =>
                          update(annotation.id, { x: event.target.x(), y: event.target.y() })
                        }
                        onTransformEnd={(event) => {
                          const node = event.target;
                          const scaleX = node.scaleX();
                          const scaleY = node.scaleY();
                          node.scaleX(1);
                          node.scaleY(1);
                          update(annotation.id, {
                            x: node.x(),
                            y: node.y(),
                            width: Math.max(8, node.width() * scaleX),
                            height: Math.max(8, node.height() * scaleY),
                          });
                        }}
                      />
                    );
                  case "image":
                    return (
                      <ImageObject
                        key={annotation.id}
                        annotation={annotation}
                        captureImage={image}
                        sourceImage={
                          annotation.source.kind === "capture" &&
                          annotation.source.captureId &&
                          annotation.source.captureId !== meta.id
                            ? sourceImages.get(annotation.source.captureId)
                            : undefined
                        }
                        pieceImage={
                          annotation.source.kind === "piece"
                            ? pieceImages.get(annotation.source.pieceId)
                            : undefined
                        }
                        externalImage={externalImages.get(annotation.id)}
                        selected={isSelected}
                        draggable={draggableNow}
                        strokeScale={1 / viewScale}
                        onChange={(patch) => update(annotation.id, patch)}
                      />
                    );
                  case "crop":
                    return (
                      <Rect
                        key={annotation.id}
                        id={annotation.id}
                        x={annotation.x}
                        y={annotation.y}
                        width={annotation.width}
                        height={annotation.height}
                        // Only visible while cropping; the rest of the time the
                        // crop is expressed by what the stage shows at all.
                        stroke={cropping ? "#ffffff" : undefined}
                        strokeWidth={cropping ? 1 / viewScale : 0}
                        // A shape with no fill has no hit area, so without this
                        // the crop box could be resized but never dragged.
                        fill={cropping ? "rgba(255,255,255,0.001)" : undefined}
                        listening={cropping}
                        draggable={cropping}
                        onMouseEnter={() => setCropBoxHovered(true)}
                        onMouseLeave={() => setCropBoxHovered(false)}
                        onDragEnd={(event) =>
                          update(annotation.id, { x: event.target.x(), y: event.target.y() })
                        }
                        onTransformEnd={(event) => {
                          const node = event.target;
                          const scaleX = node.scaleX();
                          const scaleY = node.scaleY();
                          node.scaleX(1);
                          node.scaleY(1);
                          update(annotation.id, {
                            x: node.x(),
                            y: node.y(),
                            width: Math.max(16, node.width() * scaleX),
                            height: Math.max(16, node.height() * scaleY),
                          });
                        }}
                      />
                    );
                  default:
                    return null;
                }
              })}
            </Layer>

            {/* Selection chrome and the in-progress shape, kept apart from the
                content so a single hide() gives us a clean export. */}
            <Layer ref={overlayLayerRef} x={-viewport.x} y={-viewport.y}>
              {/* In crop mode, dim everything that the crop would discard. */}
              {cropping && crop && (
                <>
                  <Rect
                    x={0}
                    y={0}
                    width={meta.width}
                    height={crop.y}
                    fill="rgba(0,0,0,0.55)"
                    listening={false}
                  />
                  <Rect
                    x={0}
                    y={crop.y + crop.height}
                    width={meta.width}
                    height={Math.max(0, meta.height - crop.y - crop.height)}
                    fill="rgba(0,0,0,0.55)"
                    listening={false}
                  />
                  <Rect
                    x={0}
                    y={crop.y}
                    width={crop.x}
                    height={crop.height}
                    fill="rgba(0,0,0,0.55)"
                    listening={false}
                  />
                  <Rect
                    x={crop.x + crop.width}
                    y={crop.y}
                    width={Math.max(0, meta.width - crop.x - crop.width)}
                    height={crop.height}
                    fill="rgba(0,0,0,0.55)"
                    listening={false}
                  />
                </>
              )}

              {/* The preview has to be the shape you are actually drawing. A
                  dashed bounding box for an arrow shows the wrong thing - you
                  cannot see which end the head lands on until you let go. */}
              {(draft?.tool === "arrow" || draft?.tool === "line") && (
                <Arrow
                  points={[draft.startX, draft.startY, draft.x, draft.y]}
                  stroke={ACCENT}
                  fill={ACCENT}
                  strokeWidth={strokeWidth}
                  // Zero-length pointer draws the shaft alone, which is what the
                  // line tool is about to commit.
                  pointerLength={draft.tool === "line" ? 0 : strokeWidth * 3}
                  pointerWidth={draft.tool === "line" ? 0 : strokeWidth * 3}
                  lineCap="round"
                  lineJoin="round"
                  opacity={0.85}
                  listening={false}
                />
              )}

              {draft && draft.tool === "marquee" && (
                <Rect
                  {...draftBounds(draft)}
                  fill="rgba(59,130,246,0.15)"
                  stroke="#3b82f6"
                  strokeWidth={1 / viewScale}
                  listening={false}
                />
              )}

              {draft?.tool === "ellipse" && (
                <Ellipse
                  x={draftBounds(draft).x + draftBounds(draft).width / 2}
                  y={draftBounds(draft).y + draftBounds(draft).height / 2}
                  radiusX={draftBounds(draft).width / 2}
                  radiusY={draftBounds(draft).height / 2}
                  stroke={ACCENT}
                  strokeWidth={strokeWidth / 2}
                  dash={[6 * unit, 4 * unit]}
                  listening={false}
                />
              )}

              {/* Star, hexagon and bubble preview as themselves, for the reason
                  above: a dashed box would not show which way up a star lands or
                  which corner the bubble's tail comes out of. They share the
                  outline code with the committed shapes, so the preview cannot
                  drift from what the mouse-up actually draws. */}
              {(draft?.tool === "star" || draft?.tool === "hexagon") && (
                <PolygonShape
                  annotation={{
                    id: "draft",
                    ...draftBounds(draft),
                    type: "polygon",
                    shape: draft.tool,
                    stroke: ACCENT,
                    strokeWidth: strokeWidth / 2,
                  }}
                  draggable={false}
                  onChange={() => {}}
                />
              )}

              {draft?.tool === "bubble" && (
                <Shape
                  {...draftBounds(draft)}
                  stroke={ACCENT}
                  strokeWidth={strokeWidth / 2}
                  dash={[6 * unit, 4 * unit]}
                  sceneFunc={(context, shape) => {
                    traceBubble(context, shape.width(), shape.height());
                    context.strokeShape(shape);
                  }}
                  listening={false}
                />
              )}

              {draft?.tool === "roundRect" && (
                <Rect
                  {...draftBounds(draft)}
                  cornerRadius={roundRectRadius(draftBounds(draft))}
                  stroke={ACCENT}
                  strokeWidth={strokeWidth / 2}
                  dash={[6 * unit, 4 * unit]}
                  listening={false}
                />
              )}

              {draft &&
                ["rect", "blur", "crop", "cut", "ocr", "scan", "text"].includes(draft.tool) && (
                  <Rect
                    {...draftBounds(draft)}
                    stroke={ACCENT}
                    strokeWidth={strokeWidth / 2}
                    dash={[6 * unit, 4 * unit]}
                    listening={false}
                  />
                )}

              {/* Highlight previews as what it will be - the live tint - so the
                  area it covers is visible as you drag, with a dashed edge to
                  read its exact bounds even over already-yellow content. */}
              {draft?.tool === "highlight" && (
                <>
                  <Rect
                    {...draftBounds(draft)}
                    fill={style.highlightColor}
                    opacity={0.5}
                    globalCompositeOperation="multiply"
                    cornerRadius={2 * unit}
                    listening={false}
                  />
                  <Rect
                    {...draftBounds(draft)}
                    stroke={style.highlightColor}
                    strokeWidth={1 / viewScale}
                    dash={[6 * unit, 4 * unit]}
                    listening={false}
                  />
                </>
              )}

              <Transformer
                ref={transformerRef}
                rotateEnabled={false}
                borderStroke={cropping ? "#ffffff" : ACCENT}
                anchorStroke={cropping ? "#ffffff" : ACCENT}
                anchorSize={8}
                ignoreStroke
                boundBoxFunc={(oldBox, newBox) =>
                  newBox.width < 16 || newBox.height < 16 ? oldBox : newBox
                }
              />
            </Layer>
          </Stage>

          {/* Text editing happens in a real textarea overlaid on the canvas -
              Konva has no text input of its own. */}
          {editing?.type === "text" && (
            <textarea
              key={editing.id}
              className="text-editor"
              autoFocus
              defaultValue={editing.text}
              // A dragged box wraps inside itself; a clicked one grows sideways
              // rather than choosing a width for you.
              wrap={editing.boxWidth === undefined ? "off" : "soft"}
              spellCheck={false}
              style={{
                // Matches TextShape: the plate grows outwards from the words, so
                // the glyphs stay put whether it is on or off.
                left: (editing.x - viewport.x) * viewScale - textPad(editing) * viewScale,
                top: (editing.y - viewport.y) * viewScale - textPad(editing) * viewScale,
                padding: textPad(editing) * viewScale,
                background: editing.background ?? "transparent",
                fontSize: editing.fontSize * unit * viewScale,
                width:
                  editing.boxWidth === undefined
                    ? undefined
                    : editing.boxWidth * viewScale,
                boxSizing: "content-box",
                whiteSpace: editing.boxWidth === undefined ? "pre" : "pre-wrap",
                fontFamily: ANNOTATION_FONT,
                lineHeight: ANNOTATION_LINE_HEIGHT,
                color: editing.fill,
                caretColor: editing.fill,
              }}
              ref={(node) => {
                if (!node) return;
                fitTextEditor(node, editing.boxWidth);
                // Placed text starts as the word "Text"; selecting it means the
                // first keystroke replaces it rather than appending to it.
                node.select();
              }}
              onInput={(event) => fitTextEditor(event.currentTarget, editing.boxWidth)}
              onBlur={(event) => {
                const text = event.target.value.trim();
                // Emptying the box cancels: falling back to the placeholder left
                // the word "Text" on the picture after you had deleted it.
                if (text) update(editing.id, { text: event.target.value });
                else remove([editing.id]);
                setEditingId(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") event.currentTarget.blur();
                // Enter commits; Shift+Enter inserts a newline.
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  event.currentTarget.blur();
                }
              }}
            />
          )}

        </div>
      </div>

      {/* Floating over the picture rather than in the toolbar, and a sibling of
          the scrolling area rather than a child of it, so it stays put while the
          picture moves under it.

          Zoom is the one control here that changes how the picture is *looked
          at* rather than what it is - which is the line every image viewer draws
          by floating it - and the toolbar has a measured width budget that five
          additions this session had already eaten into. */}
      <div className="zoom-floating">
        <button
          type="button"
          className="btn icon-only"
          onClick={() => zoomAbout(zoom / ZOOM_STEP)}
          disabled={zoom <= MIN_ZOOM}
          title="Zoom out (Cmd -)"
          aria-label="Zoom out"
        >
          <MinusIcon />
        </button>
        {/* Against the capture's own on-screen size, not against the fit, so
            "100%" means the picture at the size it was taken rather than
            "however small this window happened to make it". */}
        <button
          type="button"
          className="btn zoom-level"
          onClick={() => zoomAbout(1)}
          title="Fit to window (Cmd 0)"
        >
          {Math.round((viewScale / naturalScale) * 100)}%
        </button>
        <button
          type="button"
          className="btn icon-only"
          onClick={() => zoomAbout(zoom * ZOOM_STEP)}
          disabled={zoom >= MAX_ZOOM}
          title="Zoom in (Cmd +)"
          aria-label="Zoom in"
        >
          <PlusIcon />
        </button>
      </div>

      {found && (
        <TextResultDialog
          lines={found.lines}
          title={found.title}
          hint={found.hint}
          onCopy={(text) => writeText(text)}
          onClose={() => setFound(null)}
        />
      )}

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
            {menuTexts.length > 0 && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const on = !menuPlateOn;
                  setStyle((previous) => ({ ...previous, textBackground: on }));
                  for (const text of menuTexts) {
                    update(text.id, { background: on ? TEXT_BACKGROUND : undefined });
                  }
                  setMenu(null);
                }}
              >
                <TextPlateIcon />
                <span>{menuPlateOn ? "Remove background" : "Add background"}</span>
              </button>
            )}

            {menuDeletable && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  copySelection(menu.targetId ? [menu.targetId, ...selectedIds] : selectedIds);
                  setMenu(null);
                }}
              >
                <CopyIcon />
                <span>
                  {selectedIds.length > 1 ? `Copy ${selectedIds.length} objects` : "Copy"}
                </span>
              </button>
            )}

            {/* Always offered: even with nothing copied in-app, the system
                clipboard may hold an image from another capture or another app. */}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                paste({ x: menu.imageX, y: menu.imageY });
                setMenu(null);
              }}
            >
              <PasteIcon />
              <span>Paste here</span>
            </button>

            <div className="context-separator" role="separator" />

            <button type="button" role="menuitem" onClick={() => runAndClose(onCopy)}>
              <ImageIcon />
              <span>Copy whole image</span>
            </button>
            <button type="button" role="menuitem" onClick={() => runAndClose(onSave)}>
              <DownloadIcon />
              <span>Save PNG...</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onEnhance();
                setMenu(null);
              }}
            >
              <EnhanceIcon />
              <span>Enhance for reading</span>
            </button>

            {/* Destructive action last, behind a separator, so it is never where
                "Save" just was. */}
            {menuDeletable && (
              <>
                <div className="context-separator" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="danger"
                  onClick={() => {
                    remove(menu.targetId ? [menu.targetId, ...selectedIds] : selectedIds);
                    setMenu(null);
                  }}
                >
                  <TrashIcon />
                  <span>
                    {selectedIds.length > 1 ? `Delete ${selectedIds.length} objects` : "Delete"}
                  </span>
                </button>
              </>
            )}
        </ContextMenu>
      )}

    </div>
  );
}
