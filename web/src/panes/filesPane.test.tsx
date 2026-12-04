import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { FilesPane } from "./filesPane";

import type { FileNode, FilesPaneProps } from "./filesPane";

afterEach(cleanup);

const root: FileNode[] = [
  { path: "src", name: "src", kind: "tree", change: "modified" },
  { path: "README.md", name: "README.md", kind: "blob" },
];

const src: FileNode[] = [
  { path: "src/app", name: "app", kind: "tree" },
  { path: "src/main.ts", name: "main.ts", kind: "blob", change: "added" },
  { path: "src/link", name: "link", kind: "symlink" },
];

function props(overrides: Partial<FilesPaneProps> = {}): FilesPaneProps {
  return {
    options: [
      { value: "branch:main", label: "main", kind: "branch", checkedOut: true },
      { value: "branch:release", label: "release", kind: "branch" },
      { value: "tag:release", label: "release", kind: "tag" },
    ],
    revision: "branch:main",
    name: "hello-gitto",
    expanded: new Set<string>(),
    directories: new Map([
      ["", root],
      ["src", src],
    ]),
    errors: new Map<string, string>(),
    onRevision: vi.fn(),
    onRevisionPickerOpenChange: vi.fn(),
    onToggle: vi.fn(),
    onRetry: vi.fn(),
    onFile: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

function renderPane(overrides: Partial<FilesPaneProps> = {}) {
  return render(<FilesPane {...props(overrides)} />);
}

describe("FilesPane revision selector", () => {
  it("separates a branch and tag of the same name and selects by ref kind", async () => {
    const user = userEvent.setup();
    const onRevision = vi.fn();
    const pane = renderPane({ onRevision });
    const trigger = screen.getByRole("button", { name: "Revision: main" });

    await user.click(trigger);
    expect(screen.getByRole("tab", { name: "Branches" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "main Checked out" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    await user.click(screen.getByRole("button", { name: "release" }));
    expect(onRevision).toHaveBeenLastCalledWith("branch:release");
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    await user.click(trigger);
    await user.click(screen.getByRole("tab", { name: "Tags" }));
    expect(screen.queryByRole("button", { name: "main Checked out" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "release" }));
    expect(onRevision).toHaveBeenLastCalledWith("tag:release");

    pane.rerender(<FilesPane {...props({ revision: "tag:release" })} />);
    await user.click(screen.getByRole("button", { name: "Revision: tag: release" }));
    expect(screen.getByRole("tab", { name: "Tags" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "release" })).toHaveAttribute("aria-current", "true");
  });

  it("keeps a fixed commit visible and supports keyboard and outside dismissal", async () => {
    const user = userEvent.setup();
    renderPane({
      revision: "commit:abc",
      options: [
        { value: "HEAD", label: "Detached · abc", kind: "head" },
        { value: "commit:abc", label: "commit abc", kind: "commit" },
      ],
    });
    const trigger = screen.getByRole("button", { name: "Revision: commit abc" });

    await user.tab();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("tab", { name: "Branches" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "commit abc" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Tags" })).toHaveFocus();
    expect(screen.getByText("No tags")).toBeVisible();
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "README.md" }));
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });
});

describe("FilesPane header", () => {
  it("shows the repository name and closes on request", async () => {
    const onClose = vi.fn();
    renderPane({ onClose });

    expect(screen.getByRole("heading", { name: "hello-gitto" })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Close repository" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("FilesPane tree", () => {
  it("opens a file without toggling its row", async () => {
    const onFile = vi.fn();
    const onToggle = vi.fn();
    renderPane({ onFile, onToggle });

    await userEvent.setup().click(screen.getByRole("button", { name: "README.md" }));
    expect(onFile).toHaveBeenCalledWith("README.md");
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("reports a folder toggle and leaves expansion to the controlled set", async () => {
    const onToggle = vi.fn();
    renderPane({ onToggle });

    const folder = screen.getByRole("button", { name: "src" });
    expect(folder).toHaveAttribute("aria-expanded", "false");
    await userEvent.setup().click(folder);
    expect(onToggle).toHaveBeenCalledWith("src");
    expect(folder).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "main.ts" })).not.toBeInTheDocument();
  });

  it("renders expanded folders with depth and marks the selected entry", async () => {
    renderPane({
      expanded: new Set(["src", "src/app"]),
      selectedPath: "src/main.ts",
    });

    const folder = screen.getByRole("button", { name: "src" });
    expect(folder).toHaveAttribute("aria-expanded", "true");
    expect(folder).toHaveStyle("padding-left: 8px");
    expect(folder).toHaveAttribute("data-change", "modified");
    expect(folder.querySelector(".status-mark")).toBeInTheDocument();

    const file = screen.getByRole("button", { name: "main.ts" });
    expect(file).toHaveAttribute("aria-current", "true");
    expect(file).toHaveClass("is-selected");
    expect(folder).not.toHaveAttribute("aria-current");

    const nested = screen.getByRole("button", { name: "app" });
    expect(nested).toHaveStyle("padding-left: 24px");
    expect(nested).toHaveAttribute("aria-expanded", "true");
    const guide = nested.closest("li")?.querySelector(":scope > .tree-children");
    expect(guide?.getAttribute("style")?.replace(/\s/g, "")).toContain("--guide-left:31px");

    const link = screen.getByRole("button", { name: "link" });
    expect(link).not.toHaveAttribute("data-change");
    expect(link.querySelector(".status-mark")).toBeNull();
  });

  it("keeps leaf rows free of expansion state and icons decorative", async () => {
    renderPane();
    const file = screen.getByRole("button", { name: "README.md" });

    expect(file).not.toHaveAttribute("aria-expanded");
    expect(file.querySelector(".tree-chevron")).toHaveClass("is-leaf");
    await waitFor(() => expect(file.querySelector("svg.entry-icon")).toBeInTheDocument());
    expect(file.querySelector("svg.entry-icon")).toHaveAttribute("aria-hidden", "true");
  });

  it("waits for an expanded folder that has no directory data yet", () => {
    renderPane({ expanded: new Set(["src"]), directories: new Map([["", root]]) });

    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "main.ts" })).not.toBeInTheDocument();
  });

  it("replaces the loading state with the error and a retry of that folder", async () => {
    const onRetry = vi.fn();
    renderPane({
      expanded: new Set(["src"]),
      directories: new Map([["", root]]),
      errors: new Map([["src", "tree read failed"]]),
      onRetry,
    });

    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("tree read failed");
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledWith("src");
  });
});
