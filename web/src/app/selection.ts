/**
 * URL state of one browser tab: the revision it reads, the history base it was
 * opened from, and the file, comparison, search text and line it shows.
 *
 * The workspace route is `/w/{id}` and the selection lives in its query string.
 * `workspaceIdOf`, `parseSelection` and `workspaceUrl` are the only places that
 * read or write that string, so a reload, a pasted link and the back button all
 * restore the same selection. Expansion and scroll position stay in the tab,
 * not in the URL.
 *
 * A revision is one of three different things and they stay separate:
 * no `rev` parameter is an implicit HEAD, which also works while HEAD is
 * unborn; `rev=HEAD` is an explicit choice of the current worktree; and
 * `rev=branch:...` is an explicit branch, which keeps showing that branch after
 * the worktree checks out another one. A bare revision text is an expression:
 * it is kept as written until the server resolves it, then the resolved full
 * object ID replaces it in the URL with `commit:<oid>` so a reload reads the
 * same tree.
 *
 * Parsing is strict. A value outside the contract (an unknown view, comparison
 * or side, a line that is not a positive integer, a typed selector with no name
 * or a `commit:` that is not a full object ID) throws instead of silently
 * falling back to another selection.
 *
 * @example
 * const id = workspaceIdOf(location.pathname);
 * if (id === undefined) return;
 * const selection = parseSelection(location.search);
 * const view = await client.view(selectorParams(selection.revision));
 * window.history.replaceState(null, "", workspaceUrl(id, {
 *   ...selection,
 *   revision: normalizeRevision(selection.revision, view.target),
 * }));
 * const target = targetParams(view);
 * const content = await client.file({ ...target, ...fileQuery(selection) }, signal);
 */

import { COMPARISONS, SIDES } from "../api/client";

import type { Comparison, DiffBody, FileBody, SelectorParams, Side, Target } from "../api/client";

export type { Comparison, Side };

/** The viewer modes a URL can carry. */
export const VIEW_KINDS = ["file", "diff", "search"] as const;

export type ViewKind = (typeof VIEW_KINDS)[number];

/**
 * The revision a tab reads. `implicit` is the absence of a `rev` parameter and
 * therefore HEAD; `head` is an explicit `rev=HEAD`; the other kinds are typed
 * selectors whose `name`/`oid` is the short branch, the tag, the full commit
 * object ID, or the revision text of an expression.
 */
export type Revision =
  | { readonly kind: "implicit" }
  | { readonly kind: "head" }
  | { readonly kind: "branch"; readonly name: string }
  | { readonly kind: "tag"; readonly name: string }
  | { readonly kind: "commit"; readonly oid: string }
  | { readonly kind: "expression"; readonly name: string };

/**
 * Where the History pane starts. `head` follows the current HEAD, so the list
 * moves with the worktree; `commit` is the object ID frozen when the tab first
 * resolved its history.
 */
export type HistoryBase =
  | { readonly kind: "head" }
  | { readonly kind: "commit"; readonly oid: string };

/**
 * The whole selection of one tab. Only `revision` is always present.
 *
 * `path` is the file in the Viewer, `oldPath` the rename origin it came from
 * (kept in the URL so a rename reopens with both sides), `side` is "old" while
 * the Viewer shows the version before a diff line, `query` is the search text
 * and `line` the 1-based line to centre.
 */
export type Selection = {
  readonly revision: Revision;
  readonly history?: HistoryBase;
  readonly historyBranch?: string;
  readonly view?: ViewKind;
  readonly path?: string;
  readonly oldPath?: string;
  readonly compare?: Comparison;
  readonly side?: Side;
  readonly query?: string;
  readonly line?: number;
};

const WORKSPACE_ROUTE = /^\/w\/([A-Za-z0-9_-]+)\/?$/;
const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const POSITIVE_INTEGER = /^[1-9][0-9]*$/;

/**
 * The registered worktree ID of a browser path, or undefined for any other
 * route such as the root page.
 */
export function workspaceIdOf(pathname: string): string | undefined {
  return WORKSPACE_ROUTE.exec(pathname)?.[1];
}

/** The browser path and query for one selection. */
export function workspaceUrl(workspaceId: string, selection: Selection): string {
  const query = serializeSelection(selection).toString();
  return `/w/${encodeURIComponent(workspaceId)}${query === "" ? "" : `?${query}`}`;
}

