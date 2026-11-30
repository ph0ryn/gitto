import "@testing-library/jest-dom/vitest";
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import RepositorySession from "./repositorySession";
import { useWorkspacePolling, type PollControllers } from "./workspacePolling";

import type { Repo, Status } from "./types";

const REPO_ID = "b".repeat(32);

type RefreshResult = { repo: Repo; status: Status } | null;

const refreshResult: NonNullable<RefreshResult> = {
  repo: {
    appVersion: "0.0.0",
    name: "polling",
    path: "/tmp/polling",
    head: "main",
    bare: false,
    branches: [],
  },
  status: { staged: [], unstaged: [], untracked: [], conflicts: [] },
};

const refreshPreview = async () => {};
const resetErrors = () => {};

function Harness({ refresh }: { refresh: (signal: AbortSignal) => Promise<RefreshResult> }) {
  const controllers = useRef<PollControllers>({ workspace: null, preview: null });
  useWorkspacePolling({
    enabled: true,
    ready: true,
    selectedCommit: null,
    openFilePath: undefined,
    selectedChange: null,
    refresh,
    refreshPreview,
    controllers,
    resetErrors,
  });
  return <p>polling</p>;
}

function deferred() {
  let resolve!: (value: RefreshResult) => void;
  const promise = new Promise<RefreshResult>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function installEventSource() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  class FakeEventSource {
    static readonly CLOSED = 2;
    readyState = 1;
    onerror: (() => void) | null = null;
    addEventListener(type: string, listener: (event: Event) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    }
    close() {
      this.readyState = FakeEventSource.CLOSED;
    }
  }
  vi.stubGlobal("EventSource", FakeEventSource);
  return {
    emit(type: string, data?: string) {
      const event = type === "change" ? new MessageEvent("change", { data }) : new Event(type);
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
  };
}

async function renderHarness(refresh: (signal: AbortSignal) => Promise<RefreshResult>) {
  window.history.replaceState(null, "", `/r/${REPO_ID}/`);
  const source = installEventSource();
  await act(async () => {
    render(
      <RepositorySession>
        <Harness refresh={refresh} />
      </RepositorySession>,
    );
  });
  await act(async () => source.emit("open"));
  return source;
}

describe("useWorkspacePolling", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  it("runs a follow-up refresh when a change arrives during an in-flight refresh", async () => {
    const pending: Array<ReturnType<typeof deferred>> = [];
    const refresh = vi.fn(() => {
      const next = deferred();
      pending.push(next);
      return next.promise;
    });
    const source = await renderHarness(refresh);

    await act(async () => source.emit("change", JSON.stringify({ version: "v1" })));
    expect(refresh).toHaveBeenCalledTimes(1);

    // The notification arrives while the first refresh is still running.
    await act(async () => source.emit("change", JSON.stringify({ version: "v2" })));
    expect(refresh).toHaveBeenCalledTimes(1);

    await act(async () => pending[0].resolve(refreshResult));
    expect(refresh).toHaveBeenCalledTimes(2);

    await act(async () => pending[1].resolve(refreshResult));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("coalesces several changes that arrive during one refresh into one follow-up", async () => {
    const pending: Array<ReturnType<typeof deferred>> = [];
    const refresh = vi.fn(() => {
      const next = deferred();
      pending.push(next);
      return next.promise;
    });
    const source = await renderHarness(refresh);

    await act(async () => source.emit("change", JSON.stringify({ version: "v1" })));
    await act(async () => source.emit("change", JSON.stringify({ version: "v2" })));
    await act(async () => source.emit("change", JSON.stringify({ version: "v3" })));
    expect(refresh).toHaveBeenCalledTimes(1);

    await act(async () => pending[0].resolve(refreshResult));
    expect(refresh).toHaveBeenCalledTimes(2);

    await act(async () => pending[1].resolve(refreshResult));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("does not refresh again when nothing changed during a refresh", async () => {
    const pending: Array<ReturnType<typeof deferred>> = [];
    const refresh = vi.fn(() => {
      const next = deferred();
      pending.push(next);
      return next.promise;
    });
    const source = await renderHarness(refresh);

    await act(async () => source.emit("change", JSON.stringify({ version: "v1" })));
    await act(async () => pending[0].resolve(refreshResult));
    expect(refresh).toHaveBeenCalledTimes(1);

    // The same version does not request another pass.
    await act(async () => source.emit("change", JSON.stringify({ version: "v1" })));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
