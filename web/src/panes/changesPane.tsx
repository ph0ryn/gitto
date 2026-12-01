import { EntryIcon } from "./entryIcon";

export type Change = {
  path: string;
  oldPath?: string;
  kind: string;
  comparison: string;
};

export type ChangesPaneProps = {
  changes: readonly Change[];
  working: boolean;
  selectedPath?: string;
  selectedComparison?: string;
  onSelect: (change: Change) => void;
};

type ChangeGroup = {
  label: "Tracked" | "Untracked" | "Commit";
  changes: readonly Change[];
};

type ChangeState = "modified" | "added" | "untracked" | "deleted" | "conflicted";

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

// The stylesheet has one glyph per status; rename and copy are shown as modifications.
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

function splitPath(path: string): { name: string; parent: string } {
  const slash = path.lastIndexOf("/");
  return slash < 0
    ? { name: path, parent: "" }
    : { name: path.slice(slash + 1), parent: path.slice(0, slash) };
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
  selected,
  working,
  onSelect,
}: {
  change: Change;
  selected: boolean;
  working: boolean;
  onSelect: (change: Change) => void;
}) {
  const { name, parent } = splitPath(change.path);
  const title = change.oldPath
    ? `${change.path} (${originLabel(change)} ${change.oldPath})`
    : change.path;

  return (
    <li>
      <div className="change-item">
        <button
          type="button"
          className={`tree-row change-row ${selected ? "is-selected" : ""}`}
          title={title}
          data-change={changeState(change.kind)}
          aria-label={rowLabel(change)}
          aria-pressed={selected}
          onClick={() => onSelect(change)}
        >
          <span className="tree-chevron is-leaf" aria-hidden="true" />
          <EntryIcon name={name} kind="blob" />
          <span className="tree-name">{name}</span>
          {parent ? <span className="change-parent">{parent}</span> : null}
          <span className="status-mark" aria-hidden="true" />
        </button>
        {working ? <StageCheckbox change={change} /> : null}
      </div>
    </li>
  );
}

function EmptyState({ working }: { working: boolean }) {
  return (
    <div className="empty-state">
      <strong>No changes</strong>
      <p>{working ? "The working tree is clean." : "This commit has no file changes."}</p>
    </div>
  );
}

export function ChangesPane({
  changes,
  working,
  selectedPath,
  selectedComparison,
  onSelect,
}: ChangesPaneProps) {
  const groups = changeGroups(changes, working);

  return (
    <aside className="changes-column" aria-label="Changed files">
      <div className="column-heading">
        <h2>Changes</h2>
        <span>{fileCount(changes)}</span>
      </div>
      <div className="pane-scroll changes-list">
        {groups.length === 0 ? (
          <EmptyState working={working} />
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
                <ul className="tree-list change-tree">
                  {group.changes.map((change) => (
                    <ChangeRow
                      key={`${change.comparison}:${change.path}:${change.oldPath ?? ""}`}
                      change={change}
                      working={working}
                      selected={
                        change.path === selectedPath && change.comparison === selectedComparison
                      }
                      onSelect={onSelect}
                    />
                  ))}
                </ul>
              </details>
            );
          })
        )}
      </div>
    </aside>
  );
}

export default ChangesPane;
