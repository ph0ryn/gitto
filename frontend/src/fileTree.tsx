import { useEffect, useMemo, useRef, useState } from "react";

import EntryIcon from "./entryIcon";

export type TreeEntry = {
  name: string;
  path: string;
  kind: "tree" | "blob" | "symlink" | "submodule";
  size: number | null;
  local?: boolean;
};

export function mergeLocalEntries(entries: TreeEntry[], paths: string[], parentPath = "") {
  const merged = new Map(entries.map((entry) => [entry.path, entry]));
  const prefix = parentPath ? `${parentPath}/` : "";
  for (const path of paths) {
    if (!path.startsWith(prefix)) continue;
    const parts = path.slice(prefix.length).split("/");
    const childPath = `${prefix}${parts[0]}`;
    const kind = parts.length > 1 ? "tree" : "blob";
    const current = merged.get(childPath);
    if (
      !current ||
      (kind === "tree" && current.kind !== "tree") ||
      (kind === "blob" && current.kind === "tree" && !current.local)
    ) {
      merged.set(childPath, {
        name: parts[0],
        path: childPath,
        kind,
        size: null,
        local: true,
      });
    }
  }
  return [...merged.values()];
}

export function TreeChevron({ expanded }: { expanded?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`tree-chevron ${expanded === undefined ? "is-leaf" : expanded ? "is-open" : ""}`}
    />
  );
}

const EMPTY_PATHS: string[] = [];

type FileTreeProps = {
  entries: TreeEntry[];
  selectedPath?: string;
  revealPath?: string;
  decorations?: Map<string, string>;
  localPaths?: string[];
  disabled: boolean;
  loadChildren: (entry: TreeEntry) => Promise<TreeEntry[]>;
  refreshVersion?: number;
  onSelect: (entry: TreeEntry) => void;
  onError: (message: string) => void;
  depth?: number;
  parentPath?: string;
};

export default function FileTree({ entries, depth = 0, parentPath = "", ...props }: FileTreeProps) {
  const localPaths = props.localPaths ?? EMPTY_PATHS;
  const sorted = useMemo(() => {
    return mergeLocalEntries(entries, localPaths, parentPath).sort(
      (a, b) =>
        Number(b.kind === "tree") - Number(a.kind === "tree") || a.name.localeCompare(b.name),
    );
  }, [entries, localPaths, parentPath]);
  return (
    <ul className="tree-list">
      {sorted.map((entry) => (
        <FileTreeItem key={`${entry.path}:${entry.kind}`} entry={entry} depth={depth} {...props} />
      ))}
    </ul>
  );
}

function FileTreeItem({
  entry,
  depth,
  ...props
}: Omit<FileTreeProps, "entries" | "depth"> & { entry: TreeEntry; depth: number }) {
  const [expanded, setExpanded] = useState(false);
  const [children, setChildren] = useState<TreeEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const initialLoading = loading && children === null;
  const refreshVersion = props.refreshVersion ?? 0;
  const folder = entry.kind === "tree";
  const loaded = useRef<{
    refreshVersion: number;
    loadChildren: FileTreeProps["loadChildren"];
    local: boolean;
  } | null>(null);
  const pending = useRef<{ cancelled: boolean } | null>(null);
  const revealPath = props.revealPath ?? props.selectedPath;

  useEffect(() => {
    if (folder && revealPath?.startsWith(`${entry.path}/`)) setExpanded(true);
  }, [folder, entry.path, revealPath]);

  function cancelPending() {
    if (pending.current) pending.current.cancelled = true;
    pending.current = null;
    setLoading(false);
  }

  function load() {
    if (pending.current) return;
    const request = { cancelled: false };
    pending.current = request;
    setLoading(true);
    let promise: Promise<TreeEntry[]>;
    try {
      promise = props.loadChildren(entry);
    } catch (reason) {
      promise = Promise.reject(reason);
    }
    void promise
      .then((entries) => {
        if (request.cancelled) return;
        pending.current = null;
        loaded.current = { refreshVersion, loadChildren: props.loadChildren, local: false };
        setChildren(entries);
      })
      .catch((reason: unknown) => {
        if (request.cancelled) return;
        pending.current = null;
        props.onError(reason instanceof Error ? reason.message : "Could not load the folder.");
      })
      .finally(() => {
        if (!request.cancelled) {
          pending.current = null;
          setLoading(false);
        }
      });
  }

  useEffect(() => {
    if (!expanded) return;
    const current = loaded.current;
    if (
      current?.refreshVersion === refreshVersion &&
      current.loadChildren === props.loadChildren &&
      current.local === Boolean(entry.local)
    ) {
      return;
    }
    if (entry.local) {
      loaded.current = { refreshVersion, loadChildren: props.loadChildren, local: true };
      setChildren([]);
      return;
    }
    load();
    return cancelPending;
  }, [expanded, props.loadChildren, entry.local, entry.kind]);

  useEffect(() => {
    if (!expanded || entry.local || pending.current) return;
    const current = loaded.current;
    if (
      current?.refreshVersion === refreshVersion &&
      current.loadChildren === props.loadChildren &&
      !current.local
    ) {
      return;
    }
    load();
  }, [refreshVersion]);

  function select() {
    if (!folder) {
      props.onSelect(entry);
      return;
    }
    setExpanded(!expanded);
  }

  return (
    <li>
      <button
        className={`tree-row ${props.selectedPath === entry.path ? "is-selected" : ""}`}
        style={{ paddingLeft: 8 + depth * 16 }}
        aria-expanded={folder ? expanded : undefined}
        aria-current={!folder && props.selectedPath === entry.path ? true : undefined}
        aria-busy={loading || undefined}
        title={entry.path}
        data-change={props.decorations?.get(entry.path)}
        aria-description={props.decorations?.get(entry.path)}
        disabled={props.disabled || initialLoading}
        onClick={select}
      >
        <TreeChevron expanded={folder ? expanded : undefined} />
        <EntryIcon name={entry.name} kind={entry.kind} expanded={expanded} />
        <span className={folder ? undefined : "tree-name"}>{entry.name}</span>
      </button>
      <div
        className="tree-children"
        hidden={!expanded}
        style={{ "--guide-left": `${15 + depth * 16}px` } as React.CSSProperties}
      >
        {initialLoading && (
          <p className="tree-loading" style={{ paddingLeft: 24 + depth * 16 }}>
            Loading…
          </p>
        )}
        {children && (
          <FileTree entries={children} depth={depth + 1} {...props} parentPath={entry.path} />
        )}
      </div>
    </li>
  );
}
