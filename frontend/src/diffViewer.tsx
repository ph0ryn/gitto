import { useMemo, useRef, useState, type CSSProperties } from "react";

import { parseDiff, type DiffLine } from "./diffLines";
import { formatBytes, MAX_PREVIEW_BYTES } from "./formatters";
import { highlightCode, MAX_HIGHLIGHT_BYTES } from "./syntaxHighlight";

import type { DiffView } from "./types";

// Render 1,000 source lines at a time so a huge patch stays responsive while the
// reader can still page through the whole patch already fetched from the server.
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

function prepareDiff(view: DiffView, limit: number) {
  const parsed = parseDiff(view.patch);
  const totalLines = parsed.filter((row) => row.oldLine !== null || row.newLine !== null).length;
  const linesTruncated = totalLines > limit;
  const groups: { path: string; rows: DiffLine[] }[] = [];
  const highlighting = new TextEncoder().encode(view.patch).length <= MAX_HIGHLIGHT_BYTES;
  let lines = 0;
  for (const row of parsed) {
    if (row.oldLine !== null || row.newLine !== null) {
      if (lines === limit) break;
      lines++;
    }
    if (row.file) groups.push({ path: row.text, rows: [] });
    else if (
      row.oldLine !== null ||
      row.newLine !== null ||
      row.text.startsWith("@@ ") ||
      row.text.startsWith("\\ No newline at end of file")
    ) {
      if (groups.length === 0) groups.push({ path: view.files[0]?.path ?? "Diff", rows: [] });
      groups[groups.length - 1].rows.push(row);
    }
  }
  const prepared = groups
    .filter(
      ({ rows }) =>
        !(view.truncated || linesTruncated) ||
        rows.some((row) => row.oldLine !== null || row.newLine !== null),
    )
    .map(({ path, rows }) => {
      const hunks: DiffLine[][] = [];
      for (const row of rows) {
        if (hunks.length === 0 || row.text.startsWith("@@ ")) hunks.push([]);
        hunks[hunks.length - 1].push(row);
      }
      return {
        path,
        digits: rows.reduce(
          (digits, row) =>
            Math.max(digits, String(row.oldLine ?? "").length, String(row.newLine ?? "").length),
          3,
        ),
        rows: hunks.flatMap((hunk) => {
          const old = highlightLines(
            hunk.filter((row) => row.oldLine !== null).map((row) => row.text.slice(1)),
            path,
            highlighting,
          );
          const next = highlightLines(
            hunk.filter((row) => row.newLine !== null).map((row) => row.text.slice(1)),
            path,
            highlighting,
          );
          let oldIndex = 0;
          let newIndex = 0;
          return hunk.map((row) => {
            const oldHtml = row.oldLine === null ? null : old[oldIndex++];
            const newHtml = row.newLine === null ? null : next[newIndex++];
            return { ...row, html: newHtml ?? oldHtml };
          });
        }),
      };
    });
  return { groups: prepared, highlighting, linesTruncated, totalLines };
}

type PreparedDiff = ReturnType<typeof prepareDiff>;

export default function DiffViewer({ view }: { view: DiffView }) {
  // Polling rebuilds the view object without changing its content, so identity and the
  // cache key stay content-based. Both are memoized: concatenating the whole patch on
  // every render would copy a 2 MiB patch twice per render.
  const firstPath = view.files[0]?.path ?? "";
  const identity = useMemo(() => `${firstPath}\u0000${view.patch}`, [firstPath, view.patch]);
  // A different diff starts at the first page again; polling rebuilds the view
  // object without changing its content, so it keeps what the reader expanded.
  const [expanded, setExpanded] = useState({ identity, limit: MAX_DIFF_LINES });
  if (expanded.identity !== identity) setExpanded({ identity, limit: MAX_DIFF_LINES });
  const limit = expanded.identity === identity ? expanded.limit : MAX_DIFF_LINES;
  // Keying the cache on the inputs of prepareDiff skips re-parsing and re-highlighting.
  // Comparing one memoized tuple keeps the same hit condition as comparing a joined key.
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
    : view.files.filter(
        (file) => !specialFiles.includes(file) && !groups.some((group) => group.path === file.path),
      );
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
      {groups.map((group) => {
        const file = view.files.find(
          (file) => file.path === group.path || file.oldPath === group.path,
        );
        return (
          <section key={group.path} aria-label={group.path}>
            {(groups.length > 1 || (file?.oldPath && file.oldPath !== file.path)) && (
              <h3 className="diff-file-heading">
                {file?.oldPath && file.oldPath !== file.path
                  ? `${file.oldPath} → ${file.path}`
                  : group.path}
              </h3>
            )}
            {group.rows.length > 0 ? (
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
                    if (row.html === null) {
                      if (row.text.startsWith("@@ "))
                        return index === 0 ? null : (
                          <tr key={index} className="diff-gap" aria-label="Unchanged lines omitted">
                            <td colSpan={3} title="Unchanged lines omitted">
                              …
                            </td>
                            <td />
                          </tr>
                        );
                      return (
                        <tr key={index} className="diff-note">
                          <td colSpan={3} />
                          <td>No newline at end of file</td>
                        </tr>
                      );
                    }
                    const kind =
                      row.oldLine === null ? "added" : row.newLine === null ? "deleted" : "context";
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
                          <code dangerouslySetInnerHTML={{ __html: row.html }} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : (
              <p className="diff-message">No text changes.</p>
            )}
          </section>
        );
      })}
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
      {!view.patch && view.files.length === 0 && <p className="diff-message">No diff.</p>}
    </div>
  );
}
