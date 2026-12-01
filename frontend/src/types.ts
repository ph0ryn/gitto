import type { LineChange } from "./diffLines";

export type Branch = { name: string; revision: string };
export type Repo = {
  appVersion: string;
  name: string;
  path: string;
  head: string | null;
  bare: boolean;
  branches: Branch[];
};
export type Commit = {
  id: string;
  shortId: string;
  summary: string;
  message: string;
  author: string;
  time: number;
  parents: string[];
};
export type TreeEntry = {
  name: string;
  path: string;
  kind: "tree" | "blob" | "symlink" | "submodule";
  size: number | null;
  local?: boolean;
};
export type DiffStats = { additions: number; deletions: number; binary: boolean };
export type DiffFile = DiffStats & {
  path: string;
  oldPath: string | null;
  status: string;
  tooLarge: boolean;
};
export type DiffLineKind = "context" | "added" | "deleted" | "nonewline";
export type DiffLine = { kind: DiffLineKind; text: string };
export type DiffHunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
};
export type FileDiff = DiffFile & { hunks: DiffHunk[] };
export type DiffView = { files: FileDiff[]; truncated: boolean };

/** Hunk as sent by the server: its lines live in one tagged body string. */
export type WireDiffHunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  body: string;
};
export type WireFileDiff = DiffFile & { hunks: WireDiffHunk[] };
export type WireDiffView = { files: WireFileDiff[]; truncated: boolean };
export type ChangeSource = "staged" | "unstaged" | "untracked" | "commit";
export type ChangeEntry = {
  path: string;
  oldPath: string | null;
  status: string;
  source: ChangeSource;
  stats?: DiffStats;
};
export type StatusEntry = {
  path: string;
  oldPath: string | null;
  status: string;
  stats?: DiffStats;
};
export type Status = {
  staged: StatusEntry[];
  unstaged: StatusEntry[];
  untracked: StatusEntry[];
  conflicts: StatusEntry[];
};
export type FileView = {
  path: string;
  kind: "text" | "binary" | "tooLarge" | "submodule";
  content: string | null;
  size: number;
  changes?: LineChange[];
  changesTruncated?: boolean;
  removed?: boolean;
};
/** A file view together with the tree entry the server resolved for it. */
export type FilePreview = FileView & { entry: TreeEntry };
