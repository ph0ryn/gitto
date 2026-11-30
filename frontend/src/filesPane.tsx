import { EmptyState } from "./emptyState";
import FileTree from "./fileTree";
import { RepositoryCloseButton } from "./repositorySession";

import type { Workspace } from "./useWorkspace";

export default function FilesPane({ workspace }: { workspace: Workspace }) {
  const {
    repo,
    busy,
    selectedCommit,
    selectedBranchRevision,
    showHeadOption,
    chooseRevision,
    tree,
    fileCount,
    localPaths,
    fileDecorations,
    viewingHead,
    refreshVersion,
    loadChildren,
    openEntry,
    setError,
    fileView,
    selectedChange,
    viewLabel,
  } = workspace;
  return (
    <aside className="files-column" aria-label="File tree">
      <div className="column-heading branch-heading">
        <svg
          className="ui-icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          aria-hidden="true"
        >
          <circle cx="6" cy="5" r="2" />
          <circle cx="6" cy="19" r="2" />
          <circle cx="18" cy="5" r="2" />
          <path d="M6 7v10M18 7a9 9 0 0 1-9 9H6" />
        </svg>
        <select
          aria-label="Branch"
          value={selectedCommit ?? selectedBranchRevision}
          onChange={(event) => {
            if (event.target.value === "HEAD") {
              void chooseRevision("HEAD");
              return;
            }
            const branch = repo?.branches.find((item) => item.revision === event.target.value);
            if (branch) void chooseRevision(branch.revision);
          }}
          disabled={busy || (!repo?.branches.length && !repo?.head)}
        >
          {selectedCommit && (
            <option value={selectedCommit}>Commit {selectedCommit.slice(0, 8)}</option>
          )}
          {showHeadOption && <option value="HEAD">HEAD</option>}
          {repo?.branches.length
            ? repo.branches.map((branch) => (
                <option key={branch.revision} value={branch.revision}>
                  {branch.name}
                </option>
              ))
            : !showHeadOption && <option value="HEAD">No branches</option>}
        </select>
        <RepositoryCloseButton />
      </div>
      <div className="pane-toolbar">
        <h2>{repo?.name}</h2>
      </div>
      <div className="pane-scroll tree-content">
        {fileCount === 0 ? (
          <EmptyState title="No files" detail="This revision has no files to display." />
        ) : (
          <FileTree
            key={workspace.revision}
            entries={tree}
            selectedPath={fileView?.path}
            revealPath={fileView?.path ?? (selectedChange ? viewLabel : undefined)}
            decorations={viewingHead ? fileDecorations : undefined}
            localPaths={localPaths}
            refreshVersion={refreshVersion}
            disabled={busy}
            loadChildren={loadChildren}
            onSelect={(entry) => void openEntry(entry)}
            onError={setError}
          />
        )}
      </div>
    </aside>
  );
}
