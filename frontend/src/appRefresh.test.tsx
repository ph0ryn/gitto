import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import App from "./app";
import {
  installFetch,
  registerCleanup,
  commits,
  repo,
  response,
  type TestStatus,
} from "./appTestSetup";
import RepositorySession from "./repositorySession";

import type { TreeEntry } from "./types";

/** Focus is the workspace refresh trigger that needs no repository event stream. */
async function refreshOnFocus() {
  await act(async () => {
    fireEvent(window, new Event("focus"));
  });
}

describe("App refresh", () => {
  registerCleanup();

  it("does not restore a closed file when a refresh preview finishes in the same update", async () => {
    const fetchMock = installFetch();
    await act(async () => {
      render(<App />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "README.md" }));
    });
    const originalFetch = fetchMock.getMockImplementation()!;
    let resolveDiff!: (value: Response) => void;
    const pendingDiff = new Promise<Response>((resolve) => {
      resolveDiff = resolve;
    });
    fetchMock.mockImplementation((input, init) =>
      typeof input === "string" && input.startsWith("/api/file-view")
        ? pendingDiff
        : originalFetch(input, init),
    );
    fetchMock.mockClear();
    await refreshOnFocus();
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url]) => typeof url === "string" && url.startsWith("/api/file-view"),
        ),
      ).toBe(true),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close view" }));
      resolveDiff(
        await response({
          entry: { name: "README.md", path: "README.md", kind: "blob", size: 0 },
          path: "README.md",
          kind: "text",
          content: "# gitto\n",
          size: 8,
          removed: false,
          changes: [],
          changesTruncated: false,
        }),
      );
    });

    expect(screen.queryByText("# gitto")).not.toBeInTheDocument();
    expect(screen.getByText("Open a file")).toBeVisible();
  });

  it("automatically updates history, branches, changes, files, and the open file", async () => {
    const options = {
      repoData: structuredClone(repo),
      commitData: structuredClone(commits),
      statusData: { staged: [], unstaged: [], untracked: [], conflicts: [] } as TestStatus,
      fileContent: "before\n",
      trees: {
        "": [{ name: "src", path: "src", kind: "tree", size: null }],
        src: [{ name: "main.ts", path: "src/main.ts", kind: "blob", size: 7 }],
      } as Record<string, TreeEntry[]>,
    };
    installFetch(options);
    await act(async () => {
      render(<App />);
    });
    const files = screen.getByRole("complementary", { name: "File tree" });
    await act(async () => {
      fireEvent.click(within(files).getByRole("button", { name: "src" }));
    });
    await act(async () => {
      fireEvent.click(within(files).getByRole("button", { name: "main.ts" }));
    });
    expect(document.querySelector(".code-view code")).toHaveTextContent("before");

    options.repoData.head = "feature";
    options.repoData.branches.push({ name: "feature", revision: "refs/heads/feature" });
    options.commitData.commits.unshift({
      ...commits.commits[0],
      id: "def123456789",
      shortId: "def1234",
      summary: "New commit",
    });
    options.statusData.unstaged.push({ path: "src/main.ts", oldPath: null, status: "modified" });
    options.fileContent = "after\n";
    options.trees[""].push({ name: "new.txt", path: "new.txt", kind: "blob", size: 3 });
    options.trees.src.push({ name: "next.ts", path: "src/next.ts", kind: "blob", size: 3 });
    await refreshOnFocus();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /New commit/ })).toBeInTheDocument(),
    );

    expect(screen.getByLabelText("Branch")).toHaveValue("refs/heads/feature");
    expect(
      screen.getByRole("button", { name: "src/main.ts diff (Unstaged · modified)" }),
    ).toBeInTheDocument();
    expect(within(files).getByRole("button", { name: "new.txt" })).toBeInTheDocument();
    expect(within(files).getByRole("button", { name: "next.ts" })).toBeInTheDocument();
    expect(within(files).getByRole("button", { name: "src" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(within(files).getByRole("button", { name: "main.ts" })).toHaveClass("is-selected");
    await waitFor(() =>
      expect(document.querySelector(".code-view code")).toHaveTextContent("after"),
    );
  });

  it("automatically refreshes the selected working diff without clearing its selection", async () => {
    const options = {
      diffData: {
        patch:
          "diff --git a/main.ts b/main.ts\n--- a/main.ts\n+++ b/main.ts\n@@ -1 +1 @@\n-old\n+before\n",
        files: [
          {
            path: "main.ts",
            oldPath: null,
            status: "modified",
            additions: 1,
            deletions: 1,
            binary: false,
            tooLarge: false,
          },
        ],
        truncated: false,
      },
    };
    installFetch(options);
    await act(async () => {
      render(<App />);
    });
    const change = screen.getByRole("button", { name: "src/main.ts diff (Staged · modified)" });
    await act(async () => {
      fireEvent.click(change);
    });
    options.diffData.patch = options.diffData.patch.replace("+before", "+after");
    await refreshOnFocus();
    await waitFor(() =>
      expect(screen.getByRole("table", { name: "main.ts diff" })).toHaveTextContent("after"),
    );
    expect(change).toHaveAttribute("aria-pressed", "true");
  });

  it("pauses while hidden, refreshes on return and focus, and stops after unmount", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const fetchMock = installFetch();
    const repoCalls = () => fetchMock.mock.calls.filter(([url]) => url === "/api/repo");
    let unmount!: () => void;
    await act(async () => {
      unmount = render(<App />).unmount;
    });
    fetchMock.mockClear();
    hidden.mockReturnValue(true);
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
    });
    await refreshOnFocus();
    expect(fetchMock).not.toHaveBeenCalled();

    hidden.mockReturnValue(false);
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
    });
    await waitFor(() => expect(repoCalls()).toHaveLength(1));
    await refreshOnFocus();
    await waitFor(() => expect(repoCalls()).toHaveLength(2));
    unmount();
    fetchMock.mockClear();
    await refreshOnFocus();
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not overlap slow refreshes or apply them after the user selects a commit", async () => {
    const fetchMock = installFetch();
    await act(async () => {
      render(<App />);
    });
    let resolveRepo!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      resolveRepo = resolve;
    });
    fetchMock.mockClear();
    fetchMock.mockImplementationOnce(() => pending);
    await refreshOnFocus();
    await refreshOnFocus();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const signal = fetchMock.mock.calls[0][1]?.signal;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /最初のコミット/ }));
    });
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      resolveRepo(await response({ ...repo, name: "Old response" }));
    });
    expect(document.title).toBe("sample-repo | gitto");
    expect(screen.getByRole("button", { name: /最初のコミット/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByLabelText("Branch")).toHaveValue(commits.commits[0].id);
  });

  it("keeps the preview through a refresh failure and retries automatically", async () => {
    const fetchMock = installFetch();
    await act(async () => {
      render(<App />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "README.md" }));
    });
    fetchMock.mockImplementationOnce(() => response({ error: "Temporarily unavailable" }, 500));
    await refreshOnFocus();
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Temporarily unavailable"),
    );
    expect(screen.getByText("# gitto")).toBeInTheDocument();
    await refreshOnFocus();
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText("# gitto")).toBeInTheDocument();
  });

  it("updates the workspace even when the open file is no longer available", async () => {
    const options = { commitData: structuredClone(commits) };
    const fetchMock = installFetch(options);
    await act(async () => {
      render(<App />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "README.md" }));
    });
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) =>
      typeof input === "string" && input.startsWith("/api/file-view")
        ? response({ error: "File was removed" }, 404)
        : originalFetch(input, init),
    );
    options.commitData.commits.unshift({
      ...commits.commits[0],
      id: "def123456789",
      summary: "New commit",
    });
    await refreshOnFocus();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("File was removed"));
    expect(screen.getByRole("button", { name: /New commit/ })).toBeInTheDocument();
    expect(screen.getByText("# gitto")).toBeInTheDocument();
  });

  it("keeps updating the workspace while a preview refresh is pending", async () => {
    const options = { commitData: structuredClone(commits) };
    const fetchMock = installFetch(options);
    await act(async () => {
      render(<App />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "README.md" }));
    });
    const originalFetch = fetchMock.getMockImplementation()!;
    let resolveFile!: (value: Response) => void;
    const pendingFile = new Promise<Response>((resolve) => {
      resolveFile = resolve;
    });
    fetchMock.mockClear();
    fetchMock.mockImplementation((input, init) =>
      typeof input === "string" && input.startsWith("/api/file-view")
        ? pendingFile
        : originalFetch(input, init),
    );
    options.commitData.commits.unshift({
      ...commits.commits[0],
      id: "def123456789",
      summary: "New commit",
    });
    await refreshOnFocus();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /New commit/ })).toBeInTheDocument(),
    );
    await refreshOnFocus();
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/repo")).toHaveLength(2);
    const fileCalls = fetchMock.mock.calls.filter(
      ([url]) => typeof url === "string" && url.startsWith("/api/file-view"),
    );
    expect(fileCalls).toHaveLength(1);
    await act(async () => {
      resolveFile(
        await response({
          entry: { name: "README.md", path: "README.md", kind: "blob", size: 16 },
          path: "README.md",
          kind: "text",
          content: "Updated preview\n",
          size: 16,
          removed: false,
          changes: [],
          changesTruncated: false,
        }),
      );
    });
    expect(screen.getByText("Updated preview")).toBeInTheDocument();
  });

  it("keeps a historical commit selected while its branch history updates", async () => {
    const options = { commitData: structuredClone(commits) };
    const fetchMock = installFetch(options);
    await act(async () => {
      render(<App />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /最初のコミット/ }));
    });
    fetchMock.mockClear();
    options.commitData.commits.unshift({
      ...commits.commits[0],
      id: "def123456789",
      summary: "New commit",
    });
    await refreshOnFocus();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /New commit/ })).toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: /最初のコミット/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByLabelText("Branch")).toHaveValue(commits.commits[0].id);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/commits?revision=HEAD&offset=0&limit=50",
      expect.anything(),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/tree?revision=${commits.commits[0].id}&path=`,
      expect.anything(),
    );
    expect(
      fetchMock.mock.calls.some(
        ([url]) => typeof url === "string" && url.includes("source=commit"),
      ),
    ).toBe(false);
  });

  it("uses HEAD after an open untracked file is committed and then staged for deletion", async () => {
    const options = {
      statusData: {
        staged: [],
        unstaged: [],
        conflicts: [],
        untracked: [{ path: "notes.md", oldPath: null, status: "untracked" }],
      } as TestStatus,
      trees: { "": [] } as Record<string, TreeEntry[]>,
    };
    const fetchMock = installFetch(options);
    await act(async () => {
      render(<App />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "notes.md" }));
    });
    options.statusData.untracked = [];
    options.statusData.staged = [{ path: "notes.md", oldPath: null, status: "deleted" }];
    options.trees[""] = [{ name: "notes.md", path: "notes.md", kind: "blob", size: 7 }];
    fetchMock.mockClear();
    await refreshOnFocus();
    await waitFor(() => expect(screen.getByText("Removed from working tree")).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/file-view?revision=HEAD&path=notes.md",
      expect.anything(),
    );
  });

  it("keeps the preview when a refreshed status request fails", async () => {
    const fetchMock = installFetch();
    await act(async () => {
      render(<App />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "README.md" }));
    });
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/status") {
        return response({ error: "Status unavailable" }, 500);
      }
      return originalFetch(input, init);
    });
    await refreshOnFocus();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Status unavailable"));
    expect(screen.getByText("# gitto")).toBeInTheDocument();
  });

  it("refreshes on SSE change events instead of a timer inside a repository session", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const repoId = "a".repeat(32);
    window.history.replaceState(null, "", `/r/${repoId}/`);

    const listeners = new Map<string, Set<(event: Event) => void>>();
    class FakeEventSource {
      static CLOSED = 2;
      readyState = 1;
      onerror: (() => void) | null = null;
      addEventListener(type: string, cb: (event: Event) => void) {
        const set = listeners.get(type) ?? new Set();
        set.add(cb);
        listeners.set(type, set);
      }
      close() {
        this.readyState = FakeEventSource.CLOSED;
      }
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    try {
      const options = { commitData: structuredClone(commits) };
      const fetchMock = installFetch(options);
      const originalFetch = fetchMock.getMockImplementation()!;
      const prefix = `/r/${repoId}`;
      fetchMock.mockImplementation((input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return originalFetch(url.startsWith(prefix) ? url.slice(prefix.length) : input, init);
      });
      await act(async () => {
        render(
          <RepositorySession>
            <App />
          </RepositorySession>,
        );
      });
      await act(async () => {
        for (const cb of listeners.get("open") ?? []) cb(new Event("open"));
      });
      fetchMock.mockClear();

      // Nothing in an SSE session refreshes on a timer.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10000);
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // Pushing an SSE change event refreshes the workspace immediately.
      options.commitData.commits.unshift({
        ...commits.commits[0],
        id: "sse123456789",
        shortId: "sse1234",
        summary: "SSE pushed commit",
      });
      await act(async () => {
        const event = new MessageEvent("change", {
          data: JSON.stringify({ version: "0123456789abcdef" }),
        });
        for (const cb of listeners.get("change") ?? []) cb(event);
      });
      expect(screen.getByRole("button", { name: /SSE pushed commit/ })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
      window.history.replaceState(null, "", "/");
    }
  });
});
