import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import HistoryPane from "./historyPane";

import type { Commit } from "./types";
import type { Workspace } from "./useWorkspace";

afterEach(cleanup);

const commit: Commit = {
  id: "abc1234def567890abc1234def567890abc12345",
  shortId: "abc1234d",
  summary: "Odd timestamp",
  message: "Odd timestamp",
  author: "A U Thor",
  time: 1_760_000_000,
  parents: [],
};

/** HistoryPane reads a few fields of the workspace; the rest stays absent on purpose. */
function workspace(commits: Commit[]): Workspace {
  return {
    commits,
    hasMore: false,
    commitTotal: commits.length,
    selectedCommit: null,
    busy: false,
    chooseCommit: vi.fn(),
    chooseRevision: vi.fn(),
    loadMore: vi.fn(),
  } as unknown as Workspace;
}

function commitTime() {
  const row = screen.getByRole("button", { name: /Odd timestamp/ });
  return row.querySelector("time");
}

describe("HistoryPane commit time", () => {
  it("keeps the machine-readable timestamp for a normal commit time", () => {
    render(<HistoryPane workspace={workspace([commit])} />);

    expect(commitTime()).toHaveAttribute("datetime", new Date(commit.time * 1000).toISOString());
    expect(commitTime()).not.toHaveTextContent("Unknown date");
  });

  it("renders a commit time outside the Date range without a timestamp attribute", () => {
    // 8.7e12 seconds is beyond ±8.64e15 ms, where toISOString() throws RangeError.
    render(<HistoryPane workspace={workspace([{ ...commit, time: 8.7e12 }])} />);

    expect(commitTime()).toBeInTheDocument();
    expect(commitTime()).not.toHaveAttribute("datetime");
    expect(commitTime()).toHaveTextContent("Unknown date");
  });
});
