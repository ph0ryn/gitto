import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vite-plus/test";

import App from "./app";
import { installFetch, registerCleanup, status } from "./appTestSetup";
import { MAX_HIGHLIGHT_BYTES } from "./syntaxHighlight";

import type {} from "./fileTree";

describe("App viewer", () => {
  registerCleanup();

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
    const content = `const name = "${"語".repeat(90000)}";\n`;
    expect(new TextEncoder().encode(content).length).toBeGreaterThan(MAX_HIGHLIGHT_BYTES);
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
});
