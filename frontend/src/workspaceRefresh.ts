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
  // Kept across effect runs: a pass queued behind an in-flight refresh must survive
  // the teardown that aborts it, and resume on the next effect run or notification.
  const pendingRefresh = useRef(false);

  useEffect(() => {
    if (!enabled || !ready) {
      runRefresh.current = null;
      return;
    }
    resetErrors();
    let disposed = false;

    async function refreshWorkspace() {
      if (document.hidden) {
        // Returning to the page refreshes anyway, so a queued pass is redundant.
        pendingRefresh.current = false;
        return;
      }
      if (controllers.current.workspace) {
        pendingRefresh.current = true;
        return;
      }
      pendingRefresh.current = false;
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
        if (controllers.current.workspace === controller) controllers.current.workspace = null;
        if (!disposed && pendingRefresh.current) void refreshWorkspace();
      }
    }

    runRefresh.current = refreshWorkspace;

    // Returning to the tab reports visibility and focus separately; refreshing for
    // each would run the same pass twice, so only the first one of a return counts.
    let resumeApplied = false;

    async function resume() {
      if (document.hidden) {
        resumeApplied = false;
        controllers.current.workspace?.abort();
        controllers.current.preview?.abort();
        return;
      }
      if (resumeApplied) return;
      resumeApplied = true;
      try {
        await refreshWorkspace();
      } finally {
        resumeApplied = false;
      }
    }

    if (
      pendingRefresh.current ||
      (changeVersion !== null && changeVersion !== appliedVersion.current)
    ) {
      if (changeVersion !== null) appliedVersion.current = changeVersion;
      pendingRefresh.current = false;
      void refreshWorkspace();
    }
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    return () => {
      disposed = true;
      runRefresh.current = null;
      // Abort and forget the pass this run owns so a replacement run can start clean;
      // its own `finally` must not clear the controller that run installs.
      controllers.current.workspace?.abort();
      controllers.current.workspace = null;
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
    if (pendingRefresh.current) {
      pendingRefresh.current = false;
      void runRefresh.current?.();
      return;
    }
    if (changeVersion === null || changeVersion === appliedVersion.current) return;
    appliedVersion.current = changeVersion;
    void runRefresh.current?.();
  }, [enabled, ready, changeVersion]);
}
