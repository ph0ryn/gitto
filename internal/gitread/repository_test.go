package gitread

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// These tests build real repositories with the system Git CLI and read them
// back through Discover and Run, because repository layout is defined by Git
// rather than by this package.

func TestDiscoverOrdinary(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "first\n", "first")

	repo := mustDiscover(t, root)
	canonicalRoot := canonical(t, root)
	want := Repository{
		Root:      canonicalRoot,
		GitDir:    filepath.Join(canonicalRoot, ".git"),
		CommonDir: filepath.Join(canonicalRoot, ".git"),
	}
	if repo != want {
		t.Fatalf("Discover(%q) = %+v, want %+v", root, repo, want)
	}

	out, err := repo.Run(context.Background(), "rev-parse", "--is-bare-repository")
	if err != nil {
		t.Fatalf("Run(rev-parse --is-bare-repository): %v", err)
	}
	if got := string(out); got != "false\n" {
		t.Fatalf("rev-parse --is-bare-repository = %q, want %q", got, "false\n")
	}
}

func TestDiscoverPathWithNewline(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not support newline in directory names")
	}
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repository\n")
	initRepository(t, root)
	canonicalRoot := canonical(t, root)
	repo := mustDiscover(t, root)
	if repo.Root != canonicalRoot || repo.GitDir != filepath.Join(canonicalRoot, ".git") || repo.CommonDir != repo.GitDir {
		t.Fatalf("Discover(%q) = %+v", root, repo)
	}
}

func TestDiscoverUnborn(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)

	repo := mustDiscover(t, root)
	if repo.Root != canonical(t, root) {
		t.Fatalf("Root = %q, want %q", repo.Root, canonical(t, root))
	}
	if repo.Bare {
		t.Fatal("unborn repository reported as bare")
	}

	ctx := context.Background()
	out, err := repo.Run(ctx, "status", "--porcelain=v2")
	if err != nil {
		t.Fatalf("Run(status): %v", err)
	}
	if len(out) != 0 {
		t.Fatalf("status of unborn repository = %q, want no entries", out)
	}

	// An unborn HEAD is an expected failure that callers must be able to
	// tell apart, so the Git exit status has to survive.
	_, err = repo.Run(ctx, "rev-parse", "--verify", "HEAD")
	var cmdErr *CommandError
	if !errors.As(err, &cmdErr) {
		t.Fatalf("Run(rev-parse --verify HEAD) error = %v, want *CommandError", err)
	}
	if cmdErr.ExitCode != 128 {
		t.Fatalf("rev-parse --verify HEAD exit code = %d, want 128", cmdErr.ExitCode)
	}
	if cmdErr.Stderr == "" {
		t.Fatal("rev-parse --verify HEAD error carries no stderr")
	}
}

func TestDiscoverBare(t *testing.T) {
	isolateGitEnv(t)
	base := t.TempDir()
	source := filepath.Join(base, "source")
	initRepository(t, source)
	commitFile(t, source, "a.txt", "content\n", "first")

	bare := filepath.Join(base, "bare.git")
	gitFixture(t, base, "clone", "-q", "--bare", source, bare)

	repo := mustDiscover(t, bare)
	canonicalBare := canonical(t, bare)
	want := Repository{
		Root:      canonicalBare,
		GitDir:    canonicalBare,
		CommonDir: canonicalBare,
		Bare:      true,
	}
	if repo != want {
		t.Fatalf("Discover(%q) = %+v, want %+v", bare, repo, want)
	}

	out, err := repo.Run(context.Background(), "log", "--format=%s")
	if err != nil {
		t.Fatalf("Run(log): %v", err)
	}
	if got := strings.TrimSpace(string(out)); got != "first" {
		t.Fatalf("log in bare repository = %q, want %q", got, "first")
	}
}

