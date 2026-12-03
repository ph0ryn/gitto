import { EntryIcon } from "./entryIcon";

import type { CSSProperties } from "react";

export type FileNode = {
  path: string;
  name: string;
  kind: "tree" | "blob" | "symlink" | "submodule";
  change?: string;
};

export type FilesPaneProps = {
  options: readonly { value: string; label: string }[];
  revision: string;
  name: string;
  selectedPath?: string;
  expanded: ReadonlySet<string>;
  directories: ReadonlyMap<string, readonly FileNode[]>;
  errors: ReadonlyMap<string, string>;
  onRevision: (value: string) => void;
  onToggle: (path: string) => void;
  onRetry: (path: string) => void;
  onFile: (path: string) => void;
  onClose: () => void;
};

type TreeProps = Pick<
  FilesPaneProps,
  "selectedPath" | "expanded" | "directories" | "errors" | "onToggle" | "onRetry" | "onFile"
>;

function BranchIcon() {
  return (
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
  );
}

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

export function TreeChevron({ expanded }: { expanded?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`tree-chevron ${expanded === undefined ? "is-leaf" : expanded ? "is-open" : ""}`}
    />
  );
}

function TreeLevel({ path, depth, ...tree }: TreeProps & { path: string; depth: number }) {
  const entries = tree.directories.get(path);
  if (!entries) {
    const error = tree.errors.get(path);
    if (error === undefined) return <p className="tree-loading">Loading…</p>;
    return (
      <div className="tree-error" role="alert">
        <p className="tree-error-message">{error}</p>
        <button type="button" onClick={() => tree.onRetry(path)}>
          Retry
        </button>
      </div>
    );
  }
  return (
    <ul className="tree-list">
      {entries.map((entry) => (
        <TreeNode key={entry.path} entry={entry} depth={depth} {...tree} />
      ))}
    </ul>
  );
}

function TreeNode({
  entry,
  depth,
  selectedPath,
  expanded,
  directories,
  errors,
  onToggle,
  onRetry,
  onFile,
}: TreeProps & { entry: FileNode; depth: number }) {
  const folder = entry.kind === "tree";
  const open = folder ? expanded.has(entry.path) : undefined;
  const selected = !folder && selectedPath === entry.path;

  function activate() {
    if (folder) onToggle(entry.path);
    else onFile(entry.path);
  }

  return (
    <li>
      <button
        type="button"
        className={`tree-row ${selected ? "is-selected" : ""}`}
        style={{ paddingLeft: 8 + depth * 16 }}
        aria-expanded={open}
        aria-current={selected ? true : undefined}
        title={entry.path}
        data-change={entry.change}
        aria-description={entry.change}
        onClick={activate}
      >
        <TreeChevron expanded={open} />
        <EntryIcon name={entry.name} kind={entry.kind} expanded={open} />
        <span className="tree-name">{entry.name}</span>
        {entry.change ? <span className="status-mark" aria-hidden="true" /> : null}
      </button>
      {open ? (
        <div
          className="tree-children"
          style={{ "--guide-left": `${15 + depth * 16}px` } as CSSProperties}
        >
          <TreeLevel
            path={entry.path}
            depth={depth + 1}
            selectedPath={selectedPath}
            expanded={expanded}
            directories={directories}
            errors={errors}
            onToggle={onToggle}
            onRetry={onRetry}
            onFile={onFile}
          />
        </div>
      ) : null}
    </li>
  );
}

export function FilesPane({
  options,
  revision,
  name,
  selectedPath,
  expanded,
  directories,
  errors,
  onRevision,
  onToggle,
  onRetry,
  onFile,
  onClose,
}: FilesPaneProps) {
  return (
    <aside className="files-column" aria-label="File tree">
      <div className="column-heading branch-heading">
        <BranchIcon />
        <select
          aria-label="Branch"
          value={revision}
          onChange={(event) => onRevision(event.target.value)}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="icon-button repository-close-button"
          aria-label="Close repository"
          title="Close repository"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </div>
      <div className="pane-toolbar">
        <h2>{name}</h2>
      </div>
      <div className="pane-scroll tree-content">
        <TreeLevel
          path=""
          depth={0}
          selectedPath={selectedPath}
          expanded={expanded}
          directories={directories}
          errors={errors}
          onToggle={onToggle}
          onRetry={onRetry}
          onFile={onFile}
        />
      </div>
    </aside>
  );
}
