import type { ChangeEntry } from "./changeTree";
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
export type StatusEntry = {
  path: string;
  oldPath: string | null;
  status: string;
  stats?: ChangeEntry["stats"];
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
export type ChangeSource = ChangeEntry["source"];
