import { describe, expect, it } from "vite-plus/test";

import { installFetch, registerCleanup, status } from "./appTestSetup";
import { loadStatus } from "./workspaceData";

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
