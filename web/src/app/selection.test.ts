import { describe, expect, it } from "vite-plus/test";

import {
  branchForHistory,
  defaultCompare,
  diffQuery,
  fileQuery,
  historyBase,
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

import type { Target } from "../api/client";
import type { HistoryBase, Revision, Selection } from "./selection";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const SHA256 = "0123456789abcdef".repeat(4);

const target: Target = { working: true, oid: HEAD, head: { oid: HEAD, branch: "main" } };
const unborn: Target = { working: true, oid: "", head: { oid: "", branch: "main" } };
const fixed: Target = { working: false, oid: OTHER, head: { oid: HEAD, branch: "main" } };

function roundtrip(selection: Selection): Selection {
  return parseSelection(serializeSelection(selection));
}

describe("URL selection", () => {
  it.each<Revision>([
    { kind: "implicit" },
    { kind: "head" },
    { kind: "branch", name: "feature/ünïcode branch" },
    { kind: "branch", name: "a:b#c?d&e=f+g" },
    { kind: "tag", name: "v1.2.3" },
    { kind: "commit", oid: HEAD },
    { kind: "commit", oid: SHA256 },
    { kind: "expression", name: "HEAD~3" },
    { kind: "expression", name: "origin/main:src/file name.ts" },
    { kind: "expression", name: "v1.0" },
  ])("round-trips every revision selector ($kind $name)", (revision) => {
    expect(roundtrip({ revision })).toEqual({ revision });
  });

  it.each<HistoryBase>([{ kind: "head" }, { kind: "commit", oid: OTHER }])(
    "round-trips a history base ($kind)",
    (history) => {
      expect(roundtrip({ revision: { kind: "implicit" }, history })).toEqual({
        revision: { kind: "implicit" },
        history,
      });
    },
  );

  it.each<Selection>([
    { revision: { kind: "implicit" } },
    {
      revision: { kind: "head" },
      history: { kind: "head" },
      view: "file",
      path: "src/app/main.ts",
      compare: "worktree",
    },
    {
      revision: { kind: "commit", oid: HEAD },
      history: { kind: "commit", oid: HEAD },
      historyBranch: "feature/日本語",
      view: "diff",
      path: "src/new name.ts",
      oldPath: "src/old name.ts",
      compare: "committed",
      side: "old",
      line: 42,
    },
    {
      revision: { kind: "branch", name: "release/2.0" },
      view: "search",
      query: "a+b & c=d #e ü",
      line: 1,
    },
    {
      revision: { kind: "expression", name: "main~1" },
      view: "file",
      path: "docs/100% #1?.md",
      compare: "staged",
    },
    {
      revision: { kind: "tag", name: "v0.1" },
      view: "diff",
      path: "dir/\u{1F600}.ts",
      compare: "unstaged",
    },
    {
      revision: { kind: "implicit" },
      view: "file",
      path: "line\nbreak.ts",
      compare: "untracked",
    },
    { revision: { kind: "implicit" }, view: "diff", compare: "conflict" },
    {
      revision: { kind: "head" },
      history: { kind: "commit", oid: OTHER },
      view: "file",
      path: "deleted.ts",
      oldPath: "deleted.ts",
      compare: "committed",
      side: "old",
    },
  ])("round-trips a full selection (%o)", (selection) => {
    expect(roundtrip(selection)).toEqual(selection);
  });

  it("writes parameters in a fixed order", () => {
    const params = serializeSelection({
      revision: { kind: "branch", name: "feature/x" },
      history: { kind: "head" },
      view: "diff",
      path: "src/main file.ts",
      compare: "staged",
      side: "old",
      oldPath: "src/old name.ts",
      query: "a+b",
      line: 42,
    });
    expect(params.toString()).toBe(
      "rev=branch%3Afeature%2Fx&history=HEAD&view=diff&path=src%2Fmain+file.ts" +
        "&compare=staged&side=old&oldPath=src%2Fold+name.ts&q=a%2Bb&line=42",
    );
  });

  it("omits the default side and the implicit revision", () => {
    expect(serializeSelection({ revision: { kind: "implicit" } }).toString()).toBe("");
    expect(serializeSelection({ revision: { kind: "implicit" }, side: "new" }).toString()).toBe("");
  });

  it("accepts a leading question mark and ignores unknown parameters", () => {
    expect(parseSelection("?utm=1&rev=main&line=7")).toEqual({
      revision: { kind: "expression", name: "main" },
      line: 7,
    });
  });

  it("treats empty text parameters as absent", () => {
    expect(parseSelection("?rev=&view=&path=&oldPath=&compare=&q=&line=&history=")).toEqual({
      revision: { kind: "implicit" },
    });
  });

  it("normalizes an explicit new side to the default", () => {
    expect(parseSelection("?side=new")).toEqual({ revision: { kind: "implicit" } });
    expect(parseSelection("?side=old")).toEqual({
      revision: { kind: "implicit" },
      side: "old",
    });
  });

  it.each([
    ["?view=plain", "view"],
    ["?compare=current", "comparison"],
    ["?side=both", "side"],
    ["?line=0", "positive integer"],
    ["?line=-1", "positive integer"],
    ["?line=1.5", "positive integer"],
    ["?line=abc", "positive integer"],
    ["?line=9007199254740993", "positive integer"],
    ["?rev=branch:", "no name"],
    ["?rev=tag:", "no name"],
    ["?rev=commit:abc1234", "full object ID"],
    ["?history=main", "neither HEAD"],
  ])("rejects a malformed value (%s)", (search, message) => {
    expect(() => parseSelection(search)).toThrow(message);
  });
});

describe("workspace route", () => {
  it.each([
    ["/w/Mp_123-G", "Mp_123-G"],
    ["/w/Mp_123-G/", "Mp_123-G"],
  ])("reads the worktree ID from %s", (pathname, expected) => {
    expect(workspaceIdOf(pathname)).toBe(expected);
  });

  it.each(["/", "/w/", "/w/a/b", "/api/w/abc", "/w/a%20b", "/viewer/w/abc", "/w/abc?rev=HEAD"])(
    "has no worktree ID for %s",
    (pathname) => {
      expect(workspaceIdOf(pathname)).toBeUndefined();
    },
  );

  it("builds a reloadable workspace URL", () => {
    expect(workspaceUrl("Mp_123-G", { revision: { kind: "implicit" } })).toBe("/w/Mp_123-G");
    expect(
      workspaceUrl("Mp_123-G", {
        revision: { kind: "commit", oid: HEAD },
        view: "file",
        path: "src/ü file.ts",
        compare: "worktree",
        line: 3,
      }),
    ).toBe(
      `/w/Mp_123-G?rev=commit%3A${HEAD}&view=file&path=src%2F%C3%BC+file.ts` +
        "&compare=worktree&line=3",
    );
  });
});

describe("selector parameters", () => {
  it.each<[Revision, { kind: string; name: string }]>([
    [{ kind: "implicit" }, { kind: "head", name: "" }],
    [{ kind: "head" }, { kind: "head", name: "" }],
    [
      { kind: "branch", name: "main" },
      { kind: "branch", name: "main" },
    ],
    [
      { kind: "tag", name: "v1" },
      { kind: "tag", name: "v1" },
    ],
    [
      { kind: "commit", oid: HEAD },
      { kind: "commit", name: HEAD },
    ],
    [
      { kind: "expression", name: "main~1" },
      { kind: "expression", name: "main~1" },
    ],
  ])("maps %o to the /view parameters", (revision, expected) => {
    expect(selectorParams(revision)).toEqual(expected);
  });

  it("normalizes a resolved expression and keeps other selectors", () => {
    expect(normalizeRevision({ kind: "expression", name: "release" }, fixed)).toEqual({
      kind: "commit",
      oid: OTHER,
    });
    for (const revision of [
      { kind: "implicit" },
      { kind: "head" },
      { kind: "branch", name: "main" },
      { kind: "tag", name: "v1" },
      { kind: "commit", oid: HEAD },
    ] satisfies Revision[]) {
      expect(normalizeRevision(revision, fixed)).toEqual(revision);
    }
  });
});

describe("path and comparison semantics", () => {
  it.each([
    ["", []],
    ["main.ts", []],
    ["src/main.ts", ["src"]],
    ["a/b/c/d.ts", ["a", "a/b", "a/b/c"]],
  ])("lists the folders above %s", (path, expected) => {
    expect(parentDirectories(path)).toEqual(expected);
  });

  it("compares a live file with the worktree and a fixed one with its commit", () => {
    expect(defaultCompare(true)).toBe("worktree");
    expect(defaultCompare(false)).toBe("committed");
  });

  it("builds the /file and /diff parameters of a selection", () => {
    const change: Selection = {
      revision: { kind: "head" },
      view: "diff",
      path: "src/new.ts",
      oldPath: "src/old.ts",
      compare: "committed",
      side: "old",
    };
    expect(fileQuery(change)).toEqual({
      path: "src/new.ts",
      compare: "committed",
      oldPath: "src/old.ts",
      side: "old",
    });
    expect(diffQuery(change)).toEqual({
      path: "src/new.ts",
      compare: "committed",
      oldPath: "src/old.ts",
    });
    expect(diffQuery({ revision: { kind: "head" }, view: "diff", compare: "committed" })).toEqual({
      compare: "committed",
    });
  });

  it("throws when the selection cannot make the request", () => {
    expect(() => fileQuery({ revision: { kind: "head" } })).toThrow("no file path");
    expect(() => fileQuery({ revision: { kind: "head" }, path: "src/a.ts" })).toThrow(
      "no file path",
    );
    expect(() => diffQuery({ revision: { kind: "head" }, view: "diff" })).toThrow("no comparison");
  });
});

describe("history semantics", () => {
  it("starts at the resolved commit unless the URL froze a base", () => {
    expect(historyBase({ revision: { kind: "implicit" } }, target)).toEqual({
      kind: "commit",
      oid: HEAD,
    });
    expect(historyBase({ revision: { kind: "implicit" } }, unborn)).toEqual({ kind: "head" });
    expect(
      historyBase(
        { revision: { kind: "commit", oid: OTHER }, history: { kind: "commit", oid: HEAD } },
        fixed,
      ),
    ).toEqual({ kind: "commit", oid: HEAD });
  });

  it("resolves the history request OID from the base", () => {
    expect(historyOid({ revision: { kind: "implicit" } }, target)).toBe(HEAD);
    expect(historyOid({ revision: { kind: "implicit" } }, unborn)).toBe("");
    expect(historyOid({ revision: { kind: "implicit" }, history: { kind: "head" } }, fixed)).toBe(
      HEAD,
    );
    expect(
      historyOid(
        { revision: { kind: "implicit" }, history: { kind: "commit", oid: OTHER } },
        target,
      ),
    ).toBe(OTHER);
  });

  it("freezes the base while a history commit is selected", () => {
    const selection: Selection = {
      revision: { kind: "implicit" },
      view: "file",
      path: "src/a.ts",
      compare: "worktree",
      line: 9,
    };
    expect(selectHistoryCommit(selection, OTHER, target)).toEqual({
      revision: { kind: "commit", oid: OTHER },
      history: { kind: "commit", oid: HEAD },
      historyBranch: "main",
      view: "diff",
      compare: "committed",
    });
    expect(
      selectHistoryCommit({ ...selection, history: { kind: "commit", oid: SHA256 } }, OTHER, target)
        .history,
    ).toEqual({ kind: "commit", oid: SHA256 });
  });

  it("only uses a branch known from the selection or the active HEAD", () => {
    expect(branchForHistory({ revision: { kind: "head" } }, unborn)).toBeUndefined();
    expect(
      branchForHistory({ revision: { kind: "branch", name: "main" } }, unborn),
    ).toBeUndefined();
    expect(
      branchForHistory(
        { revision: { kind: "implicit" } },
        {
          ...target,
          head: { oid: HEAD, branch: "" },
        },
      ),
    ).toBeUndefined();
    expect(branchForHistory({ revision: { kind: "tag", name: "main" } }, fixed)).toBeUndefined();
    expect(branchForHistory({ revision: { kind: "commit", oid: OTHER } }, fixed)).toBeUndefined();
    expect(
      branchForHistory(
        {
          revision: { kind: "commit", oid: OTHER },
          historyBranch: "feature",
        },
        fixed,
      ),
    ).toBe("feature");
  });
});
