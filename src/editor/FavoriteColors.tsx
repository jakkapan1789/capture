import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { StarIcon } from "../lib/icons";
import { usePopover } from "./usePopover";

/** Same cap as `MAX_FAVORITE_COLORS` in settings.rs, which enforces it. */
export const MAX_FAVORITE_COLORS = 32;

/**
 * Most favourites shown in the toolbar itself; the rest are one click away.
 *
 * The toolbar's width is a measured budget (see SPEC.md), so the row cannot
 * grow with the list. A fixed handful keeps it the same width whether the user
 * has six favourites or thirty, and is as many as anyone switches between while
 * marking up one capture.
 *
 * A ceiling, not a promise: in a narrow window fewer are shown - see `shown`.
 */
const INLINE = 5;

/** One more swatch in the row: its width and the gap before it. */
const SWATCH_STEP = 24;

/** Room kept back before showing another swatch, so the row does not flicker
    between two counts on a window right at the edge. */
const SLACK = 8;

interface Props {
  color: string;
  /** In display order: the first `INLINE` are the ones in the toolbar. */
  favorites: string[];
  onPick: (color: string) => void;
  onChange: (favorites: string[]) => void;
}

/**
 * The colours a user reaches for every time, one click away instead of a trip
 * through the OS picker.
 *
 * Built for a long list. The toolbar shows the first few - as many as fit - and a `+N` button
 * opens all of them in a grid. Picking one from the grid moves it to the front,
 * so the colours actually in use drift into the toolbar by themselves. Picking
 * one already in the toolbar moves nothing - a row that rearranged itself under
 * the pointer would make every second click land on the wrong colour.
 *
 * The star keeps or drops the *current* colour: pick it, star it. A new
 * favourite goes to the front, where it is visible straight away. Right-click
 * removes a swatch, in the toolbar or the grid; the grid also offers a hover ×
 * so removing does not depend on knowing about the right-click.
 */
