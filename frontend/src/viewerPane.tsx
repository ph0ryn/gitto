import CodeViewer from "./codeViewer";
import DiffViewer from "./diffViewer";
import { EmptyState } from "./emptyState";
import EntryIcon from "./entryIcon";
import { formatBytes, MAX_PREVIEW_BYTES } from "./formatters";
import SearchResults from "./searchResults";
import { MAX_HIGHLIGHT_BYTES } from "./syntaxHighlight";

import type { FileView } from "./types";
import type { Workspace } from "./useWorkspace";

export default function ViewerPane({ workspace }: { workspace: Workspace }) {
  const {
    busy,
    previewLoading,
    error,
    hasView,
    viewLabel,
    fileView,
    fileEntry,
    diffView,
    focusLine,
    search,
    closeView,
    submitSearch,
    openEntry,
  } = workspace;
  return (
    <section
      className="viewer-column"
      aria-label="Repository content"
      aria-busy={busy || previewLoading}
    >
      <header className="viewer-heading">
        {hasView && (
          <>
            {fileView && fileEntry && <EntryIcon name={viewLabel} kind={fileEntry.kind} />}
            <h2 title={viewLabel} aria-label={viewLabel}>
              <span className="viewer-directory">
                {viewLabel.slice(0, viewLabel.lastIndexOf("/") + 1)}
              </span>
              <span className="viewer-filename">
                {viewLabel.slice(viewLabel.lastIndexOf("/") + 1)}
              </span>
            </h2>
            <button
              className="icon-button"
              aria-label="Close view"
              title="Close view"
              disabled={busy}
              onClick={closeView}
            >
              <svg
                className="ui-icon"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                aria-hidden="true"
              >
                <path d="m7 7 10 10M7 17 17 7" />
              </svg>
            </button>
          </>
        )}
        <button
          className="icon-button viewer-search-toggle"
          aria-label="Search"
          title="Search repository"
          aria-expanded={search.open}
          aria-controls="repository-search"
          disabled={busy}
          onClick={() => search.setOpen((open) => !open)}
        >
          <svg
            className="ui-icon"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            aria-hidden="true"
          >
            <circle cx="10.5" cy="10.5" r="6.5" />
            <path d="m16 16 5 5" />
          </svg>
        </button>
      </header>
      <form
        id="repository-search"
        className="repository-search"
        role="search"
        hidden={!search.open}
        onSubmit={(event) => {
          event.preventDefault();
          submitSearch();
        }}
      >
        <input
          ref={search.input}
          type="search"
          aria-label="Search repository"
          placeholder="Search repository · press Enter"
          disabled={busy}
          required
        />
      </form>
      {error && (
        <div className="inline-error" role="alert">
          {error}
        </div>
      )}
      <div className="pane-scroll viewer-content">
        {search.query !== null ? (
          search.error ? (
            <div className="inline-error" role="alert">
              {search.error}
            </div>
          ) : search.result ? (
            <SearchResults
              result={search.result}
              query={search.query}
              disabled={busy || previewLoading}
              onOpen={(path, line) =>
                void openEntry(
                  {
                    name: path.slice(path.lastIndexOf("/") + 1),
                    path,
                    kind: "blob",
                    size: null,
                  },
                  line,
                )
              }
            />
          ) : (
            <div className="viewer-loading" role="status">
              Searching…
            </div>
          )
        ) : diffView ? (
          <DiffViewer view={diffView} />
        ) : fileView ? (
          <FileViewer file={fileView} focusLine={focusLine} />
        ) : busy || previewLoading ? (
          <div className="viewer-loading">Loading…</div>
        ) : (
          <EmptyState
            title="Open a file"
            detail="Choose a file from the tree, or select a change or commit to view its diff."
          />
        )}
      </div>
    </section>
  );
}

export function FileViewer({ file, focusLine }: { file: FileView; focusLine?: number }) {
  if (file.kind === "binary")
    return (
      <EmptyState
        title="Binary file"
        detail={`This ${formatBytes(file.size)} binary file cannot be previewed.`}
      />
    );
  if (file.kind === "tooLarge")
    return (
      <EmptyState
        title="File is too large"
        detail={`The file (${formatBytes(file.size)}) exceeds the ${formatBytes(MAX_PREVIEW_BYTES)} preview limit.`}
      />
    );
  if (file.kind === "submodule")
    return (
      <EmptyState title="Submodule" detail="Submodule contents belong to a separate repository." />
    );
  if (file.content === null)
    return (
      <EmptyState
        title="No preview"
        detail={`The text of this ${formatBytes(file.size)} file is unavailable.`}
      />
    );
  return (
    <>
      {(file.removed || file.changesTruncated || file.size > MAX_HIGHLIGHT_BYTES) && (
        <div className="diff-summary">
          {file.removed && <span>Removed from working tree</span>}
          {file.changesTruncated && (
            <span className="diff-truncated">Change markers truncated</span>
          )}
          {file.size > MAX_HIGHLIGHT_BYTES && <span>Syntax highlighting disabled</span>}
        </div>
      )}
      <CodeViewer
        content={file.content}
        path={file.path}
        changes={file.changes}
        focusLine={focusLine}
      />
    </>
  );
}
