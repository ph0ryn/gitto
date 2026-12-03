import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ChangesPane } from "./changesPane";

import type { Change, ChangesPaneProps } from "./changesPane";

afterEach(cleanup);

const partial: Change[] = [
  { path: "src/main.ts", kind: "modified", comparison: "staged" },
  { path: "src/main.ts", kind: "modified", comparison: "unstaged" },
  { path: "notes.txt", kind: "untracked", comparison: "untracked" },
];

function props(overrides: Partial<ChangesPaneProps> = {}): ChangesPaneProps {
  return {
    changes: partial,
    working: true,
    onSelect: vi.fn(),
    ...overrides,
  };
}

function renderPane(overrides: Partial<ChangesPaneProps> = {}) {
  return render(<ChangesPane {...props(overrides)} />);
}

describe("ChangesPane groups", () => {
  it("splits working changes into tracked and untracked groups", () => {
    renderPane();

    expect(screen.getByRole("heading", { name: "Changes" })).toBeInTheDocument();
    expect(screen.getByText("Tracked")).toBeInTheDocument();
    expect(screen.getByText("Untracked")).toBeInTheDocument();
    expect(screen.queryByText("Commit")).not.toBeInTheDocument();
  });

  it("shows a fixed comparison as one commit group", () => {
    renderPane({
      working: false,
      changes: [{ path: "src/main.ts", kind: "modified", comparison: "committed" }],
    });

    expect(screen.getByText("Commit")).toBeInTheDocument();
    expect(screen.queryByText("Tracked")).not.toBeInTheDocument();
    expect(screen.queryByText("Untracked")).not.toBeInTheDocument();
    expect(screen.queryAllByRole("checkbox")).toEqual([]);
  });

  it("omits empty groups", () => {
    renderPane({ changes: [{ path: "notes.txt", kind: "untracked", comparison: "untracked" }] });

    expect(screen.queryByText("Tracked")).not.toBeInTheDocument();
    expect(screen.getByText("Untracked")).toBeInTheDocument();
  });
});

