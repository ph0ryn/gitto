import ChangesPane from "./changesPane";
import FilesPane from "./filesPane";
import FooterBar from "./footerBar";
import HistoryPane from "./historyPane";
import { RepositoryCloseButton } from "./repositorySession";
import { useWorkspace } from "./useWorkspace";
import ViewerPane from "./viewerPane";

export default function App() {
  const workspace = useWorkspace();

  if (workspace.loading) {
    return (
      <div className="app-state">
        <div className="loading-block" />
        <p>Loading repository…</p>
      </div>
    );
  }

  if (workspace.error && !workspace.repo) {
    return (
      <div className="app-state error-state">
        <strong>Could not load repository</strong>
        <p>{workspace.error}</p>
        <button onClick={() => void workspace.loadWorkspace()}>Retry</button>
        <RepositoryCloseButton />
      </div>
    );
  }

  return (
    <main className="app-shell">
      <div className="workspace">
        <FilesPane workspace={workspace} />
        <ViewerPane workspace={workspace} />
        <ChangesPane workspace={workspace} />
        <HistoryPane workspace={workspace} />
      </div>
      <FooterBar workspace={workspace} />
    </main>
  );
}
