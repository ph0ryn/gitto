import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ApiError } from "../api/client";
import App from "./app";

import type {
  ApiClient,
  DiffQuery,
  DiffResult,
  FileContent,
  FileQuery,
  HistoryPayload,
  HistoryQuery,
  SearchQuery,
  SearchResult,
  SelectorParams,
  TreeQuery,
  ViewPayload,
} from "../api/client";
import type { Change, ChangeStats } from "../panes/changesPane";
import type { FileNode } from "../panes/filesPane";
import type { HistoryCommit } from "../panes/historyPane";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const WORKSPACE = "/w/Mp_123-G";

const commit: HistoryCommit = {
  oid: OTHER,
  subject: "Fix the bug",
  author: "Ada",
  date: "2024-05-01T10:00:00Z",
};

const rootNodes: readonly FileNode[] = [
  { path: "src", name: "src", kind: "tree" },
  { path: "README.md", name: "README.md", kind: "blob" },
  { path: "NOTES.md", name: "NOTES.md", kind: "blob" },
];

const srcNodes: readonly FileNode[] = [{ path: "src/main.ts", name: "main.ts", kind: "blob" }];

const tracked: readonly Change[] = [
  { path: "src/main.ts", kind: "modified", comparison: "staged" },
];

function workingView(overrides: Partial<ViewPayload> = {}): ViewPayload {
  return {
    root: "/tmp/gitto",
    name: "gitto",
    target: { working: true, oid: HEAD, head: { oid: HEAD, branch: "main" } },
    refs: [
      { name: "main", kind: "branch" },
      { name: "v1.0", kind: "tag" },
    ],
    changes: [],
    generation: "srv/1",
    version: "0.2.1",
    ...overrides,
  };
}

function fixedView(overrides: Partial<ViewPayload> = {}): ViewPayload {
  return workingView({
    target: { working: false, oid: OTHER, head: { oid: HEAD, branch: "main" } },
    generation: "srv/2",
    ...overrides,
  });
}

function fileContent(path: string, text = `// ${path}\n`): FileContent {
  return { path, text, size: text.length };
}

function renameDiff(): DiffResult {
  return {
    files: [
      {
        path: "src/new.ts",
        oldPath: "src/old.ts",
        kind: "renamed",
        hunks: [
          {
            oldStart: 1,
            oldCount: 2,
            newStart: 1,
            newCount: 2,
            lines: [
              { kind: "context", text: "same", oldLine: 1, newLine: 1 },
              { kind: "deleted", text: "before", oldLine: 2, newLine: 0 },
              { kind: "added", text: "after", oldLine: 0, newLine: 2 },
            ],
          },
        ],
      },
    ],
  };
}

function harness() {
  const view = vi.fn<(query: SelectorParams, signal?: AbortSignal) => Promise<ViewPayload>>();
  const tree =
    vi.fn<(query: TreeQuery, signal?: AbortSignal) => Promise<{ nodes: readonly FileNode[] }>>();
  const history = vi.fn<(query: HistoryQuery, signal?: AbortSignal) => Promise<HistoryPayload>>();
  const file = vi.fn<(query: FileQuery, signal?: AbortSignal) => Promise<FileContent>>();
  const diff = vi.fn<(query: DiffQuery, signal?: AbortSignal) => Promise<DiffResult>>();
  const search = vi.fn<(query: SearchQuery, signal?: AbortSignal) => Promise<SearchResult>>();

  view.mockImplementation(async () => workingView());
  tree.mockImplementation(async ({ dir }) => ({
    nodes: dir === "" ? rootNodes : dir === "src" ? srcNodes : [],
  }));
  history.mockImplementation(async () => ({ commits: [commit], hasMore: false, total: 1 }));
  file.mockImplementation(async ({ path }) => fileContent(path));
  diff.mockImplementation(async () => ({ files: renameDiff().files }));
  search.mockImplementation(async () => ({ files: [], truncated: false }));

  const client: ApiClient = {
    view,
    tree,
    history,
    file,
    diff,
    search,
    changeStats: async () => ({}),
  };
  return { client, view, tree, history, file, diff, search };
}

class FakeSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  close = vi.fn();
}

function setLocation(path: string) {
  window.history.replaceState(null, "", path);
}

beforeEach(() => {
  setLocation("/");
  document.title = "gitto";
});

