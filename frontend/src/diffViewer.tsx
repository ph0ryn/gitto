import { useMemo, useRef, useState, type CSSProperties } from "react";

import { hunkRows, type DiffRow } from "./diffLines";
import { formatBytes, MAX_PREVIEW_BYTES } from "./formatters";
import { highlightCode, MAX_HIGHLIGHT_BYTES } from "./syntaxHighlight";

import type { DiffView } from "./types";

// Render 1,000 source lines at a time so a huge diff stays responsive while the
// reader can still page through the whole diff already fetched from the server.
const MAX_DIFF_LINES = 1000;

function formatCount(value: number) {
  return value.toLocaleString("en-US");
}

function highlightLines(lines: string[], path: string, enabled: boolean) {
  const spans: string[] = [];
  return highlightCode(lines.join("\n"), path, enabled)
    .split("\n")
    .map((line) => {
      const prefix = spans.join("");
      for (const tag of line.matchAll(/<span\b[^>]*>|<\/span>/g)) {
        if (tag[0] === "</span>") spans.pop();
        else spans.push(tag[0]);
      }
      // Each table row must close and reopen syntax spans crossing a newline.
      return prefix + line + "</span>".repeat(spans.length);
    });
}

type ViewRow = DiffRow & { html: string | null };
type ViewGroup = { path: string; oldPath: string | null; digits: number; rows: ViewRow[] };
type PreparedDiff = {
  groups: ViewGroup[];
  highlighting: boolean;
  linesTruncated: boolean;
  totalLines: number;
};

function sourceLineCount(view: DiffView) {
  let total = 0;
  for (const file of view.files)
    for (const hunk of file.hunks)
      for (const line of hunk.lines) if (line.kind !== "nonewline") total++;
  return total;
}

function highlightingEnabled(view: DiffView) {
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const file of view.files) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        bytes += encoder.encode(line.text).length + 1;
        if (bytes > MAX_HIGHLIGHT_BYTES) return false;
      }
    }
  }
  return true;
}

// Each side of a hunk is highlighted on its own so removed lines cannot open a
// syntax span in the added side. Line numbers were already derived by hunkRows.
function highlightRows(rows: ViewRow[], path: string, highlighting: boolean) {
  const old = highlightLines(
    rows.filter((row) => row.oldLine !== null).map((row) => row.text),
    path,
    highlighting,
  );
  const next = highlightLines(
    rows.filter((row) => row.newLine !== null).map((row) => row.text),
    path,
    highlighting,
  );
  let oldIndex = 0;
  let newIndex = 0;
  return rows.map((row) => {
    const oldHtml = row.oldLine === null ? null : old[oldIndex++];
    const newHtml = row.newLine === null ? null : next[newIndex++];
    return { ...row, html: newHtml ?? oldHtml };
  });
}

function prepareDiff(view: DiffView, limit: number): PreparedDiff {
  const totalLines = sourceLineCount(view);
  const linesTruncated = totalLines > limit;
  const highlighting = highlightingEnabled(view);
  const groups: ViewGroup[] = [];
  let lines = 0;
  let stopped = false;
  for (const file of view.files) {
    if (stopped) break;
    if (file.hunks.length === 0) continue;
    const hunks: ViewRow[][] = [];
    for (const hunk of file.hunks) {
      const rows: ViewRow[] = hunkRows(hunk).map((row) => ({ ...row, html: null }));
      const kept: ViewRow[] = [];
      for (const row of rows) {
        if (row.kind !== "nonewline") {
          if (lines === limit) {
            stopped = true;
            break;
          }
          lines++;
        }
        kept.push(row);
      }
      if (kept.length > 0) hunks.push(kept);
      if (stopped) break;
    }
    const hasSource = hunks.some((rows) => rows.some((row) => row.kind !== "nonewline"));
    if (!hasSource && linesTruncated) continue;
    const digits = hunks.reduce(
      (digits, rows) =>
        rows.reduce(
          (digits, row) =>
            Math.max(digits, String(row.oldLine ?? "").length, String(row.newLine ?? "").length),
          digits,
        ),
      3,
    );
    groups.push({
      path: file.path,
      oldPath: file.oldPath,
      digits,
      rows: hunks.flatMap((rows, index) => [
        ...(index === 0
          ? []
          : [
              {
                kind: "gap" as const,
                text: "",
                oldLine: null,
                newLine: null,
                anchor: 0,
                html: null,
              },
            ]),
        ...highlightRows(rows, file.path, highlighting),
      ]),
    });
  }
  return { groups, highlighting, linesTruncated, totalLines };
}

