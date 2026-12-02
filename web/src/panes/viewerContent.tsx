import { useMemo, useState } from "react";

import {
  CodeView,
  literalRanges,
  MAX_HIGHLIGHT_BYTES,
  highlightLines,
  SearchSnippet,
} from "./codeView";
import { EntryIcon } from "./entryIcon";

import type {
  DiffFile,
  DiffLine,
  DiffResult,
  FileContent,
  FileVersion,
  SearchFile,
  SearchLine,
  SearchResult,
} from "../api/client";
import type { CSSProperties, ReactNode } from "react";

export type {
  DiffFile,
  DiffLine,
  DiffResult,
  FileContent,
  FileMark,
  FileVersion,
  Hunk,
  SearchFile,
  SearchLine,
  SearchResult,
} from "../api/client";

export type LineTarget = (path: string, line?: number, side?: "old" | "new") => void;

export function EmptyState({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="empty-state">
      <strong>{title}</strong>
      <p>{detail}</p>
    </div>
  );
}

/** The original viewer showed the 16px entry icon for the path's file type. */
export function iconKind(kind: string | undefined): "blob" | "symlink" | "submodule" {
  return kind === "symlink" || kind === "submodule" ? kind : "blob";
}

const KIND_LABELS: Readonly<Record<string, string>> = {
  symlink: "Symbolic link",
  submodule: "Submodule",
};

function FileStatus({ content, onShowDiff }: { content: FileContent; onShowDiff?: () => void }) {
  const labels: ReactNode[] = [];
  if (content.deleted) {
    labels.push(<span key="deleted">Deleted · showing previous content</span>);
  }
  if (content.kind && KIND_LABELS[content.kind]) {
    labels.push(<span key="kind">{KIND_LABELS[content.kind]}</span>);
  }
  if (content.truncated) {
    labels.push(
      <span key="truncated" className="diff-truncated">
        Truncated
      </span>,
    );
  }
  const canShowDiff =
    onShowDiff !== undefined && (content.deleted === true || (content.marks?.length ?? 0) > 0);
  if (labels.length === 0 && !canShowDiff) return null;
  return (
    <div className="diff-summary">
      {labels}
      {canShowDiff ? (
        <button
          type="button"
          className="search-open"
          style={{ marginInlineStart: "auto" }}
          onClick={onShowDiff}
        >
          Show diff
        </button>
      ) : null}
    </div>
  );
}

function VersionSection({ version, path }: { version: FileVersion; path: string }) {
  return (
    <section className="diff-view" aria-label={version.label}>
      <h3 className="diff-file-heading">{version.label}</h3>
      {version.binary ? (
        <p className="diff-message">This binary version cannot be previewed.</p>
      ) : (
        <>
          {version.truncated ? (
            <div className="diff-summary">
              <span className="diff-truncated">Truncated</span>
            </div>
          ) : null}
          <CodeView text={version.text} path={path} />
        </>
      )}
    </section>
  );
}

export function FileView({
  content,
  focusLine,
  onShowDiff,
}: {
  content: FileContent;
  focusLine?: number;
  onShowDiff?: () => void;
}) {
  const status = <FileStatus content={content} onShowDiff={onShowDiff} />;
  if (content.binary) {
    return (
      <>
        {status}
        <EmptyState title="Binary file" detail="This binary file cannot be previewed." />
      </>
    );
  }
  return (
    <>
      {status}
      <CodeView
        text={content.text}
        path={content.path}
        marks={content.marks}
        focusLine={focusLine}
      />
      {content.versions?.map((version) => (
        <VersionSection key={version.label} version={version} path={content.path} />
      ))}
    </>
  );
}

type PreparedRow = { type: "gap" } | { type: "line"; line: DiffLine; html: string };

const MAX_INLINE_DIFF_ROWS = 1000;
const DIFF_ROW_BATCH = 500;

function displayPath(file: DiffFile): string {
  return file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path;
}

