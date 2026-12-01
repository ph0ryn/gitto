import favicon from "./assets/favicon.ico";
import { formatBytes } from "./formatters";

import type { Workspace } from "./useWorkspace";

export default function FooterBar({ workspace }: { workspace: Workspace }) {
  const { repo, commits, revision, selectedCommit, fileView } = workspace;
  return (
    <footer className="repo-footer" aria-label="Repository information">
      <span className="footer-meta">
        <span className="repo-path" title={repo?.path}>
          {repo?.path}
        </span>
        <span className="footer-separator" aria-hidden="true">
          |
        </span>
        <span className="repo-revision" title={selectedCommit ?? commits[0]?.id}>
          {selectedCommit
            ? `Commit ${selectedCommit.slice(0, 8)}`
            : revision === "HEAD"
              ? `HEAD${commits[0] ? ` · ${commits[0].shortId}` : " (unborn)"}`
              : commits[0]?.shortId}
        </span>
        {fileView && (
          <>
            <span className="footer-separator" aria-hidden="true">
              |
            </span>
            <span className="repo-size">{formatBytes(fileView.size)}</span>
          </>
        )}
      </span>
      <span className="footer-brand">
        <a href="https://github.com/ph0ryn/gitto" target="_blank" rel="noreferrer">
          <img src={favicon} width="16" height="16" alt="" />
          <strong>Gitto</strong>
        </a>
        <span>A read-only local Git browser</span>
        {repo && <span>v{repo.appVersion}</span>}
      </span>
    </footer>
  );
}
