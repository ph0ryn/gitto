import { EntryIcon } from "./entryIcon";
import { TreeChevron } from "./filesPane";

import type { CSSProperties } from "react";

export type Change = {
  path: string;
  oldPath?: string;
  kind: string;
  comparison: string;
};

export type ChangesPaneProps = {
  deletedFolders?: readonly string[];
  changes: readonly Change[];
  working: boolean;
  browsingBranch?: boolean;
  selectedPath?: string;
  selectedComparison?: string;
  onSelect: (change: Change) => void;
};

type ChangeGroup = {
  label: "Tracked" | "Untracked" | "Commit";
  changes: readonly Change[];
};

type ChangeState = "modified" | "added" | "untracked" | "deleted" | "conflicted";
type ChangeFolder = {
  name: string;
  path: string;
  state: ChangeState;
  children: ChangeNode[];
};
type ChangeNode = ChangeFolder | { name: string; change: Change };

const statePriority: Record<ChangeState, number> = {
  untracked: 0,
  added: 1,
  modified: 2,
  deleted: 3,
  conflicted: 4,
};

function isUntracked(change: Change): boolean {
  return change.kind === "untracked" || change.comparison === "untracked";
}

function changeGroups(changes: readonly Change[], working: boolean): ChangeGroup[] {
  if (!working) {
    return changes.length === 0 ? [] : [{ label: "Commit", changes }];
  }

  const tracked = changes.filter((change) => !isUntracked(change));
  const untracked = changes.filter(isUntracked);
  const groups: ChangeGroup[] = [];
  if (tracked.length > 0) groups.push({ label: "Tracked", changes: tracked });
  if (untracked.length > 0) groups.push({ label: "Untracked", changes: untracked });
  return groups;
}

function fileCount(changes: readonly Change[]): number {
  return new Set(changes.map((change) => change.path)).size;
}

function changeState(kind: string): ChangeState {
  switch (kind) {
    case "added":
    case "untracked":
    case "deleted":
    case "conflicted":
      return kind;
    default:
      return "modified";
  }
}

function comparisonLabel(change: Change): string {
  if (change.kind === "conflicted") return "Conflict";
  switch (change.comparison) {
    case "staged":
      return "Staged";
    case "unstaged":
      return "Unstaged";
    case "conflict":
      return "Conflict";
    case "untracked":
      return "Untracked";
    case "committed":
      return "Commit";
    default:
      return change.comparison || "Change";
  }
}

function originLabel(change: Change): string {
  return change.kind === "copied" ? "copied from" : "renamed from";
}

function rowLabel(change: Change): string {
  const origin = change.oldPath ? `, ${originLabel(change)} ${change.oldPath}` : "";
  return `${change.path} diff (${comparisonLabel(change)} · ${change.kind}${origin})`;
}

function changeTree(changes: readonly Change[], deletedFolders: readonly string[]): ChangeNode[] {
  const root: ChangeNode[] = [];
  const folders = new Map<string, ChangeFolder>();
  for (const change of changes) {
    const parts = change.path.split("/");
    const state = change.kind === "deleted" ? "modified" : changeState(change.kind);
    let children = root;
    let path = "";
    for (const name of parts.slice(0, -1)) {
      path = path === "" ? name : `${path}/${name}`;
      let folder = folders.get(path);
      if (folder === undefined) {
        folder = { name, path, state, children: [] };
        folders.set(path, folder);
        children.push(folder);
      } else if (statePriority[state] > statePriority[folder.state]) {
        folder.state = state;
      }
      children = folder.children;
    }
    children.push({ name: parts.at(-1) ?? change.path, change });
  }
  for (const path of deletedFolders) {
    const folder = folders.get(path);
    if (folder) folder.state = "deleted";
  }
  return compact(root);
}

function compact(nodes: ChangeNode[]): ChangeNode[] {
  return nodes
    .map((node) => {
      if (!("children" in node)) return node;
      let { name, path, children } = node;
      while (
        children.length === 1 &&
        "children" in children[0] &&
        node.state === children[0].state
      ) {
        const child = children[0];
        name = `${name}/${child.name}`;
        path = child.path;
        children = child.children;
      }
      return { ...node, name, path, children: compact(children) };
    })
    .sort(
      (a, b) => Number("children" in b) - Number("children" in a) || a.name.localeCompare(b.name),
    );
}

