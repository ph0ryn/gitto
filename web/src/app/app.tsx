/**
 * One browser tab of the local Git viewer.
 *
 * The URL owns the navigation: the revision, the history base, the viewer mode,
 * the selected file and comparison, the search text and the target line all
 * live in `/w/{id}?…`. Expansion and scroll position stay in this component, so
 * an automatic refresh can replace the content without moving the tab.
 *
 * A refresh reads /view first, then the expanded trees, and commits both at
 * once so Files and Changes render without waiting for the Viewer. The Viewer
 * content of the same target and selection is read in its own lifecycle: a slow
 * response for an older selection is aborted, and a whole commit diff already
 * on screen is reused while the resolved commit stays the same. A 409 means the
 * generation was read between two worktree updates, so /view is read again and
 * the read is retried a bounded number of times. While a refresh fails, the last
 * successful view stays visible and the failure is shown inline.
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
import type { Change, ChangeStats } from "../panes/changesPane";
import type { FileNode } from "../panes/filesPane";
import type { HistoryCommit } from "../panes/historyPane";
import type { RevisionOption } from "../panes/revisionPicker";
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

const NO_VIEWER: ViewerData = { kind: "none" };

/** The last successful read: overview, selection and the expanded trees. */
type Snapshot = {
  readonly view: ViewPayload;
  readonly selection: Selection;
  readonly trees: ReadonlyMap<string, readonly FileNode[]>;
  /** Directories whose read failed, so the tree can offer a retry. */
  readonly treeErrors: ReadonlyMap<string, string>;
};

/** The last successful Viewer read and the key of what it shows. */
type ViewerState = {
  readonly key: string;
  readonly selection: Selection;
  readonly data: ViewerData;
};

