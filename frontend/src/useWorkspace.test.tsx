import "@testing-library/jest-dom/vitest";
import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import App from "./app";
import {
  commits,
  installFetch,
  registerCleanup,
  repo,
  response,
  type TestStatus,
} from "./appTestSetup";

type HeadSource = "repository" | "tree";

function installHeadTracking(source: HeadSource) {
  let head = commits.commits[0].id;
  const repoData = structuredClone(repo);
  if (source === "repository") repoData.branches = [{ name: "main", revision: head }];
  const options = {
    repoData,
    commitData: structuredClone(commits),
    statusData: { staged: [], unstaged: [], untracked: [], conflicts: [] } as TestStatus,
  };
  const fetchMock = installFetch(options);
  if (source === "tree") {
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      if (typeof input === "string" && input.startsWith("/api/tree")) {
        return originalFetch(input, init).then(async (value) => {
          const data = (await value.json()) as { entries: unknown[] };
          return response({ ...data, revision: head });
        });
      }
      return originalFetch(input, init);
    });
  }
  return {
    fetchMock,
    options,
    moveHead: (next: string) => {
      head = next;
      if (source === "repository") repoData.branches[0].revision = next;
    },
  };
}

function commitRequests(fetchMock: ReturnType<typeof installFetch>) {
  return fetchMock.mock.calls.filter(
    ([url]) => typeof url === "string" && url.startsWith("/api/commits"),
  );
}

describe("useWorkspace history refresh", () => {
  registerCleanup();

  it.each<HeadSource>(["repository", "tree"])(
    "keeps loaded history when the %s HEAD commit is unchanged",
    async (source) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { fetchMock, options } = installHeadTracking(source);
      await act(async () => {
        render(<App />);
      });
      expect(screen.getByRole("button", { name: /最初のコミット/ })).toBeInTheDocument();

      options.statusData.unstaged.push({ path: "README.md", oldPath: null, status: "modified" });
      fetchMock.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(commitRequests(fetchMock)).toHaveLength(0);
      expect(
        screen.getByRole("button", { name: "README.md diff (Unstaged · modified)" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /最初のコミット/ })).toBeInTheDocument();
    },
  );

  it.each<HeadSource>(["repository", "tree"])(
    "re-fetches history when the %s HEAD commit moves",
    async (source) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { fetchMock, options, moveHead } = installHeadTracking(source);
      await act(async () => {
        render(<App />);
      });
      expect(screen.getByRole("button", { name: /最初のコミット/ })).toBeInTheDocument();

      moveHead("def123456789");
      options.commitData.commits.unshift({
        ...commits.commits[0],
        id: "def123456789",
        shortId: "def1234",
        summary: "New HEAD",
      });
      fetchMock.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(commitRequests(fetchMock)).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledWith("/api/commits?revision=HEAD&offset=0&limit=50", {
        signal: expect.anything(),
      });
      expect(screen.getByRole("button", { name: /New HEAD/ })).toBeInTheDocument();
    },
  );
});