func TestDiscoverLinkedWorktree(t *testing.T) {
	isolateGitEnv(t)
	base := t.TempDir()
	main := filepath.Join(base, "main")
	initRepository(t, main)
	commitFile(t, main, "a.txt", "one\n", "first")

	linked := filepath.Join(base, "linked")
	gitFixture(t, main, "worktree", "add", "-q", linked, "-b", "topic")

	repo := mustDiscover(t, linked)
	canonicalMain := canonical(t, main)
	want := Repository{
		Root:      canonical(t, linked),
		GitDir:    filepath.Join(canonicalMain, ".git", "worktrees", "linked"),
		CommonDir: filepath.Join(canonicalMain, ".git"),
	}
	if repo != want {
		t.Fatalf("Discover(%q) = %+v, want %+v", linked, repo, want)
	}

	out, err := repo.Run(context.Background(), "rev-parse", "--path-format=absolute", "--git-dir")
	if err != nil {
		t.Fatalf("Run(rev-parse --git-dir): %v", err)
	}
	if got := filepath.Clean(strings.TrimSuffix(string(out), "\n")); got != repo.GitDir {
		t.Fatalf("Run worked in %q, want the linked worktree git dir %q", got, repo.GitDir)
	}
}

func TestDiscoverSubdirectory(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "sub/deep/b.txt", "b\n", "first")

	fromRoot := mustDiscover(t, root)
	fromSub := mustDiscover(t, filepath.Join(root, "sub", "deep"))
	if fromSub != fromRoot {
		t.Fatalf("Discover(subdirectory) = %+v, want %+v", fromSub, fromRoot)
	}

	out, err := fromSub.Run(context.Background(), "rev-parse", "--path-format=absolute", "--show-toplevel")
	if err != nil {
		t.Fatalf("Run(rev-parse --show-toplevel): %v", err)
	}
	if got := filepath.Clean(strings.TrimSuffix(string(out), "\n")); got != fromRoot.Root {
		t.Fatalf("Run worked in %q, want the repository root %q", got, fromRoot.Root)
	}
}

func TestDiscoverSymlinkAlias(t *testing.T) {
	isolateGitEnv(t)
	base := t.TempDir()
	root := filepath.Join(base, "repo")
	initRepository(t, root)
	commitFile(t, root, "sub/a.txt", "a\n", "first")

	want := mustDiscover(t, root)

	for _, tc := range []struct{ name, target string }{
		{name: "repository", target: root},
		{name: "subdirectory", target: filepath.Join(root, "sub")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			link := filepath.Join(base, "alias-"+tc.name)
			if err := os.Symlink(tc.target, link); err != nil {
				t.Skipf("cannot create symlink: %v", err)
			}
			repo := mustDiscover(t, link)
			if repo != want {
				t.Fatalf("Discover(symlink %q) = %+v, want %+v", link, repo, want)
			}
		})
	}
}

func TestDiscoverOutsideRepositoryFails(t *testing.T) {
	isolateGitEnv(t)
	dir := t.TempDir()

	_, err := Discover(context.Background(), dir)
	var cmdErr *CommandError
	if !errors.As(err, &cmdErr) {
		t.Fatalf("Discover(%q) error = %v, want *CommandError", dir, err)
	}
	if cmdErr.ExitCode != 128 {
		t.Fatalf("Discover(%q) exit code = %d, want 128", dir, cmdErr.ExitCode)
	}
	if !strings.Contains(cmdErr.Stderr, "not a git repository") {
		t.Fatalf("Discover(%q) stderr = %q, want the not-a-repository message", dir, cmdErr.Stderr)
	}
}

func TestDiscoverRejectsFile(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	file := filepath.Join(root, "a.txt")
	if err := os.WriteFile(file, []byte("first\n"), 0o644); err != nil {
		t.Fatalf("write %s: %v", file, err)
	}

	_, err := Discover(context.Background(), file)
	if err == nil {
		t.Fatalf("Discover(%q) succeeded, want a file path rejected", file)
	}
	var cmdErr *CommandError
	if errors.As(err, &cmdErr) {
		t.Fatalf("Discover(%q) ran Git, want a usage error: %v", file, err)
	}
	if !strings.Contains(err.Error(), "is not a directory") {
		t.Fatalf("Discover(%q) error = %v, want it to name the directory requirement", file, err)
	}
}