afterEach(() => {
  cleanup();
  setLocation("/");
  vi.restoreAllMocks();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("repository route", () => {
  it("shows file counts, group line totals, and the overall line total", async () => {
    setLocation(WORKSPACE);
    const { client, view } = harness();
    view.mockResolvedValue(
      workingView({
        changes: [
          ...tracked,
          { path: "src/main.ts", kind: "modified", comparison: "unstaged" },
          { path: "notes.txt", kind: "untracked", comparison: "untracked" },
          { path: "image.bin", kind: "untracked", comparison: "untracked" },
        ],
      }),
    );
    const stats = deferred<ChangeStats>();
    const readStats = vi.fn(() => stats.promise);
    render(<App createClient={() => ({ ...client, changeStats: readStats })} />);

    const pane = await screen.findByRole("complementary", { name: "Changed files" });
    const rows = within(pane).getAllByRole("button", { name: /^src\/main\.ts diff/ });
    const heading = within(pane).getByRole("heading", { name: "Changes" }).parentElement!;
    expect(within(heading).getByText("3")).toBeVisible();
    await act(async () =>
      stats.resolve({
        staged: { "src/main.ts": { additions: 1, deletions: 3 } },
        unstaged: { "src/main.ts": { additions: 4, deletions: 2 } },
        untracked: {
          "notes.txt": { additions: 6, deletions: 0 },
          "image.bin": { additions: 0, deletions: 0, binary: true },
        },
      }),
    );

    expect(within(rows[0]).getByText("+ 1")).toBeVisible();
    expect(within(rows[1]).getByText("− 2")).toBeVisible();
    expect(within(heading).getByText("+ 11")).toBeVisible();
    expect(within(heading).getByText("− 5")).toBeVisible();
    const trackedSummary = within(pane).getByText("Tracked").closest("summary")!;
    await userEvent.setup().click(trackedSummary);
    expect(within(trackedSummary).getByText("+ 5")).toBeVisible();
    expect(within(pane).getByText("Untracked").closest("summary")).toHaveTextContent("+ 6");
    expect(within(pane).getByText("Binary")).toBeVisible();
  });

  it("marks the checked out branch separately from the selected revision", async () => {
    setLocation(WORKSPACE);
    const user = userEvent.setup();
    const { client, view } = harness();
    view.mockImplementation(async ({ kind }) =>
      kind === "tag"
        ? fixedView({
            refs: [
              { name: "main", kind: "branch" },
              { name: "main", kind: "tag" },
            ],
          })
        : workingView({
            refs: [
              { name: "main", kind: "branch" },
              { name: "main", kind: "tag" },
            ],
          }),
    );
    render(<App createClient={() => client} />);

    await user.click(await screen.findByRole("button", { name: "Revision: main" }));
    const branch = screen.getByRole("button", { name: "main Checked out" });
    expect(branch).toHaveAttribute("aria-current", "true");
    await user.click(screen.getByRole("tab", { name: "Tags" }));
    await user.click(screen.getByRole("button", { name: "main" }));
    expect(new URLSearchParams(location.search).get("rev")).toBe("tag:main");

    await user.click(await screen.findByRole("button", { name: "Revision: tag: main" }));
    await user.click(screen.getByRole("tab", { name: "Branches" }));
    const checkedOut = screen.getByRole("button", { name: "main Checked out" });
    expect(checkedOut).not.toHaveAttribute("aria-current");
    await user.click(checkedOut);
    expect(new URLSearchParams(location.search).get("rev")).toBe("branch:main");
  });

  it.each([
    {
      title: "an unborn checkout",
      view: workingView({
        target: { working: true, oid: "", head: { oid: "", branch: "main" } },
        refs: [],
      }),
      label: "main",
      row: "main Checked out",
    },
    {
      title: "a detached checkout",
      view: workingView({ target: { working: true, oid: HEAD, head: { oid: HEAD, branch: "" } } }),
      label: "Detached · aaaaaaaa",
      row: "Detached · aaaaaaaa",
    },
    {
      title: "a bare repository",
      view: workingView({
        bare: true,
        target: { working: false, oid: HEAD, head: { oid: HEAD, branch: "main" } },
      }),
      label: "main",
      row: "main",
    },
  ])("shows the current revision for $title", async ({ view: payload, label, row }) => {
    setLocation(WORKSPACE);
    const { client, view } = harness();
    view.mockResolvedValue(payload);
    render(<App createClient={() => client} />);

    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: `Revision: ${label}` }));
    expect(screen.getByRole("button", { name: row })).toHaveAttribute("aria-current", "true");
  });

  it("uses the repository name in the tab title until the repository closes", async () => {
    setLocation(`${WORKSPACE}?rev=HEAD`);
    const { client, view } = harness();
    view.mockResolvedValue(workingView({ name: "sample-repo" }));
    render(<App createClient={() => client} />);

    expect(document.title).toBe("gitto");
    await waitFor(() => expect(document.title).toBe("sample-repo | gitto"));

    await userEvent.setup().click(screen.getByRole("button", { name: "Close repository" }));
    expect(document.title).toBe("gitto");
  });

  it("shows the gitto . usage on the empty root page", () => {
    const createClient = vi.fn();
    render(<App createClient={createClient} />);

    expect(screen.getByText("No repository open")).toBeInTheDocument();
    expect(screen.getByText(/gitto \./)).toBeInTheDocument();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("offers Retry and Close when the first overview fails", async () => {
    setLocation(`${WORKSPACE}?rev=HEAD`);
    const { client, view } = harness();
    view.mockRejectedValueOnce(new Error("backend unavailable"));
    render(<App createClient={() => client} />);

    const user = userEvent.setup();
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByText("backend unavailable")).toBeInTheDocument();
    await user.click(retry);

    expect(await screen.findByText("README.md")).toBeInTheDocument();
  });

  it("closes to the root page and replaces the route", async () => {
    setLocation(`${WORKSPACE}?rev=HEAD`);
    const { client, view } = harness();
    view.mockRejectedValue(new Error("no daemon"));
    render(<App createClient={() => client} />);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Close repository" }));

    expect(window.location.pathname).toBe("/");
    expect(screen.getByText("No repository open")).toBeInTheDocument();
  });
});

