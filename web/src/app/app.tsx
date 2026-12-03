/**
 * One browser tab of the local Git viewer.
 *
 * The URL owns the navigation: the revision, the history base, the viewer mode,
 * the selected file and comparison, the search text and the target line all
 * live in `/w/{id}?…`. Expansion and scroll position stay in this component, so
 * an automatic refresh can replace the content without moving the tab.
 *
 * A refresh is one transaction. It reads /view first, then the expanded trees
 * and the Viewer content with the OID and generation of that overview, and only
 * then replaces what is on screen. A slow response for an older selection is
 * aborted, and a 409 means the generation was read between two worktree updates,
 * so /view is read again and the subordinate reads are retried a bounded number
 * of times. While a refresh fails, the last successful view stays visible and
 * the failure is shown inline.
 *
 * User navigation pushes a history entry; resolving an expression to its commit
 * and normalising a comparison replace the current one. The update stream
 * (/events), window focus and visibility return all refresh the same way.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  COMPARISONS,
  createClient as createApiClient,
  createEventSource,
  isStale,
  parseUpdateEvent,
  targetParams,
} from "../api/client";
import { ChangesPane } from "../panes/changesPane";
import { FilesPane } from "../panes/filesPane";
import { HistoryPane } from "../panes/historyPane";
import { ViewerPane } from "../panes/viewerPane";
import {
  backToHead,
  defaultCompare,
  historyOid,
  normalizeRevision,
  parentDirectories,
  parseSelection,
  selectHistoryCommit,
  selectorParams,
  serializeSelection,
  workspaceIdOf,
  workspaceUrl,
} from "./selection";

import type {
  ApiClient,
  Comparison,
  DiffResult,
  EventSourceFactory,
  FileContent,
  Ref,
  SearchResult,
  Side,
  ViewPayload,
} from "../api/client";
import type { Change } from "../panes/changesPane";
import type { FileNode } from "../panes/filesPane";
import type { HistoryCommit } from "../panes/historyPane";
import type { Revision, Selection } from "./selection";

/** The number of /view reloads one stale generation may cost. */
const STALE_ATTEMPTS = 3;

const ROOT_PATH = "/";

export type AppProps = {
  /** Creates the HTTP reader for one worktree; tests pass their own. */
  readonly createClient?: (workspaceId: string) => ApiClient;
  /** Creates the update stream; tests pass their own EventSource. */
  readonly createSource?: EventSourceFactory;
};

/** The empty root page, shown before a repository is opened and after close. */
export function RootPage() {
  return (
    <main className="app-state">
      <strong>No repository open</strong>
      <p>
        Run <code>gitto .</code> inside a repository to open its Git view here.
      </p>
    </main>
  );
}

const defaultClientFactory = (workspaceId: string): ApiClient => createApiClient({ workspaceId });

function currentWorkspaceId(): string | undefined {
  return workspaceIdOf(window.location.pathname);
}

