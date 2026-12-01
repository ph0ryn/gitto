import { describe, expect, it, vi } from "vite-plus/test";

import { installFetch, registerCleanup, response, status } from "./appTestSetup";
import { EMPTY_STATUS, loadFile, loadStatus } from "./workspaceData";

import type { TreeEntry } from "./types";

describe("loadFile", () => {
  registerCleanup();

  it("hands text without contents to the viewer instead of failing the load", async () => {
    const entry: TreeEntry = { name: "big.txt", path: "big.txt", kind: "blob", size: 4096 };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (typeof input !== "string") throw new Error("expected a request URL");
      if (input.startsWith("/api/file"))
        return response({ path: "big.txt", kind: "text", content: null, size: 4096 });
      throw new Error(`unexpected request: ${input}`);
    });

    await expect(loadFile(entry, "HEAD", EMPTY_STATUS, true)).resolves.toEqual({
      path: "big.txt",
      kind: "text",
      content: null,
      size: 4096,
    });
    // No line changes can be computed without contents, so the diff is not requested.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("loadStatus", () => {
  registerCleanup();

  it("returns the status snapshot with statistics from a single request", async () => {
    const fetchMock = installFetch({
      statusData: {
        ...status,
        conflicts: [{ path: "src/conflict.ts", oldPath: null, status: "conflicted" }],
      },
      stats: {
        "staged:src/main.ts": { additions: 4, deletions: 2 },
        "unstaged:src/conflict.ts": { additions: 5, deletions: 3 },
      },
    });

    const result = await loadStatus();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/status");
    expect(result.staged[0].stats).toEqual({
      path: "src/main.ts",
      oldPath: null,
      status: "modified",
      additions: 4,
      deletions: 2,
      binary: false,
      tooLarge: false,
    });
    expect(result.conflicts[0].stats).toMatchObject({ additions: 5, deletions: 3 });
  });
});
