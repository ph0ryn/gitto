package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/ph0ryn/gitto/internal/browse"
	"github.com/ph0ryn/gitto/internal/gitread"
	"github.com/ph0ryn/gitto/internal/workspace"
)

// testHost is the loopback address the browser handlers answer for.
const testHost = "127.0.0.1:47319"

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

	const host = testHost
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
	const host = testHost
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

// viewFixture is one registered worktree with one commit, served by a browser
// and watched by the monitor the way an open tab's /events request watches it.
type viewFixture struct {
	t       *testing.T
	root    string
	handle  http.Handler
	base    string
	monitor *workspace.Monitor
	watch   workspace.WatchTarget
}

func newViewFixture(t *testing.T) *viewFixture {
	t.Helper()
	workspaceDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(workspaceDir, "repo")
	if out, err := exec.Command("git", "init", "-q", root).CombinedOutput(); err != nil {
		t.Fatalf("git init: %v: %s", err, out)
	}
	f := &viewFixture{t: t, root: root}
	f.write("tracked.txt", "one\n")
	f.git("add", "tracked.txt")
	f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", "commit", "-qm", "Commit")
	registry, err := workspace.OpenRegistry(filepath.Join(workspaceDir, "registry.json"))
	if err != nil {
		t.Fatal(err)
	}
	entry, err := registry.Register(root, false)
	if err != nil {
		t.Fatal(err)
	}
	f.monitor, err = workspace.NewMonitor()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.monitor.Close() })
	repo, err := gitread.Discover(context.Background(), root)
	if err != nil {
		t.Fatal(err)
	}
	f.handle = NewBrowser(testHost, registry, f.monitor, nil)
	f.base = "/api/w/" + entry.ID
	f.watch = workspace.WatchTarget{Root: repo.Root, Bare: repo.Bare, GitDir: repo.GitDir, CommonDir: repo.CommonDir}
	return f
}

func (f *viewFixture) git(args ...string) string {
	f.t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = f.root
	out, err := cmd.CombinedOutput()
	if err != nil {
		f.t.Fatalf("git %v: %v: %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func (f *viewFixture) write(name, content string) {
	f.t.Helper()
	if err := os.WriteFile(filepath.Join(f.root, name), []byte(content), 0o644); err != nil {
		f.t.Fatal(err)
	}
}

func (f *viewFixture) get(path string) *httptest.ResponseRecorder {
	f.t.Helper()
	req := httptest.NewRequest("GET", "http://"+testHost+path, nil)
	res := httptest.NewRecorder()
	f.handle.ServeHTTP(res, req)
	return res
}

func TestBrowserChangeStats(t *testing.T) {
	f := newViewFixture(t)
	first := f.git("rev-parse", "HEAD")
	f.git("mv", "tracked.txt", "renamed.txt")
	f.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", "commit", "-qm", "Rename")
	renamed := f.git("rev-parse", "HEAD")

	f.write("renamed.txt", "two\nthree\n")
	f.git("add", "renamed.txt")
	f.write("renamed.txt", "three\n")
	f.write("new.txt", strings.Repeat("line\n", 1600)+"last line")
	f.write("binary.dat", "header\x00content")

	view := f.get(f.base + "/view")
	var data overview
	if view.Code != http.StatusOK || json.Unmarshal(view.Body.Bytes(), &data) != nil {
		t.Fatalf("view = %d: %s", view.Code, view.Body.String())
	}
	read := func(query string) gitread.ChangeStats {
		t.Helper()
		res := f.get(f.base + "/change-stats?" + query)
		var stats gitread.ChangeStats
		if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &stats) != nil {
			t.Fatalf("change-stats = %d: %s", res.Code, res.Body.String())
		}
		return stats
	}
	check := func(stats gitread.ChangeStats, side, path string, want gitread.LineStats) {
		t.Helper()
		got, ok := stats[side][path]
		if !ok || got != want {
			t.Errorf("%s %s = %+v (present %t), want %+v", side, path, got, ok, want)
		}
	}

	working := read("working=true&oid=" + renamed + "&generation=" + url.QueryEscape(data.Generation))
	check(working, "staged", "renamed.txt", gitread.LineStats{Additions: 2, Deletions: 1})
	check(working, "unstaged", "renamed.txt", gitread.LineStats{Deletions: 1})
	check(working, "untracked", "new.txt", gitread.LineStats{Additions: 1601})
	check(working, "untracked", "binary.dat", gitread.LineStats{Binary: true})
	check(read("working=false&oid="+first), "committed", "tracked.txt", gitread.LineStats{Additions: 1})
	check(read("working=false&oid="+renamed), "committed", "renamed.txt", gitread.LineStats{})
	if res := f.get(f.base + "/change-stats?working=true&oid=" + renamed + "&generation=stale"); res.Code != http.StatusConflict {
		t.Fatalf("stale change-stats = %d: %s", res.Code, res.Body.String())
	}
}

func TestBrowserBranchViewReportsOnlyWorkingChanges(t *testing.T) {
	f := newViewFixture(t)
	f.git("branch", "-M", "current")
	f.git("branch", "other")
	oid := f.git("rev-parse", "HEAD")

	for _, tc := range []struct {
		name, selector, content, change string
		working                         bool
	}{
		{"clean worktree", "kind=branch&name=current", "one\n", "", true},
		{"dirty worktree", "kind=branch&name=current", "two\n", "modified", true},
		{"branch snapshot", "kind=branch&name=other", "two\n", "", false},
		{"selected commit", "kind=commit&name=" + oid, "two\n", "added", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.write("tracked.txt", tc.content)
			view := f.get(f.base + "/view?" + tc.selector)
			var data overview
			if view.Code != http.StatusOK || json.Unmarshal(view.Body.Bytes(), &data) != nil {
				t.Fatalf("view = %d: %s", view.Code, view.Body.String())
			}
			if data.Target.Working != tc.working || data.Target.OID != oid {
				t.Fatalf("unexpected target: %+v", data.Target)
			}
			if tc.change == "" && len(data.Changes) != 0 ||
				tc.change != "" && (len(data.Changes) != 1 || data.Changes[0].Kind != tc.change) {
				t.Fatalf("unexpected changes: %+v", data.Changes)
			}
			query := url.Values{
				"working":    {strconv.FormatBool(data.Target.Working)},
				"oid":        {data.Target.OID},
				"generation": {data.Generation},
			}
			if len(data.Changes) == 0 {
				query.Set("changes", "false")
			}
			tree := f.get(f.base + "/tree?" + query.Encode())
			var result struct{ Nodes []browse.Node }
			if tree.Code != http.StatusOK || json.Unmarshal(tree.Body.Bytes(), &result) != nil {
				t.Fatalf("tree = %d: %s", tree.Code, tree.Body.String())
			}
			if len(result.Nodes) != 1 || result.Nodes[0].Path != "tracked.txt" || result.Nodes[0].Change != tc.change {
				t.Fatalf("unexpected tree: %+v", result.Nodes)
			}
		})
	}
}

