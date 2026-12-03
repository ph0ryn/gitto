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
      { value: "HEAD", label: "HEAD" },
      { value: "release", label: "release" },
    ],
    revision: "HEAD",
    name: "hello-gitto",
    expanded: new Set<string>(),
    directories: new Map([
      ["", root],
      ["src", src],
    ]),
    errors: new Map<string, string>(),
    onRevision: vi.fn(),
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
  it("offers the given options and reports the chosen revision", async () => {
    const onRevision = vi.fn();
    renderPane({ onRevision });

    const select = screen.getByRole("combobox", { name: "Branch" });
    expect(select).toHaveValue("HEAD");
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "HEAD",
      "release",
    ]);

    await userEvent.setup().selectOptions(select, "release");
    expect(onRevision).toHaveBeenCalledWith("release");
  });

  it("keeps the revision controlled by the caller", () => {
    renderPane({ revision: "release" });
    expect(screen.getByRole("combobox", { name: "Branch" })).toHaveValue("release");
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