describe("tab layout", () => {
  it("keeps the original pane order and the compact footer", async () => {
    setLocation(`${WORKSPACE}?rev=HEAD`);
    const { client, view } = harness();
    view.mockResolvedValue(workingView({ changes: tracked }));
    render(<App createClient={() => client} />);

    const files = await screen.findByRole("complementary", { name: "File tree" });
    const viewer = screen.getByRole("region", { name: "Repository content" });
    const changes = screen.getByRole("complementary", { name: "Changed files" });
    const historyList = screen.getByRole("complementary", { name: "Commit history" });
    const panes = [files, viewer, changes, historyList];

    expect(panes.every((pane) => pane.parentElement === files.parentElement)).toBe(true);
    for (let index = 1; index < panes.length; index++) {
      expect(panes[index - 1].compareDocumentPosition(panes[index])).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    }

    expect(screen.getByTitle("/tmp/gitto")).toHaveClass("repo-path");
    expect(screen.getByText("HEAD · main · aaaaaaaa")).toHaveClass("repo-revision");
    expect(screen.getByText("Gitto")).toBeInTheDocument();
    expect(screen.getByText("v0.2.1")).toBeInTheDocument();
    expect(
      screen.getByRole("complementary", { name: "File tree" }).querySelectorAll(".tree-row"),
    ).toHaveLength(rootNodes.length);
  });

  it("renders dev version without a leading v prefix", async () => {
    setLocation(`${WORKSPACE}?rev=HEAD`);
    const { client, view } = harness();
    view.mockResolvedValue(workingView({ version: "dev" }));
    render(<App createClient={() => client} />);

    expect(await screen.findByText("dev")).toBeInTheDocument();
  });
});

