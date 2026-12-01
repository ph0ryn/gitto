import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import DiffViewer from "./diffViewer";
import { MAX_HIGHLIGHT_BYTES } from "./syntaxHighlight";

import type { DiffHunk, DiffLineKind, DiffView, FileDiff } from "./types";

afterEach(cleanup);

function hunk(oldStart: number, newStart: number, lines: Array<[DiffLineKind, string]>): DiffHunk {
  return {
    oldStart,
    newStart,
    oldLines: lines.filter(([kind]) => kind === "context" || kind === "deleted").length,
    newLines: lines.filter(([kind]) => kind === "context" || kind === "added").length,
    lines: lines.map(([kind, text]) => ({ kind, text })),
  };
}

function file(path: string, overrides: Partial<FileDiff> = {}): FileDiff {
  return {
    path,
    oldPath: null,
    status: "modified",
    additions: 1,
    deletions: 1,
    binary: false,
    tooLarge: false,
    hunks: [],
    ...overrides,
  };
}

function added(path: string, lines: number): FileDiff {
  return file(path, {
    additions: lines,
    deletions: 0,
    hunks: [
      hunk(
        0,
        1,
        Array.from({ length: lines }, (): [DiffLineKind, string] => ["added", "x"]),
      ),
    ],
  });
}

function view(files: FileDiff[], truncated = false): DiffView {
  return { files, truncated };
}

