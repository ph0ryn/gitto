import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import FilesPane from "./filesPane";

import type { Repo } from "./types";
import type { Workspace } from "./useWorkspace";

afterEach(cleanup);

const branchRevision = "9f1c2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f";
const repo: Repo = {
  appVersion: "0.0.0-test",
  name: "hello-gitto",
  path: "/tmp/hello-gitto",
  head: "main",
  bare: false,
  branches: [{ name: "main", revision: branchRevision }],
};

/** FilesPane reads a few fields of the workspace; the rest stays absent on purpose. */
function workspace(overrides: Partial<Workspace>): Workspace {
  return {
    repo,
    busy: false,
    selectedCommit: null,
    selectedBranchRevision: branchRevision,
    showHeadOption: false,
    chooseRevision: vi.fn(),
    tree: [],
    fileCount: 0,
    localPaths: [],
    viewingHead: true,
    refreshVersion: 0,
    loadChildren: vi.fn(),
    openEntry: vi.fn(),
    setError: vi.fn(),
    fileView: null,
    selectedChange: null,
    viewLabel: "Select a file",
    ...overrides,
  } as unknown as Workspace;
}

function branchSelect() {
  return screen.getByRole("combobox", { name: "Branch" });
}

describe("FilesPane branch selector", () => {
  it("selects the branch that the displayed revision belongs to", () => {
    render(<FilesPane workspace={workspace({})} />);

    expect(branchSelect()).toHaveValue(branchRevision);
    expect(screen.queryByRole("option", { name: /^Commit / })).not.toBeInTheDocument();
  });

  it("names a revision from the URL that matches no branch instead of showing another one", () => {
    const revision = "abc1234def567890abc1234def567890abc12345";
    render(<FilesPane workspace={workspace({ selectedBranchRevision: revision })} />);

    // The selector shows the revision actually displayed, not the first branch.
    expect(branchSelect()).toHaveValue(revision);
    expect(screen.getByRole("option", { name: "Commit abc1234d" })).toBeInTheDocument();
  });

  it("uses the revision verbatim when it is not a commit hash", () => {
    render(<FilesPane workspace={workspace({ selectedBranchRevision: "refs/tags/v1.0" })} />);

    expect(branchSelect()).toHaveValue("refs/tags/v1.0");
    expect(screen.getByRole("option", { name: "refs/tags/v1.0" })).toBeInTheDocument();
  });

  it("keeps the selected commit option when the URL names a commit view", () => {
    const commit = "abc1234def567890abc1234def567890abc12345";
    render(
      <FilesPane
        workspace={workspace({ selectedCommit: commit, selectedBranchRevision: "HEAD" })}
      />,
    );

    expect(branchSelect()).toHaveValue(commit);
    expect(screen.getByRole("option", { name: "Commit abc1234d" })).toBeInTheDocument();
  });
});
