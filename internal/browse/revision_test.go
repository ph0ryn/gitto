package browse

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ph0ryn/gitto/internal/gitread"
)

// The selector rules are checked against real repositories, because the
// difference between a worktree target and a fixed commit is the difference
// between what two Git commands read.

func TestResolveHeadTracksWorktree(t *testing.T) {
	isolateGitEnv(t)
	repo, root := repositoryFixture(t)
	head := revParseOID(t, root, "HEAD")

	// HEAD is the worktree, so an uncommitted edit leaves the target's commit
	// alone while the view keeps reading the disk.
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("edited\n"), 0o644); err != nil {
		t.Fatalf("edit a.txt: %v", err)
	}

	want := Target{
		Working: true,
		OID:     head,
		Head:    gitread.Head{OID: head, Branch: "main"},
	}
	for _, selector := range []Selector{{}, {Kind: "head"}} {
		got, err := Resolve(context.Background(), repo, selector)
		if err != nil {
			t.Fatalf("Resolve(%+v): %v", selector, err)
		}
		if got != want {
			t.Fatalf("Resolve(%+v) = %+v, want %+v", selector, got, want)
		}
	}
}

func TestResolveFixedWhenSameOIDAsHead(t *testing.T) {
	isolateGitEnv(t)
	repo, root := repositoryFixture(t)
	head := revParseOID(t, root, "HEAD")
	git(t, root, "tag", "at-head", head)

	// A history commit, a tag and an expression that all name HEAD's commit
	// stay fixed: they must not pick up the worktree the way HEAD does.
	selectors := []Selector{
		{Kind: "commit", Name: head},
		{Kind: "tag", Name: "at-head"},
		{Kind: "expression", Name: "HEAD"},
		{Kind: "expression", Name: "main"},
		{Kind: "expression", Name: head + "^{commit}"},
	}
	want := Target{
		Working: false,
		OID:     head,
		Head:    gitread.Head{OID: head, Branch: "main"},
	}
	for _, selector := range selectors {
		got, err := Resolve(context.Background(), repo, selector)
		if err != nil {
			t.Fatalf("Resolve(%+v): %v", selector, err)
		}
		if got != want {
			t.Fatalf("Resolve(%+v) = %+v, want %+v", selector, got, want)
		}
	}
}

func TestResolveBranchAndTagShareShortName(t *testing.T) {
	isolateGitEnv(t)
	repo, root := repositoryFixture(t)
	first := revParseOID(t, root, "HEAD~1")
	second := revParseOID(t, root, "HEAD")
	git(t, root, "branch", "same", first)
	git(t, root, "tag", "-a", "-m", "release", "same", second)
	ctx := context.Background()

	// Both refs are named "same"; the kind decides which namespace is read, and
	// the tag keeps the commit it points at.
	branch, err := Resolve(ctx, repo, Selector{Kind: "branch", Name: "same"})
	if err != nil {
		t.Fatalf("Resolve(branch same): %v", err)
	}
	if want := (Target{Working: false, OID: first, Head: gitread.Head{OID: second, Branch: "main"}}); branch != want {
		t.Fatalf("Resolve(branch same) = %+v, want %+v", branch, want)
	}
	tag, err := Resolve(ctx, repo, Selector{Kind: "tag", Name: "same"})
	if err != nil {
		t.Fatalf("Resolve(tag same): %v", err)
	}
	if want := (Target{Working: false, OID: second, Head: gitread.Head{OID: second, Branch: "main"}}); tag != want {
		t.Fatalf("Resolve(tag same) = %+v, want %+v", tag, want)
	}

	// Checked out, the branch becomes the worktree while the tag stays fixed.
	git(t, root, "checkout", "-q", "same")
	branch, err = Resolve(ctx, repo, Selector{Kind: "branch", Name: "same"})
	if err != nil {
		t.Fatalf("Resolve(branch same) after checkout: %v", err)
	}
	if want := (Target{Working: true, OID: first, Head: gitread.Head{OID: first, Branch: "same"}}); branch != want {
		t.Fatalf("Resolve(branch same) after checkout = %+v, want %+v", branch, want)
	}
	tag, err = Resolve(ctx, repo, Selector{Kind: "tag", Name: "same"})
	if err != nil {
		t.Fatalf("Resolve(tag same) after checkout: %v", err)
	}
	if want := (Target{Working: false, OID: second, Head: gitread.Head{OID: first, Branch: "same"}}); tag != want {
		t.Fatalf("Resolve(tag same) after checkout = %+v, want %+v", tag, want)
	}
}

