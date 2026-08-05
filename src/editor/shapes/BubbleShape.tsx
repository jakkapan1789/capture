import { Shape } from "react-konva";
import type { Context } from "konva/lib/Context";
import type { Shape as KonvaShape } from "konva/lib/Shape";
import type { BubbleAnnotation } from "../../lib/types";

/**
 * A speech bubble: a rounded box with a tail hanging below its lower-left.
 *
 * One continuous path rather than a rounded rect with a triangle laid over it -
 * two overlapping outlines would show their seam wherever the tail meets the
 * body, and would double the stroke along it.
 *
 * The tail's size and position come from the box, so this behaves as a plain
 * box to drag, marquee selection and the transformer, exactly like the other
 * shapes. That is also why the tail cannot be dragged around the bubble: doing
 * it properly means another stored field and another handle, and the shape is
 * useful without it.
 */
interface Props {
  annotation: BubbleAnnotation;
  draggable: boolean;
  onChange: (patch: Partial<BubbleAnnotation>) => void;
}

/** Share of the box's height given over to the tail. */
const TAIL_HEIGHT = 0.24;

/**
 * Trace the bubble into `context`, in the node's own coordinates.
 *
 * Exported so the draft preview draws the identical outline. A preview that is
 * a near-miss of the committed shape is worse than no preview: it teaches the
 * wrong thing about where the shape will land.
 */
export function traceBubble(context: Context, width: number, height: number) {
  const bodyHeight = height * (1 - TAIL_HEIGHT);
  // Clamped so a bubble dragged down to nothing degrades into a rounded box
  // instead of turning inside out.
  const radius = Math.max(0, Math.min(10, width / 2, bodyHeight / 2));

  // Where the tail leaves and rejoins the body, and the point it reaches down
  // to. Kept clear of the corner radius so the tail never grows out of the
  // rounded part of the corner.
  const tailFar = Math.min(width - radius, radius + width * 0.3);
  const tailNear = Math.min(tailFar, radius + width * 0.08);
  const tailTipX = Math.max(0, tailNear - width * 0.06);

  context.beginPath();
  context.moveTo(radius, 0);
  context.lineTo(width - radius, 0);
  context.arcTo(width, 0, width, radius, radius);
  context.lineTo(width, bodyHeight - radius);
  context.arcTo(width, bodyHeight, width - radius, bodyHeight, radius);
  context.lineTo(tailFar, bodyHeight);
  context.lineTo(tailTipX, height);
  context.lineTo(tailNear, bodyHeight);
  context.lineTo(radius, bodyHeight);
  context.arcTo(0, bodyHeight, 0, bodyHeight - radius, radius);
  context.lineTo(0, radius);
  context.arcTo(0, 0, radius, 0, radius);
  context.closePath();
}

export default function BubbleShape({ annotation, draggable, onChange }: Props) {
  const { x, y, width, height, stroke, strokeWidth } = annotation;

  return (
    <Shape
      id={annotation.id}
      x={x}
      y={y}
      width={width}
      height={height}
      stroke={stroke}
      strokeWidth={strokeWidth}
      lineJoin="round"
      sceneFunc={(context: Context, shape: KonvaShape) => {
        traceBubble(context, shape.width(), shape.height());
        context.strokeShape(shape);
      }}
      // Widen the clickable area without widening the drawn line.
      hitStrokeWidth={Math.max(strokeWidth * 3, 20)}
      shadowColor="#000000"
      shadowBlur={strokeWidth}
      shadowOpacity={0.3}
      draggable={draggable}
      onDragEnd={(event) => onChange({ x: event.target.x(), y: event.target.y() })}
      onTransformEnd={(event) => {
        const node = event.target;
        const scaleX = node.scaleX();
        const scaleY = node.scaleY();
        node.scaleX(1);
        node.scaleY(1);
        onChange({
          x: node.x(),
          y: node.y(),
          width: Math.max(8, node.width() * scaleX),
          height: Math.max(8, node.height() * scaleY),
        });
      }}
    />
  );
}
