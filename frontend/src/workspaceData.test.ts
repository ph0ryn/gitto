import { describe, expect, it, vi } from "vite-plus/test";

import { installFetch, registerCleanup, response, status } from "./appTestSetup";
import { loadFileView, loadStatus } from "./workspaceData";

describe("loadFileView", () => {
  registerCleanup();

  it("requests the server-resolved view for a revision and path in one call", async () => {
    const fetchMock = installFetch({
      fileViewData: {
        entry: { name: "空 白.ts", path: "src/空 白.ts", kind: "blob", size: 8 },
        path: "src/空 白.ts",
        kind: "text",
        content: "# gitto\n",
        size: 8,
        removed: false,
        changes: [],
        changesTruncated: false,
      },
    });

    const preview = await loadFileView("src/空 白.ts", "refs/heads/main");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/file-view?revision=refs%2Fheads%2Fmain&path=src%2F%E7%A9%BA%20%E7%99%BD.ts",
    );
    expect(preview.entry.path).toBe("src/空 白.ts");
    expect(preview.entry.kind).toBe("blob");
    expect(preview.content).toBe("# gitto\n");
  });

  it("keeps text the server could not send as an explained preview", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      response({
        entry: { name: "big.txt", path: "big.txt", kind: "blob", size: 4096 },
        path: "big.txt",
        kind: "text",
        content: null,
        size: 4096,
        removed: false,
        changes: [],
        changesTruncated: false,
      }),
    );

    await expect(loadFileView("big.txt", "HEAD")).resolves.toMatchObject({
      content: null,
      kind: "text",
      size: 4096,
    });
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
