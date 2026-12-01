export type DiffLine = {
  text: string;
  oldLine: number | null;
  newLine: number | null;
  anchor: number;
  file: boolean;
};

export type LineChange = {
  line: number;
  endLine?: number;
  kind: "added" | "modified" | "deleted";
  boundary?: boolean;
};

// Git writes a header path raw unless it contains a quote, a backslash, a
// control character, or a non-ASCII byte; such a path is C-quoted with octal
// escapes for bytes outside the printable ASCII range.
const C_ESCAPES: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  '"': 0x22,
  "\\": 0x5c,
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Returns the path as written when it is not a well-formed C-quoted string. */
function unquotePath(value: string) {
  if (!value.startsWith('"')) return value;
  const bytes: number[] = [];
  for (let index = 1; index < value.length; index++) {
    const char = value[index];
    if (char === '"') return textDecoder.decode(new Uint8Array(bytes));
    if (char !== "\\") {
      bytes.push(...textEncoder.encode(char));
      continue;
    }
    const octal = /^[0-7]{1,3}/.exec(value.slice(index + 1));
    const escape = C_ESCAPES[value[index + 1]];
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      index += octal[0].length;
    } else if (escape !== undefined) {
      bytes.push(escape);
      index += 1;
    } else return value;
  }
  return value;
}

/**
 * `---`/`+++` paths drop the `a/` or `b/` prefix and keep `/dev/null`. Git ends a
 * header path that contains a space with a TAB (to delimit a timestamp that some
 * tools append), whether the path is written raw or C-quoted, so drop it first.
 */
function headerPath(text: string, prefix: string) {
  const path = unquotePath(text.slice(4).replace(/\r$/, "").replace(/\t$/, ""));
  if (path === "/dev/null" || !path.startsWith(prefix)) return path;
  return path.slice(prefix.length);
}

export function parseDiff(content: string): DiffLine[] {
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let oldLine: number | null = null;
  let newLine: number | null = null;
  let oldPath = "";
  return lines.flatMap((text) => {
    if (text.startsWith("diff --git ")) {
      oldLine = null;
      newLine = null;
      return [];
    }
    const row: DiffLine = { text, oldLine: null, newLine: null, anchor: 0, file: false };
    if (oldLine === null && newLine === null) {
      if (text.startsWith("index ")) return [];
      if (text.startsWith("--- ")) {
        oldPath = headerPath(text, "a/");
        return [];
      }
      if (text.startsWith("+++ ")) {
        const path = headerPath(text, "b/");
        row.text = path === "/dev/null" ? oldPath : path;
        row.file = true;
        return [row];
      }
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]) + (hunk[3] === "0" ? 1 : 0);
    } else if (oldLine !== null && newLine !== null) {
      row.anchor = newLine;
      if (text.startsWith("-")) row.oldLine = oldLine++;
      else if (text.startsWith("+")) row.newLine = newLine++;
      else if (text.startsWith(" ")) {
        row.oldLine = oldLine++;
        row.newLine = newLine++;
      }
    }
    return [row];
  });
}

export function lineChanges(patch: string, lineCount: number): LineChange[] {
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
  for (const row of parseDiff(patch)) {
    if (row.oldLine !== null && row.newLine === null) {
      if (deleted === 0) anchor = row.anchor;
      deleted++;
    } else if (row.newLine !== null && row.oldLine === null) {
      added.push(row.newLine);
    } else if (!row.text.startsWith("\\ No newline at end of file")) {
      flush();
    }
  }
  flush();
  return changes;
}
