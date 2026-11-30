import "@testing-library/jest-dom/vitest";
import { icons } from "@iconify-json/catppuccin";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vite-plus/test";

import App from "./app";
import { installFetch, registerCleanup, repo, status } from "./appTestSetup";

import type {} from "./fileTree";

describe("App changes", () => {
  registerCleanup();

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
});
