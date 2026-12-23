import { useEffect, useState, type ComponentType } from "react";
import { createPortal } from "react-dom";

import {
  BoxIcon,
  BubbleIcon,
  ChevronDownIcon,
  CircleIcon,
  HexagonIcon,
  HighlightIcon,
  LineIcon,
  RoundRectIcon,
  StarIcon,
} from "../lib/icons";
import { SHAPE_TOOLS, isShapeTool, type ShapeTool, type Tool } from "../lib/types";
import { usePopover } from "./usePopover";

/**
 * The shape tools, behind one toolbar slot.
 *
 * Eight shapes as eight buttons would be most of the toolbar, and the row had
 * already run out of width once - see the note on the context menu in Editor.
 * They also *are* one choice: nobody picks between "star" and "crop", they pick
 * between "star" and "hexagon".
 *
 * The whole button opens the menu - it is a menu button, not a split button that
 * does one thing on the left and another on the right. The icon still shows
 * which shape is armed, so the button says what the tool currently is even
 * though pressing it always asks.
 */
const SHAPES: Record<ShapeTool, { label: string; hint?: string; Icon: ComponentType<{ size?: number }> }> = {
  line: { label: "Line", hint: "L", Icon: LineIcon },
  rect: { label: "Box", hint: "R", Icon: BoxIcon },
  roundRect: { label: "Rounded box", Icon: RoundRectIcon },
  ellipse: { label: "Ellipse", hint: "O", Icon: CircleIcon },
  bubble: { label: "Speech bubble", Icon: BubbleIcon },
  highlight: { label: "Highlight", hint: "H", Icon: HighlightIcon },
  star: { label: "Star", Icon: StarIcon },
  hexagon: { label: "Hexagon", Icon: HexagonIcon },
};

function title(shape: ShapeTool): string {
  const { label, hint } = SHAPES[shape];
  return hint ? `${label} (${hint})` : label;
}

interface Props {
  tool: Tool;
  onToolChange: (tool: Tool) => void;
}

export default function ShapeMenu({ tool, onToolChange }: Props) {
  // Placement and dismissal are shared with the favourite colours - see usePopover.
  const { open, setOpen, root, popover, at } = usePopover();
  /**
   * The shape the left half draws.
   *
   * Follows whatever shape was last chosen *however* it was chosen, so picking
   * the ellipse with the O key leaves the button showing an ellipse. A button
   * that kept advertising the box while the ellipse was armed would be lying
   * about the current mode.
   */
  const [current, setCurrent] = useState<ShapeTool>("rect");

  useEffect(() => {
    if (isShapeTool(tool)) setCurrent(tool);
  }, [tool]);

  const choose = (shape: ShapeTool) => {
    setCurrent(shape);
    onToolChange(shape);
    setOpen(false);
  };

  const active = isShapeTool(tool);
  const { Icon } = SHAPES[current];

  return (
    <div className="shape-menu" ref={root}>
      <button
        type="button"
        className={
          [active && "active", open && "open", "seg-btn shape-trigger"]
            .filter(Boolean)
            .join(" ")
        }
        onClick={() => setOpen((shown) => !shown)}
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={`Shapes - ${SHAPES[current].label} selected`}
        // Dropped while the menu is open, for the same reason as the capture
        // button: a native tooltip outlives the click that opened the menu and
        // would sit on top of it.
        title={open ? undefined : `Shapes (${SHAPES[current].label})`}
      >
        <Icon size={18} />
        <ChevronDownIcon size={12} />
      </button>

      {open &&
        at &&
        createPortal(
          <div
            className="shape-popover"
            role="menu"
            aria-label="Shapes"
            ref={popover}
            style={{ left: at.left, top: at.top }}
          >
            {SHAPE_TOOLS.map((shape) => {
              const { label, Icon: ShapeIcon } = SHAPES[shape];
              return (
                <button
                  key={shape}
                  type="button"
                  role="menuitemradio"
                  aria-checked={tool === shape}
                  className={tool === shape ? "shape-option active" : "shape-option"}
                  onClick={() => choose(shape)}
                  title={title(shape)}
                  aria-label={label}
                >
                  <ShapeIcon size={19} />
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}
