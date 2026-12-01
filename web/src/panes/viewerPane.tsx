import { useEffect, useRef, useState } from "react";

import { EntryIcon } from "./entryIcon";
import { DiffView, EmptyState, FileView, iconKind, SearchView } from "./viewerContent";

import type { DiffResult, FileContent, LineTarget, SearchResult } from "./viewerContent";

export type {
  DiffFile,
  DiffLine,
  DiffResult,
  FileContent,
  FileMark,
  FileVersion,
  Hunk,
  LineTarget,
  SearchFile,
  SearchLine,
  SearchResult,
} from "./viewerContent";

export type ViewerPaneProps = {
  path?: string;
  compare?: string;
  view: "file" | "diff" | "search" | "";
  content?: FileContent;
  diff?: DiffResult;
  search?: SearchResult;
  query: string;
  line?: number;
  loading: boolean;
  error?: string;
  onClose: () => void;
  onSearch: (query: string) => void;
  onOpenLine: LineTarget;
  onShowDiff: () => void;
  onShowFile: (path: string, line?: number) => void;
};

function CloseIcon() {
  return (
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
  );
}

function SearchIcon() {
  return (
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
  );
}

function splitPath(path: string): { directory: string; filename: string } {
  const slash = path.lastIndexOf("/");
  return slash < 0
    ? { directory: "", filename: path }
    : { directory: path.slice(0, slash + 1), filename: path.slice(slash + 1) };
}

function ViewerLoading({ label }: { label: string }) {
  return (
    <div className="viewer-loading" role="status">
      {label}
    </div>
  );
}

function ViewerContent({
  view,
  content,
  diff,
  search,
  query,
  line,
  loading,
  onOpenLine,
  onShowDiff,
  onShowFile,
}: Pick<
  ViewerPaneProps,
  | "view"
  | "content"
  | "diff"
  | "search"
  | "query"
  | "line"
  | "loading"
  | "onOpenLine"
  | "onShowDiff"
  | "onShowFile"
>) {
  if (view === "search") {
    if (search) return <SearchView result={search} query={query} onShowFile={onShowFile} />;
    if (loading) return <ViewerLoading label="Searching…" />;
    return <EmptyState title="No matches" detail="Try another search term." />;
  }
  if (view === "diff") {
    if (diff) return <DiffView diff={diff} onOpenLine={onOpenLine} />;
    if (loading) return <ViewerLoading label="Loading…" />;
    return <EmptyState title="No diff" detail="This comparison has no changes to show." />;
  }
  if (view === "file") {
    if (content) {
      return <FileView content={content} focusLine={line} onShowDiff={onShowDiff} />;
    }
    if (loading) return <ViewerLoading label="Loading…" />;
    return <EmptyState title="Open a file" detail="Choose a file from the tree to view it." />;
  }
  if (loading) return <ViewerLoading label="Loading…" />;
  return (
    <EmptyState
      title="Open a file"
      detail="Choose a file from the tree, or select a change or commit to view its diff."
    />
  );
}

export function ViewerPane({
  path,
  compare,
  view,
  content,
  diff,
  search,
  query,
  line,
  loading,
  error,
  onClose,
  onSearch,
  onOpenLine,
  onShowDiff,
  onShowFile,
}: ViewerPaneProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [draft, setDraft] = useState(query);
  const input = useRef<HTMLInputElement>(null);

  // The submitted query comes from the URL or the app; the field follows it
  // without losing what the user is still typing.
  useEffect(() => setDraft(query), [query]);
  useEffect(() => {
    if (searchOpen) input.current?.focus();
  }, [searchOpen]);

  const parts = path === undefined ? null : splitPath(path);

  return (
    <section className="viewer-column" aria-label="Repository content" aria-busy={loading}>
      <header className="viewer-heading">
        {parts ? (
          <>
            <EntryIcon
              name={parts.filename}
              kind={iconKind(view === "file" ? content?.kind : undefined)}
            />
            <h2 title={path} aria-label={path}>
              <span className="viewer-directory">{parts.directory}</span>
              <span className="viewer-filename">{parts.filename}</span>
            </h2>
          </>
        ) : null}
        {compare ? (
          <span className="viewer-compare" title={compare}>
            {compare}
          </span>
        ) : null}
        {view !== "" ? (
          <button
            type="button"
            className="icon-button"
            aria-label="Close view"
            title="Close view"
            disabled={loading}
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        ) : null}
        <button
          type="button"
          className="icon-button viewer-search-toggle"
          aria-label="Search"
          title="Search repository"
          aria-expanded={searchOpen}
          aria-controls="repository-search"
          disabled={loading}
          onClick={() => setSearchOpen((open) => !open)}
        >
          <SearchIcon />
        </button>
      </header>
      <form
        id="repository-search"
        className="repository-search"
        role="search"
        hidden={!searchOpen}
        onSubmit={(event) => {
          event.preventDefault();
          if (draft === "") return;
          onSearch(draft);
        }}
      >
        <input
          ref={input}
          type="search"
          aria-label="Search repository"
          placeholder="Search repository · press Enter"
          value={draft}
          disabled={loading}
          required
          onChange={(event) => setDraft(event.target.value)}
        />
      </form>
      {error ? (
        <div className="inline-error" role="alert">
          {error}
        </div>
      ) : null}
      <div className="pane-scroll viewer-content">
        <ViewerContent
          view={view}
          content={content}
          diff={diff}
          search={search}
          query={query}
          line={line}
          loading={loading}
          onOpenLine={onOpenLine}
          onShowDiff={onShowDiff}
          onShowFile={onShowFile}
        />
      </div>
    </section>
  );
}

export default ViewerPane;
