import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ViewerPane } from "./viewerPane";

import type { DiffResult, FileContent, SearchResult, ViewerPaneProps } from "./viewerPane";

const scrollIntoView = vi.fn();

beforeEach(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
  });
});

afterEach(() => {
  cleanup();
  scrollIntoView.mockReset();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

function props(overrides: Partial<ViewerPaneProps> = {}): ViewerPaneProps {
  return {
    view: "",
    query: "",
    loading: false,
    onClose: vi.fn(),
    onSearch: vi.fn(),
    onOpenLine: vi.fn(),
    onShowDiff: vi.fn(),
    onShowFile: vi.fn(),
    ...overrides,
  };
}

function renderPane(overrides: Partial<ViewerPaneProps> = {}) {
  return render(<ViewerPane {...props(overrides)} />);
}

function fileContent(overrides: Partial<FileContent> = {}): FileContent {
  return { path: "src/main.ts", text: "const a = 1;\nconst b = 2;\n", size: 28, ...overrides };
}

describe("ViewerPane heading", () => {
  it("shows the split path without comparison notation", () => {
    renderPane({
      path: "src/main.ts",
      view: "file",
      content: fileContent(),
    });

    const heading = screen.getByRole("heading", { name: "src/main.ts" });
    expect(within(heading).getByText("src/")).toHaveClass("viewer-directory");
    expect(within(heading).getByText("main.ts")).toHaveClass("viewer-filename");
    expect(screen.queryByText("HEAD → disk")).not.toBeInTheDocument();
  });

  it("closes the view and only offers the close button for one", async () => {
    const onClose = vi.fn();
    const { rerender } = renderPane({ view: "", onClose });
    expect(screen.queryByRole("button", { name: "Close view" })).not.toBeInTheDocument();

    rerender(<ViewerPane {...props({ view: "file", path: "a.txt", onClose })} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Close view" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the header controls disabled while loading", () => {
    renderPane({ view: "file", path: "a.txt", loading: true });

    expect(screen.getByRole("button", { name: "Close view" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Search" })).toBeDisabled();
  });
});

describe("ViewerPane search field", () => {
  it("toggles the field and focuses it", async () => {
    const user = userEvent.setup();
    renderPane();
    expect(screen.queryByRole("search")).not.toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: "Search" });
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const input = screen.getByRole("searchbox", { name: "Search repository" });
    expect(input).toHaveFocus();
    expect(document.activeElement).toBe(input);

    await user.click(toggle);
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
  });

  it("submits the typed query on Enter without closing the field", async () => {
    const user = userEvent.setup();
    const onSearch = vi.fn();
    renderPane({ onSearch });

    await user.click(screen.getByRole("button", { name: "Search" }));
    await user.type(screen.getByRole("searchbox", { name: "Search repository" }), "needle{Enter}");

    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(onSearch).toHaveBeenCalledWith("needle");
    expect(screen.getByRole("search")).toBeInTheDocument();
  });

  it("ignores an empty submit", async () => {
    const user = userEvent.setup();
    const onSearch = vi.fn();
    renderPane({ onSearch });

    await user.click(screen.getByRole("button", { name: "Search" }));
    await user.type(screen.getByRole("searchbox", { name: "Search repository" }), "{Enter}");

    expect(onSearch).not.toHaveBeenCalled();
  });

  it("shows the submitted query restored by the app", async () => {
    const user = userEvent.setup();
    renderPane({ query: "existing" });

    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(screen.getByRole("searchbox", { name: "Search repository" })).toHaveValue("existing");
  });
});

describe("ViewerPane file view", () => {
  it("renders code with line marks and the deleted and truncated labels", () => {
    renderPane({
      path: "src/main.ts",
      view: "file",
      content: fileContent({
        deleted: true,
        truncated: true,
        marks: [{ line: 2, kind: "modified" }],
      }),
    });

    const code = document.querySelector(".code-view code");
    expect(code?.textContent).toBe("const a = 1;\nconst b = 2;\n");
    expect(screen.getByText("Deleted · showing previous content")).toBeInTheDocument();
    expect(screen.getByText("Truncated")).toHaveClass("diff-truncated");
    const mark = document.querySelector(".line-change.modified");
    expect(mark).toHaveAttribute("aria-label", "Modified line 2");
    // File gutters are display-only; search snippets own the clickable line numbers.
    expect(document.querySelectorAll(".line-numbers button")).toHaveLength(0);
  });

  it("keeps source text inert and only renders highlighted markup", () => {
    renderPane({
      path: "src/main.ts",
      view: "file",
      content: fileContent({ text: '<img src=x onerror="alert(1)">\n' }),
    });

    const code = document.querySelector(".code-view code");
    expect(code?.querySelector("img")).not.toBeInTheDocument();
    expect(code?.textContent).toContain('<img src=x onerror="alert(1)">');
  });

  it("opens the diff from the sticky summary when the file changed", async () => {
    const onShowDiff = vi.fn();
    const user = userEvent.setup();
    renderPane({
      path: "src/main.ts",
      view: "file",
      content: fileContent({ marks: [{ line: 1, kind: "added" }] }),
      onShowDiff,
    });

    await user.click(screen.getByRole("button", { name: "Show diff" }));
    expect(onShowDiff).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole("button", { name: "Show diff" }).closest(".diff-summary"),
    ).not.toBeNull();
  });

  it("does not offer a diff for a file with no marks", () => {
    renderPane({ path: "src/main.ts", view: "file", content: fileContent() });
    expect(screen.queryByRole("button", { name: "Show diff" })).not.toBeInTheDocument();
  });

  it("labels a binary file instead of rendering its text", () => {
    renderPane({
      path: "image.png",
      view: "file",
      content: fileContent({ path: "image.png", text: "", binary: true }),
    });

    expect(screen.getByText("Binary file")).toBeInTheDocument();
    expect(screen.getByText("This binary file cannot be previewed.")).toBeInTheDocument();
    expect(document.querySelector(".code-view")).not.toBeInTheDocument();
  });

  it("shows available conflict versions as labeled read-only sections", () => {
    renderPane({
      path: "src/main.ts",
      view: "file",
      content: fileContent({
        versions: [
          { label: "Base", text: "base\n" },
          { label: "Ours", text: "ours\n", truncated: true },
          { label: "Theirs", text: "", binary: true },
        ],
      }),
    });

    expect(screen.getByRole("heading", { name: "Base" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Ours" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Theirs" })).toBeInTheDocument();
    expect(screen.getByText("This binary version cannot be previewed.")).toBeInTheDocument();
    expect(document.querySelectorAll(".code-view")).toHaveLength(3);
  });

  it("scrolls the selected source line into the center of the viewer", () => {
    renderPane({ path: "src/main.ts", view: "file", content: fileContent(), line: 2 });

    const band = document.querySelector(".search-result-line");
    expect(band).toHaveAttribute("aria-label", "Selected line 2");
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
  });
});

const diffResult: DiffResult = {
  files: [
    {
      path: "src/main.ts",
      kind: "modified",
      hunks: [
        {
          oldStart: 1,
          oldCount: 2,
          newStart: 1,
          newCount: 2,
          lines: [
            { kind: "context", text: "same", oldLine: 1, newLine: 1 },
            { kind: "deleted", text: "old", oldLine: 2, newLine: 0 },
            { kind: "added", text: "new", oldLine: 0, newLine: 2 },
          ],
        },
      ],
    },
    { path: "notes.txt", kind: "modified", hunks: [] },
    { path: "image.png", kind: "modified", binary: true, hunks: [] },
  ],
};

describe("ViewerPane diff view", () => {
  it("summarizes files and added and deleted lines", () => {
    renderPane({ view: "diff", diff: diffResult });

    const summary = document.querySelector(".diff-summary");
    expect(summary).not.toBeNull();
    expect(within(summary as HTMLElement).getByText("3 files")).toBeInTheDocument();
    expect(within(summary as HTMLElement).getByText("+1")).toHaveClass("diff-add");
    expect(within(summary as HTMLElement).getByText("−1")).toHaveClass("diff-del");
    expect(screen.getByText("Binary file · no text diff")).toBeInTheDocument();
    expect(screen.getByText("notes.txt: No text changes.")).toBeInTheDocument();
  });

  it("shows file headings and hunk rows with line numbers", () => {
    renderPane({ view: "diff", diff: diffResult });

    expect(screen.getByRole("heading", { name: "src/main.ts" })).toHaveClass("diff-file-heading");
    expect(screen.getByRole("row", { name: "Line 1 → 1" })).toBeInTheDocument();
    expect(screen.getByRole("row", { name: "Deleted line 2" })).toBeInTheDocument();
    expect(screen.getByRole("row", { name: "Added line 2" })).toBeInTheDocument();
    expect(document.querySelectorAll(".diff-sign.added")).toHaveLength(1);
    expect(document.querySelectorAll(".diff-sign.deleted")).toHaveLength(1);
  });

  it("opens the new side of an added or context row and the old side of a deleted row", async () => {
    const user = userEvent.setup();
    const onOpenLine = vi.fn();
    renderPane({ view: "diff", diff: diffResult, onOpenLine });

    await user.click(screen.getByRole("row", { name: "Added line 2" }));
    expect(onOpenLine).toHaveBeenLastCalledWith("src/main.ts", 2, "new");

    await user.click(screen.getByRole("row", { name: "Deleted line 2" }));
    expect(onOpenLine).toHaveBeenLastCalledWith("src/main.ts", 2, "old");

    await user.click(screen.getByRole("row", { name: "Line 1 → 1" }));
    expect(onOpenLine).toHaveBeenLastCalledWith("src/main.ts", 1, "new");
    expect(onOpenLine).toHaveBeenCalledTimes(3);
  });

  it("renders a newline note without line numbers or a jump", () => {
    renderPane({
      view: "diff",
      diff: {
        files: [
          {
            path: "a.txt",
            kind: "modified",
            hunks: [
              {
                oldStart: 1,
                oldCount: 1,
                newStart: 1,
                newCount: 1,
                lines: [
                  { kind: "context", text: "x", oldLine: 1, newLine: 1 },
                  { kind: "note", text: "\\ No newline at end of file", oldLine: 0, newLine: 0 },
                ],
              },
            ],
          },
        ],
      },
    });

    expect(document.querySelector(".diff-note")).toHaveTextContent("No newline at end of file");
    expect(screen.queryByRole("row", { name: "Line 0 → 0" })).not.toBeInTheDocument();
  });

  it("opens large commit diffs by file and reveals long patches in batches", async () => {
    const user = userEvent.setup();
    const onOpenLine = vi.fn();
    const lines = Array.from({ length: 2200 }, (_, index) => ({
      kind: "added",
      text: `content ${index + 1}`,
      oldLine: 0,
      newLine: index + 1,
    }));
    renderPane({
      view: "diff",
      onOpenLine,
      diff: {
        files: [
          {
            path: "large.txt",
            kind: "added",
            hunks: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: lines.length, lines }],
          },
          diffResult.files[0],
        ],
      },
    });

    expect(screen.getByText("+2201")).toBeInTheDocument();
    expect(screen.queryByRole("row", { name: "Added line 1" })).not.toBeInTheDocument();
    await user.click(screen.getByText("large.txt", { exact: true }));
    expect(await screen.findByText("content 1", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText("content 501", { exact: true })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Show more lines" }));
    await user.click(screen.getByRole("row", { name: "Added line 501" }));
    expect(onOpenLine).toHaveBeenCalledWith("large.txt", 501, "new");
    expect(screen.queryByText("content 1001", { exact: true })).not.toBeInTheDocument();
  });

  it("reports an empty diff", () => {
    renderPane({ view: "diff", diff: { files: [] } });
    expect(screen.getByText("No diff.")).toBeInTheDocument();
  });
});

const searchResult: SearchResult = {
  truncated: true,
  files: [
    {
      path: "src/main.ts",
      lines: [
        { number: 3, text: "const x = needle;", ranges: [{ start: 10, end: 16 }] },
        { number: 4, text: "context" },
        { number: 7, text: "😀needle", ranges: [{ start: 1, end: 7 }] },
      ],
    },
  ],
};

describe("ViewerPane search view", () => {
  it("summarizes matches, the query rule and the truncation limit", () => {
    renderPane({ view: "search", search: searchResult, query: "needle" });

    const summary = document.querySelector(".search-summary");
    expect(summary).not.toBeNull();
    expect(within(summary as HTMLElement).getByText("2 matching lines in 1 file")).toBeVisible();
    expect(screen.getByText("Case-sensitive text · 2 context lines")).toBeInTheDocument();
    expect(
      screen.getByText("Results truncated at the search limit. Refine your search."),
    ).toBeInTheDocument();
  });

  it("lists collapsible files with their match count and highlights literal matches", () => {
    renderPane({ view: "search", search: searchResult, query: "needle" });

    const details = screen.getByText("src/main.ts").closest("details");
    expect(details).toHaveClass("search-file");
    expect(details).toHaveAttribute("open");
    expect(details?.querySelector(".search-count")).toHaveTextContent("2");
    const marks = Array.from(document.querySelectorAll(".search-snippet mark"));
    expect(marks.map((mark) => mark.textContent)).toEqual(["needle", "needle"]);
  });

  it("opens a file from the Open file button and from a line number", async () => {
    const user = userEvent.setup();
    const onShowFile = vi.fn();
    renderPane({ view: "search", search: searchResult, query: "needle", onShowFile });

    await user.click(screen.getByRole("button", { name: "Open src/main.ts at line 3" }));
    expect(onShowFile).toHaveBeenLastCalledWith("src/main.ts", 3);

    await user.click(screen.getByRole("button", { name: "Go to src/main.ts line 7" }));
    expect(onShowFile).toHaveBeenLastCalledWith("src/main.ts", 7);
    expect(onShowFile).toHaveBeenCalledTimes(2);
  });

  it("highlights the literal query when the result carries no ranges", () => {
    renderPane({
      view: "search",
      query: "needle",
      search: {
        truncated: false,
        files: [{ path: "a.txt", lines: [{ number: 1, text: "needle here" }] }],
      },
    });

    expect(document.querySelector(".search-snippet mark")).toHaveTextContent("needle");
    expect(screen.getByText("1 matching line in 1 file")).toBeInTheDocument();
  });

  it("describes an empty result and a running search", () => {
    const { rerender } = renderPane({
      view: "search",
      search: { files: [], truncated: false },
      query: "needle",
    });
    expect(screen.getByText("No matches")).toBeInTheDocument();
    expect(screen.getByText("0 matching lines in 0 files")).toBeInTheDocument();

    rerender(<ViewerPane {...props({ view: "search", loading: true, query: "needle" })} />);
    expect(screen.getByRole("status")).toHaveTextContent("Searching…");
  });
});

describe("ViewerPane status", () => {
  it("keeps an inline error above the retained content", () => {
    renderPane({
      path: "src/main.ts",
      view: "file",
      content: fileContent(),
      error: "Reload failed",
    });

    expect(screen.getByRole("alert")).toHaveTextContent("Reload failed");
    expect(document.querySelector(".code-view")).toBeInTheDocument();
  });

  it("invites a file when nothing is open and shows loading while fetching", () => {
    const { rerender } = renderPane();
    expect(screen.getByText("Open a file")).toBeInTheDocument();

    rerender(<ViewerPane {...props({ loading: true })} />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");

    rerender(<ViewerPane {...props({ view: "file", loading: true })} />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
  });
});