// TestBrowserViewStalenessFollowsTarget keeps the worktree changing under
// /view, so monitor updates land while a view is being read. A worktree view
// must report such an update as stale, and a fixed commit, whose content the
// update cannot change, must not: discarding it would fail for no reason.
func TestBrowserViewStalenessFollowsTarget(t *testing.T) {
	f := newViewFixture(t)
	// An open tab subscribes to /events, which is what gives the worktree a
	// generation that can move; without a subscription every generation is zero.
	_, release, err := f.monitor.Subscribe(f.watch)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	fixed := f.base + "/view?kind=commit&name=" + f.git("rev-parse", "HEAD")

	done := make(chan struct{})
	var churn sync.WaitGroup
	churn.Add(1)
	go func() {
		defer churn.Done()
		// Space writes just past monitor's coalesceQuiet (50ms) so updates
		// keep firing while /view reads are in flight.
		ticker := time.NewTicker(65 * time.Millisecond)
		defer ticker.Stop()
		path := filepath.Join(f.root, "churn.txt")
		for i := 0; ; i++ {
			if err := os.WriteFile(path, []byte("churn "+strconv.Itoa(i)+"\n"), 0o644); err != nil {
				t.Errorf("write churn file: %v", err)
				return
			}
			select {
			case <-done:
				return
			case <-ticker.C:
			}
		}
	}()
	defer func() {
		close(done)
		churn.Wait()
	}()

	fixedConflicts, worktreeConflicts, reads := 0, 0, 0
	deadline := time.Now().Add(10 * time.Second)
	for ; time.Now().Before(deadline) && (reads < 10 || worktreeConflicts == 0); reads++ {
		if res := f.get(fixed); res.Code == http.StatusConflict {
			fixedConflicts++
		} else if res.Code != http.StatusOK {
			t.Fatalf("fixed commit view = %d: %s", res.Code, res.Body.String())
		}
		if res := f.get(f.base + "/view"); res.Code == http.StatusConflict {
			worktreeConflicts++
		} else if res.Code != http.StatusOK {
			t.Fatalf("worktree view = %d: %s", res.Code, res.Body.String())
		}
	}
	if f.monitor.Generation(f.watch) == 0 {
		t.Fatal("the worktree was never reported as changed, so the test did not check staleness")
	}
	if worktreeConflicts == 0 {
		t.Fatalf("%d worktree views saw no update while reading; the test needs an update inside a read window", reads)
	}
	if fixedConflicts != 0 {
		t.Fatalf("%d of %d fixed commit views reported a worktree change as stale", fixedConflicts, reads)
	}
}