describe("DiffViewer", () => {
  it("shows large diffs as safe plain text", () => {
    const content = `const name = "${"語".repeat(90000)}";\r`;
    expect(new TextEncoder().encode(content).length).toBeGreaterThan(MAX_HIGHLIGHT_BYTES);
    const { container } = render(
      <DiffViewer view={view([file("main.ts", { hunks: [hunk(0, 1, [["added", content]])] })])} />,
    );

    expect(
      screen.getByRole("row", { name: "Added line 1" }).querySelector("code")?.textContent,
    ).toBe(content);
    expect(container.querySelector(".hljs-keyword")).not.toBeInTheDocument();
    expect(screen.getByText("Syntax highlighting disabled")).toBeInTheDocument();
  });

  it("bounds displayed lines across files and offers the next page", () => {
    const { container } = render(
      <DiffViewer view={view([added("one.ts", 600), added("two.ts", 600), file("omitted.ts")])} />,
    );

    expect(container.querySelectorAll("tbody tr[aria-label^='Added line']")).toHaveLength(1000);
    expect(screen.getByText("Showing the first 1,000 of 1,200 lines.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show 1,000 more lines" })).toBeInTheDocument();
    expect(screen.queryByText("Truncated")).not.toBeInTheDocument();
    expect(screen.queryByText(/No text changes/)).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("table", { name: "two.ts diff" })).queryByRole("row", {
        name: "Added line 401",
      }),
    ).not.toBeInTheDocument();
  });

  it("reveals lines beyond the first 1,000 on demand", () => {
    const { container } = render(<DiffViewer view={view([added("main.ts", 1200)])} />);
    expect(container.querySelectorAll("tbody tr[aria-label^='Added line']")).toHaveLength(1000);
    expect(screen.queryByRole("row", { name: "Added line 1200" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show 1,000 more lines" }));

    expect(container.querySelectorAll("tbody tr[aria-label^='Added line']")).toHaveLength(1200);
    expect(screen.getByRole("row", { name: "Added line 1200" })).toBeInTheDocument();
    expect(screen.queryByText(/Showing the first/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show .* more lines/ })).not.toBeInTheDocument();
    expect(container.querySelector(".diff-summary")).not.toBeInTheDocument();
  });

  it("resets the visible line budget when a different diff is shown", () => {
    const first = view([added("one.ts", 1200)]);
    const second = view([added("two.ts", 1200)]);
    const { rerender } = render(<DiffViewer view={first} />);
    fireEvent.click(screen.getByRole("button", { name: "Show 1,000 more lines" }));
    expect(screen.getByRole("row", { name: "Added line 1200" })).toBeInTheDocument();

    rerender(<DiffViewer view={second} />);

    expect(screen.getByText("Showing the first 1,000 of 1,200 lines.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show 1,000 more lines" })).toBeInTheDocument();
    expect(screen.queryByRole("row", { name: "Added line 1200" })).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("table", { name: "two.ts diff" })).getByRole("row", {
        name: "Added line 1000",
      }),
    ).toBeInTheDocument();
  });

  it("keeps the expanded line budget when the same diff content refreshes", () => {
    const diff = view([added("one.ts", 1200)]);
    const { rerender } = render(<DiffViewer view={diff} />);
    fireEvent.click(screen.getByRole("button", { name: "Show 1,000 more lines" }));

    rerender(<DiffViewer view={view([added("one.ts", 1200)])} />);

    expect(screen.getByRole("row", { name: "Added line 1200" })).toBeInTheDocument();
    expect(screen.queryByText(/Showing the first/)).not.toBeInTheDocument();
  });

  it("shows server truncation independently of the client line budget", () => {
    render(<DiffViewer view={view([added("main.ts", 1200)], true)} />);

    expect(screen.getByText("Truncated")).toBeInTheDocument();
    expect(screen.getByText("Showing the first 1,000 of 1,200 lines.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show 1,000 more lines" }));
    expect(screen.getByRole("row", { name: "Added line 1200" })).toBeInTheDocument();
    expect(screen.getByText("Truncated")).toBeInTheDocument();
  });

  it("does not call a file unchanged when truncation happens before its first source row", () => {
    render(<DiffViewer view={view([added("one.txt", 1000), added("two.txt", 1)])} />);

    expect(screen.getByText("Showing the first 1,000 of 1,001 lines.")).toBeInTheDocument();
    expect(screen.queryByText("Truncated")).not.toBeInTheDocument();
    expect(screen.queryByText(/No text changes/)).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "two.txt" })).not.toBeInTheDocument();
  });

  it("distinguishes oversized text from binary files", () => {
    render(
      <DiffViewer
        view={view([file("large.ts", { tooLarge: true }), file("image.png", { binary: true })])}
      />,
    );

    expect(screen.getByText("Diff exceeds the 2 MiB preview limit")).toBeInTheDocument();
    expect(screen.getAllByText("Binary diff")).toHaveLength(1);
    expect(screen.queryByText(/No text changes/)).not.toBeInTheDocument();
  });

  it("resets syntax context across omitted source ranges", () => {
    render(
      <DiffViewer
        view={view([
          file("main.ts", {
            hunks: [
              hunk(1, 1, [
                ["deleted", "/* old"],
                ["added", "/* new"],
              ]),
              hunk(10, 10, [
                ["deleted", "const later = 1;"],
                ["added", "const later = 2;"],
              ]),
            ],
          }),
        ])}
      />,
    );
    const later = screen.getByRole("row", { name: "Added line 10" });
    expect(later.querySelector(".hljs-keyword")).toHaveTextContent("const");
    expect(later.querySelector(".hljs-comment")).not.toBeInTheDocument();
    expect(screen.getByRole("row", { name: "Unchanged lines omitted" })).toBeInTheDocument();
  });

  it("puts addition signs in the gutter and preserves source syntax and blank lines", () => {
    const { container } = render(
      <DiffViewer
        view={view([
          file("new.ts", {
            status: "added",
            additions: 3,
            deletions: 0,
            hunks: [
              hunk(0, 1, [
                ["added", "const value = 1;"],
                ["added", ""],
                ["added", "console.log(value);"],
              ]),
            ],
          }),
        ])}
      />,
    );
    const table = screen.getByRole("table", { name: "new.ts diff" });
    const added = within(table).getByRole("row", { name: "Added line 1" });
    expect(added.querySelector("code")?.textContent).toBe("const value = 1;");
    expect(added.querySelector(".hljs-keyword")).toHaveTextContent("const");
    expect(added.querySelector(".diff-sign")).toHaveTextContent("+");
    expect(
      within(table).getByRole("row", { name: "Added line 2" }).querySelector("code")?.textContent,
    ).toBe("");
    expect(container.querySelector(".hljs-addition")).not.toBeInTheDocument();
    expect(container.querySelector(".diff-summary")).not.toBeInTheDocument();
  });

  it("keeps file boundaries, hunk line numbers, header-like source, and newline notices", () => {
    render(
      <DiffViewer
        view={view([
          file("one.txt", {
            hunks: [
              hunk(10, 20, [
                ["context", "context"],
                ["deleted", "-- old text"],
                ["added", "++ new text"],
                ["added", "extra"],
              ]),
              hunk(30, 40, [
                ["deleted", "old"],
                ["added", "new"],
                ["nonewline", ""],
              ]),
            ],
          }),
          file("two.txt", {
            status: "deleted",
            hunks: [hunk(5, 0, [["deleted", "deleted"]])],
          }),
        ])}
      />,
    );
    const first = screen.getByRole("table", { name: "one.txt diff" });
    expect(within(first).getByRole("row", { name: "Line 10 → 20" })).toHaveTextContent("context");
    expect(
      within(first).getByRole("row", { name: "Deleted line 11" }).querySelector("code")
        ?.textContent,
    ).toBe("-- old text");
    expect(
      within(first).getByRole("row", { name: "Added line 21" }).querySelector("code")?.textContent,
    ).toBe("++ new text");
    expect(within(first).getByRole("row", { name: "Unchanged lines omitted" })).toBeInTheDocument();
    expect(within(first).getByText("No newline at end of file")).toBeInTheDocument();
    expect(within(first).getByRole("row", { name: "Deleted line 30" })).toHaveTextContent("old");
    expect(within(first).getByRole("row", { name: "Added line 40" })).toHaveTextContent("new");
    expect(
      within(screen.getByRole("table", { name: "two.txt diff" })).getByRole("row", {
        name: "Deleted line 5",
      }),
    ).toHaveTextContent("deleted");
    expect(screen.getByRole("heading", { name: "two.txt" })).toBeInTheDocument();
  });

  it("keeps multiline syntax spans balanced without running HTML or losing CRLF", () => {
    const { container } = render(
      <DiffViewer
        view={view([
          file("main.ts", {
            hunks: [
              hunk(1, 1, [
                ["deleted", "/* old"],
                ["deleted", " */"],
                ["added", "/* new\r"],
                ["added", "<script>bad()</script> */\r"],
              ]),
            ],
          }),
        ])}
      />,
    );
    const added = screen.getByRole("row", { name: "Added line 2" });
    expect(added.querySelector("code")?.textContent).toBe("<script>bad()</script> */\r");
    expect(added.querySelector(".hljs-comment")).toHaveTextContent("bad()");
    expect(container.querySelector("script")).not.toBeInTheDocument();
    expect(
      screen.getByRole("row", { name: "Deleted line 2" }).querySelector(".hljs-comment"),
    ).toHaveTextContent("*/");
  });

  it("shows metadata-only renames and binary states without raw diff metadata", () => {
    render(
      <DiffViewer
        view={view([
          file("new.ts", { oldPath: "old.ts", status: "renamed", additions: 0, deletions: 0 }),
          file("image.png", { binary: true }),
        ])}
      />,
    );
    expect(screen.getByText("old.ts → new.ts: No text changes.")).toBeInTheDocument();
    expect(screen.getByText("Binary diff")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText(/similarity index/)).not.toBeInTheDocument();
  });

  it("keeps a truncated preview explicit without claiming that omitted files have no changes", () => {
    render(
      <DiffViewer
        view={view(
          [
            file("one.ts", {
              additions: 0,
              deletions: 1,
              hunks: [hunk(1, 0, [["deleted", "old"]])],
            }),
            file("two.ts"),
          ],
          true,
        )}
      />,
    );
    expect(screen.getByText("Truncated")).toBeInTheDocument();
    expect(screen.queryByText(/Showing the first/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show .* more lines/ })).not.toBeInTheDocument();
    expect(screen.getByRole("row", { name: "Deleted line 1" })).toHaveTextContent("old");
    expect(screen.queryByText(/No text changes/)).not.toBeInTheDocument();
  });

  it("explains an empty diff when the response has no files", () => {
    render(<DiffViewer view={view([])} />);
    expect(screen.getByText("No diff.")).toBeInTheDocument();
  });
});
