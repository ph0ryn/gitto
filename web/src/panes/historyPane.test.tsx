import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { HistoryPane } from "./historyPane";

import type { HistoryCommit, HistoryPaneProps } from "./historyPane";

afterEach(cleanup);

const commits: HistoryCommit[] = [
  {
    oid: "1111111111111111111111111111111111111111",
    subject: "Fix history paging",
    author: "Ada",
    date: "2024-07-01T09:30:00+00:00",
  },
  {
    oid: "2222222222222222222222222222222222222222",
    subject: "Update docs",
    author: "Grace",
    date: "2024-06-30T18:05:00+00:00",
  },
];

function props(overrides: Partial<HistoryPaneProps> = {}): HistoryPaneProps {
  return {
    commits,
    canReturnToHead: false,
    hasMore: false,
    loading: false,
    onSelect: vi.fn(),
    onHead: vi.fn(),
    onMore: vi.fn(),
    ...overrides,
  };
}

function renderPane(overrides: Partial<HistoryPaneProps> = {}) {
  return render(<HistoryPane {...props(overrides)} />);
}

describe("HistoryPane commits", () => {
  it("renders commit rows with the main visual parts", () => {
    renderPane({ selectedOID: commits[0].oid });

    expect(screen.getByRole("heading", { name: "Commits" })).toBeInTheDocument();
    const row = screen.getByRole("button", { name: /Fix history paging/ });
    expect(within(row).getByText("Fix history paging")).toBeInTheDocument();
    expect(within(row).getByText("11111111")).toBeInTheDocument();
    expect(within(row).getByText("Ada")).toBeInTheDocument();
    expect(row.querySelector(".commit-line")).toBeInTheDocument();
    expect(row.querySelector("time")).toHaveAttribute("dateTime", commits[0].date);
  });

  it("marks the selected commit", () => {
    renderPane({ selectedOID: commits[1].oid });

    const first = screen.getByRole("button", { name: /Fix history paging/ });
    const second = screen.getByRole("button", { name: /Update docs/ });
    expect(first).toHaveAttribute("aria-pressed", "false");
    expect(first).not.toHaveClass("is-selected");
    expect(second).toHaveAttribute("aria-pressed", "true");
    expect(second).toHaveClass("is-selected");
  });

  it("reports the clicked commit", async () => {
    const onSelect = vi.fn();
    renderPane({ onSelect });

    await userEvent.setup().click(screen.getByRole("button", { name: /Update docs/ }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(commits[1]);
  });

  it("falls back for an empty subject and an unreadable date", () => {
    renderPane({
      commits: [{ oid: "abcdef1234567890", subject: "", author: "Ada", date: "not-a-date" }],
    });

    const row = screen.getByRole("button", { name: /\(No message\)/ });
    expect(within(row).getByText("(No message)")).toBeInTheDocument();
    expect(within(row).getByText("Unknown date")).toBeInTheDocument();
    expect(row.querySelector("time")).not.toHaveAttribute("dateTime");
  });
});

describe("HistoryPane controls", () => {
  it("returns to HEAD only when the caller allows it", async () => {
    const onHead = vi.fn();
    renderPane({ canReturnToHead: true, onHead });

    await userEvent.setup().click(screen.getByRole("button", { name: "Back to HEAD" }));
    expect(onHead).toHaveBeenCalledTimes(1);
  });

  it("hides Back to HEAD when not allowed", () => {
    renderPane({ canReturnToHead: false });
    expect(screen.queryByRole("button", { name: "Back to HEAD" })).not.toBeInTheDocument();
  });

  it("loads another page only when more commits exist", async () => {
    const onMore = vi.fn();
    renderPane({ hasMore: true, onMore });

    await userEvent.setup().click(screen.getByRole("button", { name: "Load more" }));
    expect(onMore).toHaveBeenCalledTimes(1);
  });

  it("hides Load more when the history is complete", () => {
    renderPane({ hasMore: false });
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("disables commit and paging controls while loading", () => {
    renderPane({ canReturnToHead: true, hasMore: true, loading: true });

    for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled();
  });
});

describe("HistoryPane empty states", () => {
  it("describes an unborn HEAD", () => {
    renderPane({ commits: [] });

    expect(screen.getByText("No commits")).toBeInTheDocument();
    expect(screen.getByText("HEAD has not been created yet.")).toBeInTheDocument();
  });

  it("shows loading instead of an empty history", () => {
    renderPane({ commits: [], loading: true });

    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText("No commits")).not.toBeInTheDocument();
  });
});