func TestRunReportsCommandError(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "first\n", "first")
	repo := mustDiscover(t, root)

	args := []string{"rev-parse", "--verify", "no-such-revision"}
	out, err := repo.Run(context.Background(), args...)
	if err == nil {
		t.Fatalf("Run(%v) succeeded, want a Git failure", args)
	}
	if out != nil {
		t.Fatalf("Run(%v) output = %q, want none on failure", args, out)
	}
	var cmdErr *CommandError
	if !errors.As(err, &cmdErr) {
		t.Fatalf("Run(%v) error = %v, want *CommandError", args, err)
	}
	if cmdErr.ExitCode != 128 {
		t.Fatalf("exit code = %d, want 128", cmdErr.ExitCode)
	}
	if !strings.Contains(cmdErr.Stderr, "fatal:") {
		t.Fatalf("stderr = %q, want the Git diagnostic", cmdErr.Stderr)
	}
	if len(cmdErr.Args) != len(args) || cmdErr.Args[0] != args[0] {
		t.Fatalf("error args = %v, want %v", cmdErr.Args, args)
	}
}

func TestRunScrubsRepositoryRedirection(t *testing.T) {
	isolateGitEnv(t)
	base := t.TempDir()
	target := filepath.Join(base, "target")
	initRepository(t, target)
	commitFile(t, target, "a.txt", "target\n", "first")
	decoy := filepath.Join(base, "decoy")
	initRepository(t, decoy)
	commitFile(t, decoy, "a.txt", "decoy\n", "first")
	plain := filepath.Join(base, "plain")
	if err := os.Mkdir(plain, 0o755); err != nil {
		t.Fatalf("create plain directory: %v", err)
	}

	repo := mustDiscover(t, target)
	decoyGitDir := filepath.Join(canonical(t, decoy), ".git")
	t.Setenv("GIT_DIR", decoyGitDir)

	// Premise: the system Git is redirected by GIT_DIR.
	redirected := filepath.Clean(strings.TrimSuffix(gitFixture(t, target, "rev-parse", "--path-format=absolute", "--git-dir"), "\n"))
	if redirected != decoyGitDir {
		t.Fatalf("GIT_DIR did not redirect the system Git: git dir = %q, want %q", redirected, decoyGitDir)
	}

	if got := mustDiscover(t, target); got != repo {
		t.Fatalf("Discover with GIT_DIR set = %+v, want %+v", got, repo)
	}
	if _, err := Discover(context.Background(), plain); err == nil {
		t.Fatalf("Discover(%q) with GIT_DIR set succeeded, want it to ignore the redirection", plain)
	}

	out, err := repo.Run(context.Background(), "rev-parse", "--path-format=absolute", "--git-dir")
	if err != nil {
		t.Fatalf("Run(rev-parse --git-dir): %v", err)
	}
	if got := filepath.Clean(strings.TrimSuffix(string(out), "\n")); got != repo.GitDir {
		t.Fatalf("Run git dir = %q, want %q", got, repo.GitDir)
	}
}

func TestRunDisablesOptionalLocks(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "first\n", "first")
	repo := mustDiscover(t, root)

	indexPath := filepath.Join(repo.GitDir, "index")
	tracked := filepath.Join(repo.Root, "a.txt")
	stale := time.Unix(1577836800, 0)
	staleIndex := func() []byte {
		t.Helper()
		if err := os.Chtimes(tracked, stale, stale); err != nil {
			t.Fatalf("make the index stat data stale: %v", err)
		}
		data, err := os.ReadFile(indexPath)
		if err != nil {
			t.Fatalf("read index: %v", err)
		}
		return data
	}

	before := staleIndex()
	if _, err := repo.Run(context.Background(), "status", "--porcelain=v2"); err != nil {
		t.Fatalf("Run(status): %v", err)
	}
	afterRun, err := os.ReadFile(indexPath)
	if err != nil {
		t.Fatalf("read index: %v", err)
	}
	if !bytes.Equal(before, afterRun) {
		t.Fatal("git status rewrote the index, so optional locks are not disabled")
	}

	// Premise: the same stale entry makes the system Git refresh the index.
	again := staleIndex()
	gitFixture(t, root, "status", "--porcelain=v2")
	afterPlainGit, err := os.ReadFile(indexPath)
	if err != nil {
		t.Fatalf("read index: %v", err)
	}
	if bytes.Equal(again, afterPlainGit) {
		t.Fatal("the system Git left the stale index untouched, so this test proves nothing")
	}
}

