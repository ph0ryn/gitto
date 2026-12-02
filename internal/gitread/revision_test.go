package gitread

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// The revision reads are checked against real repositories because the meaning
// of HEAD, a ref and a commit is the one the system Git gives.

func TestHeadOnBranch(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "one\n", "first")
	repo := mustDiscover(t, root)

	first := revParseOID(t, root, "HEAD")
	head := mustHead(t, repo)
	if want := (Head{OID: first, Branch: "main"}); head != want {
		t.Fatalf("Head() = %+v, want %+v", head, want)
	}

	// A new commit moves the branch and HEAD together.
	commitFile(t, root, "a.txt", "two\n", "second")
	second := revParseOID(t, root, "HEAD")
	if second == first {
		t.Fatalf("second commit OID = %q, want a new commit", second)
	}
	if head = mustHead(t, repo); head != (Head{OID: second, Branch: "main"}) {
		t.Fatalf("Head() after a commit = %+v, want the new commit on main", head)
	}
}

func TestHeadDetached(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "one\n", "first")
	commitFile(t, root, "a.txt", "two\n", "second")
	first := revParseOID(t, root, "HEAD~1")
	gitFixture(t, root, "checkout", "-q", "--detach", first)
	repo := mustDiscover(t, root)

	if head := mustHead(t, repo); head != (Head{OID: first}) {
		t.Fatalf("Head() on a detached HEAD = %+v, want %+v", head, Head{OID: first})
	}
}

func TestHeadUnborn(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	repo := mustDiscover(t, root)

	if head := mustHead(t, repo); head != (Head{Branch: "main"}) {
		t.Fatalf("Head() on an unborn branch = %+v, want %+v", head, Head{Branch: "main"})
	}

	// A staged file still has no commit to point at.
	staged := filepath.Join(root, "new.txt")
	if err := os.WriteFile(staged, []byte("staged\n"), 0o644); err != nil {
		t.Fatalf("write %s: %v", staged, err)
	}
	gitFixture(t, root, "add", "--", "new.txt")
	if head := mustHead(t, repo); head != (Head{Branch: "main"}) {
		t.Fatalf("Head() with a staged file = %+v, want an unborn main", head)
	}
}

func TestHeadBare(t *testing.T) {
	isolateGitEnv(t)
	base := t.TempDir()
	source := filepath.Join(base, "source")
	initRepository(t, source)
	commitFile(t, source, "a.txt", "content\n", "first")

	bare := filepath.Join(base, "bare.git")
	gitFixture(t, base, "clone", "-q", "--bare", source, bare)
	repo := mustDiscover(t, bare)

	want := Head{OID: revParseOID(t, source, "HEAD"), Branch: "main"}
	if head := mustHead(t, repo); head != want {
		t.Fatalf("Head() in a bare repository = %+v, want %+v", head, want)
	}
}

func TestHeadBareUnborn(t *testing.T) {
	isolateGitEnv(t)
	bare := filepath.Join(t.TempDir(), "empty.git")
	if err := os.MkdirAll(bare, 0o755); err != nil {
		t.Fatalf("create %s: %v", bare, err)
	}
	gitFixture(t, t.TempDir(), "init", "-q", "--bare", "-b", "main", bare)
	repo := mustDiscover(t, bare)

	if head := mustHead(t, repo); head != (Head{Branch: "main"}) {
		t.Fatalf("Head() in an unborn bare repository = %+v, want %+v", head, Head{Branch: "main"})
	}
}

func TestRefs(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "one\n", "first")
	first := revParseOID(t, root, "HEAD")
	commitFile(t, root, "a.txt", "two\n", "second")
	second := revParseOID(t, root, "HEAD")

	// The tag and the branch share the short name "topic" but differ in target,
	// so a ref read that collapsed the two namespaces would pick one of them.
	gitFixture(t, root, "branch", "topic", first)
	gitFixture(t, root, "tag", "topic", second)
	gitFixture(t, root, "tag", "light", second)
	gitFixture(t, root, "tag", "-a", "-m", "release", "v1", first)
	repo := mustDiscover(t, root)

	want := []Ref{
		{Name: "main", Kind: "branch"},
		{Name: "topic", Kind: "branch"},
		{Name: "light", Kind: "tag"},
		{Name: "topic", Kind: "tag"},
		{Name: "v1", Kind: "tag"},
	}
	got, err := repo.Refs(context.Background())
	if err != nil {
		t.Fatalf("Refs(): %v", err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Refs() = %+v, want %+v", got, want)
	}
}

