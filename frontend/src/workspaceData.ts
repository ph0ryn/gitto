import { api } from "./api";
import { lineChanges } from "./diffLines";
import { mergeLocalEntries, type TreeEntry } from "./fileTree";

import type { ChangeEntry } from "./changeTree";
import type { DiffFile, DiffView } from "./diffViewer";
import type { FileView, Repo, Status, StatusEntry } from "./types";

export const EMPTY_STATUS: Status = {
  staged: [],
  unstaged: [],
  untracked: [],
  conflicts: [],
};

export function isHeadRevision(revision: string, repo: Repo | null) {
  return (
    revision === "HEAD" ||
    revision === repo?.branches.find((branch) => branch.name === repo.head)?.revision
  );
}

export function localFilePaths(status: Status) {
  return [...status.untracked, ...status.staged, ...status.unstaged]
    .filter((entry) => ["untracked", "added", "renamed", "copied"].includes(entry.status))
    .map((entry) => entry.path);
}

export async function loadStatus(signal?: AbortSignal): Promise<Status> {
  const status = await api<Status>("/api/status", signal);
  const [stagedStats, unstagedStats, untrackedStats] = await Promise.all(
    (["staged", "unstaged", "untracked"] as const).map(async (source) => {
      const entries =
        source === "unstaged" ? [...status.unstaged, ...status.conflicts] : status[source];
      if (entries.length === 0) return new Map<string, DiffFile>();
      const diff = await api<DiffView>(`/api/diff?source=${source}&statsOnly=true`, signal);
      return new Map(diff.files.map((file) => [file.path, file]));
    }),
  );
  function withStats(entries: StatusEntry[], files: Map<string, DiffFile>) {
    return entries.map((entry) => {
      const file = files.get(entry.path);
      if (!file) throw new Error(`Diff statistics are missing for ${entry.path}.`);
      return { ...entry, stats: file };
    });
  }
  return {
    ...status,
    staged: withStats(status.staged, stagedStats),
    unstaged: withStats(status.unstaged, unstagedStats),
    untracked: withStats(status.untracked, untrackedStats),
    conflicts: withStats(status.conflicts, unstagedStats),
  };
}

export async function loadFile(
  entry: TreeEntry,
  revision: string,
  status: Status,
  local: boolean,
  signal?: AbortSignal,
): Promise<FileView> {
  const untracked = status.untracked.some((file) => file.path === entry.path);
  const removed =
    local &&
    !untracked &&
    [...status.staged, ...status.unstaged].some(
      (file) =>
        (file.path === entry.path && file.status === "deleted") ||
        (file.oldPath === entry.path && file.status === "renamed"),
    );
  const source = removed
    ? entry.local &&
      status.staged.some(
        (file) => file.path === entry.path && ["added", "renamed", "copied"].includes(file.status),
      )
      ? "index"
      : "commit"
    : local
      ? "worktree"
      : "commit";
  const data = await api<FileView>(
    `/api/file?source=${source}&revision=${encodeURIComponent(revision)}&path=${encodeURIComponent(entry.path)}`,
    signal,
  );
  if (data.kind === "text") {
    if (data.content === null) throw new Error("Text content is missing.");
    const count = Math.max(
      1,
      data.content.split("\n").length - Number(data.content.endsWith("\n")),
    );
    if (removed) {
      data.removed = true;
      data.changes = [{ line: 1, endLine: count, kind: "deleted" }];
    } else {
      const diff = await api<DiffView>(
        `/api/diff?source=${local ? "worktree" : "commit"}&revision=${encodeURIComponent(revision)}&path=${encodeURIComponent(entry.path)}`,
        signal,
      );
      data.changes = lineChanges(diff.patch, count);
      data.changesTruncated = diff.truncated || diff.files.some((file) => file.tooLarge);
    }
  }
  return data;
}

export async function findFileEntry(
  path: string,
  entries: TreeEntry[],
  revision: string,
  localPaths: string[],
  signal: AbortSignal,
): Promise<TreeEntry> {
  const parts = path.split("/");
  for (let index = 0; index < parts.length; index++) {
    const parent = parts.slice(0, index).join("/");
    const child = parts.slice(0, index + 1).join("/");
    const entry = mergeLocalEntries(entries, localPaths, parent).find(
      (item) => item.path === child,
    );
    if (!entry || (index === parts.length - 1 ? entry.kind === "tree" : entry.kind !== "tree")) {
      throw new Error(`File not found: ${path}`);
    }
    if (index === parts.length - 1) return entry;
    entries = entry.local
      ? []
      : (
          await api<{ entries: TreeEntry[] }>(
            `/api/tree?revision=${encodeURIComponent(revision)}&path=${encodeURIComponent(entry.path)}`,
            signal,
          )
        ).entries;
  }
  throw new Error(`File not found: ${path}`);
}

export async function loadCommitView(revision: string, signal?: AbortSignal) {
  const query = `source=commit&revision=${encodeURIComponent(revision)}`;
  const diff = await api<DiffView>(`/api/diff?${query}`, signal);
  const stats = diff.truncated
    ? await api<DiffView>(`/api/diff?${query}&statsOnly=true`, signal)
    : diff;
  return {
    diff,
    changes: stats.files.map((file): ChangeEntry => ({ ...file, source: "commit", stats: file })),
  };
}