func TestResolveBranchAfterCheckout(t *testing.T) {
	isolateGitEnv(t)
	repo, root := repositoryFixture(t)
	first := revParseOID(t, root, "HEAD~1")
	second := revParseOID(t, root, "HEAD")
	git(t, root, "branch", "topic", first)
	ctx := context.Background()

	// Selecting a branch that another branch has checked out is a fixed commit.
	selected := Selector{Kind: "branch", Name: "topic"}
	got, err := Resolve(ctx, repo, selected)
	if err != nil {
		t.Fatalf("Resolve(%+v): %v", selected, err)
	}
	if want := (Target{Working: false, OID: first, Head: gitread.Head{OID: second, Branch: "main"}}); got != want {
		t.Fatalf("Resolve(%+v) = %+v, want %+v", selected, got, want)
	}

	// The same selector follows the worktree once that branch is checked out,
	// and the branch it replaced becomes fixed.
	git(t, root, "checkout", "-q", "topic")
	got, err = Resolve(ctx, repo, selected)
	if err != nil {
		t.Fatalf("Resolve(%+v) after checkout: %v", selected, err)
	}
	if want := (Target{Working: true, OID: first, Head: gitread.Head{OID: first, Branch: "topic"}}); got != want {
		t.Fatalf("Resolve(%+v) after checkout = %+v, want %+v", selected, got, want)
	}

	got, err = Resolve(ctx, repo, Selector{Kind: "branch", Name: "main"})
	if err != nil {
		t.Fatalf("Resolve(branch main) after checkout: %v", err)
	}
	if want := (Target{Working: false, OID: second, Head: gitread.Head{OID: first, Branch: "topic"}}); got != want {
		t.Fatalf("Resolve(branch main) after checkout = %+v, want %+v", got, want)
	}
}

func TestResolveUnborn(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	if err := os.WriteFile(filepath.Join(root, "new.txt"), []byte("staged\n"), 0o644); err != nil {
		t.Fatalf("write new.txt: %v", err)
	}
	git(t, root, "add", "--", "new.txt")
	repo := mustDiscover(t, root)
	ctx := context.Background()

	// An unborn HEAD is still the worktree: the staged file is what is read.
	want := Target{Working: true, OID: "", Head: gitread.Head{OID: "", Branch: "main"}}
	for _, selector := range []Selector{{}, {Kind: "branch", Name: "main"}} {
		got, err := Resolve(ctx, repo, selector)
		if err != nil {
			t.Fatalf("Resolve(%+v): %v", selector, err)
		}
		if got != want {
			t.Fatalf("Resolve(%+v) = %+v, want %+v", selector, got, want)
		}
	}

	// Nothing can be fixed to a commit that does not exist.
	for _, selector := range []Selector{
		{Kind: "expression", Name: "HEAD"},
		{Kind: "commit", Name: strings.Repeat("0", 40)},
	} {
		if got, err := Resolve(ctx, repo, selector); err == nil {
			t.Fatalf("Resolve(%+v) = %+v, want an error", selector, got)
		}
	}
}

func TestResolveDetached(t *testing.T) {
	isolateGitEnv(t)
	repo, root := repositoryFixture(t)
	first := revParseOID(t, root, "HEAD~1")
	second := revParseOID(t, root, "HEAD")
	git(t, root, "checkout", "-q", "--detach", first)
	ctx := context.Background()

	// A detached HEAD is the worktree, with no branch to report.
	got, err := Resolve(ctx, repo, Selector{})
	if err != nil {
		t.Fatalf("Resolve(HEAD): %v", err)
	}
	if want := (Target{Working: true, OID: first, Head: gitread.Head{OID: first}}); got != want {
		t.Fatalf("Resolve(HEAD) = %+v, want %+v", got, want)
	}

	// The branch it left is not checked out anywhere here, so it is fixed.
	got, err = Resolve(ctx, repo, Selector{Kind: "branch", Name: "main"})
	if err != nil {
		t.Fatalf("Resolve(branch main): %v", err)
	}
	if want := (Target{Working: false, OID: second, Head: gitread.Head{OID: first}}); got != want {
		t.Fatalf("Resolve(branch main) = %+v, want %+v", got, want)
	}
}

func TestResolveBare(t *testing.T) {
	isolateGitEnv(t)
	base := t.TempDir()
	source := filepath.Join(base, "source")
	initRepository(t, source)
	commitFile(t, source, "a.txt", "one\n", "first")
	first := revParseOID(t, source, "HEAD")
	commitFile(t, source, "a.txt", "two\n", "second")
	second := revParseOID(t, source, "HEAD")
	git(t, source, "tag", "v1", first)

	bare := filepath.Join(base, "bare.git")
	git(t, base, "clone", "-q", "--bare", source, bare)
	repo := mustDiscover(t, bare)
	ctx := context.Background()

	// A bare repository has no worktree, so even HEAD is a fixed commit.
	want := Target{Working: false, OID: second, Head: gitread.Head{OID: second, Branch: "main"}}
	for _, selector := range []Selector{{}, {Kind: "branch", Name: "main"}} {
		got, err := Resolve(ctx, repo, selector)
		if err != nil {
			t.Fatalf("Resolve(%+v): %v", selector, err)
		}
		if got != want {
			t.Fatalf("Resolve(%+v) = %+v, want %+v", selector, got, want)
		}
	}

	got, err := Resolve(ctx, repo, Selector{Kind: "tag", Name: "v1"})
	if err != nil {
		t.Fatalf("Resolve(tag v1): %v", err)
	}
	if want := (Target{Working: false, OID: first, Head: gitread.Head{OID: second, Branch: "main"}}); got != want {
		t.Fatalf("Resolve(tag v1) = %+v, want %+v", got, want)
	}
}

