import "@testing-library/jest-dom/vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vite-plus/test";

import App from "./app";
import {
  diffFile,
  hunk,
  installFetch,
  registerCleanup,
  repo,
  response,
  status,
  tree,
} from "./appTestSetup";

import type {} from "./fileTree";

describe("App preview", () => {
  registerCleanup();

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
              ? {
                  entry: { name: "next.ts", path: "next.ts", kind: "blob", size: 5 },
                  path: "next.ts",
                  kind: "text",
                  content: "next\n",
                  size: 5,
                  removed: false,
                  changes: [],
                  changesTruncated: false,
                }
              : {
                  files: [
                    diffFile("next.ts", {
                      hunks: [
                        hunk(1, 1, [
                          ["deleted", "old"],
                          ["added", "next"],
                        ]),
                      ],
                    }),
                  ],
                  truncated: false,
                },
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
                ? {
                    entry: { name: "next.ts", path: "next.ts", kind: "blob", size: 9 },
                    path: "next.ts",
                    kind: "text",
                    content: "obsolete\n",
                    size: 9,
                    removed: false,
                    changes: [],
                    changesTruncated: false,
                  }
                : {
                    files: [
                      diffFile("next.ts", {
                        hunks: [
                          hunk(1, 1, [
                            ["deleted", "old"],
                            ["added", "obsolete"],
                          ]),
                        ],
                      }),
                    ],
                    truncated: false,
                  },
            fails ? 500 : 200,
          ),
        );
      });

      expect(content.innerHTML).toBe(snapshot);
      expect(content).toHaveAttribute("aria-busy", "false");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );
});
