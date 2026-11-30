import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vite-plus/test";

import App from "./app";
import {
  installFetch,
  registerCleanup,
  repo,
  response,
  status,
  tree,
  type TestStatus,
} from "./appTestSetup";

import type {} from "./fileTree";

describe("App file tree", () => {
  registerCleanup();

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
      fireEvent(window, new Event("focus"));
    });
    await waitFor(() =>
      expect(within(files).getByRole("button", { name: "new.ts" })).toBeVisible(),
    );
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
      fireEvent(window, new Event("focus"));
    });
    await waitFor(() =>
      expect(within(files).getByRole("button", { name: "new.ts" })).toHaveAttribute(
        "data-change",
        "added",
      ),
    );
    const added = within(files).getByRole("button", { name: "new.ts" });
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
});
