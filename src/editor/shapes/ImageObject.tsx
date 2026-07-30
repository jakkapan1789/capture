import { Group, Image as KonvaImage, Rect } from "react-konva";
import { isUnmovedPiece, type ImageAnnotation } from "../../lib/types";
import { CUT_CHROME } from "../cutChrome";

/**
 * A free-floating image object.
 *
 * Two flavours, one component:
 *
 * - `capture` — a rectangle cut out of a screenshot, identified by capture id.
 *   Costs nothing to store because it is only coordinates, and it survives a
 *   reload. Usually the open capture; when it points at another one, the parent
 *   loads that image and passes it as `sourceImage`.
 * - `piece` — a cut-out that was flattened at the moment of the cut, so it
 *   carries the annotations that were over it. Its pixels are a PNG stored
 *   beside the capture; the parent loads them and passes them as `pieceImage`.
 * - `external` — pasted from the clipboard or another capture. Its pixels live in
 *   memory for this session only.
 */
interface Props {
  annotation: ImageAnnotation;
  /** The open screenshot, used for cut-outs taken from this capture. */
  captureImage: HTMLImageElement;
  /** The *other* capture's image, when this piece was cut from a different one. */
  sourceImage?: HTMLImageElement;
  /** Flattened pixels for a `piece`, once read back from disk. */
  pieceImage?: CanvasImageSource;
  /** Resolved pixels for `external` pastes, if still in memory. */
  externalImage?: CanvasImageSource;
  /** Drives the marching-ants outline, which marks the selection, not the object. */
  selected: boolean;
  draggable: boolean;
  /**
   * `1 / fitScale`, the same correction the crop rectangle applies, so the
   * marching-ants stroke on a cut-out stays a constant width on screen instead
   * of shrinking and growing with the view.
   */
  strokeScale: number;
  onChange: (patch: Partial<ImageAnnotation>) => void;
}

export default function ImageObject({
  annotation,
  captureImage,
  sourceImage,
  pieceImage,
  externalImage,
  selected,
  draggable,
  strokeScale,
  onChange,
}: Props) {
  const { x, y, width, height, source } = annotation;

  /**
   * Whether to draw this as floating above the picture.
   *
   * A cut-out never is. It is a piece of the capture, moved - drawing a shadow
   * around it made a rectangle look stuck on rather than cut out, wherever it
   * ended up. A pasted image genuinely did come from somewhere else, so it keeps
   * the separation.
   */
  const floating = source.kind === "external";

  /**
   * Whether to draw Paint's marching-ants outline around this object.
   *
   * A cut-out is anything that isn't a paste from outside the capture - both
   * `capture` (a live rectangle into pixels already on disk) and `piece` (a
   * flattened cut) were lifted straight out of the picture, so both qualify
   * rather than taking the pasted-image drop shadow.
   *
   * Two conditions, and both were learned the hard way.
   *
   * **Selected**, which is what Paint actually does: the ants mark the
   * selection you are working on and go the moment you click away. Drawing them
   * on every cut-out forever meant a pasted copy, and every piece cut earlier in
   * the session, carried a permanent dashed frame that read as part of the
   * picture.
   *
   * **Lifted**, which selection alone does not cover: a cut selects its piece
   * immediately, so keying only off selection put a dashed frame on the picture
   * the instant Cut was used. A piece still sitting on its own hole is showing
   * the picture back to itself - the capture is meant to look untouched until
   * something is actually moved, which is the same state `abandonUnmovedCut`
   * exists to withdraw.
   *
   * Between them these also make the outline safe to rasterise around: the
   * export paths clear the selection first and so get a clean picture for free.
   * `withoutCutChrome` is still needed for the thumbnail refresh, which
   * deliberately does not clear the selection.
   */
  const cutOut = !floating && selected && !isUnmovedPiece(annotation);

  // A cut-out from another capture must draw that capture's pixels, not the
  // ones underneath it here.
  const image =
    source.kind === "capture"
      ? (sourceImage ?? captureImage)
      : source.kind === "piece"
        ? pieceImage
        : externalImage;

  // A pasted image whose session ended leaves nothing to draw. Render nothing
  // rather than letting Konva throw on an undefined source.
  if (!image) return null;

  return (
    <Group
      id={annotation.id}
      x={x}
      y={y}
      draggable={draggable}
      // Landed on a whole image pixel, because this object *is* pixels rather
      // than a shape: the drag ends wherever the pointer was, which after
      // dividing by the fit-to-window scale is a fraction, and drawing a bitmap
      // at a fractional offset makes the browser resample it. A cut-out that was
      // sharp where it started would go soft the moment it was moved.
      onDragEnd={(event) =>
        onChange({ x: Math.round(event.target.x()), y: Math.round(event.target.y()) })
      }
      onTransformEnd={(event) => {
        // Fold Konva's scale back into width/height so the crop rectangle and
        // any later transform keep working in plain image pixels. Read the
        // scale off the Group - the Transformer binds to it, not the image -
        // and reset it to 1 so the next resize starts from a clean baseline.
        const node = event.target;
        const scaleX = node.scaleX();
        const scaleY = node.scaleY();
        node.scaleX(1);
        node.scaleY(1);
        onChange({
          x: Math.round(node.x()),
          y: Math.round(node.y()),
          width: Math.max(8, Math.round(width * scaleX)),
          height: Math.max(8, Math.round(height * scaleY)),
        });
      }}
    >
      <KonvaImage
        image={image}
        width={width}
        height={height}
        crop={source.kind === "capture" ? source.crop : undefined}
        shadowColor="#000000"
        shadowBlur={floating ? 8 : 0}
        shadowOpacity={floating ? 0.35 : 0}
      />
      {cutOut && (
        <>
          {/* Windows Paint's two-tone marching ants: a solid white base so the
              black dashes still read against a dark picture, and vice versa.
              Static, not animated - marching them would repaint this layer
              every frame for no functional gain (see SPEC.md on the cost of a
              shape with fill, stroke and a shadow). */}
          <Rect
            name={CUT_CHROME}
            width={width}
            height={height}
            stroke="#ffffff"
            strokeWidth={strokeScale}
            listening={false}
          />
          <Rect
            name={CUT_CHROME}
            width={width}
            height={height}
            stroke="#000000"
            strokeWidth={strokeScale}
            dash={[4 * strokeScale, 4 * strokeScale]}
            listening={false}
          />
        </>
      )}
    </Group>
  );
}
