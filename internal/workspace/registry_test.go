package workspace_test

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/ph0ryn/gitto/internal/workspace"
)

func ledgerPath(t *testing.T) string {
	t.Helper()
	return filepath.Join(t.TempDir(), "registry.json")
}

// ledgerFile is the persisted shape. The tags make the test fail if the
// implementation writes other keys.
type ledgerFile struct {
	ID   string `json:"id"`
	Root string `json:"root"`
	Bare bool   `json:"bare"`
}

func readLedger(t *testing.T, path string) []ledgerFile {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read ledger: %v", err)
	}
	var entries []ledgerFile
	if err := json.Unmarshal(data, &entries); err != nil {
		t.Fatalf("parse ledger: %v", err)
	}
	return entries
}

func TestRegisterConcurrentDuplicates(t *testing.T) {
	path := ledgerPath(t)
	reg, err := workspace.OpenRegistry(path)
	if err != nil {
		t.Fatalf("OpenRegistry: %v", err)
	}

	const workers = 16
	entries := make([]workspace.Entry, workers)
	errs := make([]error, workers)
	var wg sync.WaitGroup
	for i := range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			entries[i], errs[i] = reg.Register("/repo/main", false)
		}()
	}
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("Register from worker %d: %v", i, err)
		}
	}
	want := entries[0]
	for i, got := range entries {
		if got != want {
			t.Errorf("worker %d got %+v, want %+v", i, got, want)
		}
	}
	if want.Root != "/repo/main" || want.Bare {
		t.Errorf("unexpected entry %+v", want)
	}
	if len(readLedger(t, path)) != 1 {
		t.Errorf("ledger should hold one entry, got %+v", readLedger(t, path))
	}

	reopened, err := workspace.OpenRegistry(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	if got, ok := reopened.Get(want.ID); !ok || got != want {
		t.Errorf("after reopen Get(%q) = %+v, %t; want %+v, true", want.ID, got, ok, want)
	}
}

func TestRegisterDistinctRootsAndReopen(t *testing.T) {
	path := ledgerPath(t)
	reg, err := workspace.OpenRegistry(path)
	if err != nil {
		t.Fatalf("OpenRegistry: %v", err)
	}

	a, err := reg.Register("/repo/a", false)
	if err != nil {
		t.Fatalf("Register a: %v", err)
	}
	b, err := reg.Register("/repo/b", true)
	if err != nil {
		t.Fatalf("Register b: %v", err)
	}
	if a.ID == b.ID {
		t.Errorf("distinct roots share id %q", a.ID)
	}
	if again, err := reg.Register("/repo/a", false); err != nil || again != a {
		t.Errorf("re-register a = %+v, %v; want %+v, nil", again, err, a)
	}

	reopened, err := workspace.OpenRegistry(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	if got, ok := reopened.Get(a.ID); !ok || got != a {
		t.Errorf("Get(a) = %+v, %t; want %+v, true", got, ok, a)
	}
	if got, ok := reopened.Get(b.ID); !ok || got != b {
		t.Errorf("Get(b) = %+v, %t; want %+v, true", got, ok, b)
	}
	if again, err := reopened.Register("/repo/b", true); err != nil || again != b {
		t.Errorf("re-register b after reopen = %+v, %v; want %+v, nil", again, err, b)
	}
	if c, err := reopened.Register("/repo/c", false); err != nil || c.ID == a.ID || c.ID == b.ID {
		t.Errorf("Register c = %+v, %v; want a new id", c, err)
	}
	if got := len(readLedger(t, path)); got != 3 {
		t.Errorf("ledger entries = %d, want 3", got)
	}
}

func TestOpenRegistryMissingFile(t *testing.T) {
	path := ledgerPath(t)
	reg, err := workspace.OpenRegistry(path)
	if err != nil {
		t.Fatalf("OpenRegistry: %v", err)
	}
	if _, ok := reg.Get("anything"); ok {
		t.Error("empty registry returned an entry")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Errorf("OpenRegistry should not create the ledger, stat err = %v", err)
	}
}

func TestOpenRegistryInvalidFile(t *testing.T) {
	valid := `[{"id":"abc","root":"/repo/a","bare":false}]`
	tests := map[string]string{
		"truncated json":   `[{"id":"abc"`,
		"object not list":  `{"id":"abc","root":"/repo/a"}`,
		"null":             `null`,
		"empty id":         `[{"id":"","root":"/repo/a"}]`,
		"empty root":       `[{"id":"abc","root":""}]`,
		"duplicate id":     `[{"id":"abc","root":"/repo/a"},{"id":"abc","root":"/repo/b"}]`,
		"duplicate root":   `[{"id":"abc","root":"/repo/a"},{"id":"def","root":"/repo/a"}]`,
		"wrong field type": `[{"id":"abc","root":"/repo/a","bare":"no"}]`,
	}
	for name, content := range tests {
		t.Run(name, func(t *testing.T) {
			path := ledgerPath(t)
			if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
				t.Fatalf("write ledger: %v", err)
			}
			reg, err := workspace.OpenRegistry(path)
			if err == nil {
				t.Fatalf("OpenRegistry accepted %q: %+v", content, reg)
			}
			if !strings.Contains(err.Error(), path) {
				t.Errorf("error %q does not name %s", err, path)
			}
		})
	}

	t.Run("valid", func(t *testing.T) {
		path := ledgerPath(t)
		if err := os.WriteFile(path, []byte(valid), 0o600); err != nil {
			t.Fatalf("write ledger: %v", err)
		}
		if _, err := workspace.OpenRegistry(path); err != nil {
			t.Fatalf("OpenRegistry: %v", err)
		}
	})
}

