import { describe, expect, it } from "vite-plus/test";

import { hunkRows, lineChanges } from "./diffLines";

import type { DiffHunk, DiffLineKind, DiffView } from "./types";

function hunk(oldStart: number, newStart: number, lines: Array<[DiffLineKind, string]>): DiffHunk {
  return {
    oldStart,
    newStart,
    oldLines: lines.filter(([kind]) => kind === "context" || kind === "deleted").length,
    newLines: lines.filter(([kind]) => kind === "context" || kind === "added").length,
    lines: lines.map(([kind, text]) => ({ kind, text })),
  };
}

function view(...hunks: DiffHunk[]): DiffView {
  return {
    files: [
      {
        path: "file.ts",
        oldPath: null,
        status: "modified",
        additions: 0,
        deletions: 0,
        binary: false,
        tooLarge: false,
        hunks,
      },
    ],
    truncated: false,
  };
}

describe("hunkRows", () => {
  it("derives old and new line numbers from the hunk starts", () => {
    const rows = hunkRows(
      hunk(10, 20, [
        ["context", "kept"],
        ["deleted", "old"],
        ["added", "new"],
        ["added", "extra"],
        ["nonewline", ""],
      ]),
    );
    expect(rows.map(({ kind, oldLine, newLine }) => ({ kind, oldLine, newLine }))).toEqual([
      { kind: "context", oldLine: 10, newLine: 20 },
      { kind: "deleted", oldLine: 11, newLine: null },
      { kind: "added", oldLine: null, newLine: 21 },
      { kind: "added", oldLine: null, newLine: 22 },
      { kind: "nonewline", oldLine: null, newLine: null },
    ]);
    expect(rows[1].anchor).toBe(21);
    expect(rows[3].anchor).toBe(22);
  });

  it("starts a deletion-only hunk after the line Git reports", () => {
    const rows = hunkRows(hunk(5, 4, [["deleted", "gone"]]));
    expect(rows[0]).toMatchObject({ oldLine: 5, newLine: null, anchor: 5 });
  });
});

describe("lineChanges", () => {
  it("marks replacements, extra additions, and deletions at their surviving boundary", () => {
    const diff = view(
      hunk(1, 1, [
        ["context", "unchanged"],
        ["deleted", "old"],
        ["added", "new"],
        ["added", "extra"],
        ["context", "context"],
        ["deleted", "removed"],
      ]),
      hunk(10, 10, [["deleted", "last"]]),
    );
    expect(lineChanges(diff, 9)).toEqual([
      { line: 2, kind: "modified" },
      { line: 3, kind: "added" },
      { line: 5, kind: "deleted", boundary: true },
      { line: 10, kind: "deleted", boundary: true },
    ]);
  });

  it("anchors deletion of all content at the first line", () => {
    expect(
      lineChanges(
        view(
          hunk(1, 0, [
            ["deleted", "one"],
            ["deleted", "two"],
          ]),
        ),
        1,
      ),
    ).toEqual([{ line: 1, kind: "deleted", boundary: true }]);
  });

  it("anchors a zero-length new hunk after its preceding line", () => {
    expect(lineChanges(view(hunk(5, 4, [["deleted", "deleted"]])), 8)).toEqual([
      { line: 5, kind: "deleted", boundary: true },
    ]);
  });

  it("groups consecutive added lines into one marker", () => {
    const diff = view(
      hunk(0, 1, [
        ["added", "one"],
        ["added", "two"],
        ["added", "three"],
      ]),
    );
    expect(lineChanges(diff, 3)).toEqual([{ line: 1, endLine: 3, kind: "added" }]);
  });

  it("keeps a newline marker from ending the run it annotates", () => {
    const diff = view(
      hunk(1, 1, [
        ["deleted", "old"],
        ["nonewline", ""],
        ["added", "new"],
      ]),
    );
    expect(lineChanges(diff, 1)).toEqual([{ line: 1, kind: "modified" }]);
  });
});
