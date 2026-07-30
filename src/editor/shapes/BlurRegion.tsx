import Konva from "konva";
import { useCallback, useEffect, useRef } from "react";
import { Image as KonvaImage } from "react-konva";
import type { BlurAnnotation } from "../../lib/types";

/**
 * A non-destructive blur/pixelate region.
 *
 * This is not a grey box drawn over the screenshot - it is a second copy of the
 * screenshot, cropped to this rectangle, with a Konva filter on it. The original
 * pixels are never modified, so the region stays movable, resizable and removable
 * forever, and switching blur to pixelate is one property change.
 *
 * Because `crop` tracks `x`/`y`, dragging the region re-samples whatever is now
 * underneath it, which is the behaviour people expect from Snagit - but only if
 * something re-samples it *during* the drag. `crop` is driven by the annotation,
 * and the annotation only moves on `dragend`, so the region used to carry the
 * pixels from where it started all the way across the picture and snap to the
 * right ones on release. `resample` below is what keeps it honest while it moves.
 */
interface Props {
  annotation: BlurAnnotation;
  image: HTMLImageElement;
  draggable: boolean;
  onChange: (patch: Partial<BlurAnnotation>) => void;
}

export default function BlurRegion({
  annotation,
  image,
  draggable,
  onChange,
}: Props) {
  const ref = useRef<Konva.Image>(null);
  const { x, y, width, height, mode, strength } = annotation;

  /**
   * Re-read the picture under wherever the node is *now* and refilter it.
   *
   * Driven off the node rather than off the annotation, because during a drag
   * or a resize Konva has already moved it and React knows nothing about it yet.
   *
   * The scale is folded into width/height first. A Transformer resizes by
   * setting `scaleX`/`scaleY` rather than by changing the size, and a scaled
   * node breaks this shape in two ways at once: `crop` would describe the old,
   * smaller rectangle - so the region stretches its existing pixels instead of
   * revealing more of the picture - and `cache()` captures a node at its own
   * unscaled size, so what is captured is then blown up and comes out soft.
   * Flattening the scale away each time leaves a node that is only ever its
   * real size, which both problems need.
   */
  const resample = useCallback(() => {
    const node = ref.current;
    if (!node) return;

    const scaleX = node.scaleX();
    const scaleY = node.scaleY();
    if (scaleX !== 1 || scaleY !== 1) {
      node.width(Math.max(8, node.width() * scaleX));
      node.height(Math.max(8, node.height() * scaleY));
      node.scaleX(1);
      node.scaleY(1);
    }

    // Konva throws on caching a zero-area node, which happens mid-drag while the
    // user is still drawing the rectangle out.
    if (node.width() < 1 || node.height() < 1) return;
    node.crop({ x: node.x(), y: node.y(), width: node.width(), height: node.height() });
    node.cache();
    node.getLayer()?.batchDraw();
  }, []);

  useEffect(() => {
    resample();
  }, [x, y, width, height, mode, strength, image, resample]);

  /**
   * One resample per frame while dragging or resizing, no matter how fast the
   * pointer reports.
   *
   * Each one re-caches the node and runs the filter over it again, so this is
   * the one place where a high-frequency mouse could ask for the work several
   * times inside a single frame and have all but the last of it thrown away.
   * Any scale picked up between frames is folded in by the next `resample`,
   * so throttling costs a frame of accuracy and never accumulates error.
   */
  const pending = useRef(0);
  const scheduleResample = useCallback(() => {
    if (pending.current) return;
    pending.current = requestAnimationFrame(() => {
      pending.current = 0;
      resample();
    });
  }, [resample]);

  useEffect(() => () => cancelAnimationFrame(pending.current), []);

  return (
    <KonvaImage
      ref={ref}
      id={annotation.id}
      image={image}
      x={x}
      y={y}
      width={width}
      height={height}
      // Sample the underlying screenshot at this rectangle's own position.
      crop={{ x, y, width, height }}
      filters={[mode === "blur" ? Konva.Filters.Blur : Konva.Filters.Pixelate]}
      blurRadius={strength}
      pixelSize={Math.max(2, Math.round(strength))}
      draggable={draggable}
      onDragMove={scheduleResample}
      onDragEnd={(event) => {
        resample();
        onChange({ x: event.target.x(), y: event.target.y() });
      }}
      onTransform={scheduleResample}
      onTransformEnd={(event) => {
        // `resample` has almost certainly flattened the scale away already, but
        // the last partial frame of a resize can still carry one - so fold it in
        // again here rather than trusting that it ran.
        resample();
        const node = event.target;
        onChange({
          x: node.x(),
          y: node.y(),
          width: Math.max(8, node.width() * node.scaleX()),
          height: Math.max(8, node.height() * node.scaleY()),
        });
      }}
    />
  );
}