/** One directory read: its entries, or the failure that keeps it out of the tree. */
type TreeRead =
  | { readonly dir: string; readonly nodes: readonly FileNode[] }
  | { readonly dir: string; readonly error: string };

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
  const [changeStats, setChangeStats] = useState<{ key: string; data: ChangeStats | null }>();
  const [initialError, setInitialError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [eventError, setEventError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [viewer, setViewer] = useState<ViewerState | null>(null);
  const [viewerLoading, setViewerLoading] = useState(false);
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
  const viewerRef = useRef<ViewerState | null>(null);
  const viewerControllerRef = useRef<AbortController | null>(null);
  const skipRef = useRef<{ readonly key: string; readonly token: number } | null>(null);
  const historyOidRef = useRef<string | undefined>(undefined);
  const fixedCommitRef = useRef(false);
  const revisionPickerOpenRef = useRef(false);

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

  const onRevisionPickerOpenChange = useCallback(
    (open: boolean) => {
      revisionPickerOpenRef.current = open;
      if (open && fixedCommitRef.current) refreshIfLoaded();
    },
    [refreshIfLoaded],
  );

  // Read the Viewer content that belongs to a committed snapshot. Files and
  // Changes are already on screen, so a slow or failing read only affects the
  // Viewer. A read for an older selection is aborted, and a whole commit diff
  // already on screen is reused while the resolved commit and selection agree.
  const loadViewer = useCallback(
    (next: Snapshot) => {
      const target = targetParams(next.view);
      const key = viewerKey(next.selection, next.view);
      const previous = viewerRef.current;
      const reuseDiff =
        !target.working &&
        next.selection.path === undefined &&
        previous !== null &&
        previous.key === key &&
        previous.data.kind === "diff";
      if (reuseDiff) return;

      viewerControllerRef.current?.abort();
      const controller = new AbortController();
      viewerControllerRef.current = controller;
      setViewerLoading(true);
      void (async () => {
        try {
          const data = await readViewer(client, next.selection, next.view, controller.signal);
          if (controller.signal.aborted) return;
          viewerRef.current = { key, selection: next.selection, data };
          setViewer(viewerRef.current);
          setViewerLoading(false);
        } catch (error) {
          if (controller.signal.aborted || isAbort(error)) return;
          setViewerLoading(false);
          if (isStale(error)) {
            refresh();
            return;
          }
          setRefreshError(errorMessage(error));
        }
      })();
    },
    [client, refresh],
  );

  // Read the overview and the expanded trees of the same target, and commit
  // them together so Files and Changes do not wait for the Viewer. A stale
  // generation reloads /view and retries the trees.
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
          controller.signal,
        );
        if (cancelled) return;
        lastSnapshotRef.current = result;
        setSnapshot(result);
        setInitialError(null);
        setRefreshError(null);
        loadViewer(result);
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
  }, [client, loadViewer, refreshToken, revisionPicker, selection, workspaceId]);

  const statsWorking = snapshot?.view.target.working ?? false;
  const statsOID = snapshot?.view.target.oid ?? "";
  const statsGeneration = statsWorking ? (snapshot?.view.generation ?? "") : "";
  // A new worktree generation reloads the counts. Keep the last result
  // visible until that read completes while still isolating different revisions.
  const statsTargetKey = JSON.stringify([statsWorking, statsOID]);
  const hasChanges = (snapshot?.view.changes.length ?? 0) > 0;
  useEffect(() => {
    if (!hasChanges) return;
    const controller = new AbortController();
    const target = { working: statsWorking, oid: statsOID, generation: statsGeneration };
    void (async () => {
      try {
        const data = await client.changeStats(target, controller.signal);
        if (!controller.signal.aborted) setChangeStats({ key: statsTargetKey, data });
      } catch (error) {
        if (controller.signal.aborted || isAbort(error)) return;
        if (isStale(error)) refresh();
        else setChangeStats({ key: statsTargetKey, data: null });
      }
    })();
    return () => controller.abort();
  }, [client, hasChanges, refresh, statsGeneration, statsTargetKey, statsOID, statsWorking]);

  // Directories are read as the tree is opened. A refresh can commit a tree set
  // that was captured before a folder was expanded, so any still-missing folder
  // is read here with the current target. A failed read stays recorded until the
  // folder is toggled or retried, so the tree never shows Loading… forever.
  useEffect(() => {
    if (snapshot === null) return;
    const missing = [...expanded].filter(
      (dir) => !snapshot.trees.has(dir) && !snapshot.treeErrors.has(dir),
    );
    if (missing.length === 0) return;

    const controller = new AbortController();
    const view = snapshot.view;
    const generation = view.generation;
    void (async () => {
      try {
        const reads = await Promise.all(
          missing.map((dir) => readTree(client, view, dir, controller.signal)),
        );
        if (controller.signal.aborted) return;
        setSnapshot((current) => {
          if (current === null || current.view.generation !== generation) return current;
          const trees = new Map(current.trees);
          const treeErrors = new Map(current.treeErrors);
          for (const read of reads) {
            if ("error" in read) {
              treeErrors.set(read.dir, read.error);
              continue;
            }
            trees.set(read.dir, read.nodes);
            treeErrors.delete(read.dir);
          }
          return { ...current, trees, treeErrors };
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

  // A worktree update cannot change a fixed commit, so its tree, changes and
  // diff stay as they are while one is selected.
  useEffect(() => {
    fixedCommitRef.current = (selection ?? snapshot?.selection)?.revision.kind === "commit";
  }, [selection, snapshot]);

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
        setEventError(
          update.error === "watch-unavailable"
            ? "Automatic updates are unavailable. Reload the page to see the latest changes."
            : null,
        );
        if (!fixedCommitRef.current || revisionPickerOpenRef.current) refreshIfLoaded();
      } catch (error) {
        console.error("Failed to read the workspace update", error);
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
    clearTreeError(path);
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function retryDirectory(path: string) {
    clearTreeError(path);
    refresh();
  }

  function clearTreeError(path: string) {
    setSnapshot((current) => {
      if (current === null || !current.treeErrors.has(path)) return current;
      const treeErrors = new Map(current.treeErrors);
      treeErrors.delete(path);
      return { ...current, treeErrors };
    });
  }

  function revealViewer() {
    const column = workspaceRef.current?.querySelector<HTMLElement>(".viewer-column");
    column?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  // Navigation below is based on the last committed selection: the panes show
  // that content until the next atomic refresh replaces it.
  const current = snapshot?.selection;
  const view = snapshot?.view;
  const working = view?.target.working ?? true;
  // The Viewer keeps the last successful content of the committed selection
  // while a read for it is in flight, and shows nothing that belongs elsewhere.
  const viewerData = current === undefined ? NO_VIEWER : visibleViewer(viewer, current);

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
    navigate(selectHistoryCommit(current, commit.oid, view.target));
  }

  function openBranchTip(branch: string) {
    navigate({ revision: { kind: "branch", name: branch } });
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
    const diff = viewerData.kind === "diff" ? viewerData.diff : undefined;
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
  const picker = revisionPickerState(snapshot.view, navigation.revision);
  const historyBranch = committed.revision.kind === "commit" ? committed.historyBranch : undefined;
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
            options={picker.options}
            revision={picker.value}
            name={snapshot.view.name}
            selectedPath={navigation.path}
            expanded={expanded}
            directories={snapshot.trees}
            errors={snapshot.treeErrors}
            onRevision={selectRevision}
            onRevisionPickerOpenChange={onRevisionPickerOpenChange}
            onToggle={toggleDirectory}
            onRetry={retryDirectory}
            onFile={openFile}
            onClose={onClose}
          />
          <ViewerPane
            path={viewerData.kind === "search" ? undefined : committed.path}
            heading={
              viewerData.kind === "search"
                ? "Search results"
                : viewerData.kind === "diff" &&
                    !snapshot.view.target.working &&
                    snapshot.view.target.oid
                  ? `${shortOid(snapshot.view.target.oid)} changes`
                  : undefined
            }
            view={committed.view ?? ""}
            content={viewerData.kind === "file" ? viewerData.content : undefined}
            diff={viewerData.kind === "diff" ? viewerData.diff : undefined}
            search={viewerData.kind === "search" ? viewerData.search : undefined}
            query={committed.query ?? ""}
            line={committed.line}
            loading={viewerLoading}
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
            stats={changeStats?.key === statsTargetKey ? changeStats.data : undefined}
            working={snapshot.view.target.working}
            browsingBranch={committed.revision.kind === "branch" && !snapshot.view.target.working}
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
            hasMore={history.hasMore}
            loading={history.loading}
            onSelect={selectCommit}
            onBranchTip={
              historyBranch === undefined ? undefined : () => openBranchTip(historyBranch)
            }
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
            {viewerData.kind === "file" && (
              <>
                <span className="footer-separator" aria-hidden="true">
                  |
                </span>
                <span className="repo-size">{formatBytes(viewerData.content.size)}</span>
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
 * The overview of the selection, then every expanded tree with the same OID and
 * generation. A tree that fails is recorded for its folder, so the rest of the
 * overview still renders; a stale generation makes the whole read start again.
 */
async function loadSnapshot(
  client: ApiClient,
  selection: Selection,
  directories: readonly string[],
  revisionPicker: boolean,
  signal: AbortSignal,
): Promise<Snapshot> {
  for (let attempt = 0; ; attempt++) {
    try {
      const payload = await client.view(selectorParams(selection.revision), signal);
      const view = normalizeView(payload);
      const adjusted = adjustSelection(selection, view, revisionPicker);
      const reads = await Promise.all(
        directories.map((dir) => readTree(client, view, dir, signal)),
      );
      const trees = new Map<string, readonly FileNode[]>();
      const treeErrors = new Map<string, string>();
      for (const read of reads) {
        if ("error" in read) {
          treeErrors.set(read.dir, read.error);
          continue;
        }
        trees.set(read.dir, read.nodes);
      }
      return { view, selection: adjusted, trees, treeErrors };
    } catch (error) {
      if (isStale(error) && attempt + 1 < STALE_ATTEMPTS) continue;
      throw error;
    }
  }
}

/**
 * Read one directory. A stale or cancelled read aborts the whole refresh, while
 * any other failure stays with its folder so the rest of the tree still shows.
 */
async function readTree(
  client: ApiClient,
  view: ViewPayload,
  dir: string,
  signal: AbortSignal,
): Promise<TreeRead> {
  try {
    const changes = view.changes.length === 0 ? false : undefined;
    const tree = await client.tree({ ...targetParams(view), dir, changes }, signal);
    return { dir, nodes: tree.nodes ?? [] };
  } catch (error) {
    if (isAbort(error) || isStale(error)) throw error;
    return { dir, error: errorMessage(error) };
  }
}

/** What one Viewer read shows: the selection and the content it resolves to. */
function viewerKey(selection: Selection, view: ViewPayload): string {
  const target = targetParams(view);
  return `${selectionKey(selection)}|${target.working ? view.generation : target.oid}`;
}

/** The content read for a selection; anything else must not be shown for it. */
function visibleViewer(state: ViewerState | null, selection: Selection): ViewerData {
  if (state === null) return NO_VIEWER;
  return selectionKey(state.selection) === selectionKey(selection) ? state.data : NO_VIEWER;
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
 * The selection a resolved target implies. Selecting a branch or worktree
 * clears the Viewer. Selecting a fixed revision opens its whole diff. An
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
    const base = { ...withoutViewer(selection), revision };
    return revision.kind === "branch" || view.target.working
      ? base
      : { ...base, view: "diff", compare: "committed" };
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

function revisionPickerState(view: ViewPayload, revision: Revision) {
  const { branch, oid } = view.target.head;
  // HEAD may name an unborn branch that is still absent from the ref list.
  const checkout: RevisionOption =
    branch === ""
      ? { value: "HEAD", label: `Detached · ${shortOid(oid)}`, kind: "head" }
      : {
          value: refValue({ kind: "branch", name: branch }),
          label: branch,
          kind: "branch",
          checkedOut: !view.bare,
        };
  const options = new Map<string, RevisionOption>([[checkout.value, checkout]]);
  for (const ref of view.refs) {
    const value = refValue(ref);
    if (!options.has(value)) options.set(value, { value, label: ref.name, kind: ref.kind });
  }
  const followsCheckout = revision.kind === "implicit" || revision.kind === "head";
  const value = followsCheckout ? checkout.value : revisionValue(revision);
  if (!followsCheckout && !options.has(value)) {
    options.set(value, {
      value,
      label: revisionOptionLabel(revision),
      kind: revision.kind,
    });
  }
  return { value, options: [...options.values()] };
}

function refValue(ref: Ref): string {
  return serializeSelection({ revision: { kind: ref.kind, name: ref.name } }).get("rev") ?? "HEAD";
}

function revisionOptionLabel(revision: Exclude<Revision, { kind: "implicit" | "head" }>): string {
  switch (revision.kind) {
    case "commit":
      return `commit ${shortOid(revision.oid)}`;
    case "expression":
    case "branch":
    case "tag":
      return revision.name;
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

function withoutViewer(
  selection: Selection,
): Pick<Selection, "revision" | "history" | "historyBranch"> {
  return {
    revision: selection.revision,
    history: selection.history,
    historyBranch: selection.historyBranch,
  };
}

function fileSelection(
  base: Selection,
  path: string,
  compare: Comparison,
  extra: { line?: number; side?: Side; oldPath?: string; query?: string } = {},
): Selection {
  return {
    ...withoutViewer(base),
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
    ...withoutViewer(base),
    view: "diff",
    compare,
    ...(path === undefined ? {} : { path }),
    ...(oldPath === undefined ? {} : { oldPath }),
  };
}

function searchSelection(base: Selection, query: string): Selection {
  return {
    ...withoutViewer(base),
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