function prepareFile(file: DiffFile): { rows: PreparedRow[]; digits: number } {
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) bytes += encoder.encode(line.text).length + 1;
  }
  const highlighting = bytes <= MAX_HIGHLIGHT_BYTES;
  const oldLines = file.hunks
    .flatMap((hunk) => hunk.lines)
    .filter((line) => line.kind !== "added" && line.oldLine > 0)
    .map((line) => line.text);
  const newLines = file.hunks
    .flatMap((hunk) => hunk.lines)
    .filter((line) => line.kind !== "deleted" && line.newLine > 0)
    .map((line) => line.text);
  const oldHtml = highlightLines(oldLines, file.path, highlighting);
  const newHtml = highlightLines(newLines, file.path, highlighting);
  let oldIndex = 0;
  let newIndex = 0;
  let digits = 3;
  const rows: PreparedRow[] = [];
  for (const [hunkIndex, hunk] of file.hunks.entries()) {
    if (hunkIndex > 0) rows.push({ type: "gap" });
    for (const line of hunk.lines) {
      if (line.kind === "note") {
        rows.push({ type: "line", line, html: "" });
        continue;
      }
      digits = Math.max(digits, String(line.oldLine).length, String(line.newLine).length);
      const oldPart = line.oldLine > 0 ? (oldHtml[oldIndex++] ?? "") : "";
      const newPart = line.newLine > 0 ? (newHtml[newIndex++] ?? "") : "";
      rows.push({ type: "line", line, html: newPart || oldPart });
    }
  }
  return { rows, digits };
}

function lineJump(line: DiffLine): { line: number; side: "old" | "new" } | null {
  if (line.kind === "note") return null;
  if (line.newLine > 0) return { line: line.newLine, side: "new" };
  if (line.oldLine > 0) return { line: line.oldLine, side: "old" };
  return null;
}

function diffKind(line: DiffLine): "added" | "deleted" | "context" {
  if (line.kind === "added") return "added";
  if (line.kind === "deleted") return "deleted";
  return "context";
}

function rowLabel(line: DiffLine): string {
  if (line.kind === "note") return "No newline at end of file";
  if (line.kind === "added") return `Added line ${line.newLine}`;
  if (line.kind === "deleted") return `Deleted line ${line.oldLine}`;
  return `Line ${line.oldLine} → ${line.newLine}`;
}

