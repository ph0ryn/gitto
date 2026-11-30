import { useEffect, useRef, type RefObject } from "react";

import { useRepositoryChangeVersion } from "./repositorySession";

import type { Repo, Status } from "./types";

export type RefreshControllers = {
  workspace: AbortController | null;
  preview: AbortController | null;
};

/**
 * Keeps the workspace current from repository events rather than a timer: the SSE
 * change version pushed by `RepositorySession`, plus a refresh when the tab becomes
 * visible again or regains focus.
 */
export function useWorkspaceRefresh({
  enabled,
  ready,
  selectedCommit,
  openFilePath,
  selectedChange,
  refresh,
  refreshPreview,
  controllers,
  resetErrors,
}: {
  enabled: boolean;
  ready: boolean;
  selectedCommit: string | null;
  openFilePath: string | undefined;
  selectedChange: string | null;
  refresh: (signal: AbortSignal) => Promise<{ repo: Repo; status: Status } | null>;
  refreshPreview: (signal: AbortSignal, repoData: Repo, statusData: Status) => Promise<void>;
  controllers: RefObject<RefreshControllers>;
  resetErrors: () => void;
}) {
  const changeVersion = useRepositoryChangeVersion();
  const appliedVersion = useRef<string | null>(null);
  const runRefresh = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    if (!enabled || !ready) {
      runRefresh.current = null;
      return;
    }
    resetErrors();
    let disposed = false;
    // A change notification that arrives while a refresh is in flight must not be
    // dropped: the running refresh may predate it, so queue one more pass.
    let pending = false;

    async function refreshWorkspace() {
      if (document.hidden) {
        // Returning to the page refreshes anyway, so a queued pass is redundant.
        pending = false;
        return;
      }
      if (controllers.current.workspace) {
        pending = true;
        return;
      }
      pending = false;
      const controller = new AbortController();
      controllers.current.workspace = controller;
      try {
        const data = await refresh(controller.signal);
        if (controller.signal.aborted || !data) return;
        if (!controllers.current.preview && !selectedCommit && (openFilePath || selectedChange)) {
          const previewController = new AbortController();
          controllers.current.preview = previewController;
          void refreshPreview(previewController.signal, data.repo, data.status).finally(() => {
            controllers.current.preview = null;
          });
        }
      } finally {
        controllers.current.workspace = null;
        if (!disposed && pending) void refreshWorkspace();
      }
    }

    runRefresh.current = refreshWorkspace;

    function resume() {
      if (document.hidden) {
        controllers.current.workspace?.abort();
        controllers.current.preview?.abort();
      } else void refreshWorkspace();
    }

    if (changeVersion !== null && changeVersion !== appliedVersion.current) {
      appliedVersion.current = changeVersion;
      void refreshWorkspace();
    }
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    return () => {
      disposed = true;
      runRefresh.current = null;
      controllers.current.workspace?.abort();
      controllers.current.preview?.abort();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
    };
  }, [
    enabled,
    ready,
    selectedCommit,
    openFilePath,
    selectedChange,
    refresh,
    refreshPreview,
    controllers,
    resetErrors,
  ]);

  useEffect(() => {
    if (!enabled || !ready) return;
    if (changeVersion === null || changeVersion === appliedVersion.current) return;
    appliedVersion.current = changeVersion;
    void runRefresh.current?.();
  }, [enabled, ready, changeVersion]);
}
