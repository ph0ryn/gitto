import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import App from "./app";
import { demoFetch } from "./demo";
import RepositorySession, { useRepositoryChangeVersion } from "./repositorySession";

import type { ReactNode } from "react";

const base = "/r/0123456789abcdef0123456789abcdef";
const closeKey = "gitto:closed:0123456789abcdef0123456789abcdef";

type Listener = (event: MessageEvent) => void;

/** jsdom has no EventSource; this fake gives the tests explicit control. */
class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  url: string;
  readyState = FakeEventSource.CONNECTING;
  closed = false;
  onerror: ((event: Event) => void) | null = null;
  private listeners = new Map<string, Set<Listener>>();

  constructor(url: string) {
    this.url = url;
    instances.push(this);
  }

  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }

  private emit(type: string, event: MessageEvent) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  /** The server accepted the stream. */
  open() {
    this.readyState = FakeEventSource.OPEN;
    this.emit("open", new MessageEvent("open"));
  }

  change(version: string) {
    this.emit("change", new MessageEvent("change", { data: JSON.stringify({ version }) }));
  }

  /** The version the stream starts from: sent on every (re)connect, not on a change. */
  snapshot(version: string) {
    this.emit(
      "change",
      new MessageEvent("change", { data: JSON.stringify({ version, snapshot: true }) }),
    );
  }

  repositoryClosed() {
    this.emit("closed", new MessageEvent("closed", { data: "{}" }));
  }

  /** Network trouble: reconnectable keeps the browser retrying; otherwise it gives up. */
  fail(reconnectable: boolean) {
    this.readyState = reconnectable ? FakeEventSource.CONNECTING : FakeEventSource.CLOSED;
    this.onerror?.(new Event("error"));
  }
}

const instances: FakeEventSource[] = [];

function stubEventSource() {
  vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
}

function installFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (typeof input !== "string" || !input.startsWith(`${base}/api/`))
      throw new Error("Unexpected unscoped request.");
    const path = input.slice(base.length);
    if (path === "/api/close") return Promise.resolve(Response.json({}));
    return demoFetch(path, init);
  });
}

async function mount(children?: ReactNode) {
  window.history.replaceState(null, "", `${base}/`);
  let result!: ReturnType<typeof render>;
  await act(async () => {
    result = render(<RepositorySession>{children ?? <App />}</RepositorySession>);
  });
  return result;
}

async function click(name: string) {
  await act(async () => fireEvent.click(screen.getByRole("button", { name })));
}

function VersionProbe() {
  const version = useRepositoryChangeVersion();
  return <span data-testid="version">{version ?? "none"}</span>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  instances.length = 0;
  document.title = "gitto";
  window.history.replaceState(null, "", "/");
  localStorage.removeItem(closeKey);
});

