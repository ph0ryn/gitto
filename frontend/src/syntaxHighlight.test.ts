import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { highlightCode } from "./syntaxHighlight";

afterEach(() => vi.restoreAllMocks());

describe("highlightCode", () => {
  it("escapes an unknown language without encoding the content", () => {
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    expect(highlightCode('a < b "c"', "notes.unknown")).toBe("a &lt; b &quot;c&quot;");
    expect(encode).not.toHaveBeenCalled();
  });

  it("measures a known language before highlighting it", () => {
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    expect(highlightCode("const value = 1;", "main.ts")).toContain("hljs-keyword");
    expect(encode).toHaveBeenCalled();
  });
});
