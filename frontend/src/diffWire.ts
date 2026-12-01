import type {
  DiffHunk,
  DiffLine,
  DiffLineKind,
  DiffView,
  WireDiffHunk,
  WireDiffView,
} from "./types";

// The wire body tags each line with its kind, the way a patch hunk does, but
// never carries Git's file or hunk headers. Text keeps its own prefix
// characters, so only the first character of a line is a tag.
const TAG_BY_KIND: Record<DiffLineKind, string> = {
  context: " ",
  added: "+",
  deleted: "-",
  nonewline: "\\",
};

const KIND_BY_TAG: Record<string, DiffLineKind> = {
  " ": "context",
  "+": "added",
  "-": "deleted",
  "\\": "nonewline",
};

/** Decode one tagged hunk body; lines are separated by newlines. */
export function decodeHunkBody(body: string): DiffLine[] {
  if (body === "") return [];
  return body.split("\n").map((tagged) => {
    const kind = KIND_BY_TAG[tagged.charAt(0)];
    if (!kind) throw new Error("Invalid diff hunk body.");
    return kind === "nonewline" ? { kind, text: "" } : { kind, text: tagged.slice(1) };
  });
}

/** Encode typed lines into the wire hunk body. */
export function encodeHunkBody(lines: DiffLine[]): string {
  return lines
    .map((line) => TAG_BY_KIND[line.kind] + (line.kind === "nonewline" ? "" : line.text))
    .join("\n");
}

export function decodeHunk(hunk: WireDiffHunk): DiffHunk {
  return {
    oldStart: hunk.oldStart,
    oldLines: hunk.oldLines,
    newStart: hunk.newStart,
    newLines: hunk.newLines,
    lines: decodeHunkBody(hunk.body),
  };
}

export function encodeHunk(hunk: DiffHunk): WireDiffHunk {
  return {
    oldStart: hunk.oldStart,
    oldLines: hunk.oldLines,
    newStart: hunk.newStart,
    newLines: hunk.newLines,
    body: encodeHunkBody(hunk.lines),
  };
}

export function decodeDiffView(view: WireDiffView): DiffView {
  return {
    ...view,
    files: view.files.map((file) => ({ ...file, hunks: file.hunks.map(decodeHunk) })),
  };
}

export function encodeDiffView(view: DiffView): WireDiffView {
  return {
    ...view,
    files: view.files.map((file) => ({ ...file, hunks: file.hunks.map(encodeHunk) })),
  };
}