describe("browsing", () => {
  it("opens a worktree file from Files, expanding its parent and revealing the Viewer", async () => {
    setLocation(`${WORKSPACE}?rev=HEAD`);
    const { client, tree, file } = harness();
    render(<App createClient={() => client} />);

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "src" }));
    await waitFor(() =>
      expect(tree).toHaveBeenCalledWith(expect.objectContaining({ dir: "src" }), expect.anything()),
    );

    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });

    await user.click(await screen.findByRole("button", { name: "main.ts" }));

    const params = new URLSearchParams(window.location.search);
    expect(params.get("view")).toBe("file");
    expect(params.get("path")).toBe("src/main.ts");
    expect(params.get("compare")).toBe("worktree");
    await waitFor(() =>
      expect(file).toHaveBeenCalledWith(
        expect.objectContaining({ path: "src/main.ts", compare: "worktree", working: true }),
        expect.anything(),
      ),
    );
    expect(await screen.findByRole("heading", { name: "src/main.ts" })).toBeInTheDocument();
    expect(screen.queryByText("HEAD → disk")).not.toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it("keeps the rename and the old side when a diff line opens the file", async () => {
    setLocation(
      `${WORKSPACE}?rev=commit:${OTHER}&view=diff&path=src/new.ts&oldPath=src/old.ts` +
        "&compare=committed",
    );
    const { client, view, file } = harness();
    view.mockResolvedValue(fixedView());
    render(<App createClient={() => client} />);

    await userEvent.setup().click(await screen.findByRole("row", { name: "Deleted line 2" }));

    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      expect(params.get("view")).toBe("file");
      expect(params.get("path")).toBe("src/new.ts");
      expect(params.get("oldPath")).toBe("src/old.ts");
      expect(params.get("side")).toBe("old");
      expect(params.get("line")).toBe("2");
      expect(params.get("compare")).toBe("committed");
    });
    expect(file).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "src/new.ts",
        oldPath: "src/old.ts",
        side: "old",
        compare: "committed",
        working: false,
        oid: OTHER,
      }),
      expect.anything(),
    );
  });

  it("restores the URL selection on popstate", async () => {
    setLocation(`${WORKSPACE}?view=file&path=README.md&compare=worktree`);
    const { client } = harness();
    render(<App createClient={() => client} />);

    expect(await screen.findByRole("heading", { name: "README.md" })).toBeInTheDocument();

    setLocation(`${WORKSPACE}`);
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    expect(await screen.findByText("Open a file")).toBeInTheDocument();
  });

  it("restores the file when popstate crosses from worktree to fixed history", async () => {
    setLocation(`${WORKSPACE}?view=file&path=README.md&compare=worktree`);
    const { client, view, file } = harness();
    view.mockImplementation(async ({ kind }) => (kind === "commit" ? fixedView() : workingView()));
    render(<App createClient={() => client} />);
    expect(await screen.findByRole("heading", { name: "README.md" })).toBeInTheDocument();

    setLocation(
      `${WORKSPACE}?rev=commit:${OTHER}&view=file&path=src%2Fmain.ts&compare=committed&line=2`,
    );
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(await screen.findByRole("heading", { name: "src/main.ts" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "main.ts" })).toBeInTheDocument();
    expect(file).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: "src/main.ts", oid: OTHER, working: false }),
      expect.anything(),
    );
    expect(new URLSearchParams(window.location.search).get("line")).toBe("2");
  });

  it("carries the old path from a rename in the whole commit diff", async () => {
    setLocation(`${WORKSPACE}?rev=commit:${OTHER}&view=diff&compare=committed`);
    const { client, view, file } = harness();
    view.mockResolvedValue(fixedView());
    render(<App createClient={() => client} />);
    await userEvent.setup().click(await screen.findByRole("row", { name: "Deleted line 2" }));

    await waitFor(() => {
      expect(file).toHaveBeenCalledWith(
        expect.objectContaining({ path: "src/new.ts", oldPath: "src/old.ts", side: "old" }),
        expect.anything(),
      );
    });
    expect(new URLSearchParams(window.location.search).get("oldPath")).toBe("src/old.ts");
  });

  it("replaces Loading… with the error and a retry when a folder read fails", async () => {
    setLocation(`${WORKSPACE}?rev=HEAD`);
    const { client, tree } = harness();
    render(<App createClient={() => client} />);

    expect(await screen.findByRole("button", { name: "README.md" })).toBeInTheDocument();
    const files = screen.getByRole("complementary", { name: "File tree" });
    tree.mockRejectedValue(new Error("tree read failed"));
    await userEvent.setup().click(within(files).getByRole("button", { name: "src" }));

    expect(await within(files).findByRole("alert")).toHaveTextContent("tree read failed");
    expect(within(files).queryByText("Loading…")).not.toBeInTheDocument();

    tree.mockImplementation(async ({ dir }) => ({
      nodes: dir === "" ? rootNodes : dir === "src" ? srcNodes : [],
    }));
    await userEvent.setup().click(within(files).getByRole("button", { name: "Retry" }));

    expect(await within(files).findByRole("button", { name: "main.ts" })).toBeInTheDocument();
    expect(within(files).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(files).queryByText("Loading…")).not.toBeInTheDocument();
  });
});