func TestRegisterWriteErrorLeavesMemoryUntouched(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("directory permissions are not enforced the same way on Windows")
	}
	if os.Geteuid() == 0 {
		t.Skip("root ignores directory permissions")
	}

	dir := filepath.Join(t.TempDir(), "ledger")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	path := filepath.Join(dir, "registry.json")
	reg, err := workspace.OpenRegistry(path)
	if err != nil {
		t.Fatalf("OpenRegistry: %v", err)
	}
	kept, err := reg.Register("/repo/a", false)
	if err != nil {
		t.Fatalf("Register a: %v", err)
	}

	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatalf("chmod ledger dir: %v", err)
	}
	t.Cleanup(func() { os.Chmod(dir, 0o700) })

	if entry, err := reg.Register("/repo/b", false); err == nil {
		t.Fatalf("Register b succeeded without a writable directory: %+v", entry)
	}
	if got, ok := reg.Get(kept.ID); !ok || got != kept {
		t.Errorf("Get(a) after failed write = %+v, %t; want %+v, true", got, ok, kept)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatalf("restore chmod: %v", err)
	}

	b, err := reg.Register("/repo/b", false)
	if err != nil {
		t.Fatalf("Register b after restoring permissions: %v", err)
	}
	persisted := readLedger(t, path)
	if len(persisted) != 2 {
		t.Fatalf("ledger holds %d entries after retry, want 2: %+v", len(persisted), persisted)
	}
	if persisted[0].ID != kept.ID || persisted[1].ID != b.ID {
		t.Errorf("ledger = %+v, want ids %q and %q", persisted, kept.ID, b.ID)
	}
	if names := dirNames(t, dir); len(names) != 1 || names[0] != "registry.json" {
		t.Errorf("ledger dir contains %v, want only registry.json", names)
	}
}

func TestRegisterBareConflict(t *testing.T) {
	path := ledgerPath(t)
	reg, err := workspace.OpenRegistry(path)
	if err != nil {
		t.Fatalf("OpenRegistry: %v", err)
	}
	entry, err := reg.Register("/repo/a", false)
	if err != nil {
		t.Fatalf("Register: %v", err)
	}
	if got, err := reg.Register("/repo/a", true); err == nil {
		t.Errorf("Register with conflicting bare flag returned %+v, want error", got)
	}
	if got := readLedger(t, path); len(got) != 1 || got[0].ID != entry.ID {
		t.Errorf("ledger = %+v, want unchanged %+v", got, entry)
	}
}

