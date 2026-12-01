import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "./api";
import { buildChangeTree, buildChangeDecorations, changeKey } from "./changeTree";
import { mergeLocalEntries } from "./fileTree";
import { useSearch } from "./useSearch";
import { readViewLocation, writeViewLocation } from "./viewLocation";
import {
  EMPTY_STATUS,
  findFileEntry,
  isHeadRevision,
  loadCommitView,
  loadFile,
  loadStatus,
  localFilePaths,
} from "./workspaceData";
import { useWorkspaceRefresh, type RefreshControllers } from "./workspaceRefresh";

import type {
  ChangeEntry,
  ChangeSource,
  Commit,
  DiffView,
  FileView,
  Repo,
  Status,
  StatusEntry,
  TreeEntry,
} from "./types";

// Repository events stay unused in the static demo, where the snapshot never changes.
const refreshEnabled = import.meta.env.MODE !== "demo";
const COMMIT_ID = /^[0-9a-f]{7,40}$/i;

function isCommitId(value: string | null | undefined): value is string {
  return Boolean(value && COMMIT_ID.test(value));
}

/** Full and abbreviated ids refer to the same commit when one is the other's prefix. */
function sameCommitId(left: string, right: string) {
  const [shorter, longer] =
    left.length <= right.length
      ? [left.toLowerCase(), right.toLowerCase()]
      : [right.toLowerCase(), left.toLowerCase()];
  return shorter.length >= 7 && longer.startsWith(shorter);
}

/** Commit id from `/api/repo` when the API reports resolved ids instead of refs. */
function resolveRepoCommit(repo: Repo, revision: string): string | null {
  if (revision === "HEAD") {
    const headBranch = repo.branches.find((branch) => branch.name === repo.head);
    if (headBranch) return isCommitId(headBranch.revision) ? headBranch.revision : null;
    return isCommitId(repo.head) ? repo.head : null;
  }
  if (isCommitId(revision)) return revision;
  const branch = repo.branches.find(
    (candidate) => candidate.revision === revision || candidate.name === revision,
  );
  return branch && isCommitId(branch.revision) ? branch.revision : null;
}

/**
 * Commit id that the loaded history starts from. `/api/repo` only carries refs,
 * so the tree response is the fallback while the tree shows the same revision.
 */
function resolveHistoryCommit(
  repo: Repo,
  historyRevision: string,
  revision: string,
  treeRevision: string,
): string | null {
  return (
    resolveRepoCommit(repo, historyRevision) ??
    (historyRevision === revision && isCommitId(treeRevision) ? treeRevision : null)
  );
}