describe("progressive loading", () => {
  it("keeps unstaged line counts visible until refreshed counts arrive", async () => {
    setLocation(WORKSPACE);
    const { client, view } = harness();
    const source = new FakeSource();
    const changes = [{ ...tracked[0], comparison: "unstaged" }];
    const next = deferred<ChangeStats>();
    const readStats = vi
      .fn<ApiClient["changeStats"]>()
      .mockResolvedValueOnce({ unstaged: { "src/main.ts": { additions: 3, deletions: 1 } } })
      .mockReturnValueOnce(next.promise);
    view.mockResolvedValue(workingView({ changes }));
    render(
      <App
        createClient={() => ({ ...client, changeStats: readStats })}
        createSource={() => source as unknown as EventSource}
      />,
    );

    const pane = await screen.findByRole("complementary", { name: "Changed files" });
    const heading = within(pane).getByRole("heading", { name: "Changes" }).parentElement!;
    const row = within(pane).getByRole("button", { name: /^src\/main\.ts diff/ });
    const total = await within(heading).findByText("+ 3");
    const fileCount = within(row).getByText("+ 3");

    view.mockResolvedValue(workingView({ changes, generation: "srv/2" }));
    act(() => source.onmessage?.(new MessageEvent("message", { data: '{"generation":"srv/2"}' })));
    await waitFor(() => expect(readStats).toHaveBeenCalledTimes(2));
    expect(total).toBeVisible();
    expect(fileCount).toBeVisible();

    await act(async () =>
      next.resolve({ unstaged: { "src/main.ts": { additions: 6, deletions: 2 } } }),
    );
    expect(within(heading).getByText("+ 6")).toBeVisible();
    expect(within(row).getByText("+ 6")).toBeVisible();
  });

  it("shows Files and Changes before a slow whole commit diff arrives", async () => {
    setLocation(`${WORKSPACE}?rev=commit:${OTHER}&view=diff&compare=committed`);
    const { client, view, diff } = harness();
    view.mockResolvedValue(
      fixedView({
        changes: [{ path: "src/main.ts", kind: "modified", comparison: "committed" }],
      }),
    );
    const slow = deferred<DiffResult>();
    diff.mockImplementation(async () => slow.promise);
    render(<App createClient={() => client} />);

    expect(await screen.findByRole("button", { name: "README.md" })).toBeInTheDocument();
    const changes = screen.getByRole("complementary", { name: "Changed files" });
    expect(within(changes).getByRole("button", { name: /src\/main\.ts/ })).toBeInTheDocument();

    const viewer = screen.getByRole("region", { name: "Repository content" });
    expect(viewer).toHaveAttribute("aria-busy", "true");
    expect(within(viewer).getByRole("status")).toHaveTextContent("Loading…");
    expect(within(viewer).queryByText("1 file")).not.toBeInTheDocument();

    await act(async () => slow.resolve(renameDiff()));

    expect(await within(viewer).findByText("1 file")).toBeInTheDocument();
    expect(within(viewer).getByRole("row", { name: "Deleted line 2" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Repository content" })).toHaveAttribute(
      "aria-busy",
      "false",
    );
  });
});

describe("revision selection", () => {
  it("reopens the selected commit diff if reloaded before the commit is read", async () => {
    setLocation(`${WORKSPACE}?rev=HEAD`);
    const { client, view } = harness();
    const pending = deferred<ViewPayload>();
    view.mockImplementation(async ({ kind }) =>
      kind === "commit" ? pending.promise : workingView(),
    );
    const app = render(<App createClient={() => client} />);
    await userEvent.setup().click(await screen.findByRole("button", { name: /Fix the bug/ }));
    expect(new URLSearchParams(window.location.search).get("rev")).toBe(`commit:${OTHER}`);

    app.unmount();
    pending.resolve(fixedView());
    render(<App createClient={() => client} />);

    expect(
      await screen.findByRole("heading", { name: `${OTHER.slice(0, 8)} changes` }),
    ).toBeInTheDocument();
  });

  it("shows the branch tree before showing changes for the selected commit", async () => {
    setLocation(WORKSPACE);
    const user = userEvent.setup();
    const { client, view, tree, diff } = harness();
    tree.mockImplementation(async ({ dir, changes }) => ({
      nodes: (dir === "src" ? srcNodes : rootNodes).map((node) =>
        changes !== false && (node.path === "src" || node.path === "src/main.ts")
          ? { ...node, change: "modified" }
          : node,
      ),
    }));
    const refs = [
      { name: "main", kind: "branch" },
      { name: "feature", kind: "branch" },
    ] as const;
    view.mockImplementation(async ({ kind, name }) =>
      kind === "commit"
        ? fixedView({
            refs,
            changes: [{ path: "src/main.ts", kind: "modified", comparison: "committed" }],
          })
        : kind === "branch" && name === "feature"
          ? fixedView({ refs })
          : workingView({ refs, changes: tracked }),
    );
    render(<App createClient={() => client} />);

    const files = await screen.findByRole("complementary", { name: "File tree" });
    const folder = within(files).getByRole("button", { name: /^src$/ });
    expect(folder).toHaveAttribute("data-change", "modified");
    await user.click(await screen.findByRole("button", { name: "Revision: main" }));
    await user.click(screen.getByRole("button", { name: "feature" }));
    const changes = screen.getByRole("complementary", { name: "Changed files" });
    expect(await within(changes).findByText("No commit selected")).toBeInTheDocument();
    expect(within(changes).queryByRole("button", { name: /main\.ts/ })).not.toBeInTheDocument();
    expect(folder).not.toHaveAttribute("data-change");
    await user.click(folder);
    expect(await within(files).findByRole("button", { name: "main.ts" })).not.toHaveAttribute(
      "data-change",
    );
    expect(await screen.findByText("Open a file")).toBeInTheDocument();
    const params = new URLSearchParams(window.location.search);
    expect(params.get("rev")).toBe("branch:feature");
    expect(params.has("view")).toBe(false);
    expect(diff).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Fix the bug/ }));
    expect(await within(changes).findByRole("button", { name: /main\.ts/ })).toBeInTheDocument();
    expect(folder).toHaveAttribute("data-change", "modified");
    expect(within(files).getByRole("button", { name: "main.ts" })).toHaveAttribute(
      "data-change",
      "modified",
    );
    expect(
      await screen.findByRole("heading", { name: `${OTHER.slice(0, 8)} changes` }),
    ).toBeInTheDocument();
  });

  it("freezes the history origin and shows the whole commit diff", async () => {
    setLocation(`${WORKSPACE}?rev=HEAD`);
    const { client, view, history, diff } = harness();
    history.mockResolvedValue({ commits: [commit], hasMore: true, total: 72 });
    view.mockImplementation(async (query) =>
      query.kind === "commit"
        ? fixedView({
            changes: [{ path: "src/main.ts", kind: "modified", comparison: "committed" }],
          })
        : workingView(),
    );
    render(<App createClient={() => client} />);

    const commitsHeading = await screen.findByRole("complementary", { name: "Commit history" });
    expect(await within(commitsHeading).findByText("72")).toBeInTheDocument();
    await userEvent.setup().click(await screen.findByRole("button", { name: /Fix the bug/ }));

    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      expect(params.get("rev")).toBe(`commit:${OTHER}`);
      expect(params.get("history")).toBe(HEAD);
      expect(params.get("view")).toBe("diff");
      expect(params.get("compare")).toBe("committed");
      expect(params.has("path")).toBe(false);
    });
    expect(diff).toHaveBeenCalledWith(
      expect.objectContaining({
        compare: "committed",
        path: undefined,
        working: false,
        oid: OTHER,
      }),
      expect.anything(),
    );
    expect(await screen.findByText("1 file")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: `${OTHER.slice(0, 8)} changes` }),
    ).toBeInTheDocument();
    expect(screen.getByText("Commit")).toBeInTheDocument();
    expect(within(commitsHeading).getByText("72")).toBeInTheDocument();
  });

  it("returns to the history branch at its latest tip and clears the Viewer", async () => {
    const tip = "c".repeat(40);
    setLocation(`${WORKSPACE}?rev=branch:feature`);
    const { client, view, history, diff } = harness();
    view.mockResolvedValue(fixedView());
    history.mockImplementation(async ({ oid }) => ({
      commits: oid === tip ? [{ ...commit, oid: tip, subject: "New tip" }, commit] : [commit],
      total: oid === tip ? 2 : 1,
      hasMore: false,
    }));
    const app = render(<App createClient={() => client} />);

    await userEvent.setup().click(await screen.findByRole("button", { name: /Fix the bug/ }));
    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get("rev")).toBe(`commit:${OTHER}`),
    );
    app.unmount();
    render(<App createClient={() => client} />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "README.md" }));
    await screen.findByRole("heading", { name: "README.md" });
    expect(new URLSearchParams(window.location.search).get("historyBranch")).toBe("feature");
    view.mockImplementation(async (query) =>
      query.kind === "branch" && query.name === "feature"
        ? fixedView({ target: { working: false, oid: tip, head: { oid: HEAD, branch: "main" } } })
        : fixedView(),
    );
    await userEvent.setup().click(await screen.findByRole("button", { name: "Back to branch" }));

    const params = new URLSearchParams(window.location.search);
    expect(params.get("rev")).toBe("branch:feature");
    expect(params.has("view")).toBe(false);
    expect(params.has("compare")).toBe(false);
    expect(params.has("path")).toBe(false);
    expect(await screen.findByRole("button", { name: /New tip/ })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByText("Open a file")).toBeInTheDocument();
    expect(diff).not.toHaveBeenCalledWith(expect.objectContaining({ oid: tip }), expect.anything());
  });

  it("hides Back to branch for commit links without a branch", async () => {
    setLocation(`${WORKSPACE}?rev=commit:${OTHER}&history=${HEAD}`);
    const { client, view } = harness();
    view.mockResolvedValue(fixedView());
    render(<App createClient={() => client} />);

    await screen.findByRole("button", { name: /Fix the bug/ });
    expect(screen.queryByRole("button", { name: "Back to branch" })).not.toBeInTheDocument();
  });

  it("replaces an expression with its commit without pushing a history entry", async () => {
    setLocation(`${WORKSPACE}?rev=release&view=file&path=README.md&compare=worktree`);
    const { client, view, file } = harness();
    view.mockResolvedValue(fixedView());
    const push = vi.spyOn(window.history, "pushState");
    render(<App createClient={() => client} />);

    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      expect(params.get("rev")).toBe(`commit:${OTHER}`);
      expect(params.get("compare")).toBe("committed");
    });
    expect(push).not.toHaveBeenCalled();
    expect(file).toHaveBeenCalledWith(
      expect.objectContaining({ compare: "committed", path: "README.md", working: false }),
      expect.anything(),
    );
    expect(await screen.findByRole("heading", { name: "README.md" })).toBeInTheDocument();
  });
});

