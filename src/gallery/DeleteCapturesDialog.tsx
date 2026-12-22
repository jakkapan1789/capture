/**
 * Choosing which captures to delete.
 *
 * The dialog names a *cutoff* and lets Rust work out what it covers, rather
 * than filtering a list of captures itself. It used to do the latter, which
 * only worked while the frontend held the entire history: now that it holds the
 * newest few, filtering those would have made "Everything" mean "the sixty on
 * screen" - and said "All 60 captures will be deleted" while thousands stayed.
 */

import { useEffect, useMemo, useState } from "react";

import Select from "../components/Select";
import { TrashIcon } from "../lib/icons";
import { countCapturesBefore } from "../lib/ipc";

/** Preset cut-offs, plus the two open-ended cases. */
type Filter = "7d" | "30d" | "90d" | "before" | "all";

const PRESETS: { value: Filter; label: string }[] = [
  { value: "7d", label: "Older than 7 days" },
  { value: "30d", label: "Older than 30 days" },
  { value: "90d", label: "Older than 90 days" },
  { value: "before", label: "Taken before a date" },
  { value: "all", label: "Everything" },
];

const DAY = 24 * 60 * 60 * 1000;

/** Local midnight for a `yyyy-mm-dd` string, or null if it isn't a real date. */
function startOfLocalDay(value: string): number | null {
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) return null;
  const date = new Date(year, month - 1, day);
  return Number.isNaN(date.getTime()) ? null : date.getTime();
}

function todayValue(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * The moment the current filter cuts at: captures taken before it go.
 *
 * `null` for "everything", which is not a timestamp at all and is what the
 * backend takes to mean the whole gallery. `undefined` when the typed date is
 * not a real one, so nothing is selected and the dialog can say so.
 */
export function cutoffFor(filter: Filter, before: string): number | null | undefined {
  if (filter === "all") return null;
  if (filter === "before") return startOfLocalDay(before) ?? undefined;
  return Date.now() - Number(filter.slice(0, -1)) * DAY;
}

interface Props {
  /** How many captures exist, for the "N of M" the summary reads out. */
  total: number;
  onDelete: (cutoff: number | null, expected: number) => Promise<void>;
  onClose: () => void;
}

export default function DeleteCapturesDialog({ total, onDelete, onClose }: Props) {
  const [filter, setFilter] = useState<Filter>("30d");
  const [before, setBefore] = useState(todayValue);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, busy]);

  /**
   * Fixed when the filter or date changes, not on every render.
   *
   * The day-based presets read `Date.now()`, so recomputing on each render gave
   * a new cutoff every time - and the count effect below depends on it. Its own
   * `setMatches(null)` re-rendered, which moved the cutoff, which cancelled the
   * pending count and started another: "Counting..." forever. "Everything" was
   * unaffected only because its cutoff is a constant `null`.
   */
  const cutoff = useMemo(() => cutoffFor(filter, before), [filter, before]);

  /**
   * How many the cutoff covers, counted by the backend.
   *
   * `null` while that is in flight, which is what keeps the summary from
   * flashing a stale number - and the delete button disabled, so a click cannot
   * land against a count that has not been worked out yet.
   */
  const [matches, setMatches] = useState<number | null>(null);

  useEffect(() => {
    if (cutoff === undefined) {
      setMatches(0);
      return;
    }

    // Typing in the date field walks through several invalid and valid dates,
    // so this is debounced and, more importantly, guarded: an earlier count
    // that resolves late must not overwrite a later one.
    let current = true;
    setMatches(null);
    const timer = setTimeout(() => {
      void countCapturesBefore(cutoff)
        .then((count) => {
          if (current) setMatches(count);
        })
        .catch((error) => {
          console.error("could not count the captures to delete", error);
          if (current) setMatches(0);
        });
    }, 150);

    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [cutoff]);

  const summary =
    matches === null
      ? "Counting..."
      : matches === 0
        ? "Nothing matches - no captures will be deleted."
        : matches === total
          ? `All ${total} captures will be deleted.`
          : `${matches} of ${total} captures will be deleted.`;

  return (
    <div className="modal-backdrop">
      <div className="modal" role="dialog" aria-modal="true" aria-label="Delete captures">
        <header className="modal-header">
          <h2>Delete captures</h2>
          <button type="button" className="modal-close" onClick={onClose} title="Close">
            &times;
          </button>
        </header>

        <section className="setting">
          <div className="setting-text">
            <strong>Which captures</strong>
            <span>The image and its annotations move to the Deleted folder; open it from Settings to free up space.</span>
          </div>

          <Select
            className="field-select"
            value={filter}
            options={PRESETS.map((preset) => ({ value: preset.value, label: preset.label }))}
            onChange={setFilter}
            label="Which captures to delete"
          />
        </section>

        {filter === "before" && (
          <section className="setting setting-secondary">
            <div className="setting-text">
              <strong>Before</strong>
              <span>Captures taken on this day are kept.</span>
            </div>
            <input
              type="date"
              className="field-input"
              value={before}
              max={todayValue()}
              onChange={(event) => setBefore(event.target.value)}
              aria-label="Cut-off date"
            />
          </section>
        )}

        {/* Fixed-height slot so the dialog does not resize as the count changes. */}
        <div className="setting-message">
          <p className={matches ? "setting-warning" : "setting-hint"}>{summary}</p>
        </div>

        <footer className="modal-footer">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="btn danger"
            disabled={busy || !matches || cutoff === undefined}
            onClick={async () => {
              // Guarded above, and again here: `cutoff` of `undefined` is an
              // unreadable date, while `null` is a deliberate "everything".
              if (!matches || cutoff === undefined) return;
              setBusy(true);
              try {
                await onDelete(cutoff, matches);
                onClose();
              } finally {
                setBusy(false);
              }
            }}
          >
            <TrashIcon />
            <span>{busy ? "Deleting..." : `Delete ${matches ?? 0}`}</span>
          </button>
        </footer>
      </div>
    </div>
  );
}
