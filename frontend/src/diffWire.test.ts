import { describe, expect, it } from "vite-plus/test";

import {
  decodeDiffView,
  decodeHunk,
  decodeHunkBody,
  encodeDiffView,
  encodeHunkBody,
} from "./diffWire";

import type { DiffHunk, DiffLine, DiffView } from "./types";

const lines: DiffLine[] = [
  { kind: "context", text: " kept" },
  { kind: "context", text: "" },
  { kind: "deleted", text: "-- literal" },
  { kind: "added", text: "++ literal" },
  { kind: "added", text: "crlf\r" },
  { kind: "nonewline", text: "" },
];

describe("hunk body codec", () => {
  it("tags each line and keeps text, CRLF, empty text and literal prefixes", () => {
    expect(encodeHunkBody(lines)).toBe("  kept\n \n--- literal\n+++ literal\n+crlf\r\n\\");
    expect(decodeHunkBody(encodeHunkBody(lines))).toEqual(lines);
  });

  it("keeps a source line that looks like Git metadata or a marker", () => {
    const literal: DiffLine[] = [
      { kind: "context", text: "\\ No newline at end of file" },
      { kind: "context", text: "diff --git a/x b/x" },
      { kind: "context", text: "@@ -1 +1 @@" },
    ];
    expect(decodeHunkBody(encodeHunkBody(literal))).toEqual(literal);
  });

  it("encodes an empty hunk body as an empty string", () => {
    expect(encodeHunkBody([])).toBe("");
    expect(decodeHunkBody("")).toEqual([]);
  });

  it("keeps a trailing CR on the last line", () => {
    expect(decodeHunkBody("+crlf\r")).toEqual([{ kind: "added", text: "crlf\r" }]);
  });

  it("decodes a hunk truncated before its declared line count", () => {
    expect(
      decodeHunk({ oldStart: 1, oldLines: 1, newStart: 1, newLines: 5, body: " kept\n+one" }),
    ).toEqual({
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 5,
      lines: [
        { kind: "context", text: "kept" },
        { kind: "added", text: "one" },
      ],
    });
  });

  it("rejects an unknown tag instead of guessing", () => {
    expect(() => decodeHunkBody("?bad")).toThrow("Invalid diff hunk body.");
    expect(() => decodeHunkBody("\n+next")).toThrow("Invalid diff hunk body.");
  });
});

describe("diff view codec", () => {
  const hunk: DiffHunk = {
    oldStart: 4,
    oldLines: 4,
    newStart: 4,
    newLines: 5,
    lines,
  };
  const view: DiffView = {
    files: [
      {
        path: "src/one.ts",
        oldPath: null,
        status: "modified",
        additions: 2,
        deletions: 1,
        binary: false,
        tooLarge: false,
        hunks: [hunk],
      },
      {
        path: "image.png",
        oldPath: null,
        status: "modified",
        additions: 0,
        deletions: 0,
        binary: true,
        tooLarge: false,
        hunks: [],
      },
    ],
    truncated: false,
  };

  it("round-trips file statistics and hunk metadata", () => {
    expect(decodeDiffView(encodeDiffView(view))).toEqual(view);
    expect(encodeDiffView(view).files[0].hunks[0]).toEqual({
      oldStart: 4,
      oldLines: 4,
      newStart: 4,
      newLines: 5,
      body: encodeHunkBody(lines),
    });
  });

  it("keeps short and medium hunk JSON close to the legacy patch string", () => {
    const wire = (text: string) =>
      JSON.stringify({
        ...encodeDiffView({
          files: [
            {
              path: "f.txt",
              oldPath: null,
              status: "added",
              additions: 20_000,
              deletions: 0,
              binary: false,
              tooLarge: false,
              hunks: [
                {
                  oldStart: 0,
                  oldLines: 0,
                  newStart: 1,
                  newLines: 20_000,
                  lines: Array.from({ length: 20_000 }, () => ({ kind: "added", text })),
                },
              ],
            },
          ],
          truncated: false,
        }),
      }).length;
    // Legacy JSON patch: `+x\n` per line inside the patch string (~80 KiB).
    expect(wire("x")).toBeLessThan(81_000);
    expect(wire("a".repeat(80))).toBeLessThan(1_670_000);
  });
});