func TestRefsEmptyRepository(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	repo := mustDiscover(t, root)

	refs, err := repo.Refs(context.Background())
	if err != nil {
		t.Fatalf("Refs() on an unborn repository: %v", err)
	}
	if len(refs) != 0 {
		t.Fatalf("Refs() on an unborn repository = %+v, want none", refs)
	}
}

func TestResolveCommit(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "one\n", "first")
	first := revParseOID(t, root, "HEAD")
	commitFile(t, root, "a.txt", "two\n", "second")
	second := revParseOID(t, root, "HEAD")

	gitFixture(t, root, "branch", "topic", first)
	gitFixture(t, root, "tag", "topic", second)
	gitFixture(t, root, "tag", "-a", "-m", "release", "v1", first)
	repo := mustDiscover(t, root)
	ctx := context.Background()

	tests := []struct {
		name     string
		revision string
		want     string
	}{
		{name: "HEAD", revision: "HEAD", want: second},
		{name: "branch", revision: "main", want: second},
		{name: "full object ID", revision: first, want: first},
		{name: "expression", revision: "HEAD~1", want: first},
		{name: "fully qualified branch", revision: "refs/heads/topic", want: first},
		{name: "fully qualified tag", revision: "refs/tags/topic", want: second},
		{name: "annotated tag dereferenced", revision: "v1", want: first},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := repo.ResolveCommit(ctx, tc.revision)
			if err != nil {
				t.Fatalf("ResolveCommit(%q): %v", tc.revision, err)
			}
			if got != tc.want {
				t.Fatalf("ResolveCommit(%q) = %q, want %q", tc.revision, got, tc.want)
			}
		})
	}

	// Objects that are not commits, and text that only looks like an option,
	// must fail instead of resolving to something else.
	for _, revision := range []string{
		"HEAD^{tree}",
		"refs/tags/v1^{tree}",
		"no-such-revision",
		"--all",
		"",
	} {
		t.Run("rejects "+revision, func(t *testing.T) {
			if got, err := repo.ResolveCommit(ctx, revision); err == nil {
				t.Fatalf("ResolveCommit(%q) = %q, want an error", revision, got)
			}
		})
	}
}

func TestHistory(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitDated(t, root, "a.txt", "one\n", "first", "2024-01-01T01:02:03+09:00")
	first := revParseOID(t, root, "HEAD")
	commitDated(t, root, "a.txt", "two\n", "spaced\tsubject", "2024-01-02T04:05:06-05:00")
	second := revParseOID(t, root, "HEAD")
	commitDated(t, root, "b.txt", "three\n", "日本語 subject — 100%", "2024-01-03T07:08:09+01:00")
	third := revParseOID(t, root, "HEAD")
	repo := mustDiscover(t, root)

	got, err := repo.History(context.Background(), third, 0, 10)
	if err != nil {
		t.Fatalf("History(): %v", err)
	}
	want := []Commit{
		{OID: third, Subject: "日本語 subject — 100%", Author: "gitto test", Date: "2024-01-03T07:08:09+01:00"},
		{OID: second, Subject: "spaced\tsubject", Author: "gitto test", Date: "2024-01-02T04:05:06-05:00"},
		{OID: first, Subject: "first", Author: "gitto test", Date: "2024-01-01T01:02:03+09:00"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("History() = %+v, want %+v", got, want)
	}

	// A commit in the middle of the history ends the page there.
	got, err = repo.History(context.Background(), second, 0, 10)
	if err != nil {
		t.Fatalf("History(from the second commit): %v", err)
	}
	if !reflect.DeepEqual(got, want[1:]) {
		t.Fatalf("History(from the second commit) = %+v, want %+v", got, want[1:])
	}
}

func TestHistoryPaging(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)

	const commits = 5
	var oids []string
	for i := 1; i <= commits; i++ {
		commitFile(t, root, "a.txt", strings.Repeat("x", i)+"\n", "commit "+string(rune('0'+i)))
		oids = append(oids, revParseOID(t, root, "HEAD"))
	}
	repo := mustDiscover(t, root)
	ctx := context.Background()

	tests := []struct {
		name   string
		offset int
		limit  int
		want   []string
	}{
		{name: "first page", offset: 0, limit: 2, want: []string{oids[4], oids[3]}},
		{name: "second page", offset: 2, limit: 2, want: []string{oids[2], oids[1]}},
		{name: "last page", offset: 4, limit: 2, want: []string{oids[0]}},
		{name: "past the end", offset: 5, limit: 2, want: nil},
		{name: "one page", offset: 0, limit: 10, want: []string{oids[4], oids[3], oids[2], oids[1], oids[0]}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := repo.History(ctx, oids[4], tc.offset, tc.limit)
			if err != nil {
				t.Fatalf("History(%d, %d): %v", tc.offset, tc.limit, err)
			}
			var gotOIDs []string
			for _, commit := range got {
				gotOIDs = append(gotOIDs, commit.OID)
			}
			if !reflect.DeepEqual(gotOIDs, tc.want) {
				t.Fatalf("History(%d, %d) = %v, want %v", tc.offset, tc.limit, gotOIDs, tc.want)
			}
		})
	}
}

