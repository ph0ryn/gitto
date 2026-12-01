import hljs from "highlight.js/lib/common";
import nix from "highlight.js/lib/languages/nix";

hljs.registerLanguage("nix", nix);
hljs.registerAliases(["jsx", "mjs", "cjs"], { languageName: "javascript" });
hljs.registerAliases(["tsx", "mts", "cts"], { languageName: "typescript" });

// Short content is highlighted while rendering; content up to the maximum is
// highlighted in a Web Worker so the UI thread stays responsive.
export const SYNC_HIGHLIGHT_BYTES = 16 * 1024;
export const MAX_HIGHLIGHT_BYTES = 256 * 1024;
export const MAX_SEARCH_HIGHLIGHTS = 1000;

export type HighlightRequest = { id: number; content: string; path: string };
export type HighlightResponse = { id: number; html: string | null };

/** Escape source text for `dangerouslySetInnerHTML`, keeping CRLF intact. */
export function escapePlaintext(content: string) {
  return content
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#13;");
}

export function highlightCode(content: string, path: string, enabled = true) {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const extension = name.slice(name.lastIndexOf(".") + 1);
  // Check the language first so an unknown one never encodes the content.
  const known = enabled && hljs.getLanguage(extension) !== undefined;
  const language =
    known && new TextEncoder().encode(content).length <= MAX_HIGHLIGHT_BYTES
      ? extension
      : "plaintext";
  const result = hljs.highlight(content, { language });
  if (result.errorRaised) throw result.errorRaised;
  // Preserve CRLF when the highlighted HTML is parsed by the browser.
  return result.value.replaceAll("\r", "&#13;");
}