function StageCheckbox({ change }: { change: Change }) {
  const staged = change.comparison === "staged";
  return (
    <input
      type="checkbox"
      className="stage-checkbox"
      aria-label={`Staged: ${change.path}`}
      title={staged ? "Staged (read-only)" : "Not staged (read-only)"}
      checked={staged}
      disabled
      readOnly
    />
  );
}

function ChangeRow({
  change,
  name,
  depth,
  selected,
  working,
  onSelect,
}: {
  change: Change;
  name: string;
  depth: number;
  selected: boolean;
  working: boolean;
  onSelect: (change: Change) => void;
}) {
  const title = change.oldPath
    ? `${change.path} (${originLabel(change)} ${change.oldPath})`
    : change.path;

  return (
    <div className="change-item">
      <button
        type="button"
        className={`tree-row change-row ${selected ? "is-selected" : ""}`}
        style={{ paddingLeft: 8 + depth * 16 }}
        title={title}
        data-change={changeState(change.kind)}
        aria-label={rowLabel(change)}
        aria-pressed={selected}
        onClick={() => onSelect(change)}
      >
        <TreeChevron />
        <EntryIcon name={name} kind="blob" />
        <span className="tree-name">{name}</span>
      </button>
      {working ? <StageCheckbox change={change} /> : null}
    </div>
  );
}

type TreeProps = Pick<
  ChangesPaneProps,
  "working" | "selectedPath" | "selectedComparison" | "onSelect"
>;

function ChangeTree({
  nodes,
  depth = 0,
  ...props
}: TreeProps & { nodes: ChangeNode[]; depth?: number }) {
  return (
    <ul className="tree-list change-tree">
      {nodes.map((node) => {
        if ("children" in node) {
          return (
            <li key={`folder:${node.path}`}>
              <details open>
                <summary
                  className="tree-row"
                  title={node.path}
                  data-change={node.state}
                  style={{ paddingLeft: 8 + depth * 16 }}
                >
                  <TreeChevron expanded />
                  <EntryIcon name={node.path} kind="tree" />
                  <EntryIcon name={node.path} kind="tree" expanded />
                  <span className="tree-name">{node.name}</span>
                </summary>
                <div
                  className="tree-children"
                  style={{ "--guide-left": `${15 + depth * 16}px` } as CSSProperties}
                >
                  <ChangeTree nodes={node.children} depth={depth + 1} {...props} />
                </div>
              </details>
            </li>
          );
        }
        const { change, name } = node;
        return (
          <li key={`file:${change.comparison}:${change.path}:${change.oldPath ?? ""}`}>
            <ChangeRow
              change={change}
              name={name}
              depth={depth}
              working={props.working}
              selected={
                change.path === props.selectedPath && change.comparison === props.selectedComparison
              }
              onSelect={props.onSelect}
            />
          </li>
        );
      })}
    </ul>
  );
}

function EmptyState({ working, browsingBranch }: { working: boolean; browsingBranch: boolean }) {
  if (browsingBranch) {
    return (
      <div className="empty-state">
        <strong>No commit selected</strong>
        <p>Select a commit to view its changes.</p>
      </div>
    );
  }
  return (
    <div className="empty-state">
      <strong>No changes</strong>
      <p>{working ? "The working tree is clean." : "This commit has no file changes."}</p>
    </div>
  );
}

export function ChangesPane({
  changes: revisionChanges,
  deletedFolders = [],
  working,
  browsingBranch = false,
  selectedPath,
  selectedComparison,
  onSelect,
}: ChangesPaneProps) {
  const changes = browsingBranch ? [] : revisionChanges;
  const groups = changeGroups(changes, working);

  return (
    <aside className="changes-column" aria-label="Changed files">
      <div className="column-heading">
        <h2>Changes</h2>
        <span>{fileCount(changes)}</span>
      </div>
      <div className="pane-scroll changes-list">
        {groups.length === 0 ? (
          <EmptyState working={working} browsingBranch={browsingBranch} />
        ) : (
          groups.map((group) => {
            const count = fileCount(group.changes);
            return (
              <details key={group.label} className="change-group" open>
                <summary>
                  <span>{group.label}</span>
                  <span
                    className="change-stats"
                    title={`${count} ${count === 1 ? "file" : "files"}`}
                  >
                    {count}
                  </span>
                </summary>
                <ChangeTree
                  nodes={changeTree(group.changes, deletedFolders)}
                  working={working}
                  selectedPath={selectedPath}
                  selectedComparison={selectedComparison}
                  onSelect={onSelect}
                />
              </details>
            );
          })
        )}
      </div>
    </aside>
  );
}

export default ChangesPane;
