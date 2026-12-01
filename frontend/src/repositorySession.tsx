import { createContext, useContext, useEffect, useRef, useState } from "react";

import { ApiError, postApi, repositoryBasePath } from "./api";
import { EmptyState } from "./emptyState";

import type { ReactNode } from "react";

type SessionState = "connecting" | "connected" | "reconnecting" | "closed";

/** Payload of `event: change` from `GET /r/{id}/api/events`. */
export interface RepositoryEvents {
  /** Fingerprint of the repository's Git metadata, or null until the first change. */
  version: string | null;
}

/**
 * One `event: change` payload. `snapshot` marks the version the stream starts from, which
 * the server sends on every (re)connect instead of only reporting later changes.
 */
type ChangePayload = { version?: string; snapshot?: boolean };

const RepositoryEventsContext = createContext<RepositoryEvents>({ version: null });

/**
 * The latest `event: change` version pushed over the repository event stream.
 * Re-run data loads when it changes instead of polling.
 */
export function useRepositoryChangeVersion(): string | null {
  return useContext(RepositoryEventsContext).version;
}

const RepositoryCloseContext = createContext<ReactNode>(null);

export function RepositoryCloseButton() {
  return useContext(RepositoryCloseContext);
}

function wasClosed(key: string | null): boolean {
  if (!key) return false;
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    // Browser storage can be denied; the server remains authoritative in that case.
    return false;
  }
}

/**
 * Resolve the repository base path. A malformed `/r/<id>` URL is reported here instead of
 * throwing during render, where a missing error boundary would leave a blank page.
 */
function readRepositoryBase(): { base: string | null; invalid: boolean } {
  try {
    return { base: repositoryBasePath(), invalid: false };
  } catch {
    return { base: null, invalid: true };
  }
}

export default function RepositorySession({ children }: { children: ReactNode }) {
  const { base, invalid } = readRepositoryBase();
  // Explicitly removed IDs are never reused. Store no repository names, paths, or content.
  const closeKey = base ? `gitto:closed:${base.slice(3)}` : null;
  const [state, setState] = useState<SessionState>(() =>
    wasClosed(closeKey) ? "closed" : "connecting",
  );
  const [version, setVersion] = useState<string | null>(null);
  const [notificationFailed, setNotificationFailed] = useState(false);
  const [closing, setClosing] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const closeRequest = useRef<AbortController | null>(null);
  // The fingerprint this tab already reflects. The stream's first snapshot is the state the
  // workspace loaded with, so it only seeds the baseline; a snapshot after a reconnect that
  // differs from it is a change this tab missed and must refresh like any other.
  const servedVersion = useRef<string | null>(null);
  const synced = useRef(false);
  const closed = state === "closed";

  useEffect(() => {
    if (!base || closed) return;
    const source = new EventSource(`${base}/api/events`);
    source.addEventListener("open", () => {
      setState((current) => (current === "closed" ? current : "connected"));
    });
    source.addEventListener("change", (event) => {
      let payload: ChangePayload;
      try {
        payload = JSON.parse((event as MessageEvent).data) as ChangePayload;
      } catch {
        // A malformed event never justifies unmounting the repository view.
        return;
      }
      if (typeof payload.version !== "string") return;
      if (payload.snapshot === true && !synced.current) {
        synced.current = true;
        servedVersion.current = payload.version;
        return;
      }
      if (payload.version === servedVersion.current) return;
      servedVersion.current = payload.version;
      setVersion(payload.version);
    });
    source.addEventListener("closed", () => setState("closed"));
    source.onerror = () => {
      if (wasClosed(closeKey)) {
        setState("closed");
        return;
      }
      if (source.readyState === EventSource.CLOSED) {
        // The server answered and refused the stream permanently: the registration
        // is gone (or the server is stopping), so this tab is closed too.
        setState("closed");
      } else {
        // EventSource keeps retrying on its own; keep the view mounted meanwhile.
        setState((current) => (current === "closed" ? current : "reconnecting"));
      }
    };
    return () => source.close();
  }, [base, closeKey, closed]);

  useEffect(() => {
    if (!closeKey || closed) return;
    function receiveClose(event: StorageEvent) {
      if (event.key === closeKey && event.newValue === "1") setState("closed");
    }
    window.addEventListener("storage", receiveClose);
    return () => window.removeEventListener("storage", receiveClose);
  }, [closeKey, closed]);

  useEffect(() => {
    if (closed) {
      document.title = "Repository closed | gitto";
      closeRequest.current?.abort();
    }
  }, [closed]);

  useEffect(() => () => closeRequest.current?.abort(), []);

  async function closeRepository() {
    const controller = new AbortController();
    closeRequest.current = controller;
    setClosing(true);
    setCloseError(null);
    try {
      await postApi("/api/close", controller.signal);
      if (!controller.signal.aborted) {
        setState("closed");
        try {
          if (closeKey) localStorage.setItem(closeKey, "1");
        } catch {
          // Registration removal succeeded even if this browser cannot notify its other tabs.
          setNotificationFailed(true);
        }
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        if (reason instanceof ApiError && reason.status === 404) setState("closed");
        else {
          const detail = reason instanceof Error ? reason.message : "Request failed.";
          setCloseError(`Could not close repository. Try again. ${detail}`);
        }
      }
    } finally {
      if (!controller.signal.aborted) {
        closeRequest.current = null;
        setClosing(false);
      }
    }
  }

  if (invalid) {
    return (
      <main className="app-state">
        <EmptyState
          title="Invalid repository URL"
          detail="Open the repository URL printed by gitto."
        />
      </main>
    );
  }

  if (!base) {
    return (
      <RepositoryEventsContext.Provider value={{ version }}>
        {children}
      </RepositoryEventsContext.Provider>
    );
  }

  if (closed) {
    return (
      <main className="app-state" role="status">
        <h1>Repository closed</h1>
        <p>
          Its registration has been removed from gitto. This repository is closed in every tab. Your
          Git repository and working tree have not changed.
        </p>
        {notificationFailed && (
          <p role="alert">Your browser could not notify other tabs. Close those tabs manually.</p>
        )}
        <p>To open it again, run gitto for this repository.</p>
      </main>
    );
  }

  // The repository view stays mounted through reconnecting periods so tree expansion,
  // scroll position, and viewer state survive brief disconnects.
  return (
    <RepositoryEventsContext.Provider value={{ version }}>
      <div className="repository-session">
        {closeError && (
          <p className="session-error" role="alert">
            {closeError}
          </p>
        )}
        {state !== "connected" && (
          <p className="session-status" role="status">
            <strong>{state === "connecting" ? "Connecting…" : "Reconnecting…"}</strong>{" "}
            {state === "connecting"
              ? "Connecting to the repository server."
              : "Keep this tab open; the connection resumes automatically. If the server has stopped, run gitto for this repository to restart it."}
          </p>
        )}
        <RepositoryCloseContext.Provider
          value={
            <button
              className="icon-button repository-close-button"
              aria-label="Close repository"
              title="Close repository"
              onClick={() => void closeRepository()}
              disabled={closing}
            >
              <svg
                className="ui-icon"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                aria-hidden="true"
              >
                <path d="m7 7 10 10M7 17 17 7" />
              </svg>
            </button>
          }
        >
          {children}
        </RepositoryCloseContext.Provider>
      </div>
    </RepositoryEventsContext.Provider>
  );
}
