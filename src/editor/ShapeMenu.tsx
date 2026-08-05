import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from "react";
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
  const [open, setOpen] = useState(false);
  /**
   * The shape the left half draws.
   *
   * Follows whatever shape was last chosen *however* it was chosen, so picking
   * the ellipse with the O key leaves the button showing an ellipse. A button
   * that kept advertising the box while the ellipse was armed would be lying
   * about the current mode.
   */
  const [current, setCurrent] = useState<ShapeTool>("rect");
  const root = useRef<HTMLDivElement>(null);
  const popover = useRef<HTMLDivElement>(null);

  /**
   * Where to put the popover, in viewport coordinates.
   *
   * It has to be a portal pinned to the viewport rather than a child of the
   * button: the toolbar is `overflow-x: auto; overflow-y: hidden` on purpose -
   * it scrolls sideways so that adding controls can never wrap it onto a second
   * row and shunt the canvas down - and anything absolutely positioned inside it
   * is clipped at its bottom edge. Measured rather than guessed, because the
   * toolbar scrolls and the button does not stay put.
   */
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);

  const place = useCallback(() => {
    const box = root.current?.getBoundingClientRect();
    if (!box) return;
    setAt({ left: box.left + box.width / 2, top: box.bottom + 8 });
  }, []);

  useEffect(() => {
    if (isShapeTool(tool)) setCurrent(tool);
  }, [tool]);

  // Before paint, so the menu never shows up in last time's position first.
  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);

  /**
   * Pull the menu back on screen if centring it on the button hangs it over an
   * edge. The toolbar scrolls sideways, so the button can end up against either
   * one. Settles in a single pass: once clamped, the value stops changing.
   */
  useLayoutEffect(() => {
    if (!open || !at) return;
    const box = popover.current?.getBoundingClientRect();
    if (!box) return;

    const margin = 8;
    const half = box.width / 2;
    const left = Math.min(
      Math.max(at.left, margin + half),
      Math.max(margin + half, window.innerWidth - margin - half),
    );
    if (left !== at.left) setAt({ ...at, left });
  }, [open, at]);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      // The popover is a portal, so it is not inside `root` - both have to be
      // checked or choosing a shape would close the menu on pointerdown and the
      // click would never reach the button.
      if (root.current?.contains(target) || popover.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // Stopped here so Escape does not also reach the editor, where it
        // clears the selection or cancels a crop. Closing the menu is the only
        // thing the user asked for.
        event.stopPropagation();
        setOpen(false);
      }
    };

    document.addEventListener("pointerdown", onPointerDown);
    // Capture, so this runs before the editor's own window-level Escape handler.
    document.addEventListener("keydown", onKeyDown, true);
    // Capture again: the toolbar's own sideways scroll does not bubble, and it
    // is the one most likely to move the button out from under the menu.
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, place]);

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