func TestResolveTagDereferencesAnnotatedTag(t *testing.T) {
	isolateGitEnv(t)
	repo, root := repositoryFixture(t)
	first := revParseOID(t, root, "HEAD~1")
	git(t, root, "tag", "-a", "-m", "release", "v1", first)
	tagObject := revParseOID(t, root, "refs/tags/v1")
	if tagObject == first {
		t.Fatalf("refs/tags/v1 is a commit, so the annotated tag was not created")
	}

	got, err := Resolve(context.Background(), repo, Selector{Kind: "tag", Name: "v1"})
	if err != nil {
		t.Fatalf("Resolve(tag v1): %v", err)
	}
	if got.OID != first {
		t.Fatalf("Resolve(tag v1).OID = %q, want the tagged commit %q", got.OID, first)
	}
}

func TestResolveCommitRequiresFullOID(t *testing.T) {
	isolateGitEnv(t)
	repo, root := repositoryFixture(t)
	head := revParseOID(t, root, "HEAD")
	git(t, root, "branch", "topic", head)
	ctx := context.Background()

	// A commit selection is an object ID, not typed revision text; the
	// expression kind is the way to pass text Git should interpret.
	for _, name := range []string{
		"HEAD",
		"main",
		"topic",
		head[:7],
		"refs/heads/main",
		strings.Repeat("0", 40),
	} {
		if got, err := Resolve(ctx, repo, Selector{Kind: "commit", Name: name}); err == nil {
			t.Fatalf("Resolve(commit %q) = %+v, want an error", name, got)
		}
	}

	// The full ID is accepted in either case and reported in Git's own form.
	for _, name := range []string{head, strings.ToUpper(head)} {
		got, err := Resolve(ctx, repo, Selector{Kind: "commit", Name: name})
		if err != nil {
			t.Fatalf("Resolve(commit %q): %v", name, err)
		}
		if want := (Target{Working: false, OID: head, Head: gitread.Head{OID: head, Branch: "main"}}); got != want {
			t.Fatalf("Resolve(commit %q) = %+v, want %+v", name, got, want)
		}
	}
}

func TestResolveRejectsUnusableSelector(t *testing.T) {
	isolateGitEnv(t)
	repo, _ := repositoryFixture(t)
	ctx := context.Background()

	for _, selector := range []Selector{
		{Kind: "revision", Name: "main"},
		{Kind: "branch"},
		{Kind: "tag"},
		{Kind: "commit"},
		{Kind: "expression"},
		{Kind: "branch", Name: "no-such-branch"},
		{Kind: "tag", Name: "no-such-tag"},
		{Kind: "expression", Name: "no-such-revision"},
		{Kind: "expression", Name: "--all"},
	} {
		if got, err := Resolve(ctx, repo, selector); err == nil {
			t.Fatalf("Resolve(%+v) = %+v, want an error", selector, got)
		}
	}
}

func TestSelectorAndTargetJSONNames(t *testing.T) {
	selector := Selector{Kind: "tag", Name: "v1"}
	encoded, err := json.Marshal(selector)
	if err != nil {
		t.Fatalf("marshal selector: %v", err)
	}
	if want := `{"kind":"tag","name":"v1"}`; string(encoded) != want {
		t.Fatalf("selector JSON = %s, want %s", encoded, want)
	}

	target := Target{Working: true, OID: "abc", Head: gitread.Head{OID: "abc", Branch: "main"}}
	if encoded, err = json.Marshal(target); err != nil {
		t.Fatalf("marshal target: %v", err)
	}
	if want := `{"working":true,"oid":"abc","head":{"oid":"abc","branch":"main"}}`; string(encoded) != want {
		t.Fatalf("target JSON = %s, want %s", encoded, want)
	}
}

// repositoryFixture builds a repository whose main branch has two commits.
func repositoryFixture(t *testing.T) (gitread.Repository, string) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "one\n", "first")
	commitFile(t, root, "a.txt", "two\n", "second")
	return mustDiscover(t, root), root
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

func git(t *testing.T, dir string, args ...string) string {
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
	git(t, dir, "init", "-q", "-b", "main")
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
	git(t, dir, "add", "--", name)
	git(t, dir, "commit", "-q", "-m", message)
}

// revParseOID resolves rev to a full object ID without forcing a commit type,
// so a test can name an annotated tag object.
func revParseOID(t *testing.T, dir, rev string) string {
	t.Helper()
	return strings.TrimSpace(git(t, dir, "rev-parse", "--verify", rev))
}

func mustDiscover(t *testing.T, dir string) gitread.Repository {
	t.Helper()
	repo, err := gitread.Discover(context.Background(), dir)
	if err != nil {
		t.Fatalf("Discover(%q): %v", dir, err)
	}
	return repo
}