describe("refresh and connection", () => {
  it("reuses the whole commit diff until the selected ref points to another commit", async () => {
    setLocation(`${WORKSPACE}?rev=branch:main&view=diff&compare=committed`);
    const { client, view, diff } = harness();
    const source = new FakeSource();
    view.mockResolvedValue(fixedView());
    render(
      <App createClient={() => client} createSource={() => source as unknown as EventSource} />,
    );
    expect(await screen.findByRole("row", { name: "Deleted line 2" })).toBeInTheDocument();

    view.mockResolvedValue(fixedView({ name: "metadata refreshed", generation: "srv/3" }));
    await act(async () =>
      source.onmessage?.(new MessageEvent("message", { data: '{"generation":"srv/3"}' })),
    );
    expect(screen.getByText("metadata refreshed")).toBeInTheDocument();
    expect(diff).toHaveBeenCalledTimes(1);

    const next = fixedView();
    view.mockResolvedValue({
      ...next,
      generation: "srv/4",
      target: { ...next.target, oid: HEAD },
    });
    await act(async () =>
      source.onmessage?.(new MessageEvent("message", { data: '{"generation":"srv/4"}' })),
    );
    expect(diff).toHaveBeenCalledTimes(2);
    expect(diff).toHaveBeenLastCalledWith(
      expect.objectContaining({ oid: HEAD }),
      expect.anything(),
    );
  });

  it("reloads the overview when a read reports a stale generation", async () => {
    setLocation(`${WORKSPACE}?view=file&path=README.md&compare=worktree`);
    const { client, view, file } = harness();
    let attempt = 0;
    view.mockImplementation(async () => workingView({ generation: `srv/${++attempt}` }));
    file
      .mockRejectedValueOnce(new ApiError(409, "stale"))
      .mockImplementation(async ({ path }) => fileContent(path));
    render(<App createClient={() => client} />);

    expect(await screen.findByText("// README.md")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "README.md" })).toBeInTheDocument();
    expect(view).toHaveBeenCalledTimes(2);
    expect(file).toHaveBeenCalledTimes(2);
  });

  it("ignores a slow response for a selection that is no longer current", async () => {
    setLocation(`${WORKSPACE}`);
    const { client, file } = harness();
    const slow = deferred<FileContent>();
    file
      .mockImplementationOnce(async () => slow.promise)
      .mockImplementation(async ({ path }) => fileContent(path));
    render(<App createClient={() => client} />);

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "README.md" }));
    await user.click(screen.getByRole("button", { name: "NOTES.md" }));
    slow.resolve(fileContent("README.md", "STALE CONTENT"));

    expect(await screen.findByRole("heading", { name: "NOTES.md" })).toBeInTheDocument();
    expect(screen.queryByText(/STALE CONTENT/)).not.toBeInTheDocument();
  });

  it("keeps the last successful view and shows a refresh failure inline", async () => {
    setLocation(`${WORKSPACE}?view=file&path=README.md&compare=worktree`);
    const { client, file } = harness();
    render(<App createClient={() => client} />);

    expect(await screen.findByRole("heading", { name: "README.md" })).toBeInTheDocument();

    file.mockRejectedValue(new Error("refresh failed"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(await screen.findByRole("alert")).toHaveTextContent("refresh failed");
    expect(screen.getByRole("heading", { name: "README.md" })).toBeInTheDocument();
  });

  it("shows reconnecting and refreshes when the stream reopens or reports a generation", async () => {
    setLocation(`${WORKSPACE}`);
    const { client, view } = harness();
    const source = new FakeSource();
    render(
      <App createClient={() => client} createSource={() => source as unknown as EventSource} />,
    );

    expect(await screen.findByRole("button", { name: "README.md" })).toBeInTheDocument();
    const initialViews = view.mock.calls.length;

    act(() => source.onerror?.());
    expect(screen.getByRole("status")).toHaveTextContent("Connection lost");

    act(() => source.onopen?.());
    expect(screen.queryByText(/Connection lost/)).not.toBeInTheDocument();
    await waitFor(() => expect(view.mock.calls.length).toBeGreaterThan(initialViews));

    const afterOpen = view.mock.calls.length;
    act(() =>
      source.onmessage?.(
        new MessageEvent("message", { data: JSON.stringify({ generation: "srv/9" }) }),
      ),
    );
    await waitFor(() => expect(view.mock.calls.length).toBeGreaterThan(afterOpen));
  });

  it("refreshes the checkout marker when opening the picker from a fixed commit", async () => {
    setLocation(`${WORKSPACE}?rev=commit:${OTHER}`);
    const user = userEvent.setup();
    const { client, view } = harness();
    const source = new FakeSource();
    view.mockResolvedValue(fixedView());
    render(
      <App createClient={() => client} createSource={() => source as unknown as EventSource} />,
    );
    const trigger = await screen.findByRole("button", { name: "Revision: commit bbbbbbbb" });

    function checkout(branch: string) {
      view.mockResolvedValue(
        fixedView({
          target: { working: false, oid: OTHER, head: { oid: HEAD, branch } },
        }),
      );
    }

    checkout("feature");
    await user.click(trigger);
    expect(await screen.findByRole("button", { name: "feature Checked out" })).toBeInTheDocument();

    checkout("next");
    act(() =>
      source.onmessage?.(
        new MessageEvent("message", { data: JSON.stringify({ generation: "srv/3" }) }),
      ),
    );
    expect(await screen.findByRole("button", { name: "next Checked out" })).toBeInTheDocument();
    expect(new URLSearchParams(location.search).get("rev")).toBe(`commit:${OTHER}`);
  });

  it("leaves a fixed commit alone when the worktree changes", async () => {
    setLocation(`${WORKSPACE}?rev=commit:${OTHER}&view=diff&compare=committed`);
    const { client, view, diff } = harness();
    const source = new FakeSource();
    view.mockResolvedValue(fixedView());
    render(
      <App createClient={() => client} createSource={() => source as unknown as EventSource} />,
    );
    expect(await screen.findByRole("row", { name: "Deleted line 2" })).toBeInTheDocument();

    const slow = deferred<ViewPayload>();
    view.mockImplementationOnce(async () => slow.promise);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(view).toHaveBeenCalledTimes(2));
    const inFlight = view.mock.calls[1][1];

    await act(async () =>
      source.onmessage?.(
        new MessageEvent("message", { data: JSON.stringify({ generation: "srv/3" }) }),
      ),
    );

    expect(view).toHaveBeenCalledTimes(2);
    expect(inFlight?.aborted).toBe(false);
    expect(diff).toHaveBeenCalledTimes(1);

    await act(async () => slow.resolve(fixedView({ generation: "srv/3" })));
    expect(await screen.findByRole("row", { name: "Deleted line 2" })).toBeInTheDocument();
    expect(diff).toHaveBeenCalledTimes(1);
  });
});

describe("browse selections", () => {
  it("opens a conflicted change as the versioned file view", async () => {
    setLocation(`${WORKSPACE}`);
    const { client, view } = harness();
    view.mockResolvedValue(
      workingView({
        changes: [{ path: "src/main.ts", kind: "conflicted", comparison: "conflict" }],
      }),
    );
    render(<App createClient={() => client} />);

    const changes = await screen.findByRole("complementary", { name: "Changed files" });
    await userEvent.setup().click(within(changes).getByRole("button", { name: /src\/main\.ts/ }));

    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      expect(params.get("view")).toBe("file");
      expect(params.get("compare")).toBe("conflict");
      expect(params.get("path")).toBe("src/main.ts");
    });
  });
});
