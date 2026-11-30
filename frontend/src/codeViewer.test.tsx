import "@testing-library/jest-dom/vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import CodeViewer from "./codeViewer";
import { highlightCode, MAX_HIGHLIGHT_BYTES, SYNC_HIGHLIGHT_BYTES } from "./syntaxHighlight";

import type { HighlightRequest, HighlightResponse } from "./syntaxHighlight";

const requests: Array<{ url: string; request: HighlightRequest }> = [];
let reply: (id: number, html: string | null) => void = () => {};

class StubWorker {
  private readonly listeners: Array<(event: MessageEvent<HighlightResponse>) => void> = [];
  constructor(
    readonly url: URL,
    readonly options: { type: string },
  ) {}
  addEventListener(type: string, listener: (event: MessageEvent<HighlightResponse>) => void) {
    if (type === "message") this.listeners.push(listener);
  }
  postMessage(request: HighlightRequest) {
    requests.push({ url: this.url.href, request });
    reply = (id, html) => {
      for (const listener of this.listeners)
        listener(new MessageEvent("message", { data: { id, html } }));
    };
  }
}

// jsdom has no Worker, so tests opt in here and every viewer shares the stub.
function useStubWorker() {
  globalThis.Worker = StubWorker as unknown as typeof Worker;
}

function largeContent(prefix: string) {
  return `${prefix}\r\n${"x".repeat(SYNC_HIGHLIGHT_BYTES)}`;
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(globalThis, "Worker");
  requests.length = 0;
});