/**
 * Read a selection from a query string or URLSearchParams. Unknown parameters
 * are ignored; known ones must be valid. Empty `path`, `oldPath` and `q` mean
 * the same as absent.
 */
export function parseSelection(search: string | URLSearchParams): Selection {
  const params = typeof search === "string" ? new URLSearchParams(search) : search;
  const revision = parseRevision(params.get("rev"));
  const history = parseHistory(params.get("history"));
  const historyBranch = textParam(params, "historyBranch");
  const view = parseView(params.get("view"));
  const compare = parseComparison(params.get("compare"));
  const side = parseSide(params.get("side"));
  const path = textParam(params, "path");
  const oldPath = textParam(params, "oldPath");
  const query = textParam(params, "q");
  const line = parseLine(params.get("line"));
  return {
    revision,
    ...(history === undefined ? {} : { history }),
    ...(historyBranch === undefined ? {} : { historyBranch }),
    ...(view === undefined ? {} : { view }),
    ...(path === undefined ? {} : { path }),
    ...(oldPath === undefined ? {} : { oldPath }),
    ...(compare === undefined ? {} : { compare }),
    ...(side === undefined ? {} : { side }),
    ...(query === undefined ? {} : { query }),
    ...(line === undefined ? {} : { line }),
  };
}

/** Write a selection as a query string in a fixed parameter order. */
export function serializeSelection(selection: Selection): URLSearchParams {
  const params = new URLSearchParams();
  writeRevision(params, selection.revision);
  if (selection.history !== undefined) writeHistory(params, selection.history);
  if (selection.historyBranch !== undefined) params.set("historyBranch", selection.historyBranch);
  if (selection.view !== undefined) params.set("view", selection.view);
  if (selection.path !== undefined) params.set("path", selection.path);
  if (selection.compare !== undefined) params.set("compare", selection.compare);
  if (selection.side === "old") params.set("side", "old");
  if (selection.oldPath !== undefined) params.set("oldPath", selection.oldPath);
  if (selection.query !== undefined) params.set("q", selection.query);
  if (selection.line !== undefined) params.set("line", String(selection.line));
  return params;
}

/**
 * The /view parameters for a selector. An implicit HEAD and an explicit HEAD
 * both read HEAD, but only an expression carries revision text.
 */
export function selectorParams(revision: Revision): SelectorParams {
  switch (revision.kind) {
    case "implicit":
    case "head":
      return { kind: "head", name: "" };
    case "branch":
    case "tag":
    case "expression":
      return { kind: revision.kind, name: revision.name };
    case "commit":
      return { kind: "commit", name: revision.oid };
  }
}

/**
 * Replace a resolved expression with the full commit it resolved to, so the
 * URL stops depending on revision text. A resolved expression always names a
 * commit; other selectors are kept as chosen.
 */
export function normalizeRevision(revision: Revision, target: Target): Revision {
  return revision.kind === "expression" ? { kind: "commit", oid: target.oid } : revision;
}

/**
 * How a file selected in the Files pane is compared: the worktree while the
 * tab reads the live worktree, the selected commit while it reads a fixed one.
 */
export function defaultCompare(working: boolean): Comparison {
  return working ? "worktree" : "committed";
}

/**
 * The folders above a path, outermost first, as the Files pane names them.
 * Opening a file from Changes or search expands these.
 */
export function parentDirectories(path: string): string[] {
  const directories: string[] = [];
  for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", slash + 1)) {
    directories.push(path.slice(0, slash));
  }
  return directories;
}

/**
 * The history base a tab starts from: the base already in the URL, otherwise
 * the commit the revision resolved to. An unborn HEAD has no commit, so the
 * base stays on HEAD and the list is empty.
 */
export function historyBase(selection: Selection, target: Target): HistoryBase {
  if (selection.history !== undefined) return selection.history;
  return target.oid === "" ? { kind: "head" } : { kind: "commit", oid: target.oid };
}

/** The `oid` parameter of the /history request for a tab. */
export function historyOid(selection: Selection, target: Target): string {
  const base = historyBase(selection, target);
  return base.kind === "head" ? target.head.oid : base.oid;
}

/** The local branch whose tip can be opened from the current history. */
export function branchForHistory(selection: Selection, target: Target): string | undefined {
  if (target.oid === "") return undefined;
  if (selection.revision.kind === "branch") return selection.revision.name;
  if (selection.revision.kind === "head" || selection.revision.kind === "implicit") {
    return target.head.branch || undefined;
  }
  return selection.historyBranch;
}

