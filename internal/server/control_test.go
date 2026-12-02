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
	handler = NewControl(strings.TrimPrefix(srv.URL, "http://"), token, registry, nil)

	if err := CheckControl(context.Background(), srv.Client(), srv.URL, "wrong-secret"); err == nil ||
		!strings.Contains(err.Error(), "authentication failed") {
		t.Fatalf("wrong secret diagnosis: %v", err)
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
	stops := 0
	handler := NewControl(addr, token, nil, func() { stops++ })
	for _, test := range []struct {
		name, path, host, origin, fetchSite, key string
	}{
		{name: "wrong Host", path: registerPath, host: "external.example", key: token},
		{name: "browser Origin", path: registerPath, host: addr, origin: "http://" + addr, key: token},
		{name: "browser fetch", path: registerPath, host: addr, fetchSite: "same-origin", key: token},
		{name: "missing authorization", path: registerPath, host: addr},
		{name: "wrong token", path: registerPath, host: addr, key: "wrong-secret"},
		{name: "stop wrong Host", path: stopPath, host: "external.example", key: token},
		{name: "stop browser Origin", path: stopPath, host: addr, origin: "http://" + addr, key: token},
		{name: "stop browser fetch", path: stopPath, host: addr, fetchSite: "same-origin", key: token},
		{name: "stop missing authorization", path: stopPath, host: addr},
		{name: "stop wrong token", path: stopPath, host: addr, key: "wrong-secret"},
	} {
		t.Run(test.name, func(t *testing.T) {
			req := httptest.NewRequest("POST", "http://"+test.host+test.path, bytes.NewBufferString("{}"))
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
			if stops != 0 {
				t.Fatalf("unauthorized request invoked shutdown %d times", stops)
			}
		})
	}
}

func TestControlStop(t *testing.T) {
	const token = "test-secret"
	var handler http.Handler
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler.ServeHTTP(w, r)
	}))
	defer srv.Close()
	stops := 0
	handler = NewControl(strings.TrimPrefix(srv.URL, "http://"), token, nil, func() { stops++ })
	client := srv.Client()

	if err := RequestStop(context.Background(), client, srv.URL, "wrong-secret"); err == nil {
		t.Fatal("wrong secret stopped the server")
	}
	if stops != 0 {
		t.Fatalf("wrong secret invoked shutdown %d times", stops)
	}
	if err := CheckControl(context.Background(), client, srv.URL, token); err != nil {
		t.Fatal(err)
	}
	if err := RequestStop(context.Background(), client, srv.URL, token); err != nil {
		t.Fatal(err)
	}
	if stops != 1 {
		t.Fatalf("shutdown invoked %d times, want 1", stops)
	}
	if err := RequestStop(context.Background(), client, srv.URL, token); err != nil {
		t.Fatal(err)
	}
	if stops != 2 {
		t.Fatalf("shutdown invoked %d times, want 2", stops)
	}
}

func TestRequestStopDiagnosesOtherStatuses(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != stopPath {
			t.Errorf("path = %q, want %q", r.URL.Path, stopPath)
		}
		http.Error(w, "shutdown failed", http.StatusInternalServerError)
	}))
	defer srv.Close()
	err := RequestStop(context.Background(), srv.Client(), srv.URL, "test-secret")
	if err == nil {
		t.Fatal("accepted a non-204 response")
	}
	for _, want := range []string{"stop daemon", "500", "shutdown failed"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("error %q missing %q", err, want)
		}
	}
}

func TestControlStopWithoutHandler(t *testing.T) {
	const addr = "127.0.0.1:47319"
	const token = "test-secret"
	handler := NewControl(addr, token, nil, nil)
	req := httptest.NewRequest("POST", "http://"+addr+stopPath, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	if res.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want %d", res.Code, http.StatusServiceUnavailable)
	}
}

type writeHeaderRecorder struct {
	*httptest.ResponseRecorder
	wrote bool
}

func (r *writeHeaderRecorder) WriteHeader(code int) {
	r.wrote = true
	r.ResponseRecorder.WriteHeader(code)
}

func TestControlStopWritesBeforeHandler(t *testing.T) {
	const addr = "127.0.0.1:47319"
	const token = "test-secret"
	rec := &writeHeaderRecorder{ResponseRecorder: httptest.NewRecorder()}
	wroteBefore := false
	handler := NewControl(addr, token, nil, func() { wroteBefore = rec.wrote })
	req := httptest.NewRequest("POST", "http://"+addr+stopPath, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusNoContent)
	}
	if !wroteBefore {
		t.Fatal("shutdown invoked before the 204 response was written")
	}
}