export function useWorkspace() {
  const [repo, setRepo] = useState<Repo | null>(null);
  const [commits, setCommits] = useState<Commit[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [commitTotal, setCommitTotal] = useState(0);
  const [tree, setTree] = useState<TreeEntry[]>([]);
  const [status, setStatus] = useState<Status>(EMPTY_STATUS);
  const [revision, setRevision] = useState("HEAD");
  const [historyRevision, setHistoryRevision] = useState("HEAD");
  const [historyPages, setHistoryPages] = useState(1);
  const [selectedBranchRevision, setSelectedBranchRevision] = useState("");
  const [selectedCommit, setSelectedCommit] = useState<string | null>(null);
  const [commitChanges, setCommitChanges] = useState<ChangeEntry[]>([]);
  const [selectedChange, setSelectedChange] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileView, setFileView] = useState<FileView | null>(null);
  const [fileEntry, setFileEntry] = useState<TreeEntry | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [diffView, setDiffView] = useState<DiffView | null>(null);
  const [viewLabel, setViewLabel] = useState("Select a file");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focusLine, setFocusLine] = useState<number | undefined>();

  const navigation = useRef<AbortController | null>(null);
  const preview = useRef<AbortController | null>(null);
  const refreshControllers = useRef<RefreshControllers>({ workspace: null, preview: null });
  const refreshErrors = useRef<{ workspace: string | null; preview: string | null }>({
    workspace: null,
    preview: null,
  });
  const loadedHistory = useRef<{ revision: string; commit: string | null } | null>(null);

  const viewingHead = isHeadRevision(revision, repo);
  const search = useSearch({
    revision,
    source: viewingHead && !repo?.bare ? "worktree" : "commit",
  });

  useEffect(() => {
    if (repo) document.title = `${repo.name} | gitto`;
  }, [repo]);

  function cancelPreview() {
    preview.current?.abort();
    preview.current = null;
    setPreviewLoading(false);
  }

  function cancelAll() {
    cancelPreview();
    navigation.current?.abort();
    refreshControllers.current.workspace?.abort();
    refreshControllers.current.preview?.abort();
  }

  function startNavigation() {
    cancelAll();
    const controller = new AbortController();
    navigation.current = controller;
    setBusy(true);
    setError(null);
    return controller.signal;
  }

  function startPreview() {
    cancelPreview();
    const controller = new AbortController();
    preview.current = controller;
    setPreviewLoading(true);
    setError(null);
    return controller.signal;
  }

  const resetRefreshErrors = useCallback(() => {
    refreshErrors.current = { workspace: null, preview: null };
  }, []);

  const loadWorkspace = useCallback(async () => {
    cancelAll();
    const controller = new AbortController();
    navigation.current = controller;
    const { signal } = controller;
    setLoading(true);
    setBusy(true);
    setError(null);
    try {
      const location = readViewLocation();
      const requestRevision = location.commit ?? location.revision;
      const repoData = await api<Repo>("/api/repo", signal);
      if (signal.aborted) return;
      const [commitData, treeData, statusData, commitView] = await Promise.all([
        api<{ commits: Commit[]; hasMore: boolean; total: number }>(
          `/api/commits?revision=${encodeURIComponent(location.revision)}&offset=0&limit=50`,
          signal,
        ),
        api<{ entries: TreeEntry[]; revision: string }>(
          `/api/tree?revision=${encodeURIComponent(requestRevision)}&path=`,
          signal,
        ),
        loadStatus(signal),
        location.commit ? loadCommitView(location.commit, signal) : null,
      ]);
      const local = !repoData.bare && isHeadRevision(requestRevision, repoData);
      let entry: TreeEntry | null = null;
      let file: FileView | null = null;
      let diff: DiffView | null = null;
      let label = "Select a file";
      let selected: string | null = null;
      let path: string | null = null;
      if (location.view?.kind === "file") {
        entry = await findFileEntry(
          location.view.path,
          treeData.entries,
          requestRevision,
          local ? localFilePaths(statusData) : [],
          signal,
        );
        file = await loadFile(entry, requestRevision, statusData, local, signal);
        label = entry.path;
        path = entry.path;
      } else if (location.view?.kind === "diff") {
        const { source, path: diffPath } = location.view;
        diff =
          diffPath === undefined && commitView
            ? commitView.diff
            : await api<DiffView>(
                `/api/diff?source=${source}&revision=${encodeURIComponent(requestRevision)}&path=${encodeURIComponent(diffPath!)}`,
                signal,
              );
        label =
          diffPath ??
          `${commitData.commits.find((commit) => commit.id === location.commit)?.shortId ?? location.commit!.slice(0, 7)} changes`;
        selected = diffPath === undefined ? null : `${source}:${diffPath}`;
        path = diffPath ?? null;
      }
      if (signal.aborted) return;
      setRepo(repoData);
      setCommits(commitData.commits);
      setCommitTotal(commitData.total);
      setHasMore(commitData.hasMore);
      loadedHistory.current = {
        revision: location.revision,
        commit: commitData.commits[0]?.id ?? null,
      };
      setTree(treeData.entries);
      search.clearQuery();
      setStatus(statusData);
      setRevision(requestRevision);
      setHistoryRevision(location.revision);
      setHistoryPages(1);
      setSelectedBranchRevision(
        location.revision === "HEAD"
          ? (repoData.branches.find((branch) => branch.name === repoData.head)?.revision ?? "HEAD")
          : location.revision,
      );
      setSelectedCommit(location.commit);
      setCommitChanges(commitView?.changes ?? []);
      setSelectedChange(selected);
      setSelectedPath(path);
      setFileEntry(entry);
      setFileView(file);
      setDiffView(diff);
      setFocusLine(undefined);
      setViewLabel(label);
    } catch (reason) {
      if (!signal.aborted) {
        setRepo(null);
        setError(reason instanceof Error ? reason.message : "Could not load the repository.");
      }
    } finally {
      if (!signal.aborted) {
        navigation.current = null;
        setLoading(false);
        setBusy(false);
      }
    }
  }, [search.clearQuery]);

  const refreshWorkspace = useCallback(
    async (signal: AbortSignal): Promise<{ repo: Repo; status: Status } | null> => {
      try {
        const repoData = await api<Repo>("/api/repo", signal);
        if (signal.aborted) return null;
        setRepo(repoData);
        const [treeData, statusData] = await Promise.all([
          api<{ entries: TreeEntry[]; revision: string }>(
            `/api/tree?revision=${encodeURIComponent(revision)}&path=`,
            signal,
          ),
          loadStatus(signal),
        ]);
        if (signal.aborted) return null;
        const resolvedCommit = resolveHistoryCommit(
          repoData,
          historyRevision,
          revision,
          treeData.revision,
        );
        const loaded = loadedHistory.current;
        const reuseHistory =
          loaded !== null &&
          loaded.revision === historyRevision &&
          loaded.commit !== null &&
          resolvedCommit !== null &&
          sameCommitId(loaded.commit, resolvedCommit);
        if (!reuseHistory) {
          const pages = await Promise.all(
            Array.from({ length: historyPages }, (_, page) =>
              api<{ commits: Commit[]; hasMore: boolean; total: number }>(
                `/api/commits?revision=${encodeURIComponent(historyRevision)}&offset=${page * 50}&limit=50`,
                signal,
              ),
            ),
          );
          if (signal.aborted) return null;
          const history = pages.flatMap((page) => page.commits);
          setCommits(history);
          setCommitTotal(pages[0].total);
          setHasMore(pages[pages.length - 1].hasMore);
          loadedHistory.current = {
            revision: historyRevision,
            commit: history[0]?.id ?? null,
          };
        }
        setTree(treeData.entries);
        setStatus(statusData);
        if (historyRevision === "HEAD") {
          setSelectedBranchRevision(
            repoData.branches.find((branch) => branch.name === repoData.head)?.revision ?? "HEAD",
          );
        }
        setRefreshVersion((current) => current + 1);
        refreshErrors.current.workspace = null;
        setError(refreshErrors.current.preview);
        return { repo: repoData, status: statusData };
      } catch (reason) {
        if (!signal.aborted) {
          refreshErrors.current.workspace =
            reason instanceof Error ? reason.message : "Could not refresh the repository.";
          setError(refreshErrors.current.workspace);
        }
        return null;
      }
    },
    [historyPages, historyRevision, revision],
  );

  const openFilePath = fileView?.path;

  const refreshPreview = useCallback(
    async (signal: AbortSignal, repoData: Repo, statusData: Status) => {
      try {
        if (openFilePath && fileEntry) {
          const local = !repoData.bare && isHeadRevision(revision, repoData);
          const data = await loadFile(fileEntry, revision, statusData, local, signal);
          if (signal.aborted) return;
          setFileView(data);
        } else if (selectedChange && selectedPath) {
          const source = selectedChange.slice(0, selectedChange.indexOf(":"));
          const data = await api<DiffView>(
            `/api/diff?source=${source}&revision=${encodeURIComponent(revision)}&path=${encodeURIComponent(selectedPath)}`,
            signal,
          );
          if (signal.aborted) return;
          setDiffView(data);
        }
        refreshErrors.current.preview = null;
        setError(refreshErrors.current.workspace);
      } catch (reason) {
        if (!signal.aborted) {
          refreshErrors.current.preview =
            reason instanceof Error ? reason.message : "Could not refresh the preview.";
          setError(refreshErrors.current.workspace ?? refreshErrors.current.preview);
        }
      }
    },
    [openFilePath, fileEntry, selectedChange, selectedPath, revision],
  );

  useWorkspaceRefresh({
    enabled: refreshEnabled,
    ready: Boolean(repo) && !loading && !busy && !previewLoading,
    selectedCommit,
    openFilePath,
    selectedChange,
    refresh: refreshWorkspace,
    refreshPreview,
    controllers: refreshControllers,
    resetErrors: resetRefreshErrors,
  });

  useEffect(() => {
    const restore = () => void loadWorkspace();
    restore();
    window.addEventListener("popstate", restore);
    return () => {
      window.removeEventListener("popstate", restore);
      cancelAll();
    };
  }, [loadWorkspace]);

  const loadChildren = useCallback(
    async (entry: TreeEntry) => {
      const data = await api<{ entries: TreeEntry[] }>(
        `/api/tree?revision=${encodeURIComponent(revision)}&path=${encodeURIComponent(entry.path)}`,
      );
      return data.entries;
    },
    [revision],
  );

  async function chooseCommit(commit: Commit) {
    const signal = startNavigation();
    try {
      const [treeData, commitView] = await Promise.all([
        api<{ entries: TreeEntry[] }>(
          `/api/tree?revision=${encodeURIComponent(commit.id)}&path=`,
          signal,
        ),
        loadCommitView(commit.id, signal),
      ]);
      if (signal.aborted) return;
      setTree(treeData.entries);
      setFileView(null);
      search.clearQuery();
      setDiffView(commitView.diff);
      setSelectedChange(null);
      setSelectedPath(null);
      setRevision(commit.id);
      setSelectedCommit(commit.id);
      setCommitChanges(commitView.changes);
      setViewLabel(`${commit.shortId} changes`);
      writeViewLocation({
        revision: historyRevision,
        commit: commit.id,
        view: { kind: "diff", source: "commit" },
      });
    } catch (reason) {
      if (!signal.aborted) {
        setError(reason instanceof Error ? reason.message : "Could not load the commit.");
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  async function chooseRevision(requestedRevision: string) {
    const nextRevision = isHeadRevision(requestedRevision, repo) ? "HEAD" : requestedRevision;
    const signal = startNavigation();
    try {
      const [commitData, treeData] = await Promise.all([
        api<{ commits: Commit[]; hasMore: boolean; total: number }>(
          `/api/commits?revision=${encodeURIComponent(nextRevision)}&offset=0&limit=50`,
          signal,
        ),
        api<{ entries: TreeEntry[] }>(
          `/api/tree?revision=${encodeURIComponent(nextRevision)}&path=`,
          signal,
        ),
      ]);
      if (signal.aborted) return;
      setCommits(commitData.commits);
      setCommitTotal(commitData.total);
      setHasMore(commitData.hasMore);
      loadedHistory.current = {
        revision: nextRevision,
        commit: commitData.commits[0]?.id ?? null,
      };
      setTree(treeData.entries);
      setRevision(nextRevision);
      search.clearQuery();
      setHistoryRevision(nextRevision);
      setHistoryPages(1);
      setSelectedBranchRevision(
        nextRevision === "HEAD"
          ? (repo?.branches.find((branch) => branch.name === repo.head)?.revision ?? "HEAD")
          : nextRevision,
      );
      setSelectedCommit(null);
      setCommitChanges([]);
      setSelectedChange(null);
      setSelectedPath(null);
      setFileView(null);
      setDiffView(null);
      setViewLabel("Select a file");
      writeViewLocation({ revision: nextRevision, commit: null, view: null });
    } catch (reason) {
      if (!signal.aborted) {
        setError(
          reason instanceof Error
            ? reason.message
            : nextRevision === "HEAD"
              ? "Could not load HEAD."
              : "Could not load the branch.",
        );
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  async function openEntry(entry: TreeEntry, line?: number) {
    const signal = startPreview();
    try {
      const data = await loadFile(entry, revision, status, viewingHead && !repo?.bare, signal);
      if (signal.aborted) return;
      setFileView(data);
      setFocusLine(line);
      search.clearQuery();
      setDiffView(null);
      setSelectedChange(null);
      setSelectedPath(entry.path);
      setFileEntry(entry);
      setViewLabel(entry.path);
      writeViewLocation({
        revision: historyRevision,
        commit: selectedCommit,
        view: { kind: "file", path: entry.path },
      });
    } catch (reason) {
      if (!signal.aborted) {
        setError(reason instanceof Error ? reason.message : "Could not load the file.");
      }
    } finally {
      if (!signal.aborted) {
        preview.current = null;
        setPreviewLoading(false);
      }
    }
  }

  async function openChange(source: ChangeSource, entry: StatusEntry) {
    const signal = startPreview();
    try {
      const data = await api<DiffView>(
        `/api/diff?source=${source}&revision=${encodeURIComponent(revision)}&path=${encodeURIComponent(entry.path)}`,
        signal,
      );
      if (signal.aborted) return;
      setDiffView(data);
      search.clearQuery();
      setFileView(null);
      setSelectedChange(changeKey({ ...entry, source }));
      setSelectedPath(entry.path);
      setViewLabel(entry.path);
      writeViewLocation({
        revision: historyRevision,
        commit: selectedCommit,
        view: { kind: "diff", source, path: entry.path },
      });
    } catch (reason) {
      if (!signal.aborted) {
        setError(reason instanceof Error ? reason.message : "Could not load the diff.");
      }
    } finally {
      if (!signal.aborted) {
        preview.current = null;
        setPreviewLoading(false);
      }
    }
  }

  async function loadMore() {
    navigation.current?.abort();
    const controller = new AbortController();
    navigation.current = controller;
    const { signal } = controller;
    setBusy(true);
    try {
      const data = await api<{ commits: Commit[]; hasMore: boolean; total: number }>(
        `/api/commits?revision=${encodeURIComponent(historyRevision)}&offset=${commits.length}&limit=50`,
        signal,
      );
      if (signal.aborted) return;
      // A refresh may already have delivered these commits, so keep the first copy of
      // each id to avoid duplicate list keys.
      setCommits((current) => {
        const loaded = new Set(current.map((commit) => commit.id));
        return [...current, ...data.commits.filter((commit) => !loaded.has(commit.id))];
      });
      setCommitTotal(data.total);
      setHistoryPages(Math.ceil((commits.length + data.commits.length) / 50));
      setHasMore(data.hasMore);
      loadedHistory.current = {
        revision: historyRevision,
        commit: (commits[0] ?? data.commits[0])?.id ?? null,
      };
    } catch (reason) {
      if (!signal.aborted) {
        setError(reason instanceof Error ? reason.message : "Could not load history.");
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  function submitSearch() {
    cancelPreview();
    setFileView(null);
    setDiffView(null);
    setSelectedChange(null);
    setSelectedPath(null);
    setViewLabel("Search results");
    writeViewLocation({ revision: historyRevision, commit: selectedCommit, view: null });
    search.search(search.input.current!.value);
  }

  function closeView() {
    cancelPreview();
    search.clearQuery();
    setFileView(null);
    setDiffView(null);
    setSelectedChange(null);
    setSelectedPath(null);
    setViewLabel("Select a file");
    writeViewLocation({
      revision: historyRevision,
      commit: selectedCommit,
      view: null,
    });
  }

  const changeGroups = useMemo(() => {
    const tracked: ChangeEntry[] = [
      ...status.staged.map((entry) => ({ ...entry, source: "staged" as const })),
      ...status.unstaged.map((entry) => ({ ...entry, source: "unstaged" as const })),
      ...status.conflicts.map((entry) => ({ ...entry, source: "unstaged" as const })),
    ];
    const untracked: ChangeEntry[] = status.untracked.map((entry) => ({
      ...entry,
      source: "untracked",
    }));
    const groups = selectedCommit
      ? [{ label: "Commit", entries: commitChanges }]
      : [
          { label: "Tracked", entries: tracked },
          { label: "Untracked", entries: untracked },
        ];
    return groups
      .filter((group) => group.entries.length > 0)
      .map((group) => ({
        label: group.label,
        stats: group.entries.reduce(
          (total, entry) => ({
            additions: total.additions + entry.stats!.additions,
            deletions: total.deletions + entry.stats!.deletions,
          }),
          { additions: 0, deletions: 0 },
        ),
        nodes: buildChangeTree(group.entries),
        decorations: buildChangeDecorations(group.entries),
      }));
  }, [status, selectedCommit, commitChanges]);

  const fileDecorations = useMemo(
    () => buildChangeDecorations(Object.values(status).flat()),
    [status],
  );
  const localPaths = useMemo(
    () => (viewingHead ? localFilePaths(status) : []),
    [status, viewingHead],
  );
  const fileCount = useMemo(() => mergeLocalEntries(tree, localPaths).length, [tree, localPaths]);
  const showHeadOption = Boolean(
    repo && (!repo.head || !repo.branches.some((branch) => branch.name === repo.head)),
  );
  const changeCount = selectedCommit
    ? commitChanges.length
    : Object.values(status).reduce((sum, entries) => sum + entries.length, 0);
  const hasView = Boolean(fileView || diffView || search.query !== null);

  return {
    repo,
    commits,
    hasMore,
    commitTotal,
    tree,
    status,
    revision,
    historyRevision,
    selectedCommit,
    selectedBranchRevision,
    commitChanges,
    selectedChange,
    fileView,
    fileEntry,
    refreshVersion,
    diffView,
    viewLabel,
    focusLine,
    loading,
    busy,
    previewLoading,
    error,
    viewingHead,
    localPaths,
    fileDecorations,
    changeGroups,
    changeCount,
    fileCount,
    showHeadOption,
    hasView,
    search,
    loadWorkspace,
    chooseCommit,
    chooseRevision,
    loadMore,
    openEntry,
    openChange,
    closeView,
    submitSearch,
    loadChildren,
    setError,
  };
}

export type Workspace = ReturnType<typeof useWorkspace>;