func TestLedgerFileIsPrivate(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "registry.json")
	reg, err := workspace.OpenRegistry(path)
	if err != nil {
		t.Fatalf("OpenRegistry: %v", err)
	}
	entry, err := reg.Register("/repo/main", true)
	if err != nil {
		t.Fatalf("Register: %v", err)
	}

	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat ledger: %v", err)
	}
	if runtime.GOOS != "windows" {
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Errorf("ledger mode = %o, want 600", perm)
		}
	}
	if names := dirNames(t, dir); len(names) != 1 || names[0] != "registry.json" {
		t.Errorf("ledger dir contains %v, want only registry.json", names)
	}
	persisted := readLedger(t, path)
	if len(persisted) != 1 || persisted[0].ID != entry.ID || persisted[0].Root != "/repo/main" || !persisted[0].Bare {
		t.Errorf("ledger = %+v, want %+v", persisted, entry)
	}
	if !isURLSafeID(entry.ID) {
		t.Errorf("id %q is not URL-safe base64", entry.ID)
	}
}

func TestRegisterGitWorktrees(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("system git is not available")
	}
	dir := t.TempDir()
	mainDir := filepath.Join(dir, "main")
	runGit(t, dir, "init", "-q", "-b", "main", mainDir)
	if err := os.WriteFile(filepath.Join(mainDir, "file.txt"), []byte("hello\n"), 0o600); err != nil {
		t.Fatalf("write file: %v", err)
	}
	runGit(t, mainDir, "add", "file.txt")
	runGit(t, mainDir, "-c", "user.name=gitto", "-c", "user.email=gitto@example.invalid", "commit", "-qm", "init")

	linkedDir := filepath.Join(dir, "linked")
	runGit(t, mainDir, "worktree", "add", "-q", "-b", "feature", linkedDir)

	bareDir := filepath.Join(dir, "bare.git")
	runGit(t, dir, "init", "-q", "--bare", bareDir)

	mainRoot := runGit(t, mainDir, "rev-parse", "--show-toplevel")
	linkedRoot := runGit(t, linkedDir, "rev-parse", "--show-toplevel")
	bareRoot := runGit(t, bareDir, "rev-parse", "--absolute-git-dir")

	path := filepath.Join(dir, "registry.json")
	reg, err := workspace.OpenRegistry(path)
	if err != nil {
		t.Fatalf("OpenRegistry: %v", err)
	}
	mainEntry, err := reg.Register(mainRoot, false)
	if err != nil {
		t.Fatalf("Register main: %v", err)
	}
	linkedEntry, err := reg.Register(linkedRoot, false)
	if err != nil {
		t.Fatalf("Register linked: %v", err)
	}
	bareEntry, err := reg.Register(bareRoot, true)
	if err != nil {
		t.Fatalf("Register bare: %v", err)
	}
	if mainEntry.ID == linkedEntry.ID || mainEntry.ID == bareEntry.ID || linkedEntry.ID == bareEntry.ID {
		t.Fatalf("worktrees share ids: %+v %+v %+v", mainEntry, linkedEntry, bareEntry)
	}

	reopened, err := workspace.OpenRegistry(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	for _, want := range []workspace.Entry{mainEntry, linkedEntry, bareEntry} {
		if got, ok := reopened.Get(want.ID); !ok || got != want {
			t.Errorf("Get(%q) = %+v, %t; want %+v, true", want.ID, got, ok, want)
		}
	}
}

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_CONFIG_GLOBAL="+os.DevNull,
		"GIT_CONFIG_SYSTEM="+os.DevNull,
		"GIT_CONFIG_NOSYSTEM=1",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

func dirNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read dir %s: %v", dir, err)
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

func isURLSafeID(id string) bool {
	if len(id) < 8 {
		return false
	}
	for _, r := range id {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
		default:
			return false
		}
	}
	return true
}
