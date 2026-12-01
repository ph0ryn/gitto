import { describe, expect, it } from "vite-plus/test";

import { lineChanges, parseDiff } from "./diffLines";

describe("parseDiff", () => {
  it("drops the TAB git appends to a header path that contains a space", () => {
    // Captured from `git diff`: the header path is followed by a TAB, which the
    // reader must not treat as part of the name.
    const rows = parseDiff(
      [
        "diff --git a/src/we ird.txt b/src/we ird.txt",
        "index 1111111..2222222 100644",
        "--- a/src/we ird.txt\t",
        "+++ b/src/we ird.txt\t",
        "@@ -1 +1 @@",
        "-old",
        "+new",
      ].join("\n"),
    );
    expect(rows.filter((row) => row.file)).toEqual([
      { text: "src/we ird.txt", oldLine: null, newLine: null, anchor: 0, file: true },
    ]);
    expect(rows.at(-2)).toMatchObject({ text: "-old", oldLine: 1, newLine: null });
    expect(rows.at(-1)).toMatchObject({ text: "+new", oldLine: null, newLine: 1 });
  });

  it("keeps a header path without a space as written, with no TAB to drop", () => {
    const rows = parseDiff(
      ["diff --git a/plain.txt b/plain.txt", "--- a/plain.txt", "+++ b/plain.txt"].join("\n"),
    );
    expect(rows).toEqual([
      { text: "plain.txt", oldLine: null, newLine: null, anchor: 0, file: true },
    ]);
  });

  it("unquotes C-quoted header paths, including escapes and UTF-8 octal bytes", () => {
    const rows = parseDiff(
      [
        'diff --git "a/we\\"ird\\t.txt" "b/we\\"ird\\t.txt"',
        '--- "a/we\\"ird\\t.txt"',
        '+++ "b/we\\"ird\\t.txt"',
        "@@ -1 +1 @@",
        "-old",
        "+new",
      ].join("\n"),
    );
    expect(rows[0]).toEqual({
      text: 'we"ird\t.txt',
      oldLine: null,
      newLine: null,
      anchor: 0,
      file: true,
    });

    // A quoted path that contains a space is also followed by a TAB.
    expect(
      parseDiff(
        [
          'diff --git "a/we\\"ird name.txt" "b/we\\"ird name.txt"',
          '--- "a/we\\"ird name.txt"\t',
          '+++ "b/we\\"ird name.txt"\t',
        ].join("\n"),
      )[0].text,
    ).toBe('we"ird name.txt');

    expect(
      parseDiff(
        [
          "diff --git a/x.ts b/x.ts",
          "--- a/x.ts",
          '+++ "b/\\346\\227\\245\\346\\234\\254\\350\\252\\236.txt"',
        ].join("\n"),
      )[0].text,
    ).toBe("日本語.txt");
  });

  it("keeps a path with no special bytes as written, quoted-looking or not", () => {
    const quoted = parseDiff(
      ["diff --git a/plain.txt b/plain.txt", "--- a/plain.txt", '+++ "b/plain.txt"'].join("\n"),
    );
    expect(quoted).toEqual([
      { text: "plain.txt", oldLine: null, newLine: null, anchor: 0, file: true },
    ]);

    const rawQuote = parseDiff(
      ["diff --git a/x.txt b/x.txt", "--- a/x.txt", '+++ b/not"quoted.txt'].join("\n"),
    );
    expect(rawQuote[0].text).toBe('not"quoted.txt');

    const unterminated = parseDiff(
      ["diff --git a/x.txt b/x.txt", "--- a/x.txt", '+++ "b/unterminated.txt'].join("\n"),
    );
    expect(unterminated[0].text).toBe('"b/unterminated.txt');
  });

  it("falls back to the old path when the new side is /dev/null", () => {
    const rows = parseDiff(
      ["diff --git a/gone.ts b/gone.ts", "--- a/gone.ts", "+++ /dev/null"].join("\n"),
    );
    expect(rows).toEqual([
      { text: "gone.ts", oldLine: null, newLine: null, anchor: 0, file: true },
    ]);
  });
});

describe("lineChanges", () => {
  it("marks replacements, extra additions, and deletions at their surviving boundary", () => {
    const patch = [
      "@@ -1,4 +1,4 @@",
      " unchanged",
      "-old",
      "+new",
      "+extra",
      " context",
      "-removed",
      "@@ -10 +10,0 @@",
      "-last",
    ].join("\n");
    expect(lineChanges(patch, 9)).toEqual([
      { line: 2, kind: "modified" },
      { line: 3, kind: "added" },
      { line: 5, kind: "deleted", boundary: true },
      { line: 10, kind: "deleted", boundary: true },
    ]);
  });

  it("anchors deletion of all content at the first line", () => {
    expect(lineChanges("@@ -1,2 +0,0 @@\n-one\n-two\n", 1)).toEqual([
      { line: 1, kind: "deleted", boundary: true },
    ]);
  });

  it("anchors a zero-length new hunk after its preceding line", () => {
    expect(lineChanges("@@ -5 +4,0 @@\n-deleted\n", 8)).toEqual([
      { line: 5, kind: "deleted", boundary: true },
    ]);
  });

  it("groups consecutive added lines into one marker", () => {
    expect(lineChanges("@@ -0,0 +1,3 @@\n+one\n+two\n+three\n", 3)).toEqual([
      { line: 1, endLine: 3, kind: "added" },
    ]);
  });
});
