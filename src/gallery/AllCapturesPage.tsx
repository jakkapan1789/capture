/**
 * Every capture at once, grouped by the day it was taken.
 *
 * The strip beside the editor is a *window* onto the newest few, and it is
 * narrow because the editor is what the window is for. Neither of those suits
 * finding a screenshot from three weeks ago, which is what this is for - so it
 * is a grid, it is the whole history, and it is grouped by date because that is
 * what people actually remember about a screenshot.
 *
 * Loading everything is affordable in a way rendering everything is not: the
 * listing reads only metadata and is measured at ~49ms for 3000 captures (see
 * SPEC.md), while the thumbnails stay lazy through `useLazyRows`, so the images
 * cost what is on screen rather than what is in the history.
 */

import { useEffect, useMemo, useState } from "react";

import { CrossIcon, TrashIcon } from "../lib/icons";
import { listGallery, type CaptureMeta } from "../lib/ipc";
import GalleryThumb from "./GalleryThumb";
import { useLazyRows } from "./useLazyRows";

interface Props {
  /**
   * How many captures the app believes exist.
   *
   * Not displayed - this view counts what it actually loaded - but watched: it
   * changes whenever the history does, which is the signal to read the list
   * again. The strip stays on screen beside this page, so a capture can be
   * taken or deleted while it is open.
   */
  total: number;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
  onClose: () => void;
}

/** Captures bucketed by local day, newest day first. */
function byDay(items: CaptureMeta[]): { day: string; label: string; items: CaptureMeta[] }[] {
  const groups = new Map<string, CaptureMeta[]>();

  for (const item of items) {
    const date = new Date(item.createdAt);
    // Local date parts rather than an ISO slice: `toISOString` is UTC, so a
    // capture taken late in the evening would be filed under tomorrow.
    const day = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
    const bucket = groups.get(day);
    if (bucket) bucket.push(item);
    else groups.set(day, [item]);
  }

  const today = new Date();
  const isSameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);

  return [...groups.entries()].map(([day, group]) => {
    const date = new Date(group[0].createdAt);
    const label = isSameDay(date, today)
      ? "Today"
      : isSameDay(date, yesterday)
        ? "Yesterday"
        : date.toLocaleDateString(undefined, {
            weekday: "short",
            day: "numeric",
            month: "short",
            year: date.getFullYear() === today.getFullYear() ? undefined : "numeric",
          });
    return { day, label, items: group };
  });
}

function formatTime(millis: number): string {
  return new Date(millis).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function AllCapturesPage({ total, onOpen, onDelete, onClose }: Props) {
  const [items, setItems] = useState<CaptureMeta[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * Deleted from this page and not yet gone from the list it is holding.
   *
   * The app removes captures optimistically and only then touches the disk, so
   * without this a deleted card would sit there until the re-read below caught
   * up - a click that visibly did nothing.
   */
  const [removed, setRemoved] = useState<Set<string>>(() => new Set());
  /**
   * The card a single click has picked out, which opening takes a second click.
   *
   * A grid of files where one click opens is easy to fire by accident while
   * you are only looking - and this is a browsing view, so looking is the
   * common case. Select-then-open is what every file browser does with a grid
   * like this, so it is also what people already expect here. The selection is
   * what keeps the first click from feeling like it did nothing.
   */
  const [selected, setSelected] = useState<string | null>(null);
  const { scrollRef, armed } = useLazyRows(items ?? []);

  // No limit: this view is the one place that genuinely wants the lot. Re-read
  // whenever the history changes size, which covers a capture taken or deleted
  // from the strip while this is open.
  useEffect(() => {
    let live = true;
    void listGallery()
      .then((page) => {
        if (live) setItems(page.items);
      })
      .catch((cause) => {
        if (live) setError(String(cause));
      });
    return () => {
      live = false;
    };
  }, [total]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      // Enter opens what is picked out, the other half of the select-then-open
      // pattern - and the way to open one without a trackpad double click.
      if (event.key === "Enter" && selected) onOpen(selected);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, onOpen, selected]);

  const visible = useMemo(
    () => (items ?? []).filter((item) => !removed.has(item.id)),
    [items, removed],
  );
  const days = useMemo(() => byDay(visible), [visible]);

  return (
    <div className="all-captures">
      <header className="all-captures-header">
        <h2>
          All captures
          {items && <span className="gallery-count">{visible.length}</span>}
        </h2>
        <button
          type="button"
          className="icon-btn"
          onClick={onClose}
          title="Back to the editor (Esc)"
          aria-label="Close"
        >
          <CrossIcon size={15} />
        </button>
      </header>

      <div className="all-captures-scroll" ref={scrollRef}>
        {error ? (
          <p className="gallery-empty">Could not read the history: {error}</p>
        ) : !items ? (
          <p className="gallery-empty">Loading...</p>
        ) : visible.length === 0 ? (
          <p className="gallery-empty">Captures you take will collect here.</p>
        ) : (
          days.map((group) => (
            <section key={group.day} className="all-captures-day">
              <h3 className="all-captures-day-title">
                {group.label}
                <span>{group.items.length}</span>
              </h3>

              <ul className="all-captures-grid">
                {group.items.map((item) => (
                  <li key={item.id} data-capture-id={item.id}>
                    <button
                      type="button"
                      className={
                        item.id === selected ? "capture-card selected" : "capture-card"
                      }
                      onClick={() => setSelected(item.id)}
                      onDoubleClick={() => onOpen(item.id)}
                      title="Double-click to open"
                      aria-pressed={item.id === selected}
                    >
                      <span className="capture-card-thumb">
                        <GalleryThumb id={item.id} load={armed.has(item.id)} />
                      </span>
                      <span className="capture-card-meta">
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
                      onClick={() => {
                        setRemoved((current) => new Set(current).add(item.id));
                        onDelete(item.id);
                      }}
                    >
                      <CrossIcon size={12} />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
      </div>

      {items && visible.length > 0 && (
        <footer className="all-captures-footer">
          <span>Double-click a capture to open it, or press Enter.</span>
          <span className="all-captures-footer-spacer" />
          <TrashIcon size={14} />
          <span>Deleted captures are moved to the Deleted folder, not erased.</span>
        </footer>
      )}
    </div>
  );
}