// TestBrowserFixedCommitViewsShareReads reads one fixed commit from several
// requests at once, which must neither fail nor race.
func TestBrowserFixedCommitViewsShareReads(t *testing.T) {
	f := newViewFixture(t)
	oid := f.git("rev-parse", "HEAD")
	paths := []string{
		f.base + "/view?kind=commit&name=" + oid,
		f.base + "/tree?working=false&oid=" + oid,
		f.base + "/diff?working=false&oid=" + oid,
	}
	codes := make([]int, 4*len(paths))
	var wg sync.WaitGroup
	for i := range codes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = f.get(paths[i%len(paths)]).Code
		}()
	}
	wg.Wait()
	for i, code := range codes {
		if code != http.StatusOK {
			t.Errorf("%s = %d, want %d", paths[i%len(paths)], code, http.StatusOK)
		}
	}
}

// TestFixedReadSharesReads checks the cache and in-flight sharing behind a fixed
// commit, including a read whose result is empty.
func TestFixedReadSharesReads(t *testing.T) {
	var reads atomic.Int32
	read := func(context.Context) (browse.DiffResult, error) {
		reads.Add(1)
		time.Sleep(20 * time.Millisecond)
		return browse.DiffResult{Files: []browse.DiffFile{}}, nil
	}
	var cache fixedRead[browse.DiffResult]
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			result, err := cache.get(context.Background(), "oid", read)
			if err != nil || len(result.Files) != 0 {
				t.Errorf("concurrent read = %+v, %v", result, err)
			}
		}()
	}
	wg.Wait()
	if got := reads.Load(); got != 1 {
		t.Fatalf("concurrent reads ran the read %d times, want 1", got)
	}
	// The cached empty result serves the next caller, and a read for another
	// commit replaces it.
	if _, err := cache.get(context.Background(), "oid", read); err != nil {
		t.Fatal(err)
	}
	if _, err := cache.get(context.Background(), "other", read); err != nil {
		t.Fatal(err)
	}
	if got := reads.Load(); got != 2 {
		t.Fatalf("reads = %d, want 2", got)
	}
}

// TestFixedReadCancellation checks that a caller's cancellation ends only that
// caller, and that a read nobody waits for is cancelled.
func TestFixedReadCancellation(t *testing.T) {
	release := make(chan struct{})
	var reads atomic.Int32
	read := func(context.Context) (string, error) {
		reads.Add(1)
		<-release
		return "value", nil
	}
	var cache fixedRead[string]
	leader, cancelLeader := context.WithCancel(context.Background())
	defer cancelLeader()
	leaderErr := make(chan error, 1)
	go func() {
		_, err := cache.get(leader, "oid", read)
		leaderErr <- err
	}()
	for reads.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	waiter, cancelWaiter := context.WithCancel(context.Background())
	waiterErr := make(chan error, 1)
	go func() {
		_, err := cache.get(waiter, "oid", read)
		waiterErr <- err
	}()
	cancelWaiter()
	if err := <-waiterErr; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled waiter = %v, want context.Canceled", err)
	}
	close(release)
	if err := <-leaderErr; err != nil {
		t.Fatalf("leader = %v, want the shared read to finish", err)
	}
	if got := reads.Load(); got != 1 {
		t.Fatalf("reads = %d, want 1", got)
	}

	// A read whose only caller leaves is cancelled rather than left running.
	abandoned := make(chan struct{})
	var cancelled atomic.Bool
	blocking := func(ctx context.Context) (string, error) {
		close(abandoned)
		<-ctx.Done()
		cancelled.Store(true)
		return "", ctx.Err()
	}
	var second fixedRead[string]
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := second.get(ctx, "oid", blocking)
		done <- err
	}()
	<-abandoned
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("abandoned caller = %v, want context.Canceled", err)
	}
	for deadline := time.Now().Add(2 * time.Second); !cancelled.Load(); {
		if time.Now().After(deadline) {
			t.Fatal("the abandoned read was not cancelled")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestWatchEventOnlyExposesRegisteredFailure(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want string
	}{
		{"update", nil, ""},
		{"diagnostic only", errors.New("lstat /private/repo"), ""},
		{"registration failure", errors.Join(workspace.ErrWatchRegistration, errors.New("/private/repo")), "watch-unavailable"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			sendEvent(w, "generation", tc.err)
			var event map[string]string
			if err := json.Unmarshal([]byte(strings.TrimPrefix(w.Body.String(), "data: ")), &event); err != nil {
				t.Fatal(err)
			}
			if event["generation"] != "generation" || event["error"] != tc.want {
				t.Fatalf("event = %v, want generation and error %q", event, tc.want)
			}
		})
	}
}