export default function FavoriteColors({ color, favorites, onPick, onChange }: Props) {
  const { open, setOpen, root, popover, at } = usePopover();
  const star = useRef<HTMLButtonElement>(null);

  /**
   * How many swatches fit in the toolbar right now.
   *
   * The capture and settings buttons are pinned to the toolbar's right edge,
   * and when the row is too wide for the window everything else slides
   * *underneath* them - so in a narrow window the swatches, and the colour
   * picker after them, were simply covered, with nothing saying they were
   * there. Swatches give way first instead, one at a time into the `+N` grid,
   * down to none; the picker and everything else stay visible.
   *
   * Measured, not computed from the window width: which groups the toolbar
   * shows depends on the tool and the selection, so the room left over does too.
   * Overflow says how many to drop; the spacer's width - the toolbar's slack -
   * says how many can come back.
   */
  const [shown, setShown] = useState(INLINE);
  const fit = () => {
    const bar = star.current?.closest<HTMLElement>(".toolbar");
    if (!bar) return;
    const overflow = bar.scrollWidth - bar.clientWidth;
    const free = bar.querySelector(".toolbar-spacer")?.getBoundingClientRect().width ?? 0;
    setShown((count) => {
      const next =
        overflow > 0
          ? count - Math.ceil(overflow / SWATCH_STEP)
          : count + Math.floor(Math.max(0, free - SLACK) / SWATCH_STEP);
      return Math.max(0, Math.min(INLINE, next));
    });
  };

  // Every render, because a group appearing elsewhere in the toolbar - the text
  // size, the blur strength - changes the room without resizing anything an
  // observer would see. Settles at once: an unchanged count does not re-render.
  useLayoutEffect(fit);

  // And whenever the window does resize: the spacer is what absorbs it.
  useEffect(() => {
    const bar = star.current?.closest<HTMLElement>(".toolbar");
    if (!bar) return;
    const observer = new ResizeObserver(fit);
    observer.observe(bar);
    const spacer = bar.querySelector(".toolbar-spacer");
    if (spacer) observer.observe(spacer);
    return () => observer.disconnect();
    // Once: `fit` only reads refs and the state setter, so the first one is as
    // good as any later one.
  }, []);

  // Stored lower case, and the picker reports lower case too, but an
  // annotation saved by hand or by an older build may not be.
  const current = color.toLowerCase();
  const isFavorite = favorites.includes(current);
  const full = favorites.length >= MAX_FAVORITE_COLORS;

  const inline = favorites.slice(0, shown);
  const hidden = favorites.length - inline.length;

  // Removing favourites from the grid until they all fit in the toolbar takes
  // away the button the grid hangs from; the grid goes with it.
  useEffect(() => {
    if (hidden === 0) setOpen(false);
  }, [hidden, setOpen]);

  const remove = (favorite: string) => onChange(favorites.filter((c) => c !== favorite));

  const pickFromGrid = (favorite: string) => {
    onPick(favorite);
    if (favorites.indexOf(favorite) >= shown) {
      onChange([favorite, ...favorites.filter((c) => c !== favorite)]);
    }
    setOpen(false);
  };

  const swatch = (favorite: string, onClick: () => void, extra = "") => (
    <button
      key={favorite}
      type="button"
      className={["color-swatch", favorite === current && "selected", extra].filter(Boolean).join(" ")}
      style={{ background: favorite }}
      onClick={onClick}
      onContextMenu={(event) => {
        event.preventDefault();
        remove(favorite);
      }}
      title={`${favorite} - right-click to remove`}
      aria-label={`Use ${favorite}`}
      aria-pressed={favorite === current}
    />
  );

  return (
    <>
      <button
        ref={star}
        type="button"
        className={isFavorite ? "btn icon-only color-fav-toggle active" : "btn icon-only color-fav-toggle"}
        onClick={() => (isFavorite ? remove(current) : onChange([current, ...favorites]))}
        disabled={!isFavorite && full}
        title={
          isFavorite
            ? "Remove this colour from favourites"
            : full
              ? `Favourites are full (${MAX_FAVORITE_COLORS}) - remove one to add another`
              : "Add this colour to favourites"
        }
        aria-label={isFavorite ? "Remove from favourites" : "Add to favourites"}
        aria-pressed={isFavorite}
      >
        <StarIcon size={15} />
      </button>

      {favorites.length > 0 && (
        <div className="color-favorites" role="group" aria-label="Favourite colours" ref={root}>
          {inline.map((favorite) => swatch(favorite, () => onPick(favorite)))}

          {hidden > 0 && (
            <button
              type="button"
              className={open ? "color-more open" : "color-more"}
              onClick={() => setOpen((shown) => !shown)}
              aria-haspopup="true"
              aria-expanded={open}
              // Dropped while open: a native tooltip outlives the click that
              // opened the panel and would sit on top of it.
              title={open ? undefined : `All ${favorites.length} favourite colours`}
              aria-label={`Show all ${favorites.length} favourite colours`}
            >
              +{hidden}
            </button>
          )}
        </div>
      )}

      {open &&
        at &&
        createPortal(
          <div
            className="color-popover"
            role="dialog"
            aria-label="Favourite colours"
            ref={popover}
            style={{ left: at.left, top: at.top }}
          >
            <div className="color-popover-header">
              <strong>Favourites</strong>
              <span>
                {favorites.length} / {MAX_FAVORITE_COLORS}
              </span>
            </div>

            <div className="color-popover-grid">
              {favorites.map((favorite) => (
                <span key={favorite} className="color-popover-cell">
                  {swatch(favorite, () => pickFromGrid(favorite), "large")}
                  <button
                    type="button"
                    className="color-remove"
                    onClick={() => remove(favorite)}
                    title={`Remove ${favorite}`}
                    aria-label={`Remove ${favorite} from favourites`}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>

            <p className="color-popover-hint">
              {shown > 0
                ? "The first ones sit in the toolbar. Picking one here moves it there."
                : "Widen the window to keep some in the toolbar."}
            </p>
          </div>,
          document.body,
        )}
    </>
  );
}
