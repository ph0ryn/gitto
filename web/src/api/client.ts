/**
 * HTTP access to one registered worktree.
 *
 * The client is a thin, read-only fetch wrapper: it builds the request URL,
 * passes the caller's AbortSignal, decodes JSON and turns a non-2xx response
 * into an ApiError. It keeps no state, so a tab can cancel a read by aborting
 * it and decide for itself whether a result still belongs to its selection.
 *
 * Payload types describe the JSON the server sends. The pane types that
 * already match a payload are reused instead of copied: a change from
 * ChangesPane, a tree node from FilesPane and a commit from HistoryPane are
 * exactly what /view, /tree and /history return.
 *
 * A 409 response is a stale generation, not a broken request: the target was
 * read between two worktree updates, so the tab fetches /view again and retries
 * with the new generation. Every other status is an ordinary failure.
 */

import type { Change, ChangeStats } from "../panes/changesPane";
import type { FileNode } from "../panes/filesPane";
import type { HistoryCommit } from "../panes/historyPane";

/** The commit HEAD names. OID is empty only while HEAD is unborn. */
export type Head = {
  readonly oid: string;
  readonly branch: string;
};

/** A local branch or tag offered as a revision. */
export type Ref = {
  readonly name: string;
  readonly kind: "branch" | "tag";
};

/**
 * The revision a /view request resolved.
 *
 * Working reads the worktree, uncommitted changes included; every other target
 * is a fixed commit. Head is the repository's HEAD, so a tab can offer a way
 * back to it.
 */
export type Target = {
  readonly working: boolean;
  readonly oid: string;
  readonly head: Head;
};

/**
 * The update generation of a worktree, such as "K3f9.../12".
 *
 * It is opaque: the tab only compares generations for equality and echoes the
 * generation of the overview a subordinate read belongs to. A 409 means that
 * generation is no longer current, so the tab must fetch /view again.
 */
export type Generation = string;

export type ViewPayload = {
  readonly bare?: boolean;
  readonly deletedFolders?: readonly string[];
  readonly root: string;
  readonly name: string;
  readonly target: Target;
  readonly refs: readonly Ref[];
  readonly changes: readonly Change[];
  readonly generation: Generation;
  readonly version: string;
};

export type TreePayload = {
  readonly nodes: readonly FileNode[];
};

export type HistoryPayload = {
  readonly commits: readonly HistoryCommit[];
  readonly hasMore: boolean;
  readonly total: number;
};

/** One line of a whole file that the Viewer gutter marks. */
export type FileMark = {
  readonly line: number;
  readonly kind: string;
};

/** One version of a conflicted or deleted file that the Viewer shows. */
export type FileVersion = {
  readonly label: string;
  readonly text: string;
  readonly binary?: boolean;
  readonly truncated?: boolean;
};

export type FileContent = {
  readonly path: string;
  readonly text: string;
  readonly size: number;
  readonly binary?: boolean;
  readonly truncated?: boolean;
  readonly deleted?: boolean;
  readonly kind?: string;
  readonly marks?: readonly FileMark[];
  readonly versions?: readonly FileVersion[];
};

export type DiffLine = {
  readonly kind: string;
  readonly text: string;
  readonly oldLine: number;
  readonly newLine: number;
};

export type Hunk = {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly lines: readonly DiffLine[];
};

export type DiffFile = {
  readonly path: string;
  readonly oldPath?: string;
  readonly kind: string;
  readonly binary?: boolean;
  readonly hunks: readonly Hunk[];
};

export type DiffResult = {
  readonly files: readonly DiffFile[];
};

/** A match range in a line, counted in Unicode code points. */
export type SearchRange = {
  readonly start: number;
  readonly end: number;
};

export type SearchLine = {
  readonly number: number;
  readonly text: string;
  readonly ranges?: readonly SearchRange[];
};

export type SearchFile = {
  readonly path: string;
  readonly lines: readonly SearchLine[];
};

export type SearchResult = {
  readonly files: readonly SearchFile[];
  readonly truncated: boolean;
};

/** The union of update notifications sent on /events. */
export type UpdateEvent = {
  readonly generation: Generation;
  readonly error?: string;
};