describe("CodeViewer", () => {
  it("bounds search highlights while preserving all source text", () => {
    const content = "x".repeat(1100);
    const { container, rerender } = render(
      <CodeViewer content={content} path="plain.txt" searchQuery="x" />,
    );
    expect(container.querySelectorAll("mark")).toHaveLength(1000);
    expect(container.querySelector("code")?.textContent).toBe(content);
    rerender(
      <CodeViewer content={"x".repeat(MAX_HIGHLIGHT_BYTES + 1)} path="plain.txt" searchQuery="x" />,
    );
    expect(container.querySelector("mark")).not.toBeInTheDocument();
    expect(container.querySelector("code")?.textContent).toHaveLength(MAX_HIGHLIGHT_BYTES + 1);
  });

  it("highlights literal matches across syntax tokens without executing source HTML", () => {
    const content = "const value = '<script>unsafe()</script>';\r\nconst other = 2;\r\n";
    const { container, rerender } = render(
      <CodeViewer content={content} path="main.ts" startLine={12} searchQuery="const value" />,
    );
    expect(container.querySelector("code")?.textContent).toBe(content);
    expect(
      Array.from(container.querySelectorAll("mark"))
        .map((mark) => mark.textContent)
        .join(""),
    ).toBe("const value");
    expect(container.querySelector(".hljs-keyword")).toHaveTextContent("const");
    expect(container.querySelector("code script")).not.toBeInTheDocument();
    expect(container.querySelector(".line-numbers")?.textContent).toBe("12\n13");
    rerender(<CodeViewer content={content} path="main.ts" searchQuery="<script>" />);
    expect(container.querySelector("mark")).toHaveTextContent("<script>");
    expect(container.querySelector("code script")).not.toBeInTheDocument();
  });

  it("disables syntax highlighting above 256 KiB of UTF-8 without changing source text", () => {
    const content = `const name = "${"語".repeat(90000)}";\r\n<script>unsafe()</script>\r\n`;
    expect(new TextEncoder().encode(content).length).toBeGreaterThan(MAX_HIGHLIGHT_BYTES);
    const { container } = render(<CodeViewer content={content} path="main.ts" />);

    expect(container.querySelector("code")?.textContent).toBe(content);
    expect(container.querySelector("code span")).not.toBeInTheDocument();
    expect(container.querySelector("code script")).not.toBeInTheDocument();
    expect(container.querySelector(".line-numbers")?.textContent).toBe("1\n2");
  });

  it("keeps syntax highlighting at the 16 KiB boundary", () => {
    const content = "const value = 1;".padEnd(SYNC_HIGHLIGHT_BYTES, " ");
    const { container } = render(<CodeViewer content={content} path="main.ts" />);

    expect(container.querySelector(".hljs-keyword")).toHaveTextContent("const");
    expect(container.querySelector("code")?.textContent).toBe(content);
  });

  it("keeps unknown files as safe plain text, including Windows newlines", () => {
    const content = '<script>alert("unsafe")</script>\r\n<&>\r\n';
    const { container } = render(<CodeViewer content={content} path="notes.unknown" />);

    expect(container.querySelector("code")?.textContent).toBe(content);
    expect(container.querySelector("code script")).not.toBeInTheDocument();
    expect(container.querySelector("code span")).not.toBeInTheDocument();
    expect(container.querySelector(".line-numbers")).toHaveTextContent("1 2");
  });

  it.each(["", "\n", "\n\n"])("numbers empty lines in %j", (content) => {
    const { container } = render(<CodeViewer content={content} path="empty.txt" />);
    const count = content === "\n\n" ? 2 : 1;
    expect(container.querySelector(".line-numbers")?.textContent).toBe(
      Array.from({ length: count }, (_, index) => index + 1).join("\n"),
    );
    expect(container.querySelector("code")?.textContent).toBe(content);
  });

  it("highlights content up to 16 KiB synchronously without asking the worker", () => {
    useStubWorker();
    const content = "const value = 1;".padEnd(SYNC_HIGHLIGHT_BYTES, " ");
    const { container } = render(<CodeViewer content={content} path="main.ts" />);

    expect(container.querySelector(".hljs-keyword")).toHaveTextContent("const");
    expect(requests).toHaveLength(0);
  });

  it("asks the worker for content above 16 KiB and keeps the safe plaintext meanwhile", async () => {
    useStubWorker();
    const content = largeContent(`const value = "<script>unsafe()</script>";`);
    const { container } = render(
      <CodeViewer content={content} path="main.ts" searchQuery="value" />,
    );

    expect(container.querySelector("code")?.textContent).toBe(content);
    expect(container.querySelector("code script")).not.toBeInTheDocument();
    expect(container.querySelector(".hljs-keyword")).not.toBeInTheDocument();
    expect(container.querySelector("mark")).toHaveTextContent("value");
    expect(requests).toHaveLength(1);
    expect(requests[0].url).not.toMatch(/^(blob|data):/);
    expect(requests[0].request.content).toBe(content);
    expect(requests[0].request.path).toBe("main.ts");

    reply(requests[0].request.id, highlightCode(content, "main.ts"));
    await waitFor(() =>
      expect(container.querySelector(".hljs-keyword")).toHaveTextContent("const"),
    );
    expect(container.querySelector("code")?.textContent).toBe(content);
    expect(container.querySelector("code script")).not.toBeInTheDocument();
    expect(container.querySelector("mark")).toHaveTextContent("value");
  });

  it("ignores a worker reply for content that was replaced", async () => {
    useStubWorker();
    const first = largeContent("const first = 1;");
    const second = largeContent("const second = 2;");
    const { container, rerender } = render(<CodeViewer content={first} path="main.ts" />);
    rerender(<CodeViewer content={second} path="main.ts" />);

    expect(requests).toHaveLength(2);
    const [stale, current] = requests;
    reply(stale.request.id, highlightCode(first, "main.ts"));
    await waitFor(() => expect(container.querySelector("code")?.textContent).toBe(second));
    expect(container.querySelector(".hljs-keyword")).not.toBeInTheDocument();

    reply(current.request.id, highlightCode(second, "main.ts"));
    await waitFor(() =>
      expect(container.querySelector(".hljs-keyword")).toHaveTextContent("const"),
    );
    expect(container.querySelector("code")?.textContent).toBe(second);
  });

  it("disables highlighting and search marks above 256 KiB without asking the worker", () => {
    useStubWorker();
    const content = `const value = "${"語".repeat(90000)}";\r\n<script>unsafe()</script>`;
    const { container } = render(
      <CodeViewer content={content} path="main.ts" searchQuery="value" />,
    );

    expect(container.querySelector("code")?.textContent).toBe(content);
    expect(container.querySelector("code span")).not.toBeInTheDocument();
    expect(container.querySelector("mark")).not.toBeInTheDocument();
    expect(container.querySelector("code script")).not.toBeInTheDocument();
    expect(requests).toHaveLength(0);
  });

  it("falls back to synchronous highlighting without a Worker", () => {
    const content = largeContent("const value = 1;");
    const { container } = render(<CodeViewer content={content} path="main.ts" />);

    expect(container.querySelector(".hljs-keyword")).toHaveTextContent("const");
    expect(container.querySelector("code")?.textContent).toBe(content);
    expect(requests).toHaveLength(0);
  });
});
