import { Arrow, Circle, Group, Line } from "react-konva";
import type { ArrowAnnotation } from "../../lib/types";

/**
 * An arrow with draggable endpoints, or - with `heads: "none"` - a plain line.
 *
 * A Konva Transformer would scale the arrowhead along with the shaft, which looks
 * wrong, so when selected the arrow grows two handles instead and the tail/head
 * are edited directly. A line wants the same two handles, which is why it is
 * this component rather than one of its own.
 */
interface Props {
  annotation: ArrowAnnotation;
  selected: boolean;
  draggable: boolean;
  /** Handle size, in image pixels, kept constant on screen as the view scales. */
  handleRadius: number;
  onChange: (patch: Partial<ArrowAnnotation>) => void;
}

export default function ArrowShape({
  annotation,
  selected,
  draggable,
  handleRadius,
  onChange,
}: Props) {
  const { x, y, points, stroke, strokeWidth } = annotation;
  const [x1, y1, x2, y2] = points;
  // Absent means an arrow: every one saved before the line tool existed.
  const headed = (annotation.heads ?? "end") !== "none";

  const moveEndpoint = (index: 0 | 1, nextX: number, nextY: number) => {
    const next: [number, number, number, number] = [...points];
    next[index * 2] = nextX;
    next[index * 2 + 1] = nextY;
    onChange({ points: next });
  };

  return (
    <Group
      id={annotation.id}
      x={x}
      y={y}
      draggable={draggable}
      onDragEnd={(event) => onChange({ x: event.target.x(), y: event.target.y() })}
    >
      {/*
        Shaft and head are two nodes on purpose, and it is a performance
        decision rather than a drawing one.

        Konva renders any shape that has fill *and* stroke *and* a shadow
        through a stage-sized buffer canvas, cleared and composited once per
        shape per frame (`Shape._useBufferCanvas`). A single Konva `Arrow` is
        all three at once, so a window resize - which redraws the layer on every
        frame - was paying for one full-stage buffer per arrow per frame.

        Split up, the shaft is stroke-only and the head is fill-only, so neither
        meets the condition and both keep their shadow. Measured: 24 arrows over
        a two-second resize went from 9.4s of blocking to none. The alternatives
        both cost something visible - `perfectDrawEnabled={false}` renders the
        head hollow, `shadowForStrokeEnabled={false}` drops the shaft's shadow.
      */}
      <Line
        points={points}
        stroke={stroke}
        strokeWidth={strokeWidth}
        lineCap="round"
        lineJoin="round"
        // Widen the clickable area without widening the drawn line.
        hitStrokeWidth={Math.max(strokeWidth * 3, 20)}
        shadowColor="#000000"
        shadowBlur={strokeWidth}
        shadowOpacity={0.3}
      />
      {headed && (
        <Arrow
          points={points}
          fill={stroke}
          strokeEnabled={false}
          pointerLength={strokeWidth * 3}
          pointerWidth={strokeWidth * 3}
          lineJoin="round"
          // The shaft above carries the hit area for the whole arrow.
          listening={false}
          shadowColor="#000000"
          shadowBlur={strokeWidth}
          shadowOpacity={0.3}
        />
      )}
      {selected &&
        ([
          [x1, y1, 0],
          [x2, y2, 1],
        ] as const).map(([handleX, handleY, index]) => (
          <Circle
            key={index}
            x={handleX}
            y={handleY}
            radius={handleRadius}
            fill="#ffffff"
            stroke={stroke}
            strokeWidth={handleRadius * 0.3}
            draggable
            // Without this the Group's own drag handler also fires and the arrow
            // slides away while you are adjusting one end of it.
            onDragStart={(event) => event.cancelBubble = true}
            onDragMove={(event) => {
              event.cancelBubble = true;
              moveEndpoint(index, event.target.x(), event.target.y());
            }}
            onDragEnd={(event) => {
              event.cancelBubble = true;
              moveEndpoint(index, event.target.x(), event.target.y());
            }}
          />
        ))}
    </Group>
  );
}