/** The selector kinds /view accepts. */
export const SELECTOR_KINDS = ["head", "branch", "tag", "commit", "expression"] as const;

export type SelectorKind = (typeof SELECTOR_KINDS)[number];

/**
 * A /view request: the selector kind and its name, which is a branch, a tag, a
 * full object ID for "commit", or revision text for "expression".
 */
export type SelectorParams = {
  readonly kind: SelectorKind;
  readonly name: string;
};

/** The resolved target and generation every subordinate read echoes back. */
export type TargetParams = {
  readonly working: boolean;
  readonly oid: string;
  readonly generation: Generation;
};

/** The comparisons /file and /diff accept. */
export const COMPARISONS = [
  "worktree",
  "staged",
  "unstaged",
  "untracked",
  "conflict",
  "committed",
] as const;

export type Comparison = (typeof COMPARISONS)[number];

/** The side of a diff line, used when a deleted line opens the old version. */
export const SIDES = ["new", "old"] as const;

export type Side = (typeof SIDES)[number];

export type TreeQuery = TargetParams & {
  readonly dir: string;
  /** Whether to include change markers. Defaults to true. */
  readonly changes?: boolean;
};

export type HistoryQuery = {
  /** A full object ID, or empty for an unborn HEAD. */
  readonly oid: string;
  readonly offset: number;
};

/** The selection-derived part of a /file request. */
export type FileBody = {
  readonly path: string;
  readonly compare: Comparison;
  /** The old path of a rename or copy, so the old version can be read. */
  readonly oldPath?: string;
  /** "old" reads the version before the comparison, for a deleted line. */
  readonly side?: Side;
};

/** The selection-derived part of a /diff request; no path means the commit diff. */
export type DiffBody = {
  readonly path?: string;
  readonly compare: Comparison;
  readonly oldPath?: string;
};

export type FileQuery = TargetParams & FileBody;

export type DiffQuery = TargetParams & DiffBody;

export type SearchQuery = TargetParams & {
  readonly q: string;
};

/** The parts of a Response the client needs; the global Response matches. */
export type ApiResponse = {
  readonly ok: boolean;
  readonly status: number;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
};

export type FetchLike = (url: string, init?: RequestInit) => Promise<ApiResponse>;

export type ClientOptions = {
  readonly workspaceId: string;
  /** Defaults to the global fetch; tests pass their own. */
  readonly fetch?: FetchLike;
};

export type ApiClient = {
  readonly view: (query: SelectorParams, signal?: AbortSignal) => Promise<ViewPayload>;
  readonly tree: (query: TreeQuery, signal?: AbortSignal) => Promise<TreePayload>;
  readonly history: (query: HistoryQuery, signal?: AbortSignal) => Promise<HistoryPayload>;
  readonly file: (query: FileQuery, signal?: AbortSignal) => Promise<FileContent>;
  readonly diff: (query: DiffQuery, signal?: AbortSignal) => Promise<DiffResult>;
  readonly changeStats: (query: TargetParams, signal?: AbortSignal) => Promise<ChangeStats>;
  readonly search: (query: SearchQuery, signal?: AbortSignal) => Promise<SearchResult>;
};

/**
 * A failed request. Status is the HTTP status and body is the response text,
 * which the server writes as plain text. Stale is true only for the 409 that
 * means the read's generation is out of date.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    super(body.trim() || `HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }

  get stale(): boolean {
    return this.status === 409;
  }
}

/** Whether error is the stale-generation 409 rather than another failure. */
export function isStale(error: unknown): boolean {
  return error instanceof ApiError && error.stale;
}

const API = "/api/w";

type QueryEntry = readonly [string, string | number | undefined];

function workspaceURL(workspaceId: string, endpoint: string): string {
  return `${API}/${encodeURIComponent(workspaceId)}/${endpoint}`;
}

function withQuery(base: string, entries: readonly QueryEntry[]): string {
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    if (value !== undefined) params.append(key, String(value));
  }
  const query = params.toString();
  return query === "" ? base : `${base}?${query}`;
}

/** The working/oid/generation every read after /view repeats. */
function targetEntries(target: TargetParams): QueryEntry[] {
  return [
    ["working", target.working ? "true" : "false"],
    ["oid", target.oid === "" ? undefined : target.oid],
    ["generation", target.generation],
  ];
}

