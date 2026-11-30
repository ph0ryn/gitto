import "@testing-library/jest-dom/vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vite-plus/test";

import App from "./app";
import { installFetch, registerCleanup, commits, repo, response, tree } from "./appTestSetup";
import favicon from "./assets/favicon.ico";

import type {} from "./fileTree";

describe("App", () => {
  registerCleanup();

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