export default function DiffViewer({ view }: { view: DiffView }) {
  // Polling rebuilds the view object without changing its content, so identity
  // and the cache key stay content-based.
  const identity = useMemo(() => JSON.stringify(view), [view]);
  // A different diff starts at the first page again; polling rebuilds the view
  // object without changing its content, so it keeps what the reader expanded.
  const [expanded, setExpanded] = useState({ identity, limit: MAX_DIFF_LINES });
  if (expanded.identity !== identity) setExpanded({ identity, limit: MAX_DIFF_LINES });
  const limit = expanded.identity === identity ? expanded.limit : MAX_DIFF_LINES;
  // Keying the cache on the inputs of prepareDiff skips re-highlighting.
  const cache = useRef<{ key: readonly [boolean, string, number]; prepared: PreparedDiff } | null>(
    null,
  );
  const key = useMemo(
    () => [view.truncated, identity, limit] as const,
    [view.truncated, identity, limit],
  );
  if (!cache.current || cache.current.key !== key) {
    cache.current = { key, prepared: prepareDiff(view, limit) };
  }
  const { groups, highlighting, linesTruncated, totalLines } = cache.current.prepared;
  const truncated = view.truncated || linesTruncated;
  const specialFiles = view.files.filter(
    (file) =>
      file.binary ||
      file.tooLarge ||
      file.status.includes("submodule") ||
      file.status.includes("conflicted"),
  );
  const noTextFiles = truncated
    ? []
    : view.files.filter((file) => !specialFiles.includes(file) && file.hunks.length === 0);
  return (
    <div className="diff-view">
      {(truncated || (!highlighting && groups.length > 0)) && (
        <div className="diff-summary">
          {linesTruncated && (
            <span>
              Showing the first {formatCount(limit)} of {formatCount(totalLines)} lines.
            </span>
          )}
          {!highlighting && groups.length > 0 && <span>Syntax highlighting disabled</span>}
          {view.truncated && <span className="diff-truncated">Truncated</span>}
        </div>
      )}
      {specialFiles.length > 0 && (
        <ul className="diff-file-list">
          {specialFiles.map((file) => (
            <li key={file.path}>
              <span>{file.path}</span>
              <small>
                {file.status.includes("submodule")
                  ? "Submodule conflict"
                  : file.tooLarge
                    ? `Diff exceeds the ${formatBytes(MAX_PREVIEW_BYTES)} preview limit`
                    : file.status.includes("conflicted")
                      ? "Conflict (ours → working tree)"
                      : "Binary diff"}
              </small>
            </li>
          ))}
        </ul>
      )}
      {groups.map((group) => (
        <section key={group.path} aria-label={group.path}>
          {(groups.length > 1 || (group.oldPath && group.oldPath !== group.path)) && (
            <h3 className="diff-file-heading">
              {group.oldPath && group.oldPath !== group.path
                ? `${group.oldPath} → ${group.path}`
                : group.path}
            </h3>
          )}
          <table
            className="diff-table"
            aria-label={`${group.path} diff`}
            style={{ "--line-width": `calc(${group.digits}ch + 16px)` } as CSSProperties}
          >
            <thead className="visually-hidden">
              <tr>
                <th scope="col">Old line</th>
                <th scope="col">New line</th>
                <th scope="col">Change</th>
                <th scope="col">Code</th>
              </tr>
            </thead>
            <tbody>
              {group.rows.map((row, index) => {
                if (row.kind === "gap") {
                  return (
                    <tr key={index} className="diff-gap" aria-label="Unchanged lines omitted">
                      <td colSpan={3} title="Unchanged lines omitted">
                        …
                      </td>
                      <td />
                    </tr>
                  );
                }
                if (row.kind === "nonewline") {
                  return (
                    <tr key={index} className="diff-note">
                      <td colSpan={3} />
                      <td>No newline at end of file</td>
                    </tr>
                  );
                }
                const kind =
                  row.kind === "added" ? "added" : row.kind === "deleted" ? "deleted" : "context";
                const label =
                  kind === "context"
                    ? `Line ${row.oldLine} → ${row.newLine}`
                    : `${kind === "added" ? "Added" : "Deleted"} line ${row.newLine ?? row.oldLine}`;
                return (
                  <tr key={index} aria-label={label}>
                    <td className={`diff-old diff-gutter ${kind}`} title="Old line">
                      {row.oldLine}
                    </td>
                    <td className={`diff-new diff-gutter ${kind}`} title="New line">
                      {row.newLine}
                    </td>
                    <td className={`diff-sign diff-gutter ${kind}`} aria-hidden="true">
                      {kind === "added" ? "+" : kind === "deleted" ? "−" : ""}
                    </td>
                    <td className="diff-code">
                      <code dangerouslySetInnerHTML={{ __html: row.html ?? "" }} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      ))}
      {noTextFiles.map((file) => (
        <p key={file.path} className="diff-message">
          {file.oldPath && file.oldPath !== file.path
            ? `${file.oldPath} → ${file.path}`
            : file.path}
          : No text changes.
        </p>
      ))}
      {linesTruncated && (
        <button
          type="button"
          className="load-more"
          onClick={() => setExpanded({ identity, limit: limit + MAX_DIFF_LINES })}
        >
          Show {formatCount(MAX_DIFF_LINES)} more lines
        </button>
      )}
      {view.files.length === 0 && <p className="diff-message">No diff.</p>}
    </div>
  );
}
