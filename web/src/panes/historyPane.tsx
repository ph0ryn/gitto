const dateFormat = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export type HistoryCommit = {
  oid: string;
  subject: string;
  author: string;
  date: string;
};

export type HistoryPaneProps = {
  commits: readonly HistoryCommit[];
  total?: number;
  selectedOID?: string;
  canReturnToHead: boolean;
  hasMore: boolean;
  loading: boolean;
  onSelect: (commit: HistoryCommit) => void;
  onHead: () => void;
  onMore: () => void;
};

function commitDate(value: string): { text: string; dateTime?: string } {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { text: "Unknown date" };
  return { text: dateFormat.format(date), dateTime: value };
}

export function HistoryPane({
  commits,
  total,
  selectedOID,
  canReturnToHead,
  hasMore,
  loading,
  onSelect,
  onHead,
  onMore,
}: HistoryPaneProps) {
  return (
    <aside className="history-column" aria-label="Commit history">
      <div className="column-heading">
        <h2>Commits</h2>
        {canReturnToHead ? (
          <button type="button" className="back-to-head" onClick={onHead} disabled={loading}>
            Back to HEAD
          </button>
        ) : null}
        {total === undefined ? null : <span>{total}</span>}
      </div>
      <div className="pane-scroll history-content">
        {commits.length === 0 ? (
          loading ? (
            <p className="viewer-loading">Loading…</p>
          ) : (
            <div className="empty-state">
              <strong>No commits</strong>
              <p>HEAD has not been created yet.</p>
            </div>
          )
        ) : (
          <div className="commit-list">
            {commits.map((commit) => {
              const selected = commit.oid === selectedOID;
              const date = commitDate(commit.date);
              const subject = commit.subject || "(No message)";
              return (
                <button
                  key={commit.oid}
                  type="button"
                  className={`commit-row ${selected ? "is-selected" : ""}`}
                  onClick={() => onSelect(commit)}
                  disabled={loading}
                  title={subject}
                  aria-pressed={selected}
                >
                  <span className="commit-line" aria-hidden="true" />
                  <span className="commit-copy">
                    <strong>{subject}</strong>
                    <small>
                      <code title={commit.oid}>{commit.oid.slice(0, 8)}</code>
                      <span>{commit.author}</span>
                    </small>
                  </span>
                  <time dateTime={date.dateTime}>{date.text}</time>
                </button>
              );
            })}
            {hasMore ? (
              <button type="button" className="load-more" onClick={onMore} disabled={loading}>
                Load more
              </button>
            ) : null}
          </div>
        )}
      </div>
    </aside>
  );
}

export default HistoryPane;
