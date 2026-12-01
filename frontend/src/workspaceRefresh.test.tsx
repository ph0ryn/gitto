import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import RepositorySession from "./repositorySession";
import { useWorkspaceRefresh, type RefreshControllers } from "./workspaceRefresh";

import type { Repo, Status } from "./types";

const base = "/r/0123456789abcdef0123456789abcdef";

const repo: Repo = {
  appVersion: "1.0.0",
  name: "sample-repo",
  path: "/tmp/sample-repo",
  head: "main",
  bare: false,
  branches: [{ name: "main", revision: "refs/heads/main" }],
};
const status: Status = { staged: [], unstaged: [], untracked: [], conflicts: [] };

/** jsdom has no EventSource; the tests push repository events by hand. */
const instances: FakeEventSource[] = [];

class FakeEventSource {
  static readonly CLOSED = 2;

  readyState = 1;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Set<(event: MessageEvent) => void>>();

  constructor(readonly url: string) {
    instances.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }

  open() {
    this.emit("open", new MessageEvent("open"));
  }

  change(version: string) {
    this.emit("change", new MessageEvent("change", { data: JSON.stringify({ version }) }));
  }

  private emit(type: string, event: MessageEvent) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function noop() {}
async function noPreview() {}

function Probe({
  refresh,
  refreshPreview = noPreview,
  enabled = true,
  ready = true,
  selectedCommit = null,
  openFilePath,
}: {
  refresh: (signal: AbortSignal) => Promise<{ repo: Repo; status: Status } | null>;
  refreshPreview?: (signal: AbortSignal, repo: Repo, status: Status) => Promise<void>;
  enabled?: boolean;
  ready?: boolean;
  selectedCommit?: string | null;
  openFilePath?: string;
}) {
  const controllers = useRef<RefreshControllers>({ workspace: null, preview: null });
  useWorkspaceRefresh({
    enabled,
    ready,
    selectedCommit,
    openFilePath,
    selectedChange: null,
    refresh,
    refreshPreview,
    controllers,
    resetErrors: noop,
  });
  return null;
}

async function mountRepository(children: React.ReactNode) {
  window.history.replaceState(null, "", `${base}/`);
  const result = render(<RepositorySession>{children}</RepositorySession>);
  await act(async () => instances[0].open());
  return result;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  instances.length = 0;
  document.title = "gitto";
  window.history.replaceState(null, "", "/");
});

describe("useWorkspaceRefresh", () => {
  it("refreshes once for each repository change version", async () => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    const refresh = vi.fn(async () => null);
    await mountRepository(<Probe refresh={refresh} />);

    await act(async () => instances[0].change("version-1"));
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => instances[0].change("version-1"));
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => instances[0].change("version-2"));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("does not refresh while disabled, and applies the pending version once ready", async () => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    const refresh = vi.fn(async () => null);
    const result = await mountRepository(<Probe refresh={refresh} enabled={false} />);

    await act(async () => instances[0].change("version-1"));
    expect(refresh).not.toHaveBeenCalled();

    result.rerender(
      <RepositorySession>
        <Probe refresh={refresh} enabled={false} ready={false} />
      </RepositorySession>,
    );
    expect(refresh).not.toHaveBeenCalled();

    result.rerender(
      <RepositorySession>
        <Probe refresh={refresh} />
      </RepositorySession>,
    );
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes on focus and on return, and aborts a pending refresh while hidden", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    let pending!: AbortSignal;
    let resolveRefresh!: (value: null) => void;
    const refresh = vi.fn(
      (signal: AbortSignal) =>
        new Promise<null>((resolve) => {
          pending = signal;
          resolveRefresh = resolve;
        }),
    );
    render(<Probe refresh={refresh} />);

    await act(async () => fireEvent(window, new Event("focus")));
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => fireEvent(window, new Event("focus")));
    expect(refresh).toHaveBeenCalledTimes(1);

    hidden.mockReturnValue(true);
    await act(async () => fireEvent(document, new Event("visibilitychange")));
    expect(pending.aborted).toBe(true);
    await act(async () => resolveRefresh(null));

    hidden.mockReturnValue(false);
    await act(async () => fireEvent(document, new Event("visibilitychange")));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("refreshes once when focus and visibility report the same return", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const refresh = vi.fn(async () => null);
    render(<Probe refresh={refresh} />);

    await act(async () => {
      hidden.mockReturnValue(true);
      fireEvent(document, new Event("visibilitychange"));
      hidden.mockReturnValue(false);
      fireEvent(document, new Event("visibilitychange"));
      fireEvent(window, new Event("focus"));
    });

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("resumes a queued refresh after the effect tears down mid-flight", async () => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    const pending: Array<(value: null) => void> = [];
    const refresh = vi.fn(
      () =>
        new Promise<null>((resolve) => {
          pending.push(resolve);
        }),
    );
    const result = await mountRepository(<Probe refresh={refresh} />);

    await act(async () => instances[0].change("version-1"));
    await act(async () => instances[0].change("version-2"));
    expect(refresh).toHaveBeenCalledTimes(1);

    // Closing a view re-runs the effect and aborts the pass; the queued version survives.
    result.rerender(
      <RepositorySession>
        <Probe refresh={refresh} openFilePath="README.md" />
      </RepositorySession>,
    );
    expect(refresh).toHaveBeenCalledTimes(2);

    await act(async () => pending[1](null));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("holds a repository change until the tab is visible again", async () => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const refresh = vi.fn(async () => null);
    await mountRepository(<Probe refresh={refresh} />);

    await act(async () => instances[0].change("version-1"));
    expect(refresh).not.toHaveBeenCalled();

    hidden.mockReturnValue(false);
    await act(async () => fireEvent(document, new Event("visibilitychange")));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes the open preview with the workspace unless a commit is selected", async () => {
    const refresh = vi.fn(async () => ({ repo, status }));
    const refreshPreview = vi.fn(async () => {});
    const result = render(
      <Probe refresh={refresh} refreshPreview={refreshPreview} openFilePath="README.md" />,
    );

    await act(async () => fireEvent(window, new Event("focus")));
    expect(refreshPreview).toHaveBeenCalledWith(expect.any(AbortSignal), repo, status);

    result.rerender(
      <Probe
        refresh={refresh}
        refreshPreview={refreshPreview}
        selectedCommit="abc123456789"
        openFilePath="README.md"
      />,
    );
    await act(async () => fireEvent(window, new Event("focus")));
    expect(refreshPreview).toHaveBeenCalledTimes(1);
  });

  it("never refreshes on a timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const refresh = vi.fn(async () => null);
    render(<Probe refresh={refresh} />);

    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(refresh).not.toHaveBeenCalled();
  });

  it("queues one follow-up refresh when changes arrive during an in-flight refresh", async () => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    const pending: Array<(value: { repo: Repo; status: Status } | null) => void> = [];
    const refresh = vi.fn(
      () =>
        new Promise<{ repo: Repo; status: Status } | null>((resolve) => {
          pending.push(resolve);
        }),
    );
    await mountRepository(<Probe refresh={refresh} />);

    await act(async () => instances[0].change("version-1"));
    await act(async () => instances[0].change("version-2"));
    await act(async () => instances[0].change("version-3"));
    expect(refresh).toHaveBeenCalledTimes(1);

    await act(async () => pending[0]({ repo, status }));
    expect(refresh).toHaveBeenCalledTimes(2);

    await act(async () => pending[1]({ repo, status }));
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
