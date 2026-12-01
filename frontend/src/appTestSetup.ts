import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vite-plus/test";

import { lineChanges } from "./diffLines";
import { encodeDiffView } from "./diffWire";

import type { DiffHunk, DiffLineKind, DiffView, FileDiff, TreeEntry } from "./types";

/** One hunk with its line counts derived from the lines, for test fixtures. */
export function hunk(
  oldStart: number,
  newStart: number,
  lines: Array<[DiffLineKind, string]>,
): DiffHunk {
  return {
    oldStart,
    newStart,
    oldLines: lines.filter(([kind]) => kind === "context" || kind === "deleted").length,
    newLines: lines.filter(([kind]) => kind === "context" || kind === "added").length,
    lines: lines.map(([kind, text]) => ({ kind, text })),
  };
}

export function diffFile(path: string, overrides: Partial<FileDiff> = {}): FileDiff {
  return {
    path,
    oldPath: null,
    status: "modified",
    additions: 1,
    deletions: 1,
    binary: false,
    tooLarge: false,
    hunks: [],
    ...overrides,
  };
}

export const repo = {
  appVersion: "9.8.7",
  name: "sample-repo",
  path: "/tmp/sample-repo",
  head: "main",
  bare: false,
  branches: [{ name: "main", revision: "refs/heads/main" }],
};
export type TestStatus = {
  staged: Array<{ path: string; oldPath: string | null; status: string }>;
  unstaged: Array<{ path: string; oldPath: string | null; status: string }>;
  untracked: Array<{ path: string; oldPath: string | null; status: string }>;
  conflicts: Array<{ path: string; oldPath: string | null; status: string }>;
};
export const tree: { revision: string; entries: TreeEntry[] } = {
  revision: "HEAD",
  entries: [{ name: "README.md", path: "README.md", kind: "blob", size: 24 }],
};
export const commits = {
  total: 1,
  hasMore: false,
  commits: [
    {
      id: "abc123456789",
      shortId: "abc1234",
      summary: "最初のコミット",
      message: "最初のコミット",
      author: "Aki",
      time: 1720000000,
      parents: [],
    },
  ],
};
export const status: TestStatus = {
  staged: [{ path: "src/main.ts", oldPath: null, status: "modified" }],
  unstaged: [],
  untracked: [],
  conflicts: [],
};

export function response(data: unknown, statusCode = 200) {
  return Promise.resolve({
    ok: statusCode >= 200 && statusCode < 300,
    status: statusCode,
    json: async () => structuredClone(data),
  }) as Promise<Response>;
}

/** Diff response in the wire shape the API client decodes. */
export function diffResponse(view: DiffView) {
  return response(encodeDiffView(view));
}

export function installFetch(
  options: {
    repoData?: typeof repo;
    commitData?: typeof commits;
    statusData?: TestStatus;
    diffData?: DiffView;
    commitStats?: DiffView;
    diffPromise?: Promise<unknown>;
    fileContent?: string;
    fileViewData?: unknown;
    searchData?: unknown;
    trees?: Record<string, typeof tree.entries>;
    stats?: Record<string, { additions: number; deletions: number; binary?: boolean }>;
  } = {},
) {
  const repoData = options.repoData ?? repo;
  const statusData = options.statusData ?? status;
  const withStats = (entries: TestStatus[keyof TestStatus], source: string) =>
    entries.map((entry) => ({
      ...entry,
      stats: {
        ...entry,
        additions: 1,
        deletions: 1,
        binary: false,
        tooLarge: false,
        ...options.stats?.[`${source}:${entry.path}`],
      },
    }));
  const statusResponse = () => ({
    staged: withStats(statusData.staged, "staged"),
    unstaged: withStats(statusData.unstaged, "unstaged"),
    untracked: withStats(statusData.untracked, "untracked"),
    conflicts: withStats(statusData.conflicts, "unstaged"),
  });
  const diffData = (options.diffData ?? {
    files: [
      diffFile("README.md", {
        hunks: [
          hunk(1, 1, [
            ["deleted", "old"],
            ["added", "new"],
          ]),
        ],
      }),
    ],
    truncated: false,
  }) as DiffView;
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/repo") return response(repoData);
      if (url.startsWith("/api/commits")) return response(options.commitData ?? commits);
      if (url.startsWith("/api/tree")) {
        const path = new URL(url, "http://localhost").searchParams.get("path") ?? "";
        const entries = options.trees ? options.trees[path] : tree.entries;
        if (!entries) throw new Error(`unexpected tree path: ${path}`);
        return response({ ...tree, entries });
      }
      if (url === "/api/status") return response(statusResponse());
      if (url.startsWith("/api/search")) return response(options.searchData);
      if (url.startsWith("/api/file-view")) {
        if (options.fileViewData) return response(options.fileViewData);
        const params = new URL(url, "http://localhost").searchParams;
        const path = params.get("path") ?? "";
        const entries = options.trees ? Object.values(options.trees).flat() : tree.entries;
        const tracked = entries.find((entry) => entry.path === path);
        const local = [...statusData.untracked, ...statusData.staged, ...statusData.unstaged].some(
          (entry) =>
            entry.path === path &&
            ["untracked", "added", "renamed", "copied"].includes(entry.status),
        );
        if (!tracked && !local) {
          return response({ error: `File not found: ${path}` }, 404);
        }
        const untracked = statusData.untracked.some((entry) => entry.path === path);
        const removed =
          !untracked &&
          [...statusData.staged, ...statusData.unstaged].some(
            (entry) =>
              (entry.path === path && entry.status === "deleted") ||
              (entry.oldPath === path && entry.status === "renamed"),
          );
        const content = options.fileContent ?? "# gitto\n";
        const size = new TextEncoder().encode(content).length;
        const entry = tracked ?? {
          name: path.slice(path.lastIndexOf("/") + 1),
          path,
          kind: "blob" as const,
          size: null,
        };
        const count = Math.max(1, content.split("\n").length - Number(content.endsWith("\n")));
        return response({
          entry,
          path,
          kind: "text",
          content,
          size,
          removed,
          changes: removed
            ? [{ line: 1, endLine: count, kind: "deleted" }]
            : lineChanges(diffData, count),
          changesTruncated: removed
            ? false
            : diffData.truncated || diffData.files.some((file) => file.tooLarge),
        });
      }
      if (url.startsWith("/api/file"))
        return response({
          path: new URL(url, "http://localhost").searchParams.get("path"),
          kind: "text",
          content: options.fileContent ?? "# gitto\n",
          size: new TextEncoder().encode(options.fileContent ?? "# gitto\n").length,
        });
      if (url.startsWith("/api/diff")) {
        const query = new URL(url, "http://localhost").searchParams;
        if (query.get("statsOnly") === "true") {
          const source = query.get("source");
          if (source === "commit") return response(encodeDiffView(options.commitStats ?? diffData));
          const entries =
            source === "staged"
              ? statusData.staged
              : source === "untracked"
                ? statusData.untracked
                : [...statusData.unstaged, ...statusData.conflicts];
          return response(
            encodeDiffView({
              truncated: false,
              files: entries.map((entry) => ({
                ...entry,
                additions: 1,
                deletions: 1,
                binary: false,
                tooLarge: false,
                hunks: [],
                ...options.stats?.[`${source}:${entry.path}`],
              })),
            }),
          );
        }
        if (options.diffPromise) await options.diffPromise;
        return response(encodeDiffView(diffData));
      }
      throw new Error(`unexpected request: ${url}`);
    });
  return fetchMock;
}

export function registerCleanup() {
  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.title = "gitto";
    window.history.replaceState(null, "", "/");
  });
}
