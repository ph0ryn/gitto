import ChangeTree from "./changeTree";
import { EmptyState } from "./emptyState";

import type { Workspace } from "./useWorkspace";

export default function ChangesPane({ workspace }: { workspace: Workspace }) {
  const { repo, busy, selectedCommit, changeGroups, changeCount, selectedChange, openChange } =
    workspace;
  return (
    <aside className="changes-column" aria-label="Changed files" aria-busy={busy}>
      <div className="column-heading">
        <h2>Changes</h2>
        <span>{changeCount}</span>
      </div>
      <div className="pane-scroll changes-list">
        {repo?.bare && !selectedCommit ? (
          <EmptyState title="No working tree" detail="Committed files are available to browse." />
        ) : changeCount === 0 ? (
          <EmptyState
            title="No changes"
            detail={
              selectedCommit ? "This commit has no file changes." : "The working tree is clean."
            }
          />
        ) : (
          changeGroups.map((group) => (
            <details key={group.label} className="change-group" open>
              <summary>
                {group.label}
                <span className="change-stats">
                  <span className="diff-add">+ {group.stats.additions}</span>
                  <span className="diff-del">− {group.stats.deletions}</span>
                </span>
              </summary>
              <ChangeTree
                nodes={group.nodes}
                disabled={busy}
                selected={selectedChange}
                decorations={group.decorations}
                onSelect={(entry) => void openChange(entry.source, entry)}
              />
            </details>
          ))
        )}
      </div>
    </aside>
  );
}
