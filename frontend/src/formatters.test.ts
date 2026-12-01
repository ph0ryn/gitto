import { describe, expect, it } from "vite-plus/test";

import { formatBytes, formatDateTime } from "./formatters";

describe("formatBytes", () => {
  it("formats bytes with binary units up to GiB", () => {
    expect(formatBytes(null)).toBe("");
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1 KiB");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(256 * 1024)).toBe("256 KiB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2 MiB");
    expect(formatBytes((3 * 1024 + 512) * 1024)).toBe("3.5 MiB");
    expect(formatBytes(1024 * 1024 - 1)).toBe("1 MiB");
    expect(formatBytes(1024 * 1023)).toBe("1023 KiB");
    expect(formatBytes(1024 * 1024 * 1024)).toBe("1 GiB");
    expect(formatBytes(1.5 * 1024 * 1024 * 1024)).toBe("1.5 GiB");
    expect(formatBytes(8 * 1024 * 1024 * 1024)).toBe("8 GiB");
  });
});

describe("formatDateTime", () => {
  it("formats unix seconds in a fixed en-US pattern", () => {
    expect(formatDateTime(new Date(2024, 6, 3, 10, 46).getTime() / 1000)).toBe(
      "Jul 3, 2024, 10:46",
    );
  });
});
