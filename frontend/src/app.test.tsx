import "@testing-library/jest-dom/vitest";
import { icons } from "@iconify-json/catppuccin";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import App from "./app";
import favicon from "./assets/favicon.ico";

import type { TreeEntry } from "./fileTree";

const repo = {
  appVersion: "9.8.7",
  name: "sample-repo",
  path: "/tmp/sample-repo",
  head: "main",
  bare: false,
  branches: [{ name: "main", revision: "refs/heads/main" }],
};
type TestStatus = {
  staged: Array<{ path: string; oldPath: string | null; status: string }>;
  unstaged: Array<{ path: string; oldPath: string | null; status: string }>;
  untracked: Array<{ path: string; oldPath: string | null; status: string }>;
  conflicts: Array<{ path: string; oldPath: string | null; status: string }>;
};
const tree: { revision: string; entries: TreeEntry[] } = {
  revision: "HEAD",
  entries: [{ name: "README.md", path: "README.md", kind: "blob", size: 24 }],
};
const commits = {
  total: 1,
  hasMore: false,
  commits: [
    {
      id: "abc123456789",
      shortId: "abc1234",
      summary: "最初のコミット",
      message: "最初のコミット",
      author: "Aki",
      time: 1720000000,
      parents: [],
    },
  ],
};
const status: TestStatus = {
  staged: [{ path: "src/main.ts", oldPath: null, status: "modified" }],
  unstaged: [],
  untracked: [],
  conflicts: [],
};

function response(data: unknown, statusCode = 200) {
  return Promise.resolve({
    ok: statusCode >= 200 && statusCode < 300,
    status: statusCode,
    json: async () => structuredClone(data),
  }) as Promise<Response>;
}

function installFetch(
  options: {
    repoData?: typeof repo;
    commitData?: typeof commits;
    statusData?: TestStatus;
    diffData?: unknown;
    commitStats?: unknown;
    diffPromise?: Promise<unknown>;
    fileContent?: string;
    searchData?: unknown;
    trees?: Record<string, typeof tree.entries>;
    stats?: Record<string, { additions: number; deletions: number; binary?: boolean }>;
  } = {},
) {
  const repoData = options.repoData ?? repo;
  const statusData = options.statusData ?? status;
  const diffData = options.diffData ?? {
    patch: "@@ -1 +1 @@\n-old\n+new",
    files: [
      {
        path: "README.md",
        oldPath: null,
        status: "modified",
        additions: 1,
        deletions: 1,
        binary: false,
        tooLarge: false,
      },
    ],
    truncated: false,
  };
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/repo") return response(repoData);
      if (url.startsWith("/api/commits")) return response(options.commitData ?? commits);
      if (url.startsWith("/api/tree")) {
        const path = new URL(url, "http://localhost").searchParams.get("path") ?? "";
        const entries = options.trees ? options.trees[path] : tree.entries;
        if (!entries) throw new Error(`unexpected tree path: ${path}`);
        return response({ ...tree, entries });
      }
      if (url === "/api/status") return response(statusData);
      if (url.startsWith("/api/search")) return response(options.searchData);
      if (url.startsWith("/api/file"))
        return response({
          path: new URL(url, "http://localhost").searchParams.get("path"),
          kind: "text",
          content: options.fileContent ?? "# gitto\n",
          size: new TextEncoder().encode(options.fileContent ?? "# gitto\n").length,
        });
      if (url.startsWith("/api/diff")) {
        const query = new URL(url, "http://localhost").searchParams;
        if (query.get("statsOnly") === "true") {
          const source = query.get("source");
          if (source === "commit") return response(options.commitStats ?? diffData);
          const entries =
            source === "staged"
              ? statusData.staged
              : source === "untracked"
                ? statusData.untracked
                : [...statusData.unstaged, ...statusData.conflicts];
          return response({
            patch: "",
            truncated: false,
            files: entries.map((entry) => ({
              ...entry,
              additions: 1,
              deletions: 1,
              binary: false,
              tooLarge: false,
              ...options.stats?.[`${source}:${entry.path}`],
            })),
          });
        }
        if (options.diffPromise) await options.diffPromise;
        return response(diffData);
      }
      throw new Error(`unexpected request: ${url}`);
    });
  return fetchMock;
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.title = "gitto";
  window.history.replaceState(null, "", "/");
});

