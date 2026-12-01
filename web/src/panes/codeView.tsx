/// <reference types="vite-plus/client" />
import hljs from "highlight.js/lib/common";
import nix from "highlight.js/lib/languages/nix";
import { useEffect, useMemo, useRef } from "react";
import "highlight.js/styles/github.css";

import type { ReactNode } from "react";

/** Larger text is shown as plain text so highlighting stays responsive. */
export const MAX_HIGHLIGHT_BYTES = 256 * 1024;

// Same light theme and language set as the original viewer.
hljs.registerLanguage("nix", nix);
hljs.registerAliases(["jsx", "mjs", "cjs"], { languageName: "javascript" });
hljs.registerAliases(["tsx", "mts", "cts"], { languageName: "typescript" });

export type LineMark = { line: number; kind: string };
export type SourceRange = { start: number; end: number };
export type SourceLine = {
  number: number;
  text: string;
  ranges?: readonly SourceRange[];
};

function languageOf(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const extension = name.slice(name.lastIndexOf(".") + 1);
  return hljs.getLanguage(extension) ? extension : null;
}

/**
 * Highlight one file of source text. highlight.js escapes the input, so its
 * output is the only HTML the viewer inserts. CRLF is preserved when the
 * browser parses the result back into text.
 */
export function highlightCode(text: string, path: string, enabled = true): string {
  const language = enabled ? languageOf(path) : null;
  if (language === null) return escapePlaintext(text);
  if (new TextEncoder().encode(text).length > MAX_HIGHLIGHT_BYTES) return escapePlaintext(text);
  const result = hljs.highlight(text, { language });
  return result.value.replaceAll("\r", "&#13;");
}

export function escapePlaintext(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#13;");
}

/**
 * Highlight independent sides of a diff. Each table row must close and reopen
 * the syntax spans that cross its newline, and removed lines must never open a
 * span on the added side.
 */
export function highlightLines(lines: readonly string[], path: string, enabled = true): string[] {
  const spans: string[] = [];
  return highlightCode(lines.join("\n"), path, enabled)
    .split("\n")
    .map((line) => {
      const prefix = spans.join("");
      for (const tag of line.matchAll(/<span\b[^>]*>|<\/span>/g)) {
        if (tag[0] === "</span>") spans.pop();
        else spans.push(tag[0]);
      }
      return prefix + line + "</span>".repeat(spans.length);
    });
}

function sourceLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

function markLabel(mark: LineMark): string {
  if (mark.kind === "boundary") return `Deleted before line ${mark.line}`;
  const kind = mark.kind === "modified" ? "Modified" : mark.kind;
  return `${kind[0]?.toUpperCase() ?? ""}${kind.slice(1)} line ${mark.line}`;
}

function LineNumberButtons({
  numbers,
  path,
  onLineSelect,
}: {
  numbers: readonly number[];
  path: string;
  onLineSelect: (line: number) => void;
}) {
  return (
    <span className="line-numbers">
      <span title="Line">
        {numbers.map((line) => (
          <button
            key={line}
            type="button"
            aria-label={`Go to ${path} line ${line}`}
            onClick={() => onLineSelect(line)}
          >
            {line}
          </button>
        ))}
      </span>
    </span>
  );
}

function CodeGutter({
  lines,
  path,
  startLine,
  onLineSelect,
}: {
  lines: number;
  path: string;
  startLine: number;
  onLineSelect?: (line: number) => void;
}) {
  const numbers = Array.from({ length: lines }, (_, index) => startLine + index);
  if (onLineSelect) {
    return <LineNumberButtons numbers={numbers} path={path} onLineSelect={onLineSelect} />;
  }
  return (
    <span className="line-numbers" aria-hidden="true">
      <span title="Line">{numbers.join("\n")}</span>
    </span>
  );
}

export function CodeView({
  text,
  path,
  marks = [],
  focusLine,
  startLine = 1,
  onLineSelect,
}: {
  text: string;
  path: string;
  marks?: readonly LineMark[];
  focusLine?: number;
  startLine?: number;
  onLineSelect?: (line: number) => void;
}) {
  const target = useRef<HTMLSpanElement>(null);
  const lines = useMemo(() => sourceLines(text), [text]);
  const html = useMemo(() => highlightCode(text, path), [path, text]);

  useEffect(() => {
    target.current?.scrollIntoView?.({ block: "center" });
  }, [focusLine, path, text]);

  return (
    <pre className="code-view">
      {focusLine !== undefined ? (
        <span
          ref={target}
          className="search-result-line"
          style={{ top: `${focusLine - startLine}lh` }}
          role="img"
          aria-label={`Selected line ${focusLine}`}
        />
      ) : null}
      <span className="line-gutter">
        <CodeGutter
          lines={lines.length}
          path={path}
          startLine={startLine}
          onLineSelect={onLineSelect}
        />
        {marks.map((mark) => (
          <span
            key={`${mark.line}:${mark.kind}`}
            className={`line-change ${mark.kind}`}
            style={{ top: `${mark.line - 1}lh` }}
            role="img"
            aria-label={markLabel(mark)}
            title={markLabel(mark)}
          />
        ))}
      </span>
      {/* Only highlight.js output is inserted; it escapes the source text. */}
      <code dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
}

/** Literal, case-sensitive occurrences of the query counted in code points. */
export function literalRanges(text: string, query: string): SourceRange[] {
  if (query === "") return [];
  const chars = Array.from(text);
  const pattern = Array.from(query);
  const ranges: SourceRange[] = [];
  for (let index = 0; index + pattern.length <= chars.length; index++) {
    if (pattern.every((char, offset) => chars[index + offset] === char)) {
      ranges.push({ start: index, end: index + pattern.length });
      index += pattern.length - 1;
    }
  }
  return ranges;
}

function SnippetLine({ line, ranges }: { line: string; ranges: readonly SourceRange[] }) {
  const chars = Array.from(line);
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const range of ranges) {
    const start = Math.max(cursor, Math.min(range.start, chars.length));
    const end = Math.max(start, Math.min(range.end, chars.length));
    if (start > cursor) parts.push(chars.slice(cursor, start).join(""));
    if (end > start) {
      parts.push(<mark key={`${start}:${end}`}>{chars.slice(start, end).join("")}</mark>);
    }
    cursor = end;
  }
  if (cursor < chars.length) parts.push(chars.slice(cursor).join(""));
  // An empty line still needs a line box of the same height as its neighbours.
  return <div>{parts.length > 0 ? parts : " "}</div>;
}

/**
 * One run of consecutive search lines. Match ranges come from the server in
 * Unicode code points; a missing range falls back to the literal query.
 */
export function SearchSnippet({
  lines,
  path,
  query,
  onOpenLine,
}: {
  lines: readonly SourceLine[];
  path: string;
  query: string;
  onOpenLine: (line: number) => void;
}) {
  return (
    <div className="search-snippet">
      <pre className="code-view">
        <span className="line-gutter">
          <LineNumberButtons
            numbers={lines.map((line) => line.number)}
            path={path}
            onLineSelect={onOpenLine}
          />
        </span>
        <code>
          {lines.map((line) => (
            <SnippetLine
              key={line.number}
              line={line.text}
              ranges={line.ranges?.length ? line.ranges : literalRanges(line.text, query)}
            />
          ))}
        </code>
      </pre>
    </div>
  );
}
