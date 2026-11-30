import { EmptyState } from "./emptyState";
import { formatDateTime } from "./formatters";

import type { Workspace } from "./useWorkspace";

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
            {commits.map((commit) => (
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
                <time dateTime={new Date(commit.time * 1000).toISOString()}>
                  {formatDateTime(commit.time)}
                </time>
              </button>
            ))}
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
