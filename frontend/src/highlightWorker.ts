import { highlightCode, type HighlightRequest, type HighlightResponse } from "./syntaxHighlight";

// Vite emits this module as a same-origin asset, so the worker needs no blob: or
// data: URL and stays compatible with `script-src 'self'`.
const scope = globalThis as unknown as {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<HighlightRequest>) => void,
  ): void;
  postMessage(message: HighlightResponse): void;
};

scope.addEventListener("message", ({ data }) => {
  let html: string | null = null;
  try {
    html = highlightCode(data.content, data.path);
  } catch {
    // The caller keeps its escaped plaintext when highlighting fails.
    html = null;
  }
  scope.postMessage({ id: data.id, html });
});