func TestRunIgnoresReplacementObjects(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "one\n", "one")
	commitFile(t, root, "a.txt", "two\n", "two")
	commitFile(t, root, "a.txt", "three\n", "three")
	head := strings.TrimSpace(gitFixture(t, root, "rev-parse", "HEAD"))
	parent := strings.TrimSpace(gitFixture(t, root, "rev-parse", "HEAD~1"))
	gitFixture(t, root, "replace", head, parent)

	repo := mustDiscover(t, root)

	// Premise: the system Git follows the replacement ref.
	replaced := strings.TrimSpace(gitFixture(t, root, "log", "--format=%s", "-2"))
	if replaced != "two\none" {
		t.Fatalf("replaced history = %q, want %q", replaced, "two\none")
	}

	out, err := repo.Run(context.Background(), "log", "--format=%s", "-2")
	if err != nil {
		t.Fatalf("Run(log): %v", err)
	}
	if got := string(out); got != "three\ntwo\n" {
		t.Fatalf("Run(log) = %q, want %q", got, "three\ntwo\n")
	}
}

func TestRunHonorsContext(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "first\n", "first")
	repo := mustDiscover(t, root)

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	if _, err := repo.Run(ctx, "log", "--format=%s"); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run with cancelled context error = %v, want context.Canceled", err)
	}
	if _, err := Discover(ctx, root); !errors.Is(err, context.Canceled) {
		t.Fatalf("Discover with cancelled context error = %v, want context.Canceled", err)
	}
}

// isolateGitEnv keeps fixtures and the code under test independent of the
// developer's Git configuration and identity.
func isolateGitEnv(t *testing.T) {
	t.Helper()
	emptyConfig := filepath.Join(t.TempDir(), "gitconfig")
	if err := os.WriteFile(emptyConfig, nil, 0o600); err != nil {
		t.Fatalf("write empty git config: %v", err)
	}
	for name, value := range map[string]string{
		"GIT_CONFIG_NOSYSTEM": "1",
		"GIT_CONFIG_GLOBAL":   emptyConfig,
		"GIT_AUTHOR_NAME":     "gitto test",
		"GIT_AUTHOR_EMAIL":    "gitto-test@example.com",
		"GIT_COMMITTER_NAME":  "gitto test",
		"GIT_COMMITTER_EMAIL": "gitto-test@example.com",
		"GIT_TERMINAL_PROMPT": "0",
	} {
		t.Setenv(name, value)
	}
}

func gitFixture(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = os.Environ()
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s in %s: %v\n%s", strings.Join(args, " "), dir, err, out)
	}
	return string(out)
}

func initRepository(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("create %s: %v", dir, err)
	}
	gitFixture(t, dir, "init", "-q", "-b", "main")
}

func commitFile(t *testing.T, dir, name, content, message string) {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("create directory for %s: %v", name, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", name, err)
	}
	gitFixture(t, dir, "add", "--", name)
	gitFixture(t, dir, "commit", "-q", "-m", message)
}

func canonical(t *testing.T, path string) string {
	t.Helper()
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		t.Fatalf("resolve %s: %v", path, err)
	}
	return resolved
}

func mustDiscover(t *testing.T, path string) Repository {
	t.Helper()
	repo, err := Discover(context.Background(), path)
	if err != nil {
		t.Fatalf("Discover(%q): %v", path, err)
	}
	return repo
}
