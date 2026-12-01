import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vite-plus/test";

import App from "./app";
import { installFetch, registerCleanup, commits, repo, response } from "./appTestSetup";

import type {} from "./fileTree";

describe("App history", () => {
  registerCleanup();

  it.each([
    { hour: 0, time: "00:05" },
    { hour: 14, time: "14:05" },
  ])("shows the commit date with the local 24-hour time ($time)", async ({ hour, time }) => {
    installFetch({
      commitData: {
        ...commits,
        commits: [{ ...commits.commits[0], time: new Date(2026, 9, 12, hour, 5).getTime() / 1000 }],
      },
    });
    render(<App />);

    const history = await screen.findByRole("complementary", { name: "Commit history" });
    const commit = within(history).getByRole("button", { name: /最初のコミット/ });
    expect(commit.querySelector("time")?.textContent).toBe(`Oct 12, 2026, ${time}`);
  });

  it("refreshes every loaded history page without resetting pagination", async () => {
    const history = Array.from({ length: 75 }, (_, index) => ({
      ...commits.commits[0],
      id: `commit-${index}`,
      summary: `Commit ${index}`,
    }));
    const fetchMock = installFetch();
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      if (typeof input !== "string" || !input.startsWith("/api/commits"))
        return originalFetch(input, init);
      const query = new URL(input, "http://localhost").searchParams;
      const offset = Number(query.get("offset"));
      return response({
        commits: history.slice(offset, offset + 50),
        total: history.length,
        hasMore: offset + 50 < history.length,
      });
    });
    await act(async () => {
      render(<App />);
    });
    const heading = within(screen.getByRole("complementary", { name: "Commit history" })).getByRole(
      "heading",
      { name: "Commits" },
    ).parentElement!;
    expect(within(heading).getByText("75")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    expect(within(heading).getByText("75")).toBeInTheDocument();
    const pane = screen.getByRole("complementary", { name: "Commit history" });
    expect(within(pane).getAllByRole("button")).toHaveLength(75);
    history.unshift({ ...commits.commits[0], id: "new-commit", summary: "New commit" });
    fetchMock.mockClear();
    await act(async () => {
      fireEvent(window, new Event("focus"));
    });
    await waitFor(() => expect(within(pane).getAllByRole("button")).toHaveLength(76));
    expect(within(heading).getByText("76")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /New commit/ })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/commits?revision=HEAD&offset=50&limit=50",
      expect.anything(),
    );
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("skips commits an overlapping page repeats when loading more", async () => {
    const history = Array.from({ length: 98 }, (_, index) => ({
      ...commits.commits[0],
      id: `commit-${index}`,
      summary: `Commit ${index}`,
    }));
    const fetchMock = installFetch();
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      if (typeof input !== "string" || !input.startsWith("/api/commits"))
        return originalFetch(input, init);
      const offset = Number(new URL(input, "http://localhost").searchParams.get("offset"));
      // Overlap the last commit of the previous page, as a concurrent refresh can.
      const start = offset === 0 ? 0 : offset - 1;
      return response({
        commits: history.slice(start, start + 50),
        total: history.length,
        hasMore: start + 50 < history.length,
      });
    });
    await act(async () => {
      render(<App />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });

    const pane = screen.getByRole("complementary", { name: "Commit history" });
    expect(within(pane).getAllByRole("button")).toHaveLength(98);
  });

  it("returns from a historical commit to the branch tip", async () => {
    const fetchMock = installFetch();
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: /最初のコミット/ }));
    await waitFor(() => expect(document.querySelector(".diff-table")).toBeInTheDocument());
    expect(screen.getByLabelText("Branch")).toHaveValue("abc123456789");
    fetchMock.mockClear();
    await user.selectOptions(screen.getByLabelText("Branch"), "refs/heads/main");

    await waitFor(() => expect(document.querySelector(".diff-table")).not.toBeInTheDocument());
    expect(screen.getByLabelText("Branch")).toHaveValue("refs/heads/main");
    expect(fetchMock).toHaveBeenCalledWith("/api/tree?revision=HEAD&path=", {
      signal: expect.anything(),
    });
  });

  it.each([
    { head: "main", branch: "refs/heads/main" },
    { head: "deadbee", branch: "HEAD" },
  ])("returns from a viewed commit to HEAD ($head)", async ({ head, branch }) => {
    const fetchMock = installFetch({
      repoData: {
        ...repo,
        head,
        branches: [{ name: "feature", revision: "refs/heads/feature" }, ...repo.branches],
      },
    });
    const user = userEvent.setup();
    render(<App />);

    const history = await screen.findByRole("complementary", { name: "Commit history" });
    expect(within(history).queryByRole("button", { name: "Back to HEAD" })).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Branch"), "refs/heads/feature");
    await user.click(within(history).getByRole("button", { name: /最初のコミット/ }));
    const backToHead = await within(history).findByRole("button", { name: "Back to HEAD" });
    expect(
      within(history).getByRole("heading", { name: "Commits" }).parentElement,
    ).toContainElement(backToHead);
    expect(
      backToHead.compareDocumentPosition(within(history).getByText("1")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await user.click(
      within(screen.getByRole("complementary", { name: "File tree" })).getByRole("button", {
        name: "README.md",
      }),
    );
    await screen.findByText("# gitto");
    await user.click(screen.getByRole("button", { name: "Close view" }));
    expect(within(history).getByRole("button", { name: "Back to HEAD" })).toBeVisible();
    fetchMock.mockClear();
    await user.click(within(history).getByRole("button", { name: "Back to HEAD" }));

    await waitFor(() =>
      expect(
        within(history).queryByRole("button", { name: "Back to HEAD" }),
      ).not.toBeInTheDocument(),
    );
    expect(within(history).getByRole("button", { name: /最初のコミット/ })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByLabelText("Branch")).toHaveValue(branch);
    expect(
      screen.getByRole("button", { name: "src/main.ts diff (Staged · modified)" }),
    ).toBeVisible();
    expect(screen.getByLabelText("Repository information")).toHaveTextContent("HEAD · abc1234");
    expect(fetchMock).toHaveBeenCalledWith("/api/commits?revision=HEAD&offset=0&limit=50", {
      signal: expect.anything(),
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/tree?revision=HEAD&path=", {
      signal: expect.anything(),
    });
  });

  it("disables Back to HEAD while loading and keeps it available if loading fails", async () => {
    const fetchMock = installFetch();
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: /最初のコミット/ }));
    const backToHead = await screen.findByRole("button", { name: "Back to HEAD" });
    let releaseHead!: () => void;
    const headResponse = new Promise<Response>((resolve) => {
      releaseHead = () => void response({ error: "Could not load HEAD." }, 500).then(resolve);
    });
    fetchMock.mockImplementationOnce(() => headResponse);

    await user.click(backToHead);
    expect(backToHead).toBeDisabled();
    expect(screen.getByLabelText("Branch")).toBeDisabled();
    releaseHead();

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load HEAD.");
    expect(backToHead).toBeEnabled();
    expect(screen.getByLabelText("Branch")).toHaveValue("abc123456789");
    await user.click(backToHead);
    await waitFor(() => expect(backToHead).not.toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
