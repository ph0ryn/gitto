import { useEffect, type RefObject } from "react";

import type { Repo, Status } from "./types";

// The 2-second workspace polling timer lives only in this hook. To switch to
// SSE "change" events later, keep the refresh cycle and replace the timer.
const POLL_INTERVAL = 2000;

export type PollControllers = {
  workspace: AbortController | null;
  preview: AbortController | null;
};

export function useWorkspacePolling({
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
  controllers: RefObject<PollControllers>;
  resetErrors: () => void;
}) {
  useEffect(() => {
    if (!enabled || !ready) return;
    resetErrors();
    let timer: ReturnType<typeof setTimeout>;
    let disposed = false;

    async function tick() {
      if (document.hidden || controllers.current.workspace) return;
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
        if (!disposed) timer = setTimeout(() => void tick(), POLL_INTERVAL);
      }
    }

    function resume() {
      clearTimeout(timer);
      if (document.hidden) {
        controllers.current.workspace?.abort();
        controllers.current.preview?.abort();
      } else void tick();
    }

    timer = setTimeout(() => void tick(), POLL_INTERVAL);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    return () => {
      disposed = true;
      clearTimeout(timer);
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
}