/** Mount the route: the empty root page, or the tab for one worktree. */
export default function App({ createClient = defaultClientFactory, createSource }: AppProps = {}) {
  const [workspaceId, setWorkspaceId] = useState(currentWorkspaceId);

  useEffect(() => {
    const onPopState = () => setWorkspaceId(currentWorkspaceId());
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const client = useMemo(
    () => (workspaceId === undefined ? undefined : createClient(workspaceId)),
    [createClient, workspaceId],
  );

  const close = useCallback(() => {
    window.history.replaceState(null, "", ROOT_PATH);
    setWorkspaceId(undefined);
  }, []);

  if (workspaceId === undefined || client === undefined) return <RootPage />;
  return (
    <RepositoryTab
      key={workspaceId}
      workspaceId={workspaceId}
      client={client}
      createSource={createSource}
      onClose={close}
    />
  );
}

type ViewerData =
  | { readonly kind: "none" }
  | { readonly kind: "file"; readonly content: FileContent }
  | { readonly kind: "diff"; readonly diff: DiffResult }
  | { readonly kind: "search"; readonly search: SearchResult };

/** The last successful read: overview, selection, trees and Viewer content. */
type Snapshot = {
  readonly view: ViewPayload;
  readonly selection: Selection;
  readonly trees: ReadonlyMap<string, readonly FileNode[]>;
  readonly viewer: ViewerData;
};

type HistoryState = {
  readonly commits: readonly HistoryCommit[];
  readonly total?: number;
  readonly hasMore: boolean;
  readonly loading: boolean;
};

type LocationSelection =
  | { readonly selection: Selection; readonly revisionPicker?: true }
  | { readonly error: string };

type RepositoryTabProps = {
  readonly workspaceId: string;
  readonly client: ApiClient;
  readonly createSource: EventSourceFactory | undefined;
  readonly onClose: () => void;
};

function RepositoryTab({ workspaceId, client, createSource, onClose }: RepositoryTabProps) {
  const [urlState, setUrlState] = useState<LocationSelection>(() =>
    readSelection(window.location.search),
  );
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [initialError, setInitialError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [eventError, setEventError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [refreshToken, setRefreshToken] = useState(0);
  const [connection, setConnection] = useState<"open" | "reconnecting">("open");
  const [history, setHistory] = useState<HistoryState>({
    commits: [],
    hasMore: false,
    loading: false,
  });

  const workspaceRef = useRef<HTMLDivElement>(null);
  const lastSnapshotRef = useRef<Snapshot | null>(null);
  const expandedRef = useRef<ReadonlySet<string>>(expanded);
  const skipRef = useRef<{ readonly key: string; readonly token: number } | null>(null);
  const historyOidRef = useRef<string | undefined>(undefined);

  const selection = "selection" in urlState ? urlState.selection : undefined;
  const revisionPicker = "revisionPicker" in urlState && urlState.revisionPicker === true;
  const urlError = "error" in urlState ? urlState.error : undefined;
  const selectedPath = selection?.path;
  const repositoryName = snapshot?.view.name;

  useEffect(() => {
    if (repositoryName === undefined) return;
    const previousTitle = document.title;
    document.title = `${repositoryName} | gitto`;
    return () => {
      document.title = previousTitle;
    };
  }, [repositoryName]);

  useEffect(() => {
    expandedRef.current = expanded;
  }, [expanded]);

  useEffect(() => {
    if (selectedPath !== undefined) {
      setExpanded((current) => addDirectories(current, parentDirectories(selectedPath)));
    }
  }, [selectedPath]);

  const refresh = useCallback(() => setRefreshToken((token) => token + 1), []);
  const refreshIfLoaded = useCallback(() => {
    if (lastSnapshotRef.current !== null) refresh();
  }, [refresh]);

  // Read the overview, then the trees and the Viewer content of the same target,
  // and commit them together. A stale generation reloads /view and retries.
  useEffect(() => {
    if (selection === undefined) return;
    const skip = skipRef.current;
    if (skip !== null && skip.key === selectionKey(selection) && skip.token === refreshToken) {
      skipRef.current = null;
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    const parents = selection.path === undefined ? [] : parentDirectories(selection.path);
    const directories = ["", ...addDirectories(expandedRef.current, parents)];

    void (async () => {
      try {
        const result = await loadSnapshot(
          client,
          selection,
          directories,
          revisionPicker,
          lastSnapshotRef.current,
          controller.signal,
        );
        if (cancelled) return;
        lastSnapshotRef.current = result;
        setSnapshot(result);
        setInitialError(null);
        setRefreshError(null);
        if (selectionKey(result.selection) !== selectionKey(selection)) {
          // Normalisation is not a user navigation: keep one history entry.
          window.history.replaceState(null, "", workspaceUrl(workspaceId, result.selection));
          skipRef.current = { key: selectionKey(result.selection), token: refreshToken };
          setUrlState({ selection: result.selection });
        }
      } catch (error) {
        if (cancelled || isAbort(error)) return;
        if (lastSnapshotRef.current === null) setInitialError(errorMessage(error));
        else setRefreshError(errorMessage(error));
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, refreshToken, revisionPicker, selection, workspaceId]);

  // Directories are read as the tree is opened. A refresh can commit a tree set
  // that was captured before a folder was expanded, so any still-missing folder
  // is read here with the current target.
  useEffect(() => {
    if (snapshot === null) return;
    const missing = [...expanded].filter((dir) => !snapshot.trees.has(dir));
    if (missing.length === 0) return;

    const controller = new AbortController();
    const target = targetParams(snapshot.view);
    const generation = snapshot.view.generation;
    void (async () => {
      try {
        const entries = await Promise.all(
          missing.map(async (dir) => {
            const payload = await client.tree({ ...target, dir }, controller.signal);
            return [dir, payload.nodes ?? []] as const;
          }),
        );
        if (controller.signal.aborted) return;
        setSnapshot((current) => {
          if (current === null || current.view.generation !== generation) return current;
          const trees = new Map(current.trees);
          for (const [dir, nodes] of entries) trees.set(dir, nodes);
          return { ...current, trees };
        });
      } catch (error) {
        if (controller.signal.aborted || isAbort(error)) return;
        if (isStale(error)) {
          refresh();
          return;
        }
        setRefreshError(errorMessage(error));
      }
    })();

    return () => controller.abort();
  }, [client, expanded, refresh, snapshot]);

  // The history list starts at the base the selection names. Selecting a commit
  // freezes that base, so the list keeps its origin and paging position.
  const historyRequestOid =
    snapshot === null ? undefined : historyOid(snapshot.selection, snapshot.view.target);

  useEffect(() => {
    historyOidRef.current = historyRequestOid;
    if (historyRequestOid === undefined) return;

    const controller = new AbortController();
    let active = true;
    setHistory((current) => ({ ...current, loading: true }));
    void (async () => {
      try {
        const payload = await client.history(
          { oid: historyRequestOid, offset: 0 },
          controller.signal,
        );
        if (!active) return;
        setHistory({
          commits: payload.commits ?? [],
          total: payload.total,
          hasMore: payload.hasMore === true,
          loading: false,
        });
        setHistoryError(null);
      } catch (error) {
        if (!active || isAbort(error)) return;
        setHistory((current) => ({ ...current, loading: false }));
        setHistoryError(errorMessage(error));
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [client, historyRequestOid]);

  // Update stream: a new generation refreshes, a broken connection shows the
  // reconnect banner, and reopening the stream refreshes what was missed.
  useEffect(() => {
    const factory =
      createSource ??
      (typeof EventSource === "function" ? (url: string) => new EventSource(url) : undefined);
    if (factory === undefined) return;

    const source = createEventSource(workspaceId, factory);
    source.onopen = () => {
      setConnection("open");
      setEventError(null);
      refreshIfLoaded();
    };
    source.onerror = () => setConnection("reconnecting");
    source.onmessage = (event: MessageEvent) => {
      try {
        const update = parseUpdateEvent(String(event.data));
        setEventError(update.error ?? null);
        refreshIfLoaded();
      } catch (error) {
        setEventError(errorMessage(error));
      }
    };

    return () => {
      source.onopen = null;
      source.onerror = null;
      source.onmessage = null;
      source.close();
    };
  }, [createSource, refreshIfLoaded, workspaceId]);

  // Returning to the tab is a refresh too.
  useEffect(() => {
    const onFocus = () => refreshIfLoaded();
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshIfLoaded();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refreshIfLoaded]);

  useEffect(() => {
    const onPopState = () => setUrlState(readSelection(window.location.search));
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  function navigate(next: Selection, revisionPicker = false) {
    window.history.pushState(null, "", workspaceUrl(workspaceId, next));
    skipRef.current = null;
    setUrlState(revisionPicker ? { selection: next, revisionPicker: true } : { selection: next });
  }

  function expand(directories: readonly string[]) {
    setExpanded((current) => addDirectories(current, directories));
  }

  function toggleDirectory(path: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function revealViewer() {
    const viewer = workspaceRef.current?.querySelector<HTMLElement>(".viewer-column");
    viewer?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  // Navigation below is based on the last committed selection: the panes show
  // that content until the next atomic refresh replaces it.
  const current = snapshot?.selection;
  const view = snapshot?.view;
  const working = view?.target.working ?? true;

  function selectRevision(value: string) {
    const revision = revisionOf(value);
    if (revision === undefined) return;
    navigate({ revision }, true);
  }

  function openFile(path: string) {
    if (current === undefined) return;
    expand(parentDirectories(path));
    navigate(fileSelection(current, path, defaultCompare(working)));
    revealViewer();
  }

  function selectChange(change: Change) {
    if (current === undefined) return;
    const compare = comparisonOf(change.comparison) ?? defaultCompare(working);
    expand(parentDirectories(change.path));
    navigate(
      compare === "conflict" || compare === "untracked"
        ? fileSelection(current, change.path, compare, { oldPath: change.oldPath })
        : diffSelection(current, compare, change.path, change.oldPath),
    );
    revealViewer();
  }

  function selectCommit(commit: HistoryCommit) {
    if (current === undefined || view === undefined) return;
    navigate(selectHistoryCommit(current, commit.oid, view.target), true);
  }

  function returnToHead() {
    if (current === undefined) return;
    navigate(backToHead(current), true);
  }

  function startSearch(query: string) {
    if (current === undefined) return;
    navigate(searchSelection(current, query));
  }

  function openSearchFile(path: string, line?: number) {
    if (current === undefined) return;
    expand(parentDirectories(path));
    navigate(fileSelection(current, path, defaultCompare(working), { line, query: current.query }));
    revealViewer();
  }

  function openLine(path: string, line?: number, side?: Side) {
    if (current === undefined) return;
    expand(parentDirectories(path));
    const compare = current.compare ?? defaultCompare(working);
    const diff = snapshot?.viewer.kind === "diff" ? snapshot.viewer.diff : undefined;
    const oldPath = current.oldPath ?? diff?.files.find((file) => file.path === path)?.oldPath;
    navigate(fileSelection(current, path, compare, { line, side, oldPath }));
    revealViewer();
  }

  function showDiff() {
    if (current === undefined) return;
    const compare = current.compare ?? defaultCompare(working);
    navigate(diffSelection(current, compare, current.path, current.oldPath));
  }

  function closeViewer() {
    if (current === undefined) return;
    navigate(withoutViewer(current));
  }

  function retry() {
    setInitialError(null);
    setRefreshToken((token) => token + 1);
  }

  function loadMore() {
    const oid = historyOidRef.current;
    if (oid === undefined || history.loading) return;
    const offset = history.commits.length;
    setHistory((current) => ({ ...current, loading: true }));
    void (async () => {
      try {
        const payload = await client.history({ oid, offset });
        if (historyOidRef.current !== oid) return;
        setHistory((current) => ({
          commits: [...current.commits, ...(payload.commits ?? [])],
          total: payload.total,
          hasMore: payload.hasMore === true,
          loading: false,
        }));
        setHistoryError(null);
      } catch (error) {
        if (historyOidRef.current !== oid) return;
        setHistory((current) => ({ ...current, loading: false }));
        setHistoryError(errorMessage(error));
      }
    })();
  }

  if (urlError !== undefined) {
    return (
      <div className="repository-session">
        <main className="app-state">
          <strong>Could not read this link</strong>
          <p>{urlError}</p>
          <button type="button" onClick={onClose}>
            Close repository
          </button>
        </main>
      </div>
    );
  }

  if (snapshot === null) {
    if (initialError !== null) {
      return (
        <div className="repository-session">
          <main className="app-state">
            <strong>Could not open this repository</strong>
            <p>{initialError}</p>
            <div>
              <button type="button" onClick={retry}>
                Retry
              </button>{" "}
              <button type="button" onClick={onClose}>
                Close repository
              </button>
            </div>
          </main>
        </div>
      );
    }
    return (
      <div className="repository-session">
        <main className="app-state" role="status">
          <span className="loading-block" aria-hidden="true" />
          <p>Opening repository…</p>
        </main>
      </div>
    );
  }

  const committed = snapshot.selection;
  // Controls follow the URL immediately; the Viewer keeps showing the last
  // successful content until the matching refresh is committed.
  const navigation = selection ?? committed;
  const viewer = snapshot.viewer;
  const notice = eventError ?? historyError;

  return (
    <div className="repository-session">
      {notice !== null ? (
        <div className="session-error" role="alert">
          {notice}
        </div>
      ) : null}
      {connection === "reconnecting" ? (
        <div className="session-status" role="status">
          <strong>Connection lost.</strong> Reconnecting to the repository…
        </div>
      ) : null}
      <main className="app-shell">
        <div className="workspace" ref={workspaceRef}>
          <FilesPane
            options={revisionOptions(snapshot.view, navigation.revision)}
            revision={revisionValue(navigation.revision)}
            name={snapshot.view.name}
            selectedPath={navigation.path}
            expanded={expanded}
            directories={snapshot.trees}
            onRevision={selectRevision}
            onToggle={toggleDirectory}
            onFile={openFile}
            onClose={onClose}
          />
          <ViewerPane
            path={viewer.kind === "search" ? undefined : committed.path}
            heading={
              viewer.kind === "search"
                ? "Search results"
                : viewer.kind === "diff" &&
                    !snapshot.view.target.working &&
                    snapshot.view.target.oid
                  ? `${shortOid(snapshot.view.target.oid)} changes`
                  : undefined
            }
            view={committed.view ?? ""}
            content={viewer.kind === "file" ? viewer.content : undefined}
            diff={viewer.kind === "diff" ? viewer.diff : undefined}
            search={viewer.kind === "search" ? viewer.search : undefined}
            query={committed.query ?? ""}
            line={committed.line}
            loading={false}
            error={refreshError ?? undefined}
            onClose={closeViewer}
            onSearch={startSearch}
            onOpenLine={openLine}
            onShowDiff={showDiff}
            onShowFile={openSearchFile}
          />
          <ChangesPane
            deletedFolders={snapshot.view.deletedFolders}
            changes={snapshot.view.changes}
            working={snapshot.view.target.working}
            selectedPath={navigation.path}
            selectedComparison={navigation.compare}
            onSelect={selectChange}
          />
          <HistoryPane
            commits={history.commits}
            total={history.total}
            selectedOID={
              navigation.revision.kind === "commit" ? navigation.revision.oid : undefined
            }
            canReturnToHead={!snapshot.view.target.working}
            hasMore={history.hasMore}
            loading={history.loading}
            onSelect={selectCommit}
            onHead={returnToHead}
            onMore={loadMore}
          />
        </div>
        <footer className="repo-footer">
          <div className="footer-meta">
            <span className="repo-path" title={snapshot.view.root}>
              {snapshot.view.root}
            </span>
            <span className="footer-separator" aria-hidden="true">
              |
            </span>
            <span className="repo-revision">{revisionText(committed.revision, snapshot.view)}</span>
            {viewer.kind === "file" && (
              <>
                <span className="footer-separator" aria-hidden="true">
                  |
                </span>
                <span className="repo-size">{formatBytes(viewer.content.size)}</span>
              </>
            )}
          </div>
          <span className="footer-brand">
            <img src="/favicon.ico" alt="" aria-hidden="true" width={16} height={16} />
            <strong>Gitto</strong>
            <span>A read-only local Git browser</span>
            {snapshot.view.version && <span>{formatVersion(snapshot.view.version)}</span>}
          </span>
        </footer>
      </main>
    </div>
  );
}

function formatBytes(size: number): string {
  let value = size;
  const units = ["B", "KiB", "MiB", "GiB"];
  for (const unit of units.slice(0, -1)) {
    if (Number(value.toFixed(1)) < 1024) return `${Number(value.toFixed(1))} ${unit}`;
    value /= 1024;
  }
  return `${Number(value.toFixed(1))} GiB`;
}

/**
 * One transaction: the overview of the selection, then every expanded tree and
 * the Viewer content with the same OID and generation. A stale generation makes
 * the whole transaction start again, so a partly updated display is impossible.
 */
async function loadSnapshot(
  client: ApiClient,
  selection: Selection,
  directories: readonly string[],
  revisionPicker: boolean,
  previous: Snapshot | null,
  signal: AbortSignal,
): Promise<Snapshot> {
  for (let attempt = 0; ; attempt++) {
    try {
      const payload = await client.view(selectorParams(selection.revision), signal);
      const view = normalizeView(payload);
      const adjusted = adjustSelection(selection, view, revisionPicker);
      const target = targetParams(view);
      // The overview still resolves moving refs. A whole commit diff already
      // on screen can be reused when the resolved commit and selection agree.
      const reuseDiff =
        !target.working &&
        adjusted.path === undefined &&
        previous?.viewer.kind === "diff" &&
        !previous.view.target.working &&
        previous.view.target.oid === target.oid &&
        selectionKey(previous.selection) === selectionKey(adjusted);
      const [treeEntries, viewer] = await Promise.all([
        Promise.all(
          directories.map(async (dir) => {
            const tree = await client.tree({ ...target, dir }, signal);
            return [dir, tree.nodes ?? []] as const;
          }),
        ),
        reuseDiff ? previous.viewer : readViewer(client, adjusted, view, signal),
      ]);
      return { view, selection: adjusted, trees: new Map(treeEntries), viewer };
    } catch (error) {
      if (isStale(error) && attempt + 1 < STALE_ATTEMPTS) continue;
      throw error;
    }
  }
}

/** Arrays may be null while the server integration is still in progress. */
function normalizeView(view: ViewPayload): ViewPayload {
  return { ...view, refs: view.refs ?? [], changes: view.changes ?? [] };
}

function normalizeDiff(diff: DiffResult): DiffResult {
  return { files: (diff.files ?? []).map((file) => ({ ...file, hunks: file.hunks ?? [] })) };
}

function normalizeSearch(search: SearchResult): SearchResult {
  return {
    truncated: search.truncated === true,
    files: (search.files ?? []).map((file) => ({ ...file, lines: file.lines ?? [] })),
  };
}

/**
 * The selection a resolved target implies. A revision change shows the whole
 * diff of a fixed commit and otherwise returns to an empty Viewer; an
 * expression becomes the commit it resolved to; a comparison that only exists
 * on one side of the worktree/commit distinction is mapped to the other.
 */
function adjustSelection(
  selection: Selection,
  view: ViewPayload,
  revisionPicker: boolean,
): Selection {
  const revision = normalizeRevision(selection.revision, view.target);
  if (revisionPicker) {
    const base = {
      revision,
      ...(selection.history === undefined ? {} : { history: selection.history }),
    };
    return view.target.working ? base : { ...base, view: "diff", compare: "committed" };
  }
  const compare = normalizeCompare(selection.compare, view.target.working);
  const adjusted = { ...selection, revision };
  return compare === selection.compare ? adjusted : { ...adjusted, compare };
}

function normalizeCompare(
  compare: Comparison | undefined,
  working: boolean,
): Comparison | undefined {
  if (compare === undefined) return undefined;
  if (!working) return "committed";
  return compare === "committed" ? "worktree" : compare;
}

/** Read exactly the content the selection names, with the overview's target. */
async function readViewer(
  client: ApiClient,
  selection: Selection,
  view: ViewPayload,
  signal: AbortSignal,
): Promise<ViewerData> {
  const target = targetParams(view);
  switch (selection.view) {
    case "file": {
      if (selection.path === undefined) return { kind: "none" };
      const compare = selection.compare ?? defaultCompare(view.target.working);
      const content = await client.file(
        {
          ...target,
          path: selection.path,
          compare,
          oldPath: selection.oldPath,
          side: selection.side,
        },
        signal,
      );
      return { kind: "file", content };
    }
    case "diff": {
      const compare = selection.compare ?? defaultCompare(view.target.working);
      const diff = await client.diff(
        { ...target, path: selection.path, compare, oldPath: selection.oldPath },
        signal,
      );
      return { kind: "diff", diff: normalizeDiff(diff) };
    }
    case "search": {
      if (selection.query === undefined || selection.query === "") return { kind: "none" };
      const search = await client.search({ ...target, q: selection.query }, signal);
      return { kind: "search", search: normalizeSearch(search) };
    }
    default:
      return { kind: "none" };
  }
}

function readSelection(search: string): LocationSelection {
  try {
    return { selection: parseSelection(search) };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function selectionKey(selection: Selection): string {
  return serializeSelection(selection).toString();
}

function addDirectories(current: ReadonlySet<string>, directories: readonly string[]) {
  const next = new Set(current);
  for (const directory of directories) {
    if (directory !== "") next.add(directory);
  }
  return next.size === current.size ? current : next;
}

/** The select value and URL text of one revision. */
function revisionValue(revision: Revision): string {
  return serializeSelection({ revision }).get("rev") ?? "HEAD";
}

/** Parse a revision select value with the same rules as the URL. */
function revisionOf(value: string): Revision | undefined {
  try {
    return parseSelection(new URLSearchParams({ rev: value })).revision;
  } catch {
    return undefined;
  }
}

function revisionOptions(
  view: ViewPayload,
  revision: Revision,
): { readonly value: string; readonly label: string }[] {
  const head = view.target.head.branch === "" ? "HEAD" : `HEAD · ${view.target.head.branch}`;
  const options: { value: string; label: string }[] = [{ value: "HEAD", label: head }];
  for (const ref of view.refs) {
    const value = refValue(ref);
    if (options.some((option) => option.value === value)) continue;
    options.push({ value, label: ref.kind === "tag" ? `tag: ${ref.name}` : ref.name });
  }
  const current = revisionValue(revision);
  if (!options.some((option) => option.value === current)) {
    options.push({ value: current, label: revisionOptionLabel(revision) });
  }
  return options;
}

function refValue(ref: Ref): string {
  return serializeSelection({ revision: { kind: ref.kind, name: ref.name } }).get("rev") ?? "HEAD";
}

function revisionOptionLabel(revision: Revision): string {
  switch (revision.kind) {
    case "commit":
      return `commit ${shortOid(revision.oid)}`;
    case "expression":
      return revision.name;
    case "branch":
      return revision.name;
    case "tag":
      return `tag: ${revision.name}`;
    default:
      return "HEAD";
  }
}

/** The compact revision shown in the footer. */
function revisionText(revision: Revision, view: ViewPayload): string {
  const head = view.target.head.branch === "" ? "HEAD" : `HEAD · ${view.target.head.branch}`;
  switch (revision.kind) {
    case "implicit":
    case "head":
      return view.target.oid === "" ? head : `${head} · ${shortOid(view.target.oid)}`;
    case "branch":
      return `${revision.name} · ${shortOid(view.target.oid)}`;
    case "tag":
      return `tag: ${revision.name}`;
    case "commit":
      return `commit · ${shortOid(revision.oid)}`;
    case "expression":
      return revision.name;
  }
}

function shortOid(oid: string): string {
  return oid.slice(0, 8);
}

function comparisonOf(value: string): Comparison | undefined {
  return COMPARISONS.find((comparison) => comparison === value);
}

function withoutViewer(selection: Selection): Selection {
  return {
    revision: selection.revision,
    ...(selection.history === undefined ? {} : { history: selection.history }),
  };
}

function fileSelection(
  base: Selection,
  path: string,
  compare: Comparison,
  extra: { line?: number; side?: Side; oldPath?: string; query?: string } = {},
): Selection {
  return {
    revision: base.revision,
    ...(base.history === undefined ? {} : { history: base.history }),
    view: "file",
    path,
    compare,
    ...(extra.side === "old" ? { side: "old" as const } : {}),
    ...(extra.oldPath === undefined ? {} : { oldPath: extra.oldPath }),
    ...(extra.query === undefined ? {} : { query: extra.query }),
    ...(extra.line === undefined ? {} : { line: extra.line }),
  };
}

function diffSelection(
  base: Selection,
  compare: Comparison,
  path?: string,
  oldPath?: string,
): Selection {
  return {
    revision: base.revision,
    ...(base.history === undefined ? {} : { history: base.history }),
    view: "diff",
    compare,
    ...(path === undefined ? {} : { path }),
    ...(oldPath === undefined ? {} : { oldPath }),
  };
}

function searchSelection(base: Selection, query: string): Selection {
  return {
    revision: base.revision,
    ...(base.history === undefined ? {} : { history: base.history }),
    view: "search",
    query,
  };
}

function formatVersion(version: string): string {
  if (!version || version === "dev") {
    return version;
  }
  return version.startsWith("v") ? version : `v${version}`;
}
