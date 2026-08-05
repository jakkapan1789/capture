import { Line } from "react-konva";
import type { PolygonAnnotation } from "../../lib/types";

/**
 * A star or regular polygon, stored as a top-left box.
 *
 * Drawn as an explicit vertex list rather than with Konva's `Star` and
 * `RegularPolygon`. Those take a single radius, so filling a box that is wider
 * than it is tall means putting a non-uniform `scaleX`/`scaleY` on the node -
 * and the transformer folds scale back into the annotation on every resize, so
 * a baked-in scale is a scale the resize would silently multiply into. Computing
 * the points against the box's own half-width and half-height sidesteps that
 * entirely and keeps the stroke an even thickness all the way round, which a
 * scaled node does not.
 */
interface Props {
  annotation: PolygonAnnotation;
  draggable: boolean;
  onChange: (patch: Partial<PolygonAnnotation>) => void;
}

/** Ratio of a five-pointed star's inner radius to its outer one. */
const STAR_INNER = 0.4;

/**
 * Vertices for `shape`, inscribed in a box of `width` x `height` at the origin.
 *
 * Angles start at -90 degrees, which puts a vertex at the top of both: a star
 * standing on its point, and a pointy-topped hexagon. That matches the icons in
 * the shape menu, so what is picked is what appears.
 */
function vertices(shape: PolygonAnnotation["shape"], width: number, height: number): number[] {
  const centreX = width / 2;
  const centreY = height / 2;
  const points: number[] = [];

  if (shape === "star") {
    const spokes = 5;
    for (let i = 0; i < spokes * 2; i += 1) {
      const radius = i % 2 === 0 ? 1 : STAR_INNER;
      const angle = -Math.PI / 2 + (i * Math.PI) / spokes;
      points.push(centreX + centreX * radius * Math.cos(angle));
      points.push(centreY + centreY * radius * Math.sin(angle));
    }
    return points;
  }

  const sides = 6;
  for (let i = 0; i < sides; i += 1) {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / sides;
    points.push(centreX + centreX * Math.cos(angle));
    points.push(centreY + centreY * Math.sin(angle));
  }
  return points;
}

export default function PolygonShape({ annotation, draggable, onChange }: Props) {
  const { x, y, width, height, shape, stroke, strokeWidth } = annotation;

  return (
    <Line
      id={annotation.id}
      x={x}
      y={y}
      // Konva measures a Line's transform box from its points, and the points
      // already start at the origin - so the node's own width/height stay the
      // annotation's, and the transformer grabs the box the user drew.
      points={vertices(shape, width, height)}
      closed
      stroke={stroke}
      strokeWidth={strokeWidth}
      lineJoin="round"
      // Widen the clickable area without widening the drawn line: an outline
      // with no fill is otherwise only grabbable exactly on the stroke.
      hitStrokeWidth={Math.max(strokeWidth * 3, 20)}
      shadowColor="#000000"
      shadowBlur={strokeWidth}
      shadowOpacity={0.3}
      draggable={draggable}
      onDragEnd={(event) => onChange({ x: event.target.x(), y: event.target.y() })}
      onTransformEnd={(event) => {
        // Fold the scale back into the box and let `vertices` rebuild the
        // outline at the new size, rather than leaving the node scaled.
        const node = event.target;
        const scaleX = node.scaleX();
        const scaleY = node.scaleY();
        node.scaleX(1);
        node.scaleY(1);
        onChange({
          x: node.x(),
          y: node.y(),
          width: Math.max(8, width * scaleX),
          height: Math.max(8, height * scaleY),
        });
      }}
    />
  );
}