function DiffFileView({
  file,
  showHeading,
  onOpenLine,
}: {
  file: DiffFile;
  showHeading: boolean;
  onOpenLine: LineTarget;
}) {
  const prepared = useMemo(() => prepareFile(file), [file]);
  const [visibleRows, setVisibleRows] = useState(DIFF_ROW_BATCH);
  return (
    <section aria-label={file.path}>
      {showHeading ? <h3 className="diff-file-heading">{displayPath(file)}</h3> : null}
      <table
        className="diff-table"
        aria-label={`${file.path} diff`}
        style={{ "--line-width": `calc(${prepared.digits}ch + 16px)` } as CSSProperties}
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
          {prepared.rows.slice(0, visibleRows).map((row, index) => {
            if (row.type === "gap") {
              return (
                <tr key={`gap:${index}`} className="diff-gap" aria-label="Unchanged lines omitted">
                  <td colSpan={3} title="Unchanged lines omitted">
                    …
                  </td>
                  <td />
                </tr>
              );
            }
            const { line } = row;
            if (line.kind === "note") {
              return (
                <tr key={`note:${index}`} className="diff-note">
                  <td colSpan={3} />
                  <td>No newline at end of file</td>
                </tr>
              );
            }
            const kind = diffKind(line);
            const jump = lineJump(line);
            return (
              <tr
                key={`${line.oldLine}:${line.newLine}:${index}`}
                aria-label={rowLabel(line)}
                title={jump ? `Open ${file.path} at line ${jump.line} (${jump.side})` : undefined}
                onClick={jump ? () => onOpenLine(file.path, jump.line, jump.side) : undefined}
              >
                <td className={`diff-old diff-gutter ${kind}`} title="Old line">
                  {line.oldLine > 0 ? line.oldLine : null}
                </td>
                <td className={`diff-new diff-gutter ${kind}`} title="New line">
                  {line.newLine > 0 ? line.newLine : null}
                </td>
                <td className={`diff-sign diff-gutter ${kind}`} aria-hidden="true">
                  {kind === "added" ? "+" : kind === "deleted" ? "−" : ""}
                </td>
                <td className={`diff-code ${kind}`}>
                  <code dangerouslySetInnerHTML={{ __html: row.html }} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {visibleRows < prepared.rows.length ? (
        <button
          type="button"
          className="load-more"
          onClick={() => setVisibleRows((count) => count + DIFF_ROW_BATCH)}
        >
          Show more lines
        </button>
      ) : null}
    </section>
  );
}

function CollapsibleDiffFile({ file, onOpenLine }: { file: DiffFile; onOpenLine: LineTarget }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="diff-file-heading">{displayPath(file)}</summary>
      {open ? <DiffFileView file={file} showHeading={false} onOpenLine={onOpenLine} /> : null}
    </details>
  );
}

export function DiffView({ diff, onOpenLine }: { diff: DiffResult; onOpenLine: LineTarget }) {
  const counts = useMemo(() => {
    let added = 0;
    let deleted = 0;
    let rows = 0;
    for (const file of diff.files) {
      rows += Math.max(0, file.hunks.length - 1);
      for (const hunk of file.hunks) {
        rows += hunk.lines.length;
        for (const line of hunk.lines) {
          if (line.kind === "added") added++;
          else if (line.kind === "deleted") deleted++;
        }
      }
    }
    return { added, deleted, rows };
  }, [diff]);
  const binary = diff.files.filter((file) => file.binary);
  const text = diff.files.filter((file) => !file.binary);
  const withHunks = text.filter((file) => file.hunks.length > 0);
  const withoutText = text.filter((file) => file.hunks.length === 0);
  const showHeadings =
    diff.files.length > 1 || diff.files.some((file) => displayPath(file) !== file.path);

  if (diff.files.length === 0) return <p className="diff-message">No diff.</p>;
  return (
    <div className="diff-view">
      <div className="diff-summary">
        <span>
          {diff.files.length} {diff.files.length === 1 ? "file" : "files"}
        </span>
        <span className="diff-add">+{counts.added}</span>
        <span className="diff-del">−{counts.deleted}</span>
      </div>
      {binary.length > 0 ? (
        <ul className="diff-file-list">
          {binary.map((file) => (
            <li key={file.path}>
              <span>{displayPath(file)}</span>
              <small>Binary file · no text diff</small>
            </li>
          ))}
        </ul>
      ) : null}
      {withHunks.map((file) =>
        diff.files.length > 1 && counts.rows > MAX_INLINE_DIFF_ROWS ? (
          <CollapsibleDiffFile key={file.path} file={file} onOpenLine={onOpenLine} />
        ) : (
          <DiffFileView
            key={file.path}
            file={file}
            showHeading={showHeadings}
            onOpenLine={onOpenLine}
          />
        ),
      )}
      {withoutText.map((file) => (
        <p key={file.path} className="diff-message">
          {displayPath(file)}: No text changes.
        </p>
      ))}
    </div>
  );
}

function matchRanges(line: SearchLine, query: string): readonly { start: number; end: number }[] {
  return line.ranges?.length ? line.ranges : literalRanges(line.text, query);
}

function lineGroups(lines: readonly SearchLine[]): SearchLine[][] {
  const groups: SearchLine[][] = [];
  for (const line of lines) {
    const last = groups.at(-1);
    if (last && line.number === last[last.length - 1].number + 1) last.push(line);
    else groups.push([line]);
  }
  return groups;
}

function SearchFileView({
  file,
  query,
  onShowFile,
}: {
  file: SearchFile;
  query: string;
  onShowFile: (path: string, line?: number) => void;
}) {
  const matches = file.lines.filter((line) => matchRanges(line, query).length > 0).length;
  const first = file.lines.find((line) => matchRanges(line, query).length > 0) ?? file.lines[0];
  return (
    <details className="search-file" open>
      <summary>
        <EntryIcon name={file.path.slice(file.path.lastIndexOf("/") + 1)} kind="blob" />
        <span className="search-path" title={file.path}>
          {file.path}
        </span>
        <span className="search-count">{matches}</span>
        <button
          type="button"
          className="search-open"
          aria-label={`Open ${file.path} at line ${first?.number ?? 1}`}
          onClick={(event) => {
            event.preventDefault();
            onShowFile(file.path, first?.number);
          }}
        >
          Open file
        </button>
      </summary>
      {lineGroups(file.lines).map((group) => (
        <SearchSnippet
          key={group[0].number}
          lines={group}
          path={file.path}
          query={query}
          onOpenLine={(line) => onShowFile(file.path, line)}
        />
      ))}
    </details>
  );
}

export function SearchView({
  result,
  query,
  onShowFile,
}: {
  result: SearchResult;
  query: string;
  onShowFile: (path: string, line?: number) => void;
}) {
  const matches = useMemo(
    () =>
      result.files.reduce(
        (total, file) =>
          total + file.lines.filter((line) => matchRanges(line, query).length > 0).length,
        0,
      ),
    [query, result],
  );
  return (
    <div className="search-results">
      <div className="search-summary" role="status">
        <p>
          {matches} matching {matches === 1 ? "line" : "lines"} in {result.files.length}{" "}
          {result.files.length === 1 ? "file" : "files"}
        </p>
        <p>Case-sensitive text · 2 context lines</p>
        {result.truncated ? (
          <p>Results truncated at the search limit. Refine your search.</p>
        ) : null}
      </div>
      {matches === 0 ? (
        <EmptyState
          title="No matches"
          detail="Try another search term. Ignored files are excluded from working-tree searches."
        />
      ) : null}
      {result.files.map((file) => (
        <SearchFileView key={file.path} file={file} query={query} onShowFile={onShowFile} />
      ))}
    </div>
  );
}
