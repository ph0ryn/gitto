package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/ph0ryn/gitto/internal/workspace"
)

func TestBrowserViewTreeAndStaleGeneration(t *testing.T) {
	workspaceDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(workspaceDir, "repo")
	if out, err := exec.Command("git", "init", "-q", root).CombinedOutput(); err != nil {
		t.Fatalf("git init: %v: %s", err, out)
	}
	if err := os.WriteFile(filepath.Join(root, "working.txt"), []byte("untracked\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	registry, err := workspace.OpenRegistry(filepath.Join(workspaceDir, "registry.json"))
	if err != nil {
		t.Fatal(err)
	}
	entry, err := registry.Register(root, false)
	if err != nil {
		t.Fatal(err)
	}
	monitor, err := workspace.NewMonitor()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = monitor.Close() })

	const host = "127.0.0.1:47319"
	server := NewBrowser(host, registry, monitor, fstest.MapFS{
		"index.html": {Data: []byte("<title>gitto</title>")},
	})
	get := func(path string, status int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest("GET", "http://"+host+path, nil)
		res := httptest.NewRecorder()
		server.ServeHTTP(res, req)
		if res.Code != status {
			t.Fatalf("GET %s = %d, want %d: %s", path, res.Code, status, res.Body.String())
		}
		return res
	}
	base := "/api/w/" + entry.ID
	view := get(base+"/view", http.StatusOK)
	var data struct {
		Generation string
		Version    string
		Changes    []struct{ Path string }
	}
	if err := json.Unmarshal(view.Body.Bytes(), &data); err != nil {
		t.Fatal(err)
	}
	if len(data.Changes) != 1 || data.Changes[0].Path != "working.txt" || data.Generation == "" || data.Version == "" {
		t.Fatalf("unexpected view: %s", view.Body.String())
	}
	tree := get(base+"/tree?working=true&generation="+data.Generation, http.StatusOK)
	var children struct {
		Nodes []struct {
			Name, Change string
		}
	}
	if err := json.Unmarshal(tree.Body.Bytes(), &children); err != nil {
		t.Fatal(err)
	}
	if len(children.Nodes) != 1 || children.Nodes[0].Name != "working.txt" || children.Nodes[0].Change != "untracked" {
		t.Fatalf("unexpected tree: %s", tree.Body.String())
	}
	get(base+"/tree?working=true&generation=old/0", http.StatusConflict)
	search := get(base+"/search?working=true&q=tracked&generation="+data.Generation, http.StatusOK)
	var matches struct {
		Files []struct{ Path string }
	}
	if err := json.Unmarshal(search.Body.Bytes(), &matches); err != nil {
		t.Fatal(err)
	}
	if len(matches.Files) != 1 || matches.Files[0].Path != "working.txt" {
		t.Fatalf("unexpected search result: %s", search.Body.String())
	}
	body := get(base+"/file?path=working.txt&compare=untracked&working=true&generation="+data.Generation, http.StatusOK)
	var file struct{ Text string }
	if err := json.Unmarshal(body.Body.Bytes(), &file); err != nil || file.Text != "untracked\n" {
		t.Fatalf("unexpected file result: %s (%v)", body.Body.String(), err)
	}
	diff := get(base+"/diff?path=working.txt&compare=untracked&working=true&generation="+data.Generation, http.StatusOK)
	if !strings.Contains(diff.Body.String(), `"kind":"added"`) {
		t.Fatalf("unexpected diff result: %s", diff.Body.String())
	}
	get("/api/w/unknown/view", http.StatusNotFound)
	page := get("/w/"+entry.ID, http.StatusOK)
	if page.Body.String() != "<title>gitto</title>" {
		t.Fatalf("unexpected app shell: %s", page.Body.String())
	}

	git := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	commit := func() {
		t.Helper()
		git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false",
			"commit", "--allow-empty", "-qm", "Commit")
	}
	commit()
	first := git("rev-parse", "HEAD")
	for range 50 {
		commit()
	}
	head := git("rev-parse", "HEAD")

	for _, tc := range []struct {
		query   string
		total   int
		rows    int
		hasMore bool
	}{
		{"oid=", 0, 0, false},
		{"oid=" + first, 1, 1, false},
		{"oid=" + head, 51, 50, true},
		{"oid=" + head + "&offset=50", 51, 1, false},
	} {
		res := get(base+"/history?"+tc.query, http.StatusOK)
		var history struct {
			Total   *int
			Commits []json.RawMessage
			HasMore bool
		}
		if err := json.Unmarshal(res.Body.Bytes(), &history); err != nil {
			t.Fatal(err)
		}
		if history.Total == nil || *history.Total != tc.total || len(history.Commits) != tc.rows || history.HasMore != tc.hasMore {
			t.Errorf("history for %s = %s, want total %d, %d rows, hasMore %t", tc.query, res.Body.String(), tc.total, tc.rows, tc.hasMore)
		}
	}
}

func TestBrowserRejectsForeignOrigins(t *testing.T) {
	const host = "127.0.0.1:47319"
	server := NewBrowser(host, nil, nil, nil)
	for _, pair := range [][2]string{
		{"wrong.example", "http://" + host},
		{host, "https://example.org"},
	} {
		req := httptest.NewRequest("GET", "http://"+pair[0]+"/api/w/unknown/view", nil)
		req.Header.Set("Origin", pair[1])
		res := httptest.NewRecorder()
		server.ServeHTTP(res, req)
		if res.Code != http.StatusForbidden {
			t.Fatalf("foreign requests must be forbidden, got %d", res.Code)
		}
	}
}