describe("ChangesPane rows", () => {
  it("renders one selectable row per comparison side of a partially staged file", () => {
    renderPane();

    const rows = screen.getAllByRole("button", { name: /^src\/main\.ts diff/ });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute("aria-label", "src/main.ts diff (Staged · modified)");
    expect(rows[1]).toHaveAttribute("aria-label", "src/main.ts diff (Unstaged · modified)");

    for (const row of rows) {
      expect(within(row).getByText("main.ts")).toHaveClass("tree-name");
      expect(within(row).queryByText("src")).not.toBeInTheDocument();
      expect(row.closest("details")?.querySelector("summary")).toHaveTextContent("src");
      expect(row).toHaveAttribute("data-change", "modified");
    }
  });

  it("opens folders by default, compacts single-folder chains, and lets them collapse", async () => {
    renderPane({
      changes: [
        { path: "src/app/lib/main.ts", kind: "modified", comparison: "staged" },
        { path: "src/app/lib/config.ts", kind: "modified", comparison: "unstaged" },
      ],
    });

    const folder = screen.getByText("src/app/lib");
    expect(folder.closest("details")).toHaveAttribute("open");
    expect(screen.getByRole("button", { name: /^src\/app\/lib\/main\.ts diff/ })).toBeVisible();
    await userEvent.setup().click(folder);
    expect(folder.closest("details")).not.toHaveAttribute("open");
    expect(folder.closest("details")?.querySelector("button")).not.toBeVisible();
  });

  it("marks folders containing a deleted file as modified", () => {
    renderPane({
      changes: [
        { path: "web/locks/old.lock", kind: "deleted", comparison: "staged" },
        { path: "web/package.json", kind: "modified", comparison: "staged" },
      ],
    });

    expect(screen.getByTitle("web")).toHaveAttribute("data-change", "modified");
    expect(screen.getByTitle("web/locks")).toHaveAttribute("data-change", "modified");
    expect(screen.getByTitle("web/locks/old.lock")).toHaveAttribute("data-change", "deleted");
  });

  it("keeps a deleted subfolder distinct from its surviving parent", () => {
    renderPane({
      changes: [{ path: "src/old/file", kind: "deleted", comparison: "staged" }],
      deletedFolders: ["src/old"],
    });

    expect(screen.getByTitle("src")).toHaveAttribute("data-change", "modified");
    expect(screen.getByTitle("src/old")).toHaveAttribute("data-change", "deleted");
  });

  it("marks only the selected comparison side", () => {
    renderPane({ selectedPath: "src/main.ts", selectedComparison: "unstaged" });

    const [staged, unstaged] = screen.getAllByRole("button", { name: /^src\/main\.ts diff/ });
    expect(staged).toHaveAttribute("aria-pressed", "false");
    expect(staged).not.toHaveClass("is-selected");
    expect(unstaged).toHaveAttribute("aria-pressed", "true");
    expect(unstaged).toHaveClass("is-selected");
  });

  it("reports the clicked change to the caller", async () => {
    const onSelect = vi.fn();
    renderPane({ onSelect });

    const rows = screen.getAllByRole("button", { name: /^src\/main\.ts diff/ });
    await userEvent.setup().click(rows[1]);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(partial[1]);
  });

  it("shows read-only staged checkboxes for working rows", () => {
    renderPane();

    const boxes = screen.getAllByRole("checkbox", { name: "Staged: src/main.ts" });
    expect(boxes).toHaveLength(2);
    expect(boxes[0]).toBeChecked();
    expect(boxes[1]).not.toBeChecked();
    for (const box of boxes) {
      expect(box).toBeDisabled();
      expect(box).toHaveAttribute("readonly");
    }
    expect(screen.getByRole("checkbox", { name: "Staged: notes.txt" })).not.toBeChecked();
  });

  it("keeps the color state of each kind", () => {
    renderPane({
      changes: [
        { path: "added.txt", kind: "added", comparison: "staged" },
        { path: "deleted.txt", kind: "deleted", comparison: "unstaged" },
        { path: "conflicted.txt", kind: "conflicted", comparison: "conflict" },
        { path: "notes.txt", kind: "untracked", comparison: "untracked" },
      ],
    });

    expect(screen.getByRole("button", { name: /^added\.txt diff/ })).toHaveAttribute(
      "data-change",
      "added",
    );
    expect(screen.getByRole("button", { name: /^deleted\.txt diff/ })).toHaveAttribute(
      "data-change",
      "deleted",
    );
    expect(screen.getByRole("button", { name: /^conflicted\.txt diff/ })).toHaveAttribute(
      "data-change",
      "conflicted",
    );
    expect(screen.getByRole("button", { name: /^notes\.txt diff/ })).toHaveAttribute(
      "data-change",
      "untracked",
    );
  });

  it("keeps a rename's old path in its accessible name and tooltip", () => {
    renderPane({
      changes: [
        {
          path: "src/new.ts",
          oldPath: "src/old.ts",
          kind: "renamed",
          comparison: "staged",
        },
      ],
    });

    const row = screen.getByRole("button", {
      name: /^src\/new\.ts diff .*renamed from src\/old\.ts/,
    });
    expect(row).toHaveAttribute("title", "src/new.ts (renamed from src/old.ts)");
    expect(row).toHaveAttribute("data-change", "modified");
  });
});

describe("ChangesPane empty states", () => {
  it("describes a clean working tree", () => {
    renderPane({ changes: [] });

    expect(screen.getByText("No changes")).toBeInTheDocument();
    expect(screen.getByText("The working tree is clean.")).toBeInTheDocument();
  });

  it("describes a commit without changes", () => {
    renderPane({ changes: [], working: false });

    expect(screen.getByText("No changes")).toBeInTheDocument();
    expect(screen.getByText("This commit has no file changes.")).toBeInTheDocument();
  });
});