describe("URL view state", () => {
  it("restores the open file and reveals only its ancestor folders after remount", async () => {
    const path = "src/deep/空 白 &?#%.ts";
    installFetch({
      trees: {
        "": [
          { name: "src", path: "src", kind: "tree", size: null },
          { name: "docs", path: "docs", kind: "tree", size: null },
        ],
        src: [{ name: "deep", path: "src/deep", kind: "tree", size: null }],
        "src/deep": [{ name: "空 白 &?#%.ts", path, kind: "blob", size: 10 }],
        docs: [],
      },
    });
    const user = userEvent.setup();
    const initial = render(<App />);
    await user.click(await screen.findByRole("button", { name: "docs" }));
    await user.click(screen.getByRole("button", { name: "src" }));
    await user.click(await screen.findByRole("button", { name: "deep" }));
    await user.click(await screen.findByRole("button", { name: "空 白 &?#%.ts" }));
    await screen.findByRole("heading", { name: path });
    const query = new URLSearchParams(window.location.search);
    expect(query.get("view")).toBe("file");
    expect(query.get("path")).toBe(path);

    initial.unmount();
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    expect(await screen.findByRole("heading", { name: path })).toBeVisible();
    expect(await screen.findByRole("button", { name: "空 白 &?#%.ts" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(screen.getByRole("button", { name: "src" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "deep" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "docs" })).toHaveAttribute("aria-expanded", "false");
  });

  it.each(["staged", "unstaged", "untracked"] as const)(
    "restores the selected $0 diff without confusing identical paths",
    async (source) => {
      installFetch({
        statusData: {
          staged: [{ path: "src/main.ts", oldPath: null, status: "modified" }],
          unstaged: [{ path: "src/main.ts", oldPath: null, status: "modified" }],
          untracked: [{ path: "src/main.ts", oldPath: null, status: "untracked" }],
          conflicts: [],
        },
      });
      const label = source[0].toUpperCase() + source.slice(1);
      const name = `src/main.ts diff (${label} · ${source === "untracked" ? "untracked" : "modified"})`;
      const initial = render(<App />);
      await userEvent.setup().click(await screen.findByRole("button", { name }));
      await screen.findByRole("heading", { name: "src/main.ts" });
      const query = new URLSearchParams(window.location.search);
      expect(query.get("view")).toBe("diff");
      expect(query.get("source")).toBe(source);
      expect(query.get("path")).toBe("src/main.ts");

      initial.unmount();
      render(<App />);
      expect(await screen.findByRole("heading", { name: "src/main.ts" })).toBeVisible();
      expect(screen.getByRole("button", { name })).toHaveAttribute("aria-pressed", "true");
    },
  );

  it.each(["main", "feature"])(
    "keeps the checked-out %s branch implicit when selecting it",
    async (head) => {
      installFetch({
        repoData: {
          ...repo,
          head,
          branches: [...repo.branches, { name: "feature", revision: "refs/heads/feature" }],
        },
      });
      const currentRef = `refs/heads/${head}`;
      const otherRef = `refs/heads/${head === "main" ? "feature" : "main"}`;
      const user = userEvent.setup();
      const initial = render(<App />);
      const branch = await screen.findByRole("combobox", { name: "Branch" });
      expect(branch).toHaveValue(currentRef);
      expect(window.location.search).toBe("");

      await user.selectOptions(branch, currentRef);
      await waitFor(() => expect(branch).toBeEnabled());
      expect(window.location.search).toBe("");
      await user.selectOptions(branch, otherRef);
      await waitFor(() =>
        expect(new URLSearchParams(window.location.search).get("rev")).toBe(otherRef),
      );
      await user.selectOptions(branch, currentRef);
      await waitFor(() => expect(window.location.search).toBe(""));

      await user.click(screen.getByRole("button", { name: "README.md" }));
      await screen.findByRole("heading", { name: "README.md" });
      expect(new URLSearchParams(window.location.search).has("rev")).toBe(false);
      expect(new URLSearchParams(window.location.search).get("path")).toBe("README.md");
      await user.click(screen.getByRole("button", { name: /最初のコミット/ }));
      await screen.findByRole("heading", { name: "abc1234 changes" });
      expect(new URLSearchParams(window.location.search).has("rev")).toBe(false);
      await user.selectOptions(branch, currentRef);
      await waitFor(() => expect(window.location.search).toBe(""));

      initial.unmount();
      render(<App />);
      expect(await screen.findByRole("combobox", { name: "Branch" })).toHaveValue(currentRef);
      expect(await screen.findByText("Open a file")).toBeVisible();
    },
  );

  it("restores a historical commit with its branch history and keeps a closed diff closed", async () => {
    const fetchMock = installFetch({
      repoData: {
        ...repo,
        branches: [...repo.branches, { name: "other", revision: "refs/heads/other" }],
      },
    });
    const user = userEvent.setup();
    const initial = render(<App />);
    await user.selectOptions(
      await screen.findByRole("combobox", { name: "Branch" }),
      "refs/heads/other",
    );
    await user.click(screen.getByRole("button", { name: /最初のコミット/ }));
    await screen.findByRole("heading", { name: "abc1234 changes" });
    expect(new URLSearchParams(window.location.search).get("rev")).toBe("refs/heads/other");
    expect(new URLSearchParams(window.location.search).get("commit")).toBe("abc123456789");

    initial.unmount();
    fetchMock.mockClear();
    const restored = render(<App />);
    expect(await screen.findByRole("heading", { name: "abc1234 changes" })).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Branch" })).toHaveValue("abc123456789");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/commits?revision=refs%2Fheads%2Fother&offset=0&limit=50",
      { signal: expect.anything() },
    );
    expect(fetchMock).toHaveBeenCalledWith("/api/tree?revision=abc123456789&path=", {
      signal: expect.anything(),
    });

    await user.click(screen.getByRole("button", { name: "Close view" }));
    expect(new URLSearchParams(window.location.search).has("view")).toBe(false);
    restored.unmount();
    render(<App />);
    expect(await screen.findByText("Open a file")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Branch" })).toHaveValue("abc123456789");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("restores local added-then-deleted content from the index without fetching local folders", async () => {
    window.history.replaceState(null, "", "?view=file&path=notes%2Fdeep%2Fnew.md");
    const fetchMock = installFetch({
      trees: { "": [] },
      statusData: {
        staged: [{ path: "notes/deep/new.md", oldPath: null, status: "added" }],
        unstaged: [{ path: "notes/deep/new.md", oldPath: null, status: "deleted" }],
        untracked: [],
        conflicts: [],
      },
    });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "notes/deep/new.md" })).toBeVisible();
    expect(await screen.findByRole("button", { name: "new.md" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/file?source=index&revision=HEAD&path=notes%2Fdeep%2Fnew.md",
      expect.anything(),
    );
    expect(
      fetchMock.mock.calls.filter(
        ([url]) => typeof url === "string" && url.startsWith("/api/tree"),
      ),
    ).toHaveLength(1);
  });

  it("restores a commit file even when the commit is outside the loaded history page", async () => {
    window.history.replaceState(null, "", "?commit=older1234567&view=file&path=README.md");
    const fetchMock = installFetch();
    render(<App />);
    expect(await screen.findByRole("heading", { name: "README.md" })).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Branch" })).toHaveValue("older1234567");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/file?source=commit&revision=older1234567&path=README.md",
      expect.anything(),
    );
  });

  it("handles back and forward navigation without losing the base path or unrelated URL data", async () => {
    window.history.replaceState(null, "", "/gitto/?theme=light#viewer");
    installFetch();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "README.md" }));
    await screen.findByRole("heading", { name: "README.md" });
    expect(window.location.pathname).toBe("/gitto/");
    expect(new URLSearchParams(window.location.search).get("theme")).toBe("light");
    expect(window.location.hash).toBe("#viewer");
    await user.click(screen.getByRole("button", { name: "Close view" }));
    expect(new URLSearchParams(window.location.search).has("path")).toBe(false);
    await act(async () => window.history.back());
    expect(await screen.findByRole("heading", { name: "README.md" })).toBeVisible();
    await act(async () => window.history.forward());
    expect(await screen.findByText("Open a file")).toBeVisible();
  });

  it("restores a deleted commit diff without requiring a tree entry and loads all change statistics", async () => {
    window.history.replaceState(
      null,
      "",
      "?commit=abc123456789&view=diff&source=commit&path=gone.ts",
    );
    const deleted = {
      path: "gone.ts",
      oldPath: null,
      status: "deleted",
      additions: 0,
      deletions: 1,
      binary: false,
      tooLarge: false,
    };
    const other = { ...deleted, path: "other.ts", status: "modified", additions: 1 };
    const fetchMock = installFetch({
      diffData: { files: [deleted], patch: "@@ -1 +0,0 @@\n-removed", truncated: true },
      commitStats: { files: [deleted, other], patch: "", truncated: false },
    });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "gone.ts" })).toBeVisible();
    expect(screen.getByRole("button", { name: "gone.ts diff (Commit · deleted)" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "other.ts diff (Commit · modified)" })).toBeVisible();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/diff?source=commit&revision=abc123456789&statsOnly=true",
      expect.anything(),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    "view=unknown",
    "view=file",
    "view=diff&source=other&path=a",
    "view=diff&source=commit",
    "rev=",
    "commit=",
  ])("reports an invalid URL (%s) without falling back to HEAD", async (query) => {
    window.history.replaceState(null, "", `?${query}`);
    const fetchMock = installFetch();
    render(<App />);
    expect(await screen.findByText(/Invalid view URL/)).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.location.search).toBe(`?${query}`);
  });

  it.each(["commit", "branch"])(
    "ignores an obsolete %s navigation after browser history changes",
    async (destination) => {
      installFetch({
        repoData: {
          ...repo,
          branches: [...repo.branches, { name: "other", revision: "refs/heads/other" }],
        },
      });
      const user = userEvent.setup();
      render(<App />);
      await screen.findByRole("button", { name: /最初のコミット/ });
      let resolveTree!: (value: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        resolveTree = resolve;
      });
      const fetchMock = vi.spyOn(globalThis, "fetch");
      const installedFetch = fetchMock.getMockImplementation()!;
      let holdTree = true;
      fetchMock.mockImplementation((input, init) => {
        if (holdTree && typeof input === "string" && input.startsWith("/api/tree")) return pending;
        return installedFetch(input, init);
      });
      if (destination === "commit") {
        await user.click(screen.getByRole("button", { name: /最初のコミット/ }));
      } else {
        await user.selectOptions(
          screen.getByRole("combobox", { name: "Branch" }),
          "refs/heads/other",
        );
      }
      holdTree = false;
      window.history.replaceState(null, "", "?view=file&path=README.md");
      fireEvent(window, new PopStateEvent("popstate"));
      expect(await screen.findByRole("heading", { name: "README.md" })).toBeVisible();
      await act(async () => resolveTree(await response(tree)));
      expect(screen.getByRole("heading", { name: "README.md" })).toBeVisible();
      expect(screen.getByRole("combobox", { name: "Branch" })).toHaveValue("refs/heads/main");
      expect(new URLSearchParams(window.location.search).get("path")).toBe("README.md");
      expect(new URLSearchParams(window.location.search).get("commit")).toBeNull();
    },
  );

  it.each([
    { query: "view=file&path=missing.ts", message: "File not found: missing.ts" },
    { query: "rev=refs%2Fheads%2Fmissing", message: "Branch not found" },
  ])(
    "keeps a failed history restoration visible instead of showing the previous file ($query)",
    async ({ query, message }) => {
      const fetchMock = installFetch();
      const installedFetch = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((input, init) =>
        typeof input === "string" &&
        input.startsWith("/api/commits?revision=refs%2Fheads%2Fmissing")
          ? response({ error: "Branch not found" }, 404)
          : installedFetch(input, init),
      );
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("button", { name: "README.md" }));
      await screen.findByRole("heading", { name: "README.md" });
      vi.useFakeTimers();
      await act(async () => {
        window.history.replaceState(null, "", `?${query}`);
        fireEvent(window, new PopStateEvent("popstate"));
      });
      expect(screen.getByText(message)).toBeVisible();
      expect(screen.queryByRole("heading", { name: "README.md" })).not.toBeInTheDocument();
      const callsAfterFailure = fetchMock.mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(4000));
      expect(screen.getByText(message)).toBeVisible();
      expect(fetchMock).toHaveBeenCalledTimes(callsAfterFailure);
      await act(async () => {
        window.history.replaceState(null, "", "?view=file&path=README.md");
        fireEvent(window, new PopStateEvent("popstate"));
      });
      expect(screen.getByRole("heading", { name: "README.md" })).toBeVisible();
    },
  );

  it("shows a missing restored file as an error instead of silently discarding the URL", async () => {
    window.history.replaceState(null, "", "?view=file&path=missing.ts");
    installFetch();
    render(<App />);
    expect(await screen.findByText(/File not found: missing.ts/)).toBeVisible();
    expect(new URLSearchParams(window.location.search).get("path")).toBe("missing.ts");
  });
});

