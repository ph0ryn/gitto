import { api } from "./api";
import { decodeDiffView } from "./diffWire";

import type { ChangeEntry, DiffView, FilePreview, Repo, Status, WireDiffView } from "./types";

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
  return api<Status>("/api/status", signal);
}

/** Fetch a diff and decode its hunk bodies into typed lines. */
export async function loadDiff(path: string, signal?: AbortSignal): Promise<DiffView> {
  return decodeDiffView(await api<WireDiffView>(path, signal));
}

/**
 * Open a path in the revision's worktree or commit view. The server resolves the
 * tree entry, contents, removal fallback, and line marks in one request, so the
 * browser does not walk ancestor trees to restore a URL.
 */
export async function loadFileView(
  path: string,
  revision: string,
  signal?: AbortSignal,
): Promise<FilePreview> {
  return api<FilePreview>(
    `/api/file-view?revision=${encodeURIComponent(revision)}&path=${encodeURIComponent(path)}`,
    signal,
  );
}

export async function loadCommitView(revision: string, signal?: AbortSignal) {
  const query = `source=commit&revision=${encodeURIComponent(revision)}`;
  const diff = await loadDiff(`/api/diff?${query}`, signal);
  const stats = diff.truncated ? await loadDiff(`/api/diff?${query}&statsOnly=true`, signal) : diff;
  return {
    diff,
    changes: stats.files.map((file): ChangeEntry => ({ ...file, source: "commit", stats: file })),
  };
}
