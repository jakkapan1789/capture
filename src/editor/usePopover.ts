import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/**
 * A popover hanging below a toolbar control: where it goes, and when it closes.
 *
 * Shared by the shape menu and the favourite colours, which both open from the
 * toolbar and both met the same three problems.
 *
 * It has to be a portal pinned to the viewport rather than a child of the
 * button: the toolbar is `overflow-x: auto; overflow-y: hidden` on purpose - it
 * scrolls sideways so that adding controls can never wrap it onto a second row
 * and shunt the canvas down - and anything absolutely positioned inside it is
 * clipped at its bottom edge. Measured rather than guessed, because the toolbar
 * scrolls and the button does not stay put.
 *
 * `root` goes on the element wrapping the trigger, `popover` on the portalled
 * panel, which is drawn at `at` - horizontally centred there, so the panel's
 * style wants `transform: translateX(-50%)`.
 */
export function usePopover() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);

  const place = useCallback(() => {
    const box = root.current?.getBoundingClientRect();
    if (!box) return;
    setAt({ left: box.left + box.width / 2, top: box.bottom + 8 });
  }, []);

  // Before paint, so the panel never shows up in last time's position first.
  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);

  /**
   * Pull the panel back on screen if centring it on the button hangs it over an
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
      // checked or choosing something in it would close it on pointerdown and
      // the click would never arrive.
      if (root.current?.contains(target) || popover.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // Stopped here so Escape does not also reach the editor, where it
        // clears the selection or cancels a crop. Closing the popover is the
        // only thing the user asked for.
        event.stopPropagation();
        setOpen(false);
      }
    };

    document.addEventListener("pointerdown", onPointerDown);
    // Capture, so this runs before the editor's own window-level Escape handler.
    document.addEventListener("keydown", onKeyDown, true);
    // Capture again: the toolbar's own sideways scroll does not bubble, and it
    // is the one most likely to move the button out from under the panel.
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, place]);

  return { open, setOpen, root, popover, at };
}