describe("App", () => {
  it("searches working-tree text and opens a result at its line", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    const fetchMock = installFetch({
      fileContent: "first\nsecond\nconst needle = true;\n",
      searchData: {
        files: [
          {
            path: "src/main.ts",
            matches: [3],
            snippets: [{ startLine: 1, content: "first\nsecond\nconst needle = true;\n" }],
          },
        ],
        truncated: false,
        skippedFiles: 0,
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText("Tracked");
    await user.click(screen.getByRole("button", { name: "README.md" }));
    await screen.findByRole("heading", { name: "README.md" });
    expect(screen.queryByRole("searchbox", { name: "Search repository" })).not.toBeInTheDocument();
    const searchToggle = screen.getByRole("button", { name: "Search" });
    expect(searchToggle).toHaveAttribute("aria-expanded", "false");
    await user.click(searchToggle);
    const viewer = screen.getByRole("region", { name: "Repository content" });
    const field = within(viewer).getByRole("searchbox", { name: "Search repository" });
    expect(field).toHaveFocus();
    expect(viewer.querySelector("header")?.nextElementSibling).toBe(field.closest("form"));
    await user.type(field, "needle");
    expect(
      fetchMock.mock.calls.some(
        ([url]) => typeof url === "string" && url.startsWith("/api/search"),
      ),
    ).toBe(false);
    expect(screen.getByRole("heading", { name: "README.md" })).toBeVisible();
    await user.keyboard("{Enter}");

    expect(await screen.findByRole("heading", { name: "Search results" })).toBeVisible();
    expect(await screen.findByText("1 matching line in 1 file")).toBeVisible();
    expect(document.querySelector("mark")).toHaveTextContent("needle");
    expect(screen.getByRole("button", { name: "Go to src/main.ts line 3" })).toBeVisible();
    const summary = screen
      .getByRole("button", { name: "Open src/main.ts at line 3" })
      .closest("summary")!;
    await user.click(within(summary).getByText("src/main.ts"));
    expect(summary.parentElement).not.toHaveAttribute("open");
    await user.click(within(summary).getByText("src/main.ts"));
    expect(
      fetchMock.mock.calls.some(
        ([url]) => url === "/api/search?source=worktree&revision=HEAD&query=needle",
      ),
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Open src/main.ts at line 3" }));
    expect(await screen.findByRole("heading", { name: "src/main.ts" })).toBeVisible();
    expect(screen.getByRole("img", { name: "Search result line 3" })).toBeVisible();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(screen.queryByRole("searchbox", { name: "Search repository" })).not.toBeInTheDocument();
  });

  it("searches the selected commit and reports empty results", async () => {
    const fetchMock = installFetch({
      searchData: { files: [], truncated: false, skippedFiles: 0 },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: /最初のコミット/ }));
    await user.click(screen.getByRole("button", { name: "Search" }));
    await user.type(screen.getByRole("searchbox", { name: "Search repository" }), "missing{Enter}");
    expect(await screen.findByText("No matches")).toBeVisible();
    expect(
      fetchMock.mock.calls.some(
        ([url]) => url === "/api/search?source=commit&revision=abc123456789&query=missing",
      ),
    ).toBe(true);
  });

  it("shows total line counts in tracked and untracked category headers", async () => {
    installFetch({
      statusData: {
        staged: [{ path: "main.ts", oldPath: null, status: "modified" }],
        unstaged: [
          { path: "main.ts", oldPath: null, status: "modified" },
          { path: "image.png", oldPath: null, status: "modified" },
        ],
        untracked: [
          { path: "new.md", oldPath: null, status: "untracked" },
          { path: "empty.md", oldPath: null, status: "untracked" },
          { path: "new.png", oldPath: null, status: "untracked" },
        ],
        conflicts: [{ path: "conflict.ts", oldPath: null, status: "conflicted" }],
      },
      stats: {
        "staged:main.ts": { additions: 4, deletions: 2 },
        "unstaged:main.ts": { additions: 8, deletions: 3 },
        "unstaged:conflict.ts": { additions: 5, deletions: 7 },
        "unstaged:image.png": { additions: 0, deletions: 0, binary: true },
        "untracked:new.md": { additions: 12, deletions: 0 },
        "untracked:empty.md": { additions: 0, deletions: 0 },
        "untracked:new.png": { additions: 0, deletions: 0, binary: true },
      },
    });
    const user = userEvent.setup();
    render(<App />);

    const tracked = (await screen.findByText("Tracked")).closest("summary")!;
    const untracked = screen.getByText("Untracked").closest("summary")!;
    expect(within(tracked).getByText("+ 17")).toBeInTheDocument();
    expect(within(tracked).getByText("− 12")).toBeInTheDocument();
    expect(within(untracked).getByText("+ 12")).toBeInTheDocument();
    expect(within(untracked).getByText("− 0")).toBeInTheDocument();
    await user.click(tracked);
    expect(tracked.parentElement).not.toHaveAttribute("open");
    expect(within(tracked).getByText("+ 17")).toBeVisible();
  });

  it("shows Catppuccin artwork in changes and the file viewer", async () => {
    const fetchMock = installFetch();
    const user = userEvent.setup();
    render(<App />);

    const change = await screen.findByRole("button", {
      name: "src/main.ts diff (Staged · modified)",
    });
    await waitFor(() => expect(change.querySelector("svg.entry-icon path")).toBeInTheDocument());
    expect(change.querySelector("svg.entry-icon path")).toHaveAttribute(
      "d",
      icons.icons.typescript.body.match(/ d="([^"]+)"/)?.[1],
    );
    expect(change).toHaveAttribute("data-change", "modified");
    expect(change.querySelector(".status-dot")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "README.md" }));
    const viewer = screen.getByRole("region", { name: "Repository content" });
    await within(viewer).findByRole("heading", { name: "README.md" });
    await waitFor(() =>
      expect(viewer.querySelector("header svg.entry-icon path")).toBeInTheDocument(),
    );
    expect(viewer.querySelector("header svg.entry-icon path")).toHaveAttribute(
      "d",
      icons.icons.readme.body.match(/ d="([^"]+)"/)?.[1],
    );
    expect(
      fetchMock.mock.calls.every(
        ([input]) => typeof input === "string" && input.startsWith("/api/"),
      ),
    ).toBe(true);
  });

  it("shows read-only staging checkboxes after change counts", async () => {
    installFetch({
      statusData: {
        staged: [{ path: "staged.ts", oldPath: null, status: "modified" }],
        unstaged: [{ path: "binary.png", oldPath: null, status: "modified" }],
        untracked: [{ path: "new.md", oldPath: null, status: "untracked" }],
        conflicts: [],
      },
      stats: {
        "staged:staged.ts": { additions: 39, deletions: 41 },
        "unstaged:binary.png": { additions: 0, deletions: 0, binary: true },
      },
    });
    render(<App />);

    const staged = await screen.findByRole("checkbox", { name: "Staged: staged.ts" });
    expect(staged).toBeChecked();
    expect(staged).toBeDisabled();
    const stagedRow = screen.getByRole("button", {
      name: "staged.ts diff (Staged · modified)",
    });
    expect(within(stagedRow).getByText("+ 39")).toBeInTheDocument();
    const deletions = within(stagedRow).getByText("− 41");
    expect(
      deletions.compareDocumentPosition(staged) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(stagedRow).queryByText("S")).not.toBeInTheDocument();

    for (const path of ["binary.png", "new.md"]) {
      const checkbox = screen.getByRole("checkbox", { name: `Staged: ${path}` });
      expect(checkbox).not.toBeChecked();
      expect(checkbox).toBeDisabled();
    }
    expect(screen.getByText("Binary")).toBeInTheDocument();
  });

  it.each([
    { hour: 0, time: "00:05" },
    { hour: 14, time: "14:05" },
  ])("shows the commit date with the local 24-hour time ($time)", async ({ hour, time }) => {
    installFetch({
      commitData: {
        ...commits,
        commits: [{ ...commits.commits[0], time: new Date(2026, 9, 12, hour, 5).getTime() / 1000 }],
      },
    });
    render(<App />);

    const history = await screen.findByRole("complementary", { name: "Commit history" });
    const commit = within(history).getByRole("button", { name: /最初のコミット/ });
    expect(commit.querySelector("time")?.textContent).toBe(`Oct 12, 2026, ${time}`);
  });

  it.each([
    { initial: "file", next: "file" },
    { initial: "file", next: "diff" },
    { initial: "diff", next: "file" },
    { initial: "diff", next: "diff" },
  ])(
    "keeps the $initial preview and navigation unchanged while opening a $next",
    async ({ initial, next }) => {
      const fetchMock = installFetch({
        trees: {
          "": [...tree.entries, { name: "next.ts", path: "next.ts", kind: "blob", size: 7 }],
        },
        statusData: {
          ...status,
          unstaged: [{ path: "src/next.ts", oldPath: null, status: "modified" }],
        },
      });
      const user = userEvent.setup();
      render(<App />);
      const files = await screen.findByRole("complementary", { name: "File tree" });
      const changes = screen.getByRole("complementary", { name: "Changed files" });
      const history = screen.getByRole("complementary", { name: "Commit history" });
      const content = screen.getByRole("region", { name: "Repository content" });
      const initialPath = initial === "file" ? "README.md" : "src/main.ts";
      await user.click(
        screen.getByRole("button", {
          name: initial === "file" ? "README.md" : "src/main.ts diff (Staged · modified)",
        }),
      );
      await within(content).findByRole("heading", { name: initialPath });
      const preview = content.querySelector(initial === "file" ? ".code-view" : ".diff-view");
      let resolvePreview!: (value: Response) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolvePreview = resolve;
          }),
      );
      const mutations: MutationRecord[] = [];
      const observer = new MutationObserver((records) => mutations.push(...records));
      for (const navigation of [files, changes, history]) {
        observer.observe(navigation, {
          subtree: true,
          attributes: true,
          childList: true,
          characterData: true,
        });
      }
      await user.click(
        screen.getByRole("button", {
          name: next === "file" ? "next.ts" : "src/next.ts diff (Unstaged · modified)",
        }),
      );

      expect(content).toHaveAttribute("aria-busy", "true");
      expect(preview).toBeInTheDocument();
      expect(within(content).getByRole("heading", { name: initialPath })).toBeVisible();
      expect(within(content).queryByText("Loading…")).not.toBeInTheDocument();
      expect(screen.getByLabelText("Branch")).toBeEnabled();
      expect(mutations).toHaveLength(0);
      observer.disconnect();

      await act(async () => {
        resolvePreview(
          await response(
            next === "file"
              ? { path: "next.ts", kind: "text", content: "next\n", size: 5 }
              : { patch: "@@ -1 +1 @@\n-old\n+next", files: [], truncated: false },
          ),
        );
      });
      expect(
        within(content).getByRole("heading", {
          name: next === "file" ? "next.ts" : "src/next.ts",
        }),
      ).toBeVisible();
      expect(content).toHaveAttribute("aria-busy", "false");
      expect(
        content.querySelector(next === "file" ? ".code-view" : ".diff-view"),
      ).toHaveTextContent("next");
    },
  );

  it.each(["file", "diff"])(
    "keeps the current preview and reports a failed %s request",
    async (next) => {
      const fetchMock = installFetch();
      const user = userEvent.setup();
      render(<App />);
      const file = await screen.findByRole("button", { name: "README.md" });
      await user.click(file);
      await screen.findByText("# gitto");
      const preview = document.querySelector(".code-view");
      fetchMock.mockImplementationOnce(() => response({ error: "Preview unavailable" }, 500));
      await user.click(
        next === "file"
          ? file
          : screen.getByRole("button", {
              name: "src/main.ts diff (Staged · modified)",
            }),
      );

      expect(await screen.findByRole("alert")).toHaveTextContent("Preview unavailable");
      expect(preview).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "README.md" })).toBeVisible();
      expect(file).toHaveClass("is-selected");
      expect(screen.getByRole("region", { name: "Repository content" })).toHaveAttribute(
        "aria-busy",
        "false",
      );
    },
  );

  it.each([
    { first: "file", action: "diff", fails: false },
    { first: "diff", action: "file", fails: true },
    { first: "file", action: "close", fails: false },
    { first: "diff", action: "commit", fails: false },
    { first: "file", action: "branch", fails: true },
  ])(
    "ignores an obsolete $first request after $action (fails: $fails)",
    async ({ first, action, fails }) => {
      const fetchMock = installFetch({
        repoData: {
          ...repo,
          branches: [...repo.branches, { name: "other", revision: "refs/heads/other" }],
        },
        trees: {
          "": [...tree.entries, { name: "next.ts", path: "next.ts", kind: "blob", size: 7 }],
        },
      });
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("button", { name: "README.md" }));
      await screen.findByText("# gitto");
      let resolvePreview!: (value: Response) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolvePreview = resolve;
          }),
      );
      const file = screen.getByRole("button", { name: "next.ts" });
      const diff = screen.getByRole("button", { name: "src/main.ts diff (Staged · modified)" });
      await user.click(first === "file" ? file : diff);
      const signal = fetchMock.mock.lastCall?.[1]?.signal;
      switch (action) {
        case "file":
          await user.click(file);
          await screen.findByRole("heading", { name: "next.ts" });
          break;
        case "diff":
          await user.click(diff);
          await screen.findByRole("heading", { name: "src/main.ts" });
          break;
        case "close":
          await user.click(screen.getByRole("button", { name: "Close view" }));
          break;
        case "commit":
          await user.click(screen.getByRole("button", { name: /最初のコミット/ }));
          await screen.findByRole("heading", { name: "abc1234 changes" });
          break;
        case "branch":
          await user.selectOptions(screen.getByLabelText("Branch"), "refs/heads/other");
          await waitFor(() =>
            expect(screen.getByLabelText("Branch")).toHaveValue("refs/heads/other"),
          );
          break;
      }
      const content = screen.getByRole("region", { name: "Repository content" });
      const snapshot = content.innerHTML;
      expect(signal?.aborted).toBe(true);
      await act(async () => {
        resolvePreview(
          await response(
            fails
              ? { error: "Obsolete failure" }
              : first === "file"
                ? { path: "next.ts", kind: "text", content: "obsolete\n", size: 9 }
                : { patch: "@@ -1 +1 @@\n-old\n+obsolete", files: [], truncated: false },
            fails ? 500 : 200,
          ),
        );
      });

      expect(content.innerHTML).toBe(snapshot);
      expect(content).toHaveAttribute("aria-busy", "false");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it("does not restore a closed file when a polling preview finishes in the same update", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
      typeof input === "string" && input.startsWith("/api/diff?source=worktree")
        ? pendingDiff
        : originalFetch(input, init),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close view" }));
      resolveDiff(await response({ patch: "", files: [], truncated: false }));
    });

    expect(screen.queryByText("# gitto")).not.toBeInTheDocument();
    expect(screen.getByText("Open a file")).toBeVisible();
  });

  it("automatically updates history, branches, changes, files, and the open file", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(screen.getByRole("button", { name: /New commit/ })).toBeInTheDocument();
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
    expect(document.querySelector(".code-view code")).toHaveTextContent("after");
  });

  it("automatically refreshes the selected working diff without clearing its selection", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole("table", { name: "main.ts diff" })).toHaveTextContent("after");
    expect(change).toHaveAttribute("aria-pressed", "true");
  });

  it("pauses while hidden, refreshes on return and focus, and stops after unmount", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const fetchMock = installFetch();
    let unmount!: () => void;
    await act(async () => {
      unmount = render(<App />).unmount;
    });
    fetchMock.mockClear();
    hidden.mockReturnValue(true);
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(fetchMock).not.toHaveBeenCalled();

    hidden.mockReturnValue(false);
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
    });
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/repo")).toHaveLength(1);
    await act(async () => {
      fireEvent(window, new Event("focus"));
    });
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/repo")).toHaveLength(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/repo")).toHaveLength(3);
    unmount();
    fetchMock.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not overlap slow refreshes or apply them after the user selects a commit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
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
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fetchMock = installFetch();
    await act(async () => {
      render(<App />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "README.md" }));
    });
    fetchMock.mockImplementationOnce(() => response({ error: "Temporarily unavailable" }, 500));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Temporarily unavailable");
    expect(screen.getByText("# gitto")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("# gitto")).toBeInTheDocument();
  });

  it("updates the workspace even when the open file is no longer available", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
      typeof input === "string" && input.startsWith("/api/file")
        ? response({ error: "File was removed" }, 404)
        : originalFetch(input, init),
    );
    options.commitData.commits.unshift({
      ...commits.commits[0],
      id: "def123456789",
      summary: "New commit",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("File was removed");
    expect(screen.getByRole("button", { name: /New commit/ })).toBeInTheDocument();
    expect(screen.getByText("# gitto")).toBeInTheDocument();
  });

  it("keeps updating the workspace while a preview refresh is pending", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
      typeof input === "string" && input.startsWith("/api/file")
        ? pendingFile
        : originalFetch(input, init),
    );
    options.commitData.commits.unshift({
      ...commits.commits[0],
      id: "def123456789",
      summary: "New commit",
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole("button", { name: /New commit/ })).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/repo")).toHaveLength(3);
    expect(
      fetchMock.mock.calls.filter(
        ([url]) => typeof url === "string" && url.startsWith("/api/file"),
      ),
    ).toHaveLength(1);
    await act(async () => {
      resolveFile(
        await response({ path: "README.md", kind: "text", content: "Updated preview\n", size: 16 }),
      );
    });
    expect(screen.getByText("Updated preview")).toBeInTheDocument();
  });

  it("keeps a historical commit selected while its branch history updates", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole("button", { name: /New commit/ })).toBeInTheDocument();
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

  it("refreshes every loaded history page without resetting pagination", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const history = Array.from({ length: 75 }, (_, index) => ({
      ...commits.commits[0],
      id: `commit-${index}`,
      summary: `Commit ${index}`,
    }));
    const fetchMock = installFetch();
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      if (typeof input !== "string" || !input.startsWith("/api/commits"))
        return originalFetch(input, init);
      const query = new URL(input, "http://localhost").searchParams;
      const offset = Number(query.get("offset"));
      return response({
        commits: history.slice(offset, offset + 50),
        total: history.length,
        hasMore: offset + 50 < history.length,
      });
    });
    await act(async () => {
      render(<App />);
    });
    const heading = within(screen.getByRole("complementary", { name: "Commit history" })).getByRole(
      "heading",
      { name: "Commits" },
    ).parentElement!;
    expect(within(heading).getByText("75")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    expect(within(heading).getByText("75")).toBeInTheDocument();
    const pane = screen.getByRole("complementary", { name: "Commit history" });
    expect(within(pane).getAllByRole("button")).toHaveLength(75);
    history.unshift({ ...commits.commits[0], id: "new-commit", summary: "New commit" });
    fetchMock.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(within(pane).getAllByRole("button")).toHaveLength(76);
    expect(within(heading).getByText("76")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /New commit/ })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/commits?revision=HEAD&offset=50&limit=50",
      expect.anything(),
    );
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("uses HEAD after an open untracked file is committed and then staged for deletion", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/file?source=commit&revision=HEAD&path=notes.md",
      expect.anything(),
    );
    expect(screen.getByText("Removed from working tree")).toBeInTheDocument();
  });

  it("shows a single-column diff with source syntax and separate change gutters", async () => {
    installFetch({
      diffData: {
        patch:
          'diff --git a/main.ts b/main.ts\nindex 123..456 100644\n--- a/main.ts\n+++ b/main.ts\n@@ -4 +4 @@\n-const value = "old";\n+const value = "new";\n',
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
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: /最初のコミット/ }));

    const diff = await screen.findByRole("table", { name: "main.ts diff" });
    const deleted = within(diff).getByRole("row", { name: /Deleted line 4/ });
    const added = within(diff).getByRole("row", { name: /Added line 4/ });
    expect(deleted.querySelector("code")?.textContent).toBe('const value = "old";');
    expect(added.querySelector("code")?.textContent).toBe('const value = "new";');
    expect(added.querySelector(".hljs-keyword")).toHaveTextContent("const");
    expect(within(diff).getAllByRole("columnheader", { name: "Code" })).toHaveLength(1);
    expect(diff).not.toHaveTextContent("@@");
    expect(diff).not.toHaveTextContent("diff --git");
    expect(diff).not.toHaveTextContent("index 123");
  });

  it("highlights source files and shows line numbers without changing the source text", async () => {
    const content = 'const message = "hello";\n\nconsole.log(message);\n';
    installFetch({
      fileContent: content,
      trees: { "": [{ name: "main.ts", path: "main.ts", kind: "blob", size: content.length }] },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "main.ts" }));
    await waitFor(() =>
      expect(document.querySelector(".code-view code")).toHaveTextContent("hello"),
    );

    expect(document.querySelector(".code-view code")?.textContent).toBe(content);
    expect(document.querySelector(".code-view .hljs-keyword")).toHaveTextContent("const");
    expect(document.querySelector(".line-numbers")).toHaveTextContent("1 2 3");
    expect(document.querySelector(".line-numbers")).toHaveAttribute("aria-hidden", "true");
  });

  it("explains disabled syntax highlighting while preserving a large file", async () => {
    const content = `const name = "${"語".repeat(6000)}";\n`;
    installFetch({
      fileContent: content,
      trees: { "": [{ name: "main.ts", path: "main.ts", kind: "blob", size: 18000 }] },
    });
    render(<App />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "main.ts" }));

    expect(await screen.findByText("Syntax highlighting disabled")).toBeInTheDocument();
    expect(document.querySelector(".code-view code")?.textContent).toBe(content);
    expect(document.querySelector(".hljs-keyword")).not.toBeInTheDocument();
  });

  it("marks omitted changes when the previous file exceeds the diff input limit", async () => {
    installFetch({
      diffData: {
        patch: "",
        truncated: false,
        files: [
          {
            path: "README.md",
            oldPath: null,
            status: "modified",
            additions: 1,
            deletions: 60000,
            binary: false,
            tooLarge: true,
          },
        ],
      },
    });
    render(<App />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "README.md" }));

    expect(await screen.findByText("Change markers truncated")).toBeInTheDocument();
    expect(document.querySelector(".code-view code")?.textContent).toBe("# gitto\n");
  });

  it("keeps oversized commit statistics while explaining the omitted diff body", async () => {
    installFetch({
      diffData: {
        patch: "",
        truncated: false,
        files: [
          {
            path: "large.ts",
            oldPath: null,
            status: "modified",
            additions: 30000,
            deletions: 20000,
            binary: false,
            tooLarge: true,
          },
        ],
      },
    });
    render(<App />);
    await userEvent.setup().click(await screen.findByRole("button", { name: /最初のコミット/ }));

    expect(await screen.findByText("Diff exceeds the 2 MiB preview limit")).toBeInTheDocument();
    const entry = screen.getByRole("button", { name: "large.ts diff (Commit · modified)" });
    expect(within(entry).getByText("+ 30000")).toBeInTheDocument();
    expect(within(entry).getByText("− 20000")).toBeInTheDocument();
    expect(screen.queryByText("Binary diff")).not.toBeInTheDocument();
  });

  it("opens working content with changes against HEAD and shows its changed line", async () => {
    const fetchMock = installFetch({
      fileContent: "new\n",
      trees: { "": [{ name: "main.ts", path: "main.ts", kind: "blob", size: 4 }] },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "main.ts" }));

    expect(await screen.findByRole("img", { name: "Modified line 1" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/file?source=worktree&revision=HEAD&path=main.ts", {
      signal: expect.any(AbortSignal),
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/diff?source=worktree&revision=HEAD&path=main.ts", {
      signal: expect.any(AbortSignal),
    });
  });

  it("keeps explicitly removed files visible with deletion markers", async () => {
    const fetchMock = installFetch({
      fileContent: "old\n",
      trees: { "": [{ name: "main.ts", path: "main.ts", kind: "blob", size: 4 }] },
      statusData: {
        ...status,
        staged: [],
        unstaged: [{ path: "main.ts", oldPath: null, status: "deleted" }],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "main.ts" }));
    expect(await screen.findByRole("img", { name: "Deleted line 1" })).toBeInTheDocument();
    expect(screen.getByText("Removed from working tree")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/file?source=commit&revision=HEAD&path=main.ts", {
      signal: expect.any(AbortSignal),
    });
  });

  it("opens an untracked directory that replaced a committed file", async () => {
    installFetch({
      trees: { "": [{ name: "notes", path: "notes", kind: "blob", size: 12 }] },
      statusData: {
        ...status,
        untracked: [{ path: "notes/new.md", oldPath: null, status: "untracked" }],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const files = await screen.findByRole("complementary", { name: "File tree" });
    const folder = within(files).getByRole("button", { name: "notes" });
    expect(folder).toHaveAttribute("aria-expanded", "false");
    await user.click(folder);
    expect(await within(files).findByRole("button", { name: "new.md" })).toBeVisible();
  });

  it("shows untracked files in existing and new folders at HEAD and opens their working content", async () => {
    const fetchMock = installFetch({
      repoData: {
        ...repo,
        branches: [...repo.branches, { name: "other", revision: "refs/heads/other" }],
      },
      statusData: {
        ...status,
        untracked: [
          { path: "src/new.ts", oldPath: null, status: "untracked" },
          { path: "notes/deep/new.md", oldPath: null, status: "untracked" },
        ],
      },
      trees: {
        "": [{ name: "src", path: "src", kind: "tree", size: null }],
        src: [{ name: "main.ts", path: "src/main.ts", kind: "blob", size: 12 }],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const files = await screen.findByRole("complementary", { name: "File tree" });
    await user.click(within(files).getByRole("button", { name: "src" }));
    expect(await within(files).findByRole("button", { name: "new.ts" })).toHaveAttribute(
      "data-change",
      "untracked",
    );
    expect(within(files).getByRole("button", { name: "main.ts" })).toBeVisible();
    await user.click(within(files).getByRole("button", { name: "notes" }));
    await user.click(await within(files).findByRole("button", { name: "deep" }));
    await user.click(await within(files).findByRole("button", { name: "new.md" }));
    expect(await screen.findByText("# gitto")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/file?source=worktree&revision=HEAD&path=notes%2Fdeep%2Fnew.md",
      { signal: expect.any(AbortSignal) },
    );
    expect(
      fetchMock.mock.calls.some(
        ([url]) =>
          typeof url === "string" && url.startsWith("/api/tree") && url.includes("path=notes"),
      ),
    ).toBe(false);
    await user.selectOptions(screen.getByLabelText("Branch"), "refs/heads/other");
    await waitFor(() =>
      expect(within(files).queryByRole("button", { name: "notes" })).not.toBeInTheDocument(),
    );
  });

  it("refreshes untracked files inside an expanded folder without collapsing it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const statusData: TestStatus = { ...status, untracked: [] };
    const fetchMock = installFetch({
      statusData,
      trees: {
        "": [{ name: "src", path: "src", kind: "tree", size: null }],
        src: [{ name: "main.ts", path: "src/main.ts", kind: "blob", size: 12 }],
      },
    });
    await act(async () => {
      render(<App />);
    });
    const files = screen.getByRole("complementary", { name: "File tree" });
    const folder = within(files).getByRole("button", { name: "src" });
    await act(async () => {
      fireEvent.click(folder);
    });
    expect(within(files).getByRole("button", { name: "main.ts" })).toBeVisible();
    statusData.untracked = [{ path: "src/new.ts", oldPath: null, status: "untracked" }];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(within(files).getByRole("button", { name: "new.ts" })).toBeVisible();
    expect(folder).toHaveAttribute("aria-expanded", "true");
    expect(
      fetchMock.mock.calls.filter(([url]) => url === "/api/tree?revision=HEAD&path=src"),
    ).toHaveLength(2);
    statusData.staged = [
      ...statusData.staged,
      { path: "src/new.ts", oldPath: null, status: "added" },
    ];
    statusData.untracked = [];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const added = within(files).getByRole("button", { name: "new.ts" });
    expect(added).toHaveAttribute("data-change", "added");
    await act(async () => {
      fireEvent.click(added);
    });
    expect(screen.getByText("# gitto")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/file?source=worktree&revision=HEAD&path=src%2Fnew.ts",
      { signal: expect.any(AbortSignal) },
    );
  });

  it("decorates changed files and their parent folders only at the checked-out revision", async () => {
    installFetch({
      repoData: {
        ...repo,
        branches: [...repo.branches, { name: "other", revision: "refs/heads/other" }],
      },
      trees: {
        "": [{ name: "src", path: "src", kind: "tree", size: null }],
        src: [{ name: "main.ts", path: "src/main.ts", kind: "blob", size: 12 }],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const files = await screen.findByRole("complementary", { name: "File tree" });
    const folder = within(files).getByRole("button", { name: "src" });
    expect(folder).toHaveAttribute("data-change", "modified");
    await user.click(folder);
    expect(await within(files).findByRole("button", { name: "main.ts" })).toHaveAttribute(
      "data-change",
      "modified",
    );
    const changes = screen.getByRole("complementary", { name: "Changed files" });
    expect(
      within(changes).getByRole("button", { name: "src/main.ts diff (Staged · modified)" }),
    ).toHaveAttribute("data-change", "modified");
    await user.selectOptions(screen.getByLabelText("Branch"), "refs/heads/other");
    await waitFor(() =>
      expect(within(files).getByRole("button", { name: "src" })).not.toHaveAttribute("data-change"),
    );
  });

  it("expands folders in place and keeps the preview and cached children", async () => {
    const fetchMock = installFetch({
      trees: {
        "": [...tree.entries, { name: "frontend", path: "frontend", kind: "tree", size: null }],
        frontend: [{ name: "app.tsx", path: "frontend/app.tsx", kind: "blob", size: 12 }],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const files = await screen.findByRole("complementary", { name: "File tree" });
    await user.click(within(files).getByRole("button", { name: "README.md" }));
    const folder = within(files).getByRole("button", { name: "frontend" });
    await user.click(folder);

    const child = await within(files).findByRole("button", { name: "app.tsx" });
    expect(folder).toHaveAttribute("aria-expanded", "true");
    expect(within(files).getByRole("button", { name: "README.md" })).toBeVisible();
    expect(screen.getByText("# gitto")).toBeInTheDocument();
    await user.click(folder);
    expect(child).not.toBeVisible();
    await user.click(folder);
    expect(child).toBeVisible();
    expect(
      fetchMock.mock.calls.filter(([url]) => url === "/api/tree?revision=HEAD&path=frontend"),
    ).toHaveLength(1);
  });

  it("groups changes by folder, shows line counts, and removes content buttons", async () => {
    installFetch({
      statusData: {
        ...status,
        staged: [],
        unstaged: [
          { path: "frontend/src/app.test.tsx", oldPath: null, status: "modified" },
          { path: ".gitignore", oldPath: null, status: "modified" },
        ],
        untracked: [{ path: "notes/new.md", oldPath: null, status: "untracked" }],
      },
      stats: { "unstaged:frontend/src/app.test.tsx": { additions: 140, deletions: 6 } },
    });
    const user = userEvent.setup();
    render(<App />);
    const changes = await screen.findByRole("complementary", { name: "Changed files" });

    expect(within(changes).getByText("Tracked")).toBeInTheDocument();
    expect(within(changes).getByText("Untracked")).toBeInTheDocument();
    expect(within(changes).getByText("frontend/src")).toBeInTheDocument();
    expect(within(changes).getByText("+ 140")).toBeInTheDocument();
    expect(within(changes).getByText("− 6")).toBeInTheDocument();
    expect(within(changes).queryByRole("button", { name: "Content" })).not.toBeInTheDocument();
    await user.click(within(changes).getByText("frontend/src"));
    expect(within(changes).getByText("app.test.tsx")).not.toBeVisible();
    expect(within(changes).getByText(".gitignore")).toBeVisible();
  });

  it("keeps the file preview and root entries when a folder fails to load", async () => {
    const fetchMock = installFetch({
      trees: { "": [...tree.entries, { name: "src", path: "src", kind: "tree", size: null }] },
    });
    const user = userEvent.setup();
    render(<App />);
    const files = await screen.findByRole("complementary", { name: "File tree" });
    await user.click(within(files).getByRole("button", { name: "README.md" }));
    fetchMock.mockImplementationOnce(() => response({ error: "Folder unavailable" }, 500));
    const folder = within(files).getByRole("button", { name: "src" });
    await user.click(folder);

    expect(await screen.findByRole("alert")).toHaveTextContent("Folder unavailable");
    expect(folder).toHaveAttribute("aria-expanded", "true");
    expect(within(files).getByRole("button", { name: "README.md" })).toBeVisible();
    expect(screen.getByText("# gitto")).toBeInTheDocument();
  });

  it("clears expanded folders when another branch is selected", async () => {
    installFetch({
      repoData: {
        ...repo,
        branches: [...repo.branches, { name: "other", revision: "refs/heads/other" }],
      },
      trees: {
        "": [...tree.entries, { name: "src", path: "src", kind: "tree", size: null }],
        src: [{ name: "main.ts", path: "src/main.ts", kind: "blob", size: 12 }],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const files = await screen.findByRole("complementary", { name: "File tree" });
    await user.click(within(files).getByRole("button", { name: "src" }));
    expect(await within(files).findByRole("button", { name: "main.ts" })).toBeVisible();
    await user.selectOptions(screen.getByLabelText("Branch"), "refs/heads/other");
    await waitFor(() =>
      expect(within(files).getByRole("button", { name: "src" })).toHaveAttribute(
        "aria-expanded",
        "false",
      ),
    );
    expect(within(files).queryByRole("button", { name: "main.ts" })).not.toBeInTheDocument();
  });

  it("ignores a folder load failure after switching branches", async () => {
    const fetchMock = installFetch({
      repoData: {
        ...repo,
        branches: [...repo.branches, { name: "other", revision: "refs/heads/other" }],
      },
      trees: { "": [{ name: "src", path: "src", kind: "tree", size: null }] },
    });
    const user = userEvent.setup();
    render(<App />);
    const files = await screen.findByRole("complementary", { name: "File tree" });
    let rejectFolder!: (reason: Error) => void;
    const folderRequest = new Promise<Response>((_, reject) => {
      rejectFolder = reject;
    });
    fetchMock.mockImplementationOnce(() => folderRequest);
    await user.click(within(files).getByRole("button", { name: "src" }));
    await user.selectOptions(screen.getByLabelText("Branch"), "refs/heads/other");
    await waitFor(() =>
      expect(within(files).getByRole("button", { name: "src" })).toHaveAttribute(
        "aria-expanded",
        "false",
      ),
    );
    await act(async () => {
      rejectFolder(new Error("Old folder unavailable"));
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps separate staged and unstaged diff actions for the same path", async () => {
    const fetchMock = installFetch({
      statusData: { ...status, unstaged: [...status.staged] },
      stats: {
        "staged:src/main.ts": { additions: 4, deletions: 2 },
        "unstaged:src/main.ts": { additions: 8, deletions: 3 },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const staged = await screen.findByRole("button", {
      name: "src/main.ts diff (Staged · modified)",
    });
    expect(within(staged).getByText("+ 4")).toBeInTheDocument();
    const unstaged = screen.getByRole("button", { name: "src/main.ts diff (Unstaged · modified)" });
    expect(within(unstaged).getByText("+ 8")).toBeInTheDocument();
    await user.click(staged);
    await waitFor(() => expect(staged).toHaveAttribute("aria-pressed", "true"));
    await user.click(unstaged);
    await waitFor(() => expect(unstaged).toHaveAttribute("aria-pressed", "true"));
    expect(staged).toHaveAttribute("aria-pressed", "false");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/diff?source=staged&revision=HEAD&path=src%2Fmain.ts",
      { signal: expect.any(AbortSignal) },
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/diff?source=unstaged&revision=HEAD&path=src%2Fmain.ts",
      { signal: expect.any(AbortSignal) },
    );
  });

  it("keeps the preview when refreshed diff statistics fail", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
      if (url === "/api/diff?source=staged&statsOnly=true") {
        return response({ error: "Statistics unavailable" }, 500);
      }
      return originalFetch(input, init);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Statistics unavailable");
    expect(screen.getByText("# gitto")).toBeInTheDocument();
  });

  it("uses the repository name in the page title and file tree heading", async () => {
    installFetch();
    render(<App />);

    await waitFor(() => expect(document.title).toBe("sample-repo | gitto"));
    const files = screen.getByRole("complementary", { name: "File tree" });
    expect(within(files).getByRole("heading", { name: repo.name })).toBeVisible();
    expect(within(files).getByRole("heading", { name: repo.name }).parentElement).toHaveTextContent(
      /^sample-repo$/,
    );
    expect(within(files).queryByRole("heading", { name: "Files" })).not.toBeInTheDocument();
  });

  it("shows the complete path of an open file and identifies the read-only workspace", async () => {
    installFetch({
      trees: {
        "": [{ name: "src", path: "src", kind: "tree", size: null }],
        src: [{ name: "main.ts", path: "src/main.ts", kind: "blob", size: 7 }],
      },
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "src" }));
    await user.click(await screen.findByRole("button", { name: "main.ts" }));

    const content = screen.getByRole("region", { name: "Repository content" });
    expect(await within(content).findByRole("heading", { name: "src/main.ts" })).toBeVisible();
    expect(
      within(screen.getByLabelText("Repository information")).getByText(
        "A read-only local Git browser",
      ),
    ).toBeVisible();
  });

  it("groups the repository details before the app name, description, and version in the footer", async () => {
    installFetch();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "README.md" }));
    await screen.findByText("# gitto");

    const footer = screen.getByLabelText("Repository information");
    const githubLink = within(footer).getByRole("link", { name: "Gitto" });
    expect(githubLink).toHaveAttribute("href", "https://github.com/ph0ryn/gitto");
    const brandIcon = githubLink.firstElementChild;
    expect(brandIcon?.tagName.toLowerCase()).toBe("img");
    expect(brandIcon).toHaveAttribute("src", favicon);
    expect(brandIcon).toHaveAttribute("alt", "");
    expect(brandIcon).toHaveAttribute("width", "16");
    expect(brandIcon).toHaveAttribute("height", "16");
    const details = [
      within(footer).getByText(repo.path),
      within(footer).getByText("HEAD · abc1234"),
      within(footer).getByText("8 B"),
      within(footer).getByText("Gitto"),
      within(footer).getByText("A read-only local Git browser"),
      within(footer).getByText(`v${repo.appVersion}`),
    ];
    for (let index = 1; index < details.length; index++) {
      expect(
        details[index - 1].compareDocumentPosition(details[index]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    expect(details[0]).toHaveAttribute("title", repo.path);
    expect(details[1]).toHaveAttribute("title", commits.commits[0].id);

    await user.click(screen.getByRole("button", { name: "Close view" }));
    expect(within(footer).queryByText("8 B")).not.toBeInTheDocument();
  });

  it("places files, content, changes, and history in the requested reading order", async () => {
    installFetch();
    render(<App />);

    const files = await screen.findByRole("complementary", { name: "File tree" });
    expect(within(files).getByLabelText("Branch")).toHaveValue("refs/heads/main");
    expect(screen.getAllByText("main")).toHaveLength(1);
    const content = screen.getByRole("region", { name: "Repository content" });
    expect(within(content).queryByRole("heading")).not.toBeInTheDocument();
    const changes = screen.getByRole("complementary", { name: "Changed files" });
    const history = screen.getByRole("complementary", { name: "Commit history" });
    const footer = screen.getByLabelText("Repository information");
    expect(within(footer).getByText("HEAD · abc1234")).toBeInTheDocument();
    for (const [left, right] of [
      [files, content],
      [content, changes],
      [changes, history],
      [history, footer],
    ]) {
      expect(left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("closes the current file without changing the repository navigation", async () => {
    installFetch();
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: /README\.md/ }));
    expect(await screen.findByText("# gitto")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Close view" }));

    expect(screen.queryByText("# gitto")).not.toBeInTheDocument();
    expect(screen.getByText("Open a file")).toBeInTheDocument();
    expect(screen.getByLabelText("Branch")).toHaveValue("refs/heads/main");
    expect(screen.getByRole("button", { name: /README\.md/ })).toBeInTheDocument();
  });

  it("shows parent directories for changed files with the same name", async () => {
    installFetch({
      statusData: {
        ...status,
        staged: [
          { path: "src/index.ts", oldPath: null, status: "modified" },
          { path: "lib/index.ts", oldPath: null, status: "modified" },
        ],
      },
    });
    render(<App />);

    const changes = await screen.findByRole("complementary", { name: "Changed files" });
    expect(within(changes).getByText("src")).toBeInTheDocument();
    expect(within(changes).getByText("lib")).toBeInTheDocument();
    expect(
      within(changes).getByRole("button", { name: "src/index.ts diff (Staged · modified)" }),
    ).toBeInTheDocument();
    expect(
      within(changes).getByRole("button", { name: "lib/index.ts diff (Staged · modified)" }),
    ).toBeInTheDocument();
  });

  it("uses HEAD for the initial view and selects the matching full branch ref", async () => {
    const fetchMock = installFetch();
    render(<App />);

    await screen.findByRole("complementary", { name: "File tree" });

    expect(fetchMock).toHaveBeenCalledWith("/api/commits?revision=HEAD&offset=0&limit=50", {
      signal: expect.anything(),
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/tree?revision=HEAD&path=", {
      signal: expect.anything(),
    });
    expect(screen.getByLabelText("Branch")).toHaveValue("refs/heads/main");
  });

  it("keeps HEAD as an explicit choice for a detached or unborn repository", async () => {
    installFetch({
      repoData: {
        ...repo,
        head: "deadbee",
        branches: [{ name: "main", revision: "refs/heads/main" }],
      },
    });
    render(<App />);

    await screen.findByRole("complementary", { name: "File tree" });

    expect(screen.getByRole("option", { name: "HEAD" })).toBeInTheDocument();
    expect(screen.getByLabelText("Branch")).toHaveValue("HEAD");
  });

  it("displays repository, history, tree, and changes from the API", async () => {
    installFetch();
    render(<App />);

    expect(await screen.findByRole("complementary", { name: "File tree" })).toBeInTheDocument();
    expect(screen.getByText("最初のコミット")).toBeInTheDocument();
    expect(screen.getByText("README.md")).toBeInTheDocument();
    expect(screen.getByTitle("src/main.ts")).toBeInTheDocument();
  });

  it("opens a file and a commit diff when the user selects them", async () => {
    installFetch();
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: /README\.md/ }));
    expect(await screen.findByText("# gitto")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /最初のコミット/ }));
    await waitFor(() => expect(document.querySelector(".diff-table")).toHaveTextContent("new"));
    expect(document.querySelector(".diff-old.deleted")).toHaveTextContent("1");
    expect(document.querySelector(".diff-new.added")).toHaveTextContent("1");
    expect(document.querySelector(".diff-sign.added")).toHaveTextContent("+");
    expect(
      within(screen.getByLabelText("Repository information")).getByText("Commit abc12345"),
    ).toBeInTheDocument();
  });

  it("returns from a historical commit to the branch tip", async () => {
    const fetchMock = installFetch();
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: /最初のコミット/ }));
    await waitFor(() => expect(document.querySelector(".diff-table")).toBeInTheDocument());
    expect(screen.getByLabelText("Branch")).toHaveValue("abc123456789");
    fetchMock.mockClear();
    await user.selectOptions(screen.getByLabelText("Branch"), "refs/heads/main");

    await waitFor(() => expect(document.querySelector(".diff-table")).not.toBeInTheDocument());
    expect(screen.getByLabelText("Branch")).toHaveValue("refs/heads/main");
    expect(fetchMock).toHaveBeenCalledWith("/api/tree?revision=HEAD&path=", {
      signal: expect.anything(),
    });
  });

  it.each([
    { head: "main", branch: "refs/heads/main" },
    { head: "deadbee", branch: "HEAD" },
  ])("returns from a viewed commit to HEAD ($head)", async ({ head, branch }) => {
    const fetchMock = installFetch({
      repoData: {
        ...repo,
        head,
        branches: [{ name: "feature", revision: "refs/heads/feature" }, ...repo.branches],
      },
    });
    const user = userEvent.setup();
    render(<App />);

    const history = await screen.findByRole("complementary", { name: "Commit history" });
    expect(within(history).queryByRole("button", { name: "Back to HEAD" })).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Branch"), "refs/heads/feature");
    await user.click(within(history).getByRole("button", { name: /最初のコミット/ }));
    const backToHead = await within(history).findByRole("button", { name: "Back to HEAD" });
    expect(
      within(history).getByRole("heading", { name: "Commits" }).parentElement,
    ).toContainElement(backToHead);
    expect(
      backToHead.compareDocumentPosition(within(history).getByText("1")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await user.click(
      within(screen.getByRole("complementary", { name: "File tree" })).getByRole("button", {
        name: "README.md",
      }),
    );
    await screen.findByText("# gitto");
    await user.click(screen.getByRole("button", { name: "Close view" }));
    expect(within(history).getByRole("button", { name: "Back to HEAD" })).toBeVisible();
    fetchMock.mockClear();
    await user.click(within(history).getByRole("button", { name: "Back to HEAD" }));

    await waitFor(() =>
      expect(
        within(history).queryByRole("button", { name: "Back to HEAD" }),
      ).not.toBeInTheDocument(),
    );
    expect(within(history).getByRole("button", { name: /最初のコミット/ })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByLabelText("Branch")).toHaveValue(branch);
    expect(
      screen.getByRole("button", { name: "src/main.ts diff (Staged · modified)" }),
    ).toBeVisible();
    expect(screen.getByLabelText("Repository information")).toHaveTextContent("HEAD · abc1234");
    expect(fetchMock).toHaveBeenCalledWith("/api/commits?revision=HEAD&offset=0&limit=50", {
      signal: expect.anything(),
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/tree?revision=HEAD&path=", {
      signal: expect.anything(),
    });
  });

  it("disables Back to HEAD while loading and keeps it available if loading fails", async () => {
    const fetchMock = installFetch();
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: /最初のコミット/ }));
    const backToHead = await screen.findByRole("button", { name: "Back to HEAD" });
    let releaseHead!: () => void;
    const headResponse = new Promise<Response>((resolve) => {
      releaseHead = () => void response({ error: "Could not load HEAD." }, 500).then(resolve);
    });
    fetchMock.mockImplementationOnce(() => headResponse);

    await user.click(backToHead);
    expect(backToHead).toBeDisabled();
    expect(screen.getByLabelText("Branch")).toBeDisabled();
    releaseHead();

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load HEAD.");
    expect(backToHead).toBeEnabled();
    expect(screen.getByLabelText("Branch")).toHaveValue("abc123456789");
    await user.click(backToHead);
    await waitFor(() => expect(backToHead).not.toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps complete commit changes while viewing individual files and restores local changes at the branch tip", async () => {
    const commitFiles = [
      {
        path: "history/new.ts",
        oldPath: "history/old.ts",
        status: "renamed",
        additions: 9,
        deletions: 2,
        binary: false,
        tooLarge: false,
      },
      {
        path: "history/deleted.ts",
        oldPath: null,
        status: "deleted",
        additions: 0,
        deletions: 7,
        binary: false,
        tooLarge: false,
      },
    ];
    const fetchMock = installFetch({
      statusData: {
        ...status,
        untracked: [{ path: "local.md", oldPath: null, status: "untracked" }],
      },
      diffData: { patch: "@@ -1 +1 @@\n-old\n+new", files: [], truncated: true },
      commitStats: { patch: "", files: commitFiles, truncated: false },
    });
    const user = userEvent.setup();
    render(<App />);
    const changes = await screen.findByRole("complementary", { name: "Changed files" });
    await user.click(screen.getByRole("button", { name: /最初のコミット/ }));

    const renamed = await within(changes).findByRole("button", {
      name: "history/new.ts diff (Commit · renamed)",
    });
    expect(
      within(changes).getByRole("button", {
        name: "history/deleted.ts diff (Commit · deleted)",
      }),
    ).toHaveAttribute("data-change", "deleted");
    expect(within(renamed).getByText("+ 9")).toBeInTheDocument();
    expect(within(renamed).getByText("− 2")).toBeInTheDocument();
    const commitSummary = within(changes).getByText("Commit").closest("summary")!;
    expect(within(commitSummary).getByText("+ 9")).toBeInTheDocument();
    expect(within(commitSummary).getByText("− 9")).toBeInTheDocument();
    expect(within(changes).getByText("2")).toBeInTheDocument();
    expect(within(changes).queryByText("main.ts")).not.toBeInTheDocument();
    expect(within(changes).queryByText("Untracked")).not.toBeInTheDocument();
    expect(within(changes).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/diff?source=commit&revision=abc123456789&statsOnly=true",
      { signal: expect.anything() },
    );

    await user.click(renamed);
    await waitFor(() => expect(renamed).toHaveAttribute("aria-pressed", "true"));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/diff?source=commit&revision=abc123456789&path=history%2Fnew.ts",
      { signal: expect.any(AbortSignal) },
    );
    await user.click(screen.getByRole("button", { name: "README.md" }));
    expect(await screen.findByText("# gitto")).toBeInTheDocument();
    expect(renamed).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Close view" }));
    expect(renamed).toBeVisible();
    await user.selectOptions(screen.getByLabelText("Branch"), "refs/heads/main");
    expect(
      await within(changes).findByRole("button", {
        name: "src/main.ts diff (Staged · modified)",
      }),
    ).toBeVisible();
    expect(within(changes).getByText("Untracked")).toBeInTheDocument();
    expect(within(changes).queryByText("new.ts")).not.toBeInTheDocument();
  });

  it("shows historical changes in a bare repository", async () => {
    installFetch({ repoData: { ...repo, bare: true } });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: /最初のコミット/ }));

    const changes = screen.getByRole("complementary", { name: "Changed files" });
    expect(
      await within(changes).findByRole("button", {
        name: "README.md diff (Commit · modified)",
      }),
    ).toBeVisible();
    expect(within(changes).queryByText("No working tree")).not.toBeInTheDocument();
  });

  it("shows an empty commit without reporting the working tree as clean", async () => {
    installFetch({ diffData: { patch: "", files: [], truncated: false } });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: /最初のコミット/ }));

    const changes = screen.getByRole("complementary", { name: "Changed files" });
    expect(await within(changes).findByText("This commit has no file changes.")).toBeVisible();
    expect(within(changes).queryByText("main.ts")).not.toBeInTheDocument();
  });

  it("opens staged changes as a diff", async () => {
    const fetchMock = installFetch();
    const user = userEvent.setup();
    render(<App />);

    await user.click(
      await screen.findByRole("button", { name: "src/main.ts diff (Staged · modified)" }),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/diff?source=staged&revision=HEAD&path=src%2Fmain.ts",
      { signal: expect.any(AbortSignal) },
    );
    await waitFor(() => expect(document.querySelector(".diff-table")).toHaveTextContent("new"));
  });

  it("opens unstaged changes as a diff", async () => {
    const fetchMock = installFetch({
      statusData: {
        ...status,
        staged: [],
        unstaged: [{ path: "src/main.ts", oldPath: null, status: "modified" }],
      },
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(
      await screen.findByRole("button", { name: "src/main.ts diff (Unstaged · modified)" }),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/diff?source=unstaged&revision=HEAD&path=src%2Fmain.ts",
      { signal: expect.any(AbortSignal) },
    );
  });

  it("opens deleted files as a diff without a content action", async () => {
    const fetchMock = installFetch({
      statusData: {
        ...status,
        staged: [{ path: "src/main.ts", oldPath: null, status: "deleted" }],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(
      await screen.findByRole("button", { name: "src/main.ts diff (Staged · deleted)" }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/diff?source=staged&revision=HEAD&path=src%2Fmain.ts",
      { signal: expect.any(AbortSignal) },
    );
    expect(screen.queryByRole("button", { name: "Content" })).not.toBeInTheDocument();
  });

  it("shows binary diff files even when the patch body is empty", async () => {
    installFetch({
      diffData: {
        patch: "",
        files: [
          {
            path: "image.png",
            oldPath: null,
            status: "modified",
            additions: 0,
            deletions: 0,
            binary: true,
            tooLarge: false,
          },
        ],
        truncated: false,
      },
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: /src\/main\.ts/ }));

    expect(await screen.findByText("Binary diff")).toBeInTheDocument();
    expect(screen.getByText("image.png")).toBeInTheDocument();
  });

  it.each(["commit", "branch", "HEAD"])(
    "keeps the current content and pane frames until %s navigation finishes",
    async (destination) => {
      const fetchMock = installFetch({
        repoData: {
          ...repo,
          branches: [...repo.branches, { name: "other", revision: "refs/heads/other" }],
        },
      });
      const user = userEvent.setup();
      render(<App />);
      const commit = await screen.findByRole("button", { name: /最初のコミット/ });
      await user.click(commit);
      await screen.findByRole("button", { name: "Back to HEAD" });
      await user.click(screen.getByRole("button", { name: "README.md" }));
      await screen.findByText("# gitto");
      const content = screen.getByRole("region", { name: "Repository content" });
      const heading = within(content).getByRole("heading", { name: "README.md" });
      const preview = content.querySelector(".code-view");
      const pane = content.querySelector(".viewer-content")!;
      pane.scrollTop = 80;
      const frames = document.querySelectorAll(".workspace, .workspace > *, .repo-footer");
      const footer = screen.getByLabelText("Repository information");
      const footerText = footer.textContent;
      let resolveNavigation!: (value: Response) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveNavigation = resolve;
          }),
      );

      if (destination === "branch") {
        await user.selectOptions(screen.getByLabelText("Branch"), "refs/heads/other");
      } else {
        await user.click(
          destination === "HEAD" ? screen.getByRole("button", { name: "Back to HEAD" }) : commit,
        );
      }

      expect(content).toHaveAttribute("aria-busy", "true");
      expect(heading).toBeInTheDocument();
      expect(preview).toBeInTheDocument();
      expect(pane.scrollTop).toBe(80);
      expect(footer).toHaveTextContent(footerText!);
      expect(within(content).queryByText("Loading…")).not.toBeInTheDocument();
      for (const frame of frames) expect(frame).toBeInTheDocument();

      await act(async () => {
        resolveNavigation(
          await response(destination === "commit" ? { entries: tree.entries } : commits),
        );
      });
      expect(content).toHaveAttribute("aria-busy", "false");
      expect(preview).not.toBeInTheDocument();
      expect(
        within(content).getByText(destination === "commit" ? "new" : "Open a file"),
      ).toBeVisible();
      expect(content.querySelector(".viewer-content")).toBe(pane);
      for (const frame of frames) expect(frame).toBeInTheDocument();
    },
  );

  it.each(["commit", "branch", "HEAD"])(
    "keeps the current content if %s navigation fails",
    async (destination) => {
      const fetchMock = installFetch({
        repoData: {
          ...repo,
          branches: [...repo.branches, { name: "other", revision: "refs/heads/other" }],
        },
      });
      const user = userEvent.setup();
      render(<App />);
      const commit = await screen.findByRole("button", { name: /最初のコミット/ });
      await user.click(commit);
      await screen.findByRole("heading", { name: "abc1234 changes" });
      const content = screen.getByRole("region", { name: "Repository content" });
      const preview = content.querySelector(".diff-view");
      fetchMock.mockImplementationOnce(() => response({ error: "Navigation unavailable" }, 500));

      if (destination === "branch") {
        await user.selectOptions(screen.getByLabelText("Branch"), "refs/heads/other");
      } else {
        await user.click(
          destination === "HEAD" ? screen.getByRole("button", { name: "Back to HEAD" }) : commit,
        );
      }

      expect(await screen.findByRole("alert")).toHaveTextContent("Navigation unavailable");
      expect(preview).toBeInTheDocument();
      expect(within(content).getByRole("heading", { name: "abc1234 changes" })).toBeVisible();
      expect(content).toHaveAttribute("aria-busy", "false");
      expect(screen.getByLabelText("Branch")).toHaveValue(commits.commits[0].id);
    },
  );

  it("disables other navigation while a commit is loading", async () => {
    let releaseDiff!: () => void;
    const diffPromise = new Promise((resolve) => {
      releaseDiff = () => resolve(undefined);
    });
    installFetch({ diffPromise });
    const user = userEvent.setup();
    render(<App />);

    const commitButton = await screen.findByRole("button", {
      name: /最初のコミット/,
    });
    await user.click(commitButton);

    await waitFor(() => expect(commitButton).toBeDisabled());
    expect(screen.getByRole("button", { name: /README\.md/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /src\/main\.ts/ })).toBeDisabled();
    releaseDiff();
    await waitFor(() => expect(commitButton).not.toBeDisabled());
  });
});
