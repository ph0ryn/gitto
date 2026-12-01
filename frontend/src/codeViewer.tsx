import { useEffect, useMemo, useRef, useState } from "react";
import "highlight.js/styles/github.css";

import {
  escapePlaintext,
  highlightCode,
  MAX_HIGHLIGHT_BYTES,
  MAX_SEARCH_HIGHLIGHTS,
  SYNC_HIGHLIGHT_BYTES,
} from "./syntaxHighlight";

import type { LineChange } from "./diffLines";
import type { HighlightRequest, HighlightResponse } from "./syntaxHighlight";

let highlightWorker: Worker | null = null;
let workerUnavailable = false;
let nextRequestId = 1;
const pending = new Map<number, (html: string | null) => void>();

// One lazily created worker serves every viewer; replies are matched by the
// monotonic request id so a render that was already replaced is dropped.
function getHighlightWorker() {
  if (workerUnavailable) return null;
  if (highlightWorker) return highlightWorker;
  try {
    const worker = new Worker(new URL("./highlightWorker.ts", import.meta.url), {
      type: "module",
    });
    worker.addEventListener("message", ({ data }: MessageEvent<HighlightResponse>) => {
      const resolve = pending.get(data.id);
      pending.delete(data.id);
      resolve?.(data.html);
    });
    worker.addEventListener("error", () => {
      workerUnavailable = true;
      highlightWorker = null;
      for (const resolve of pending.values()) resolve(null);
      pending.clear();
    });
    highlightWorker = worker;
  } catch {
    workerUnavailable = true;
  }
  return highlightWorker;
}

function requestHighlight(content: string, path: string) {
  const worker = getHighlightWorker();
  if (!worker) return null;
  const id = nextRequestId++;
  const result = new Promise<string | null>((resolve) => pending.set(id, resolve));
  worker.postMessage({ id, content, path } satisfies HighlightRequest);
  return { id, result };
}

// Search matches are inserted into text nodes so they survive syntax tokens.
function highlightMatches(html: string, content: string, query: string, enabled: boolean) {
  if (!query || !enabled) return html;
  const ranges: Array<[number, number]> = [];
  for (
    let start = content.indexOf(query);
    start !== -1 && ranges.length < MAX_SEARCH_HIGHLIGHTS;
    start = content.indexOf(query, start + query.length)
  ) {
    ranges.push([start, start + query.length]);
  }
  const template = document.createElement("template");
  template.innerHTML = html;
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  let offset = 0;
  let nextRange = 0;
  for (const node of nodes) {
    const text = node.data;
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    // Ranges are ascending, and so are node offsets, so both the ranges behind
    // this node and the ones after its end can be skipped without scanning them.
    while (nextRange < ranges.length && ranges[nextRange][1] <= offset) nextRange++;
    for (let index = nextRange; index < ranges.length; index++) {
      const [start, end] = ranges[index];
      if (start >= offset + text.length) {
        nextRange = index;
        break;
      }
      const from = Math.max(0, start - offset);
      const to = Math.min(text.length, end - offset);
      fragment.append(text.slice(cursor, from));
      const mark = document.createElement("mark");
      mark.textContent = text.slice(from, to);
      fragment.append(mark);
      cursor = to;
    }
    if (cursor > 0) {
      fragment.append(text.slice(cursor));
      node.replaceWith(fragment);
    }
    offset += text.length;
  }
  return template.innerHTML.replaceAll("\r", "&#13;");
}

export default function CodeViewer({
  content,
  path,
  changes = [],
  startLine = 1,
  searchQuery = "",
  focusLine,
  onLineSelect,
  disabled = false,
}: {
  content: string;
  path: string;
  changes?: LineChange[];
  startLine?: number;
  searchQuery?: string;
  focusLine?: number;
  onLineSelect?: (line: number) => void;
  disabled?: boolean;
}) {
  const target = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    target.current?.scrollIntoView({ block: "center" });
  }, [content, path, focusLine]);
  const numbers = useMemo(() => {
    const lines = content.split("\n");
    if (lines.length > 1 && lines.at(-1) === "") lines.pop();
    return lines.map((_, index) => index + startLine).join("\n");
  }, [content, startLine]);
  const bytes = useMemo(() => new TextEncoder().encode(content).length, [content]);
  // Small content is highlighted while rendering; larger content is sent to the
  // worker, or highlighted here when no worker is available (unit tests, older runtimes).
  const deferredHighlighting =
    bytes > SYNC_HIGHLIGHT_BYTES && bytes <= MAX_HIGHLIGHT_BYTES && typeof Worker !== "undefined";
  // A worker reply is only used by the render that asked for it.
  const [workerResult, setWorkerResult] = useState<{ key: string; html: string } | null>(null);
  const key = `${path}\u0000${content}`;
  useEffect(() => {
    if (!deferredHighlighting) return;
    const request = requestHighlight(content, path);
    if (!request) return;
    let active = true;
    void request.result.then((html) => {
      if (active && html !== null) setWorkerResult({ key, html });
    });
    return () => {
      active = false;
      pending.delete(request.id);
    };
  }, [content, deferredHighlighting, key, path]);
  const highlighted = useMemo(
    () =>
      highlightMatches(
        deferredHighlighting
          ? workerResult?.key === key
            ? workerResult.html
            : escapePlaintext(content)
          : bytes > MAX_HIGHLIGHT_BYTES
            ? escapePlaintext(content)
            : highlightCode(content, path),
        content,
        searchQuery,
        bytes <= MAX_HIGHLIGHT_BYTES,
      ),
    [bytes, content, deferredHighlighting, key, path, searchQuery, workerResult],
  );

  return (
    <pre className="code-view">
      {focusLine !== undefined && (
        <span
          ref={target}
          className="search-result-line"
          style={{ top: `${focusLine - startLine}lh` }}
          role="img"
          aria-label={`Search result line ${focusLine}`}
        />
      )}
      <span className="line-gutter">
        <span className="line-numbers" aria-hidden={!onLineSelect}>
          <span title="Line">
            {onLineSelect
              ? numbers.split("\n").map((line) => (
                  <button
                    key={line}
                    disabled={disabled}
                    aria-label={`Go to ${path} line ${line}`}
                    onClick={() => onLineSelect(Number(line))}
                  >
                    {line}
                  </button>
                ))
              : numbers}
          </span>
        </span>
        {changes.map((change) => {
          const range = change.endLine && change.endLine > change.line;
          const label = `${change.kind[0].toUpperCase()}${change.kind.slice(1)} ${change.boundary ? "before line" : range ? "lines" : "line"} ${change.line}${range ? `–${change.endLine}` : ""}`;
          return (
            <span
              key={`${change.line}:${change.kind}`}
              className={`line-change ${change.kind}${change.boundary ? " boundary" : ""}`}
              style={{
                top: `${change.line - 1}lh`,
                height: change.boundary
                  ? undefined
                  : `${(change.endLine ?? change.line) - change.line + 1}lh`,
              }}
              role="img"
              aria-label={label}
              title={label}
            />
          );
        })}
      </span>
      {/* Only highlight.js output is inserted; it escapes the source text. */}
      <code dangerouslySetInnerHTML={{ __html: highlighted }} />
    </pre>
  );
}
