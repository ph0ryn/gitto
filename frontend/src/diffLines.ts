import type { DiffHunk, DiffLineKind, DiffView } from "./types";

export type DiffRowKind = DiffLineKind | "gap";

/** One displayed diff row; line numbers derive from the hunk's starts. */
export type DiffRow = {
  kind: DiffRowKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
  anchor: number;
};

export type LineChange = {
  line: number;
  endLine?: number;
  kind: "added" | "modified" | "deleted";
  boundary?: boolean;
};

/**
 * Rows of one hunk with both line numbers. Git reports the line before the gap
 * when a range is empty, so a deletion-only hunk starts one line later on the
 * new side; that position anchors its deletion mark.
 */
export function hunkRows(hunk: DiffHunk): DiffRow[] {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart + (hunk.newLines === 0 ? 1 : 0);
  return hunk.lines.map((line) => {
    const row: DiffRow = {
      kind: line.kind,
      text: line.text,
      oldLine: null,
      newLine: null,
      anchor: newLine,
    };
    if (line.kind === "context") {
      row.oldLine = oldLine++;
      row.newLine = newLine++;
    } else if (line.kind === "deleted") {
      row.oldLine = oldLine++;
    } else if (line.kind === "added") {
      row.newLine = newLine++;
    }
    return row;
  });
}

export function lineChanges(view: DiffView, lineCount: number): LineChange[] {
  const changes: LineChange[] = [];
  let deleted = 0;
  let anchor = 0;
  let added: number[] = [];
  function flush() {
    added.forEach((line, index) => {
      const kind = index < deleted ? "modified" : "added";
      const previous = changes.at(-1);
      if (
        previous &&
        !previous.boundary &&
        previous.kind === kind &&
        (previous.endLine ?? previous.line) === line - 1
      ) {
        previous.endLine = line;
      } else {
        changes.push({ line, kind });
      }
    });
    if (deleted > added.length) {
      const boundary = added.length > 0 ? added[added.length - 1] + 1 : anchor;
      changes.push({
        line: Math.min(Math.max(boundary, 1), lineCount + 1),
        kind: "deleted",
        boundary: true,
      });
    }
    deleted = 0;
    added = [];
  }
  for (const file of view.files) {
    for (const hunk of file.hunks) {
      // A hunk boundary ends a run of marks, so a later hunk cannot extend a
      // marker with a line number from another part of the file.
      flush();
      for (const row of hunkRows(hunk)) {
        if (row.kind === "deleted") {
          if (deleted === 0) anchor = row.anchor;
          deleted++;
        } else if (row.kind === "added") {
          added.push(row.newLine!);
        } else if (row.kind === "context") {
          flush();
        }
        // The newline marker belongs to the preceding line and ends no run.
      }
    }
  }
  flush();
  return changes;
}
