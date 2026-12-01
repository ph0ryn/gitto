package server

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ph0ryn/gitto/internal/workspace"
)

func TestControlRegistration(t *testing.T) {
	dir := t.TempDir()
	repo := filepath.Join(dir, "worktree")
	if out, err := exec.Command("git", "init", "-q", repo).CombinedOutput(); err != nil {
		t.Fatalf("git init: %v: %s", err, out)
	}
	subdir := filepath.Join(repo, "subdirectory")
	if err := os.Mkdir(subdir, 0o755); err != nil {
		t.Fatal(err)
	}
	registry, err := workspace.OpenRegistry(filepath.Join(dir, "registry.json"))
	if err != nil {
		t.Fatal(err)
	}
	const token = "test-secret"
	var handler http.Handler
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler.ServeHTTP(w, r)
	}))
	defer srv.Close()
	handler = NewControl(strings.TrimPrefix(srv.URL, "http://"), token, registry)

	if err := CheckControl(context.Background(), srv.Client(), srv.URL, "wrong-secret"); err == nil {
		t.Fatal("accepted a server with the wrong secret")
	}
	if err := CheckControl(context.Background(), srv.Client(), srv.URL, token); err != nil {
		t.Fatal(err)
	}
	entry, err := Register(context.Background(), srv.Client(), srv.URL, token, repo)
	if err != nil {
		t.Fatal(err)
	}
	second, err := Register(context.Background(), srv.Client(), srv.URL, token, subdir)
	if err != nil || entry != second || entry.ID == "" {
		t.Fatalf("second registration = %+v, %v; first = %+v", second, err, entry)
	}
}

func TestControlRejectsBrowserAndWrongHost(t *testing.T) {
	const addr = "127.0.0.1:47319"
	const token = "test-secret"
	handler := NewControl(addr, token, nil)
	for _, test := range []struct {
		name, host, origin, fetchSite, key string
	}{
		{name: "wrong Host", host: "external.example", key: token},
		{name: "browser Origin", host: addr, origin: "http://" + addr, key: token},
		{name: "browser fetch", host: addr, fetchSite: "same-origin", key: token},
		{name: "missing authorization", host: addr},
	} {
		t.Run(test.name, func(t *testing.T) {
			req := httptest.NewRequest("POST", "http://"+test.host+"/control/register", bytes.NewBufferString("{}"))
			if test.origin != "" {
				req.Header.Set("Origin", test.origin)
			}
			if test.fetchSite != "" {
				req.Header.Set("Sec-Fetch-Site", test.fetchSite)
			}
			if test.key != "" {
				req.Header.Set("Authorization", "Bearer "+test.key)
			}
			res := httptest.NewRecorder()
			handler.ServeHTTP(res, req)
			if res.Code != http.StatusForbidden {
				t.Fatalf("status = %d, want %d", res.Code, http.StatusForbidden)
			}
		})
	}
}
