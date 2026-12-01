import { EmptyState } from "./emptyState";
import { formatDateTime } from "./formatters";

import type { Workspace } from "./useWorkspace";

/**
 * Git stores commit times in seconds and the ECMAScript Date range is ±8.64e15 ms, so a
 * corrupt or hand-written commit can fall outside it. Such a Date is invalid, and both
 * `toISOString()` and `Intl` formatting throw on it.
 */
const MAX_DATE_SECONDS = 8.64e12;

function commitDate(time: number): Date | null {
  // The comparison is false for NaN and ±Infinity as well, so no separate finite check.
  return Math.abs(time) <= MAX_DATE_SECONDS ? new Date(time * 1000) : null;
}

export default function HistoryPane({ workspace }: { workspace: Workspace }) {
  const {
    commits,
    hasMore,
    commitTotal,
    selectedCommit,
    busy,
    chooseCommit,
    chooseRevision,
    loadMore,
  } = workspace;
  return (
    <aside className="history-column" aria-label="Commit history">
      <div className="column-heading">
        <h2>Commits</h2>
        {selectedCommit && (
          <button
            className="back-to-head"
            onClick={() => void chooseRevision("HEAD")}
            disabled={busy}
          >
            Back to HEAD
          </button>
        )}
        <span>{commitTotal}</span>
      </div>
      <div className="pane-scroll history-content">
        {commits.length === 0 ? (
          <EmptyState title="No commits" detail="HEAD has not been created yet." />
        ) : (
          <div className="commit-list">
            {commits.map((commit) => {
              const date = commitDate(commit.time);
              return (
                <button
                  key={commit.id}
                  className={`commit-row ${selectedCommit === commit.id ? "is-selected" : ""}`}
                  onClick={() => void chooseCommit(commit)}
                  disabled={busy}
                  title={commit.message}
                  aria-pressed={selectedCommit === commit.id}
                >
                  <span className="commit-line" aria-hidden="true" />
                  <span className="commit-copy">
                    <strong>{commit.summary || "(No message)"}</strong>
                    <small>
                      <code>{commit.shortId}</code>
                      <span>{commit.author}</span>
                    </small>
                  </span>
                  {date ? (
                    <time dateTime={date.toISOString()}>{formatDateTime(commit.time)}</time>
                  ) : (
                    // Keep the row and its date slot; only the machine-readable value is gone.
                    <time>Unknown date</time>
                  )}
                </button>
              );
            })}
            {hasMore && (
              <button className="load-more" onClick={() => void loadMore()} disabled={busy}>
                Load more
              </button>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