export function viewURL(workspaceId: string, query: SelectorParams): string {
  return withQuery(workspaceURL(workspaceId, "view"), [
    ["kind", query.kind],
    ["name", query.name === "" ? undefined : query.name],
  ]);
}

export function treeURL(workspaceId: string, query: TreeQuery): string {
  return withQuery(workspaceURL(workspaceId, "tree"), [
    ["dir", query.dir],
    ["changes", query.changes?.toString()],
    ...targetEntries(query),
  ]);
}

export function historyURL(workspaceId: string, query: HistoryQuery): string {
  return withQuery(workspaceURL(workspaceId, "history"), [
    ["oid", query.oid],
    ["offset", query.offset],
  ]);
}

export function fileURL(workspaceId: string, query: FileQuery): string {
  return withQuery(workspaceURL(workspaceId, "file"), [
    ["path", query.path],
    ["compare", query.compare],
    ["oldPath", query.oldPath],
    // "new" is the default side and is not part of the request.
    ["side", query.side === "old" ? "old" : undefined],
    ...targetEntries(query),
  ]);
}

export function diffURL(workspaceId: string, query: DiffQuery): string {
  return withQuery(workspaceURL(workspaceId, "diff"), [
    ["path", query.path],
    ["compare", query.compare],
    ["oldPath", query.oldPath],
    ...targetEntries(query),
  ]);
}

export function searchURL(workspaceId: string, query: SearchQuery): string {
  return withQuery(workspaceURL(workspaceId, "search"), [["q", query.q], ...targetEntries(query)]);
}

export function eventsURL(workspaceId: string): string {
  return workspaceURL(workspaceId, "events");
}

/** The target and generation a /view result gives the subordinate reads. */
export function targetParams(view: ViewPayload): TargetParams {
  return { working: view.target.working, oid: view.target.oid, generation: view.generation };
}

/**
 * Parse one /events message. The server sends {generation, error?} as JSON, and
 * a malformed message is an error rather than an empty generation.
 */
export function parseUpdateEvent(data: string): UpdateEvent {
  const value: unknown = JSON.parse(data);
  if (typeof value !== "object" || value === null) {
    throw new Error("api: update event is not an object");
  }
  const { generation, error } = value as { generation?: unknown; error?: unknown };
  if (typeof generation !== "string") {
    throw new Error("api: update event has no generation");
  }
  if (error === undefined) return { generation };
  if (typeof error !== "string") {
    throw new Error("api: update event error is not a string");
  }
  return { generation, error };
}

export type EventSourceFactory = (url: string) => EventSource;

/**
 * Open the update stream for one worktree. The factory exists so tests and the
 * app can supply an EventSource implementation without this module importing
 * anything from React.
 */
export function createEventSource(
  workspaceId: string,
  factory: EventSourceFactory = (url) => new EventSource(url),
): EventSource {
  return factory(eventsURL(workspaceId));
}

async function read<T>(fetch: FetchLike, url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, signal === undefined ? undefined : { signal });
  if (!response.ok) {
    throw new ApiError(response.status, await response.text());
  }
  return (await response.json()) as T;
}

/**
 * Create the reader for one worktree. Every method is a single fetch; the
 * caller passes the AbortSignal of the selection the read belongs to.
 */
export function createClient({
  workspaceId,
  fetch = (url, init) => globalThis.fetch(url, init),
}: ClientOptions): ApiClient {
  return {
    view: (query, signal) => read<ViewPayload>(fetch, viewURL(workspaceId, query), signal),
    tree: (query, signal) => read<TreePayload>(fetch, treeURL(workspaceId, query), signal),
    history: (query, signal) => read<HistoryPayload>(fetch, historyURL(workspaceId, query), signal),
    file: (query, signal) => read<FileContent>(fetch, fileURL(workspaceId, query), signal),
    diff: (query, signal) => read<DiffResult>(fetch, diffURL(workspaceId, query), signal),
    changeStats: (query, signal) =>
      read<ChangeStats>(
        fetch,
        withQuery(workspaceURL(workspaceId, "change-stats"), targetEntries(query)),
        signal,
      ),
    search: (query, signal) => read<SearchResult>(fetch, searchURL(workspaceId, query), signal),
  };
}
