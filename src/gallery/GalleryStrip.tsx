import { memo, useState } from "react";

import ContextMenu from "../components/ContextMenu";
import { CopyIcon, CrossIcon, FolderIcon, GridIcon, ImageIcon, TrashIcon } from "../lib/icons";
import type { CaptureMeta } from "../lib/ipc";
import GalleryThumb from "./GalleryThumb";
import { useLazyRows } from "./useLazyRows";

/**
 * The history strip.
 *
 * Every capture is auto-saved, so opening an entry restores its annotations as
 * editable objects rather than a flat picture.
 *
 * `items` is a *window* onto the history rather than all of it - the newest few,
 * fetched as such - so this renders what it is given and asks for more rather
 * than slicing a longer list. `total` is what the header counts. The thumbnails
 * inside the rows load lazily on top of that (see `GalleryThumb`), so a long
 * history costs neither a wall of DOM nor a burst of file reads on startup.
 */
interface Props {
  /** The newest captures, already limited by the caller. */
  items: CaptureMeta[];
  /** How many exist in all, which is what the header shows. */
  total: number;
  /** Whether asking for more would actually bring any back. */
  canShowMore: boolean;
  onShowMore: () => void;
  activeId: string | null;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
  onCleanUp: () => void;
  onViewAll: () => void;
  onCopyImage: (id: string) => void;
  onRevealInFolder: (id: string) => void;
}

function formatTime(millis: number): string {
  return new Date(millis).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function GalleryStrip({
  items,
  total,
  canShowMore,
  onShowMore,
  activeId,
  onOpen,
  onDelete,
  onCleanUp,
  onViewAll,
  onCopyImage,
  onRevealInFolder,
}: Props) {
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const { scrollRef, armed } = useLazyRows(items);

  const remaining = total - items.length;

  return (
    <aside className="gallery">
      {/* Outside the scrolling area, so it stays put however far you scroll. */}
      <div className="gallery-header">
        <h2 className="gallery-title">
          History
          {total > 0 && <span className="gallery-count">{total}</span>}
        </h2>
        {total > 0 && (
          <button
            type="button"
            className="icon-btn"
            onClick={onCleanUp}
            title="Delete captures..."
            aria-label="Delete captures"
          >
            <TrashIcon size={15} />
          </button>
        )}
      </div>

      <div className="gallery-scroll" ref={scrollRef}>
        {total === 0 ? (
          <p className="gallery-empty">Captures you take will collect here.</p>
        ) : (
          <>
            <ul className="gallery-list">
              {items.map((item) => (
                <li key={item.id} data-capture-id={item.id}>
                  <button
                    type="button"
                    className={item.id === activeId ? "gallery-item active" : "gallery-item"}
                    onClick={() => onOpen(item.id)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      setMenu({ x: event.clientX, y: event.clientY, id: item.id });
                    }}
                    title={item.id === activeId ? "Click again to close" : "Open this capture"}
                    aria-pressed={item.id === activeId}
                  >
                    <GalleryThumb id={item.id} load={armed.has(item.id)} />
                    <span className="gallery-meta">
                      <strong>{formatTime(item.createdAt)}</strong>
                      <span>
                        {item.width} x {item.height}
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="gallery-delete"
                    title="Delete capture"
                    aria-label="Delete capture"
                    onClick={() => onDelete(item.id)}
                  >
                    {/* The drawn cross, not a `&times;` character: a glyph
                        carries the font's own side bearings, so it can only be
                        nudged towards the middle of the circle, never actually
                        put there - and the nudge that suits the Mac system font
                        is wrong for Segoe UI. An SVG on a symmetric viewBox is
                        centred by construction. */}
                    <CrossIcon size={12} />
                  </button>
                </li>
              ))}
            </ul>

            {canShowMore && (
              <button type="button" className="gallery-more" onClick={onShowMore}>
                Show more
                <span>{remaining} older</span>
              </button>
            )}

            {/* Not an icon in the header beside the trash: that header is 119px
                of usable width and already holds a title and a count, and its
                buttons are deliberately hidden until the panel is hovered and
                turn red on it - styling meant for a rare destructive action.
                Browsing is neither rare nor destructive, so it says what it is,
                in a place with room to. */}
            <button type="button" className="gallery-browse" onClick={onViewAll}>
              <GridIcon size={14} />
              Browse all
            </button>
          </>
        )}
      </div>

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onOpen(menu.id);
              setMenu(null);
            }}
          >
            <ImageIcon />
            <span>{menu.id === activeId ? "Close" : "Open"}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onCopyImage(menu.id);
              setMenu(null);
            }}
          >
            <CopyIcon />
            <span>Copy image</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onRevealInFolder(menu.id);
              setMenu(null);
            }}
          >
            <FolderIcon />
            <span>Show in folder</span>
          </button>

          <div className="context-separator" role="separator" />

          <button
            type="button"
            role="menuitem"
            className="danger"
            onClick={() => {
              onDelete(menu.id);
              setMenu(null);
            }}
          >
            <TrashIcon />
            <span>Delete</span>
          </button>
        </ContextMenu>
      )}
    </aside>
  );
}

/**
 * Memoised: the strip re-renders only when the list or the highlight changes,
 * not on every keystroke and drag in the editor next to it.
 */
export default memo(GalleryStrip);