/**
 * Select a commit from the History pane while freezing the list's base, so
 * paging and the tab's place stay stable during the commit view.
 */
export function selectHistoryCommit(selection: Selection, oid: string, target: Target): Selection {
  return {
    revision: { kind: "commit", oid },
    history: historyBase(selection, target),
    historyBranch: branchForHistory(selection, target),
    view: "diff",
    compare: "committed",
  };
}

/**
 * The /file parameters a selected path needs. Selecting no file first is a
 * programming error, not a state to render.
 */
export function fileQuery(selection: Selection): FileBody {
  if (selection.path === undefined || selection.compare === undefined) {
    throw new Error("selection: no file path or comparison to read");
  }
  return {
    path: selection.path,
    compare: selection.compare,
    oldPath: selection.oldPath,
    side: selection.side,
  };
}

/**
 * The /diff parameters a selected path needs. No path is the whole-commit
 * diff, so only the comparison is required.
 */
export function diffQuery(selection: Selection): DiffBody {
  if (selection.compare === undefined) {
    throw new Error("selection: no comparison to diff");
  }
  return { path: selection.path, compare: selection.compare, oldPath: selection.oldPath };
}

function textParam(params: URLSearchParams, name: string): string | undefined {
  const value = params.get(name);
  return value === null || value === "" ? undefined : value;
}

function parseRevision(value: string | null): Revision {
  if (value === null || value === "") return { kind: "implicit" };
  if (value === "HEAD") return { kind: "head" };
  const separator = value.indexOf(":");
  if (separator >= 0) {
    const kind = value.slice(0, separator);
    const name = value.slice(separator + 1);
    switch (kind) {
      case "branch":
      case "tag":
        if (name === "") throw new Error(`selection: ${kind} revision has no name`);
        return { kind, name };
      case "commit":
        if (!FULL_OID.test(name)) {
          throw new Error(`selection: commit revision "${name}" is not a full object ID`);
        }
        return { kind: "commit", oid: name };
      default:
        // Revision text may contain a colon; only the typed prefixes are special.
        return { kind: "expression", name: value };
    }
  }
  return { kind: "expression", name: value };
}

function writeRevision(params: URLSearchParams, revision: Revision): void {
  switch (revision.kind) {
    case "implicit":
      return;
    case "head":
      params.set("rev", "HEAD");
      return;
    case "branch":
    case "tag":
      params.set("rev", `${revision.kind}:${revision.name}`);
      return;
    case "commit":
      params.set("rev", `commit:${revision.oid}`);
      return;
    case "expression":
      params.set("rev", revision.name);
      return;
  }
}

function parseHistory(value: string | null): HistoryBase | undefined {
  if (value === null || value === "") return undefined;
  if (value === "HEAD") return { kind: "head" };
  if (FULL_OID.test(value)) return { kind: "commit", oid: value };
  throw new Error(`selection: history base "${value}" is neither HEAD nor a full object ID`);
}

function writeHistory(params: URLSearchParams, history: HistoryBase): void {
  params.set("history", history.kind === "head" ? "HEAD" : history.oid);
}

function parseView(value: string | null): ViewKind | undefined {
  if (value === null || value === "") return undefined;
  const match = VIEW_KINDS.find((kind) => kind === value);
  if (match === undefined) throw new Error(`selection: unknown view "${value}"`);
  return match;
}

function parseComparison(value: string | null): Comparison | undefined {
  if (value === null || value === "") return undefined;
  const match = COMPARISONS.find((comparison) => comparison === value);
  if (match === undefined) throw new Error(`selection: unknown comparison "${value}"`);
  return match;
}

function parseSide(value: string | null): Side | undefined {
  if (value === null || value === "") return undefined;
  const match = SIDES.find((side) => side === value);
  if (match === undefined) throw new Error(`selection: unknown side "${value}"`);
  // "new" is the default and is not written to the URL.
  return match === "old" ? "old" : undefined;
}

function parseLine(value: string | null): number | undefined {
  if (value === null || value === "") return undefined;
  const line = Number(value);
  if (!POSITIVE_INTEGER.test(value) || !Number.isSafeInteger(line)) {
    throw new Error(`selection: line "${value}" is not a positive integer`);
  }
  return line;
}