describe("Repository session", () => {
  it("connects to /api/events once and mounts the repository without polling", async () => {
    stubEventSource();
    const fetchMock = installFetch();
    await mount();
    expect(instances).toHaveLength(1);
    expect(instances[0].url).toBe(`${base}/api/events`);
    expect(instances[0].readyState).toBe(FakeEventSource.CONNECTING);
    expect(
      fetchMock.mock.calls.every(
        ([url]) => typeof url === "string" && url.startsWith(`${base}/api/`),
      ),
    ).toBe(true);
    // The banner disappears once the stream is open, and the app works normally.
    expect(screen.getByRole("status")).toHaveTextContent("Connecting");
    await act(async () => instances[0].open());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "hello-gitto" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Close repository" })).toBeEnabled();
  });

  it("places an accessible close icon immediately after the branch selector", async () => {
    stubEventSource();
    installFetch();
    await mount();
    await act(async () => instances[0].open());
    const branch = screen.getByRole("combobox", { name: "Branch" });
    const close = screen.getByRole("button", { name: "Close repository" });
    expect(branch.nextElementSibling).toBe(close);
    expect(close).not.toHaveTextContent(/\S/);
    expect(close).toHaveAttribute("title", "Close repository");
    expect(close.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  it("feeds change events into useRepositoryChangeVersion and ignores malformed ones", async () => {
    stubEventSource();
    await mount(<VersionProbe />);
    expect(screen.getByTestId("version")).toHaveTextContent("none");
    await act(async () => {
      instances[0].open();
      instances[0].change("abc123");
    });
    expect(screen.getByTestId("version")).toHaveTextContent("abc123");
    await act(async () => instances[0].change("def456"));
    expect(screen.getByTestId("version")).toHaveTextContent("def456");
    await act(async () => {
      const malformed = new MessageEvent("change", { data: "not json" });
      instances[0]["emit"]("change", malformed);
      instances[0]["emit"]("change", new MessageEvent("change", { data: '{"version":42}' }));
    });
    expect(screen.getByTestId("version")).toHaveTextContent("def456");
  });

  it("treats the snapshot a stream opens with as its baseline", async () => {
    stubEventSource();
    await mount(<VersionProbe />);
    expect(screen.getByTestId("version")).toHaveTextContent("none");
    await act(async () => {
      instances[0].open();
      instances[0].snapshot("base-version");
    });
    expect(screen.getByTestId("version")).toHaveTextContent("none");
    await act(async () => instances[0].change("changed-version"));
    expect(screen.getByTestId("version")).toHaveTextContent("changed-version");
  });

  it("publishes a reconnect snapshot that differs from the version this tab has", async () => {
    stubEventSource();
    await mount(<VersionProbe />);
    await act(async () => {
      instances[0].open();
      instances[0].snapshot("base-version");
    });
    await act(async () => instances[0].fail(true));
    expect(screen.getByRole("status")).toHaveTextContent("Reconnecting");
    await act(async () => {
      instances[0].open();
      // Nothing changed while the stream was down.
      instances[0].snapshot("base-version");
    });
    expect(screen.getByTestId("version")).toHaveTextContent("none");
    await act(async () => instances[0].snapshot("missed-version"));
    expect(screen.getByTestId("version")).toHaveTextContent("missed-version");
  });

  it("refreshes the workspace only for a reconnect snapshot that reports a missed change", async () => {
    stubEventSource();
    const fetchMock = installFetch();
    await mount();
    await act(async () => {
      instances[0].open();
      instances[0].snapshot("base-version");
    });
    const loaded = fetchMock.mock.calls.length;
    await act(async () => instances[0].fail(true));
    await act(async () => {
      instances[0].open();
      instances[0].snapshot("base-version");
    });
    expect(fetchMock).toHaveBeenCalledTimes(loaded);
    await act(async () => instances[0].snapshot("missed-version"));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(loaded));
  });

  it("shows a reconnecting banner without unmounting the repository view", async () => {
    stubEventSource();
    installFetch();
    await mount();
    await act(async () => instances[0].open());
    await click("README.md");
    expect(screen.getByRole("region", { name: "Repository content" })).toHaveTextContent(
      "# hello-gitto",
    );
    // A transient disconnect keeps every expanded and selected state in place.
    await act(async () => instances[0].fail(true));
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Reconnecting");
    expect(status).toHaveTextContent(/gitto/);
    expect(screen.getByRole("heading", { name: "README.md" })).toBeVisible();
    expect(screen.getByRole("region", { name: "Repository content" })).toHaveTextContent(
      "# hello-gitto",
    );
    expect(instances).toHaveLength(1);
    expect(instances[0].closed).toBe(false);
    // EventSource reconnects on its own; the banner clears without a remount.
    await act(async () => instances[0].open());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "README.md" })).toBeVisible();
  });

  it("keeps reconnecting through repeated failures without reloading the view", async () => {
    stubEventSource();
    installFetch();
    await mount();
    await act(async () => instances[0].open());
    await click("README.md");
    await act(async () => {
      instances[0].fail(true);
      instances[0].fail(true);
      instances[0].fail(true);
    });
    expect(screen.getByRole("status")).toHaveTextContent("Reconnecting");
    expect(screen.getByRole("heading", { name: "README.md" })).toBeVisible();
    expect(instances).toHaveLength(1);
  });

  it("closes the tab view when the server refuses the stream permanently", async () => {
    stubEventSource();
    const fetchMock = installFetch();
    await mount();
    await act(async () => instances[0].fail(false));
    expect(screen.getByRole("heading", { name: "Repository closed" })).toBeVisible();
    expect(instances[0].closed).toBe(true);
    expect(document.title).toBe("Repository closed | gitto");
    const count = fetchMock.mock.calls.length;
    await act(async () => {
      instances.push(new FakeEventSource(`${base}/api/events`));
      instances[1].fail(false);
    });
    expect(fetchMock).toHaveBeenCalledTimes(count);
  });

  it("never loads repository data when the first connection reports a removed registration", async () => {
    stubEventSource();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ error: "Registration removed" }, { status: 404 }));
    await mount();
    await act(async () => instances[0].fail(false));
    expect(screen.getByRole("heading", { name: "Repository closed" })).toBeVisible();
    expect(instances[0].closed).toBe(true);
    const count = fetchMock.mock.calls.length;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(fetchMock).toHaveBeenCalledTimes(count);
  });

  it("closes immediately when the server sends the closed event", async () => {
    stubEventSource();
    const fetchMock = installFetch();
    await mount();
    await act(async () => instances[0].open());
    await click("README.md");
    expect(screen.getByRole("region", { name: "Repository content" })).toHaveTextContent(
      "hello-gitto",
    );
    await act(async () => instances[0].repositoryClosed());
    expect(screen.getByRole("heading", { name: "Repository closed" })).toBeVisible();
    expect(document.body).not.toHaveTextContent("hello-gitto");
    expect(document.body).not.toHaveTextContent("/demo/");
    expect(screen.queryByRole("region", { name: "Repository content" })).not.toBeInTheDocument();
    expect(document.title).toBe("Repository closed | gitto");
    // Only the tab that requested the close records the marker; late events change nothing.
    expect(localStorage.getItem(closeKey)).toBeNull();
    const count = fetchMock.mock.calls.length;
    await act(async () => {
      instances[0].change("abc123");
      instances[0].open();
    });
    expect(fetchMock).toHaveBeenCalledTimes(count);
  });

  it("posts /api/close exactly once per click and clears all repository content", async () => {
    stubEventSource();
    const fetchMock = installFetch();
    await mount();
    await act(async () => instances[0].open());
    await click("README.md");
    expect(screen.getByRole("region", { name: "Repository content" })).toHaveTextContent(
      "hello-gitto",
    );
    await click("Close repository");
    expect(
      screen.queryByRole("group", { name: "Close repository in all tabs?" }),
    ).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(`${base}/api/close`, {
      method: "POST",
      headers: { "X-Gitto-Request": "1" },
      signal: expect.any(AbortSignal),
    });
    expect(screen.getByRole("heading", { name: "Repository closed" })).toBeVisible();
    expect(localStorage.getItem(closeKey)).toBe("1");
    const count = fetchMock.mock.calls.length;
    await act(async () => instances[0].open());
    expect(fetchMock).toHaveBeenCalledTimes(count);
  });

  it("disables the close icon while the immediate close request is pending", async () => {
    stubEventSource();
    const fetchMock = installFetch();
    const originalFetch = fetchMock.getMockImplementation()!;
    let resolveClose!: (value: Response) => void;
    const pendingClose = new Promise<Response>((resolve) => {
      resolveClose = resolve;
    });
    fetchMock.mockImplementation((input, init) =>
      input === `${base}/api/close` ? pendingClose : originalFetch(input, init),
    );
    await mount();
    await act(async () => instances[0].open());
    await click("Close repository");
    expect(screen.getByRole("button", { name: "Close repository" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Close all tabs" })).not.toBeInTheDocument();
    await click("Close repository");
    expect(fetchMock.mock.calls.filter(([url]) => url === `${base}/api/close`)).toHaveLength(1);
    await act(async () => resolveClose(Response.json({})));
    expect(screen.getByRole("heading", { name: "Repository closed" })).toBeVisible();
  });

  it("keeps the repository open after a failed close and lets the user retry", async () => {
    stubEventSource();
    const fetchMock = installFetch();
    const originalFetch = fetchMock.getMockImplementation()!;
    let closeFails = true;
    fetchMock.mockImplementation((input, init) =>
      input === `${base}/api/close` && closeFails
        ? Promise.resolve(Response.json({ error: "Temporarily unavailable" }, { status: 503 }))
        : originalFetch(input, init),
    );
    await mount();
    await act(async () => instances[0].open());
    await click("Close repository");
    expect(screen.getByRole("alert")).toHaveTextContent(/Could not close repository/);
    expect(screen.getByRole("alert")).toHaveTextContent("Temporarily unavailable");
    expect(localStorage.getItem(closeKey)).toBeNull();
    expect(screen.getByRole("heading", { name: "hello-gitto" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Repository closed" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close repository" })).toBeEnabled();
    closeFails = false;
    await click("Close repository");
    expect(screen.getByRole("heading", { name: "Repository closed" })).toBeVisible();
  });

  it("can close even while the stream is reconnecting", async () => {
    stubEventSource();
    installFetch();
    await mount();
    await act(async () => {
      instances[0].open();
      instances[0].fail(true);
    });
    expect(screen.getByRole("status")).toHaveTextContent("Reconnecting");
    await click("Close repository");
    expect(screen.getByRole("heading", { name: "Repository closed" })).toBeVisible();
    expect(localStorage.getItem(closeKey)).toBe("1");
  });

  it("never closes on pagehide, beforeunload, unload, or component unmount", async () => {
    stubEventSource();
    const fetchMock = installFetch();
    const result = await mount();
    await act(async () => instances[0].open());
    for (const event of ["beforeunload", "pagehide", "unload"]) fireEvent(window, new Event(event));
    result.unmount();
    expect(instances[0].closed).toBe(true);
    const count = fetchMock.mock.calls.length;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(fetchMock).toHaveBeenCalledTimes(count);
    expect(
      fetchMock.mock.calls.some(([url]) => typeof url === "string" && url.endsWith("/close")),
    ).toBe(false);
  });

  it("closes on a same-repository storage notification from another tab", async () => {
    stubEventSource();
    installFetch();
    await mount();
    await act(async () => {
      instances[0].open();
      instances[0].fail(true);
    });
    await act(async () => {
      localStorage.setItem(closeKey, "1");
      fireEvent(
        window,
        new StorageEvent("storage", {
          key: closeKey,
          newValue: "1",
          storageArea: localStorage,
        }),
      );
    });
    expect(screen.getByRole("heading", { name: "Repository closed" })).toBeVisible();
  });

  it("retains successful close across remount without opening a new stream", async () => {
    stubEventSource();
    installFetch();
    const result = await mount();
    await act(async () => instances[0].open());
    await click("Close repository");
    result.unmount();
    await mount();
    expect(screen.getByRole("heading", { name: "Repository closed" })).toBeVisible();
    expect(instances).toHaveLength(1);
  });

  it("rechecks a missed close marker when the stream breaks", async () => {
    stubEventSource();
    installFetch();
    await mount();
    await act(async () => instances[0].open());
    localStorage.setItem(closeKey, "1");
    await act(async () => instances[0].fail(true));
    expect(screen.getByRole("heading", { name: "Repository closed" })).toBeVisible();
  });

  it("does not fail a successful close when browser storage is denied", async () => {
    stubEventSource();
    installFetch();
    await mount();
    await act(async () => instances[0].open());
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage denied", "SecurityError");
    });
    await click("Close repository");
    expect(screen.getByRole("heading", { name: "Repository closed" })).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(/could not notify other tabs/i);
    expect(document.body).not.toHaveTextContent("hello-gitto");
  });

  it("does not confuse a missing file with a removed repository registration", async () => {
    stubEventSource();
    const fetchMock = installFetch();
    await mount();
    await act(async () => instances[0].open());
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) =>
      typeof input === "string" && input.startsWith(`${base}/api/file-view`)
        ? Promise.resolve(Response.json({ error: "File was removed" }, { status: 404 }))
        : originalFetch(input, init),
    );
    await click("README.md");
    expect(screen.getByRole("alert")).toHaveTextContent("File was removed");
    await act(async () => instances[0].change("abc123"));
    expect(screen.getByRole("heading", { name: "hello-gitto" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Repository closed" })).not.toBeInTheDocument();
  });

  it("does not start more repository loads if another tab closes it during startup", async () => {
    stubEventSource();
    const fetchMock = installFetch();
    const originalFetch = fetchMock.getMockImplementation()!;
    let resolveRepo!: (value: Response) => void;
    const pendingRepo = new Promise<Response>((resolve) => {
      resolveRepo = resolve;
    });
    fetchMock.mockImplementation((input, init) =>
      input === `${base}/api/repo` ? pendingRepo : originalFetch(input, init),
    );
    await mount();
    await act(async () => instances[0].repositoryClosed());
    expect(screen.getByRole("heading", { name: "Repository closed" })).toBeVisible();
    const count = fetchMock.mock.calls.length;
    await act(async () => resolveRepo(await demoFetch("/api/repo")));
    expect(fetchMock).toHaveBeenCalledTimes(count);
    expect(document.body).not.toHaveTextContent("hello-gitto");
  });

  it("explains an invalid repository URL instead of rendering a blank page", async () => {
    stubEventSource();
    const fetchMock = vi.spyOn(globalThis, "fetch");
    window.history.replaceState(null, "", "/r/not-a-repository-id/");
    await act(async () => {
      render(
        <RepositorySession>
          <App />
        </RepositorySession>,
      );
    });
    expect(screen.getByText("Invalid repository URL")).toBeVisible();
    expect(screen.getByText("Open the repository URL printed by gitto.")).toBeVisible();
    // Nothing is loaded and no stream is opened for a URL the server could not serve.
    expect(screen.queryByRole("combobox", { name: "Branch" })).not.toBeInTheDocument();
    expect(instances).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["test", "demo"])("does not create a live lifecycle for a %s root page", async (mode) => {
    vi.stubEnv("MODE", mode);
    stubEventSource();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(demoFetch);
    await act(async () => {
      render(
        <RepositorySession>
          <App />
        </RepositorySession>,
      );
    });
    await waitFor(() => expect(screen.getByRole("heading", { name: "hello-gitto" })).toBeVisible());
    expect(instances).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Close repository" })).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(
        ([url]) => typeof url === "string" && /\/(events|close)$/.test(url),
      ),
    ).toBe(false);
  });
});