func TestHistoryEmptyOID(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	repo := mustDiscover(t, root)

	// An unborn HEAD has no history, and asking for it is not a failure.
	commits, err := repo.History(context.Background(), "", 0, 10)
	if err != nil {
		t.Fatalf("History(\"\"): %v", err)
	}
	if len(commits) != 0 {
		t.Fatalf("History(\"\", 0, 10) = %+v, want no commits", commits)
	}
}

func TestHistoryRejectsUnusableInput(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "one\n", "first")
	head := revParseOID(t, root, "HEAD")
	repo := mustDiscover(t, root)
	ctx := context.Background()

	// Only complete object IDs are history input, so a ref name, an expression
	// and an abbreviated ID are rejected instead of being resolved.
	for _, oid := range []string{"HEAD", "main", "HEAD~1", head[:7], strings.Repeat("z", 40)} {
		if commits, err := repo.History(ctx, oid, 0, 10); err == nil {
			t.Fatalf("History(%q) = %+v, want an error", oid, commits)
		}
	}
	for _, paging := range []struct {
		offset int
		limit  int
	}{
		{offset: -1, limit: 10},
		{offset: 0, limit: 0},
		{offset: 0, limit: -10},
	} {
		if commits, err := repo.History(ctx, head, paging.offset, paging.limit); err == nil {
			t.Fatalf("History(%d, %d) = %+v, want an error", paging.offset, paging.limit, commits)
		}
	}
}

func TestHistoryReportsUnknownCommit(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "one\n", "first")
	repo := mustDiscover(t, root)

	// A complete ID that names no object is Git's failure, not a history
	// rewrite, so the exit status has to survive for the caller.
	_, err := repo.History(context.Background(), strings.Repeat("0", 40), 0, 10)
	var cmdErr *CommandError
	if !errors.As(err, &cmdErr) {
		t.Fatalf("History(unknown commit) error = %v, want *CommandError", err)
	}
}

func TestRevisionJSONNames(t *testing.T) {
	commit := Commit{OID: "abc", Subject: "subject", Author: "author", Date: "2024-01-02T03:04:05+09:00"}
	encoded, err := json.Marshal(commit)
	if err != nil {
		t.Fatalf("marshal commit: %v", err)
	}
	want := `{"oid":"abc","subject":"subject","author":"author","date":"2024-01-02T03:04:05+09:00"}`
	if string(encoded) != want {
		t.Fatalf("commit JSON = %s, want %s", encoded, want)
	}

	ref := Ref{Name: "topic", Kind: "tag"}
	if encoded, err = json.Marshal(ref); err != nil {
		t.Fatalf("marshal ref: %v", err)
	}
	if want := `{"name":"topic","kind":"tag"}`; string(encoded) != want {
		t.Fatalf("ref JSON = %s, want %s", encoded, want)
	}

	head := Head{OID: "abc", Branch: "main"}
	if encoded, err = json.Marshal(head); err != nil {
		t.Fatalf("marshal head: %v", err)
	}
	if want := `{"oid":"abc","branch":"main"}`; string(encoded) != want {
		t.Fatalf("head JSON = %s, want %s", encoded, want)
	}
}

// commitDated commits with a fixed author and committer date so that history
// fields are asserted against the commit data rather than against the clock.
func commitDated(t *testing.T, dir, name, content, message, date string) {
	t.Helper()
	t.Setenv("GIT_AUTHOR_DATE", date)
	t.Setenv("GIT_COMMITTER_DATE", date)
	commitFile(t, dir, name, content, message)
}

// revParseOID resolves rev to the full object ID of a commit.
func revParseOID(t *testing.T, dir, rev string) string {
	t.Helper()
	out := gitFixture(t, dir, "rev-parse", "--verify", rev+"^{commit}")
	return strings.TrimSpace(out)
}

func mustHead(t *testing.T, repo Repository) Head {
	t.Helper()
	head, err := repo.Head(context.Background())
	if err != nil {
		t.Fatalf("Head(): %v", err)
	}
	return head
}
