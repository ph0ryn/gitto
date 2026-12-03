package gitread

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// These tests read real repositories because the changed paths and their kinds
// are defined by the system Git. A shallow clone is built with clone --depth 1
// so that the boundary commit keeps its parent header while the parent object
// is absent from the local object store.

func TestFirstParent(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "root.txt", "root\n", "root")
	rootOID := revParseOID(t, root, "HEAD")
	commitFile(t, root, "later.txt", "later\n", "later")
	laterOID := revParseOID(t, root, "HEAD")
	repo := mustDiscover(t, root)
	ctx := context.Background()

	parent, err := repo.FirstParent(ctx, laterOID)
	if err != nil {
		t.Fatalf("FirstParent(normal commit): %v", err)
	}
	if parent != rootOID {
		t.Fatalf("FirstParent(normal commit) = %q, want %q", parent, rootOID)
	}

	parent, err = repo.FirstParent(ctx, rootOID)
	if err != nil {
		t.Fatalf("FirstParent(root commit): %v", err)
	}
	if parent != "" {
		t.Fatalf("FirstParent(root commit) = %q, want the empty parent of a root commit", parent)
	}
}

func TestFirstParentRejectsUnsupportedInput(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "a\n", "base")
	oid := revParseOID(t, root, "HEAD")
	repo := mustDiscover(t, root)
	ctx := context.Background()

	t.Run("not a full object ID", func(t *testing.T) {
		for _, bad := range []string{"", "HEAD", "abc1234", strings.Repeat("g", 40)} {
			if parent, err := repo.FirstParent(ctx, bad); err == nil {
				t.Fatalf("FirstParent(%q) = %q, want an error", bad, parent)
			}
		}
	})

	t.Run("unknown commit keeps the Git exit status", func(t *testing.T) {
		_, err := repo.FirstParent(ctx, strings.Repeat("0", 40))
		var cmdErr *CommandError
		if !errors.As(err, &cmdErr) {
			t.Fatalf("FirstParent(unknown commit) error = %v, want *CommandError", err)
		}
	})

	t.Run("tree object is not a commit", func(t *testing.T) {
		tree := strings.TrimSpace(gitFixture(t, root, "rev-parse", oid+"^{tree}"))
		if parent, err := repo.FirstParent(ctx, tree); err == nil {
			t.Fatalf("FirstParent(tree) = %q, want an error", parent)
		}
	})
}

func TestShallowBoundaryHasNoReadableParent(t *testing.T) {
	isolateGitEnv(t)
	base := t.TempDir()
	source := filepath.Join(base, "source")
	initRepository(t, source)
	commitFile(t, source, "first.txt", "first\n", "first")
	commitFile(t, source, "second.txt", "second\n", "second")
	head := revParseOID(t, source, "HEAD")
	hiddenParent := revParseOID(t, source, "HEAD^")

	clone := filepath.Join(base, "clone")
	gitFixture(t, base, "clone", "-q", "--depth", "1", "--no-local", source, clone)

	// Premises: the boundary commit records a parent that the clone does not
	// have, so rev-list hides it while cat-file still prints the header.
	if _, err := os.Stat(filepath.Join(clone, ".git", "shallow")); err != nil {
		t.Fatalf("clone is not shallow: %v", err)
	}
	if got := strings.TrimSpace(gitFixture(t, clone, "rev-list", "--parents", "-n", "1", "HEAD")); got != head {
		t.Fatalf("rev-list --parents of the boundary commit = %q, want no visible parent", got)
	}
	if header := gitFixture(t, clone, "cat-file", "-p", head); !strings.Contains(header, "\nparent "+hiddenParent+"\n") {
		t.Fatalf("boundary commit header does not record parent %s:\n%s", hiddenParent, header)
	}
	gitFixtureFails(t, clone, "cat-file", "-e", hiddenParent+"^{commit}")
	// Premise: a root diff of the boundary commit would report every file in
	// the repository as added, which is what the bug did.
	if rootDiff := gitFixture(t, clone, "diff-tree", "-r", "--root", "--no-commit-id", "--name-status", head); !strings.Contains(rootDiff, "first.txt") {
		t.Fatalf("plain diff-tree --root does not list the whole tree, so the fixture proves nothing:\n%s", rootDiff)
	}

	repo := mustDiscover(t, clone)
	ctx := context.Background()

	parent, err := repo.FirstParent(ctx, head)
	if !errors.Is(err, ErrParentUnavailable) {
		t.Fatalf("FirstParent(shallow boundary) error = %v, want ErrParentUnavailable", err)
	}
	if parent != "" {
		t.Fatalf("FirstParent(shallow boundary) = %q with the error, want no parent", parent)
	}

	patch, err := repo.Patch(ctx, Committed, head)
	if err != nil {
		t.Fatalf("Patch(committed, shallow boundary): %v", err)
	}
	if len(patch) != 0 {
		t.Fatalf("Patch(committed, shallow boundary) = %q, want no patch", patch)
	}

	changes, err := repo.CommitChanges(ctx, head)
	if err != nil {
		t.Fatalf("CommitChanges(shallow boundary): %v", err)
	}
	if len(changes) != 0 {
		t.Fatalf("CommitChanges(shallow boundary) = %v, want no changes", changes)
	}
}

func TestCommitChangesRootCommit(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	writeFile(t, root, "root.txt", "root\n")
	writeFile(t, root, "dir/nested ü.txt", "nested\n")
	gitFixture(t, root, "add", "-A")
	gitFixture(t, root, "commit", "-q", "-m", "root")
	rootOID := revParseOID(t, root, "HEAD")
	commitFile(t, root, "later.txt", "later\n", "later")
	repo := mustDiscover(t, root)

	changes, err := repo.CommitChanges(context.Background(), rootOID)
	if err != nil {
		t.Fatalf("CommitChanges(root commit): %v", err)
	}
	want := []Change{
		{Path: "dir/nested ü.txt", Kind: "added", Comparison: string(Committed)},
		{Path: "root.txt", Kind: "added", Comparison: string(Committed)},
	}
	assertChanges(t, changes, want)
}

func TestCommitChangesKinds(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	// The rename source and the copy source get different bodies so that Git
	// pairs the rename with the path it was moved from.
	renamed := strings.Repeat("renamed\n", 20)
	copied := strings.Repeat("copied\n", 20)
	writeFile(t, root, "keep.txt", "keep\n")
	writeFile(t, root, "modified.txt", "one\n")
	writeFile(t, root, "deleted.txt", "gone\n")
	writeFile(t, root, "old name.txt", renamed)
	writeFile(t, root, "copy source.txt", copied)
	writeFile(t, root, "type.txt", "type\n")
	gitFixture(t, root, "add", "-A")
	gitFixture(t, root, "commit", "-q", "-m", "base")
	baseOID := revParseOID(t, root, "HEAD")

	writeFile(t, root, "modified.txt", "two\n")
	if err := os.Remove(filepath.Join(root, "deleted.txt")); err != nil {
		t.Fatalf("remove deleted.txt: %v", err)
	}
	gitFixture(t, root, "mv", "old name.txt", "new name ü.txt")
	writeFile(t, root, "copy dest.txt", copied)
	writeFile(t, root, "added ü file.txt", "added\n")
	gitFixture(t, root, "add", "-A")
	// A file that becomes a symlink is a type change, which diff-tree reports
	// as T. The index is given the symlink mode directly so the fixture works
	// without symlink privileges.
	blob := strings.TrimSpace(gitFixture(t, root, "rev-parse", baseOID+":type.txt"))
	gitFixture(t, root, "update-index", "--cacheinfo", "120000,"+blob+",type.txt")
	gitFixture(t, root, "commit", "-q", "-m", "change")
	headOID := revParseOID(t, root, "HEAD")

	// Premise: the system Git reports the rename and the type change as such.
	premise := gitFixture(t, root, "diff-tree", "-r", "--no-commit-id", "--name-status", "--find-renames", baseOID, headOID)
	for _, want := range []string{"R100\told name.txt\t", "T\ttype.txt"} {
		if !strings.Contains(premise, want) {
			t.Fatalf("plain diff-tree does not report %q, so the fixture proves nothing:\n%s", want, premise)
		}
	}

	repo := mustDiscover(t, root)
	changes, err := repo.CommitChanges(context.Background(), headOID)
	if err != nil {
		t.Fatalf("CommitChanges(normal commit): %v", err)
	}
	want := []Change{
		{Path: "added ü file.txt", Kind: "added", Comparison: string(Committed)},
		{Path: "copy dest.txt", Kind: "added", Comparison: string(Committed)},
		{Path: "deleted.txt", Kind: "deleted", Comparison: string(Committed)},
		{Path: "modified.txt", Kind: "modified", Comparison: string(Committed)},
		{Path: "new name ü.txt", OldPath: "old name.txt", Kind: "renamed", Comparison: string(Committed)},
		{Path: "type.txt", Kind: "modified", Comparison: string(Committed)},
	}
	assertChanges(t, changes, want)
}

func TestCommitChangesMergeCommitUsesFirstParent(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "base.txt", "base\n", "base")

	gitFixture(t, root, "checkout", "-q", "-b", "side")
	commitFile(t, root, "side.txt", "side\n", "side")
	gitFixture(t, root, "checkout", "-q", "main")
	commitFile(t, root, "main.txt", "main\n", "main")
	gitFixture(t, root, "merge", "--no-ff", "-q", "-m", "merge", "side")
	mergeOID := revParseOID(t, root, "HEAD")

	repo := mustDiscover(t, root)
	changes, err := repo.CommitChanges(context.Background(), mergeOID)
	if err != nil {
		t.Fatalf("CommitChanges(merge commit): %v", err)
	}
	want := []Change{{Path: "side.txt", Kind: "added", Comparison: string(Committed)}}
	assertChanges(t, changes, want)
}

func TestCommitChangesRejectsUnsupportedInput(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "a\n", "base")
	repo := mustDiscover(t, root)
	ctx := context.Background()

	for _, bad := range []string{"", "HEAD", "abc1234", strings.Repeat("g", 40)} {
		if changes, err := repo.CommitChanges(ctx, bad); err == nil {
			t.Fatalf("CommitChanges(%q) = %v, want an error", bad, changes)
		}
	}

	_, err := repo.CommitChanges(ctx, strings.Repeat("0", 40))
	var cmdErr *CommandError
	if !errors.As(err, &cmdErr) {
		t.Fatalf("CommitChanges(unknown commit) error = %v, want *CommandError", err)
	}
}

func TestParseCommitParent(t *testing.T) {
	tree := "tree " + strings.Repeat("1", 40)
	first := strings.Repeat("2", 40)
	second := strings.Repeat("3", 40)
	tests := []struct {
		name    string
		out     string
		want    string
		wantErr bool
	}{
		{
			name: "root commit",
			out:  tree + "\nauthor a <a@b.c> 1 +0000\ncommitter a <a@b.c> 1 +0000\n\nmessage\n",
		},
		{
			name: "first of two parents",
			out:  tree + "\nparent " + first + "\nparent " + second + "\n\nmerge\n",
			want: first,
		},
		{
			name: "signed commit",
			out: tree + "\nparent " + first + "\ngpgsig -----BEGIN SIGNATURE-----\n parent " + second +
				"\n -----END SIGNATURE-----\n\nsigned\n",
			want: first,
		},
		{
			name: "parent in the message only",
			out:  tree + "\n\nparent " + first + "\n",
		},
		{name: "no header terminator", out: tree + "\nparent " + first, wantErr: true},
		{name: "not a commit", out: "100644 blob " + first + "\tfile\n\n", wantErr: true},
		{name: "malformed parent", out: tree + "\nparent abc\n\nmessage\n", wantErr: true},
		{name: "empty object", out: "", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			parent, err := parseCommitParent([]byte(tt.out))
			if tt.wantErr {
				if err == nil {
					t.Fatalf("parseCommitParent(%q) = %q, want an error", tt.out, parent)
				}
				return
			}
			if err != nil {
				t.Fatalf("parseCommitParent(%q): %v", tt.out, err)
			}
			if parent != tt.want {
				t.Fatalf("parseCommitParent(%q) = %q, want %q", tt.out, parent, tt.want)
			}
		})
	}
}

func TestParseCommitChanges(t *testing.T) {
	committed := string(Committed)
	tests := []struct {
		name    string
		out     string
		want    []Change
		wantErr bool
	}{
		{name: "empty output"},
		{
			name: "added path with spaces and non-ASCII",
			out:  "A\x00added ü file.txt\x00",
			want: []Change{{Path: "added ü file.txt", Kind: "added", Comparison: committed}},
		},
		{
			name: "modified and type change",
			out:  "M\x00a.txt\x00T\x00b.txt\x00",
			want: []Change{
				{Path: "a.txt", Kind: "modified", Comparison: committed},
				{Path: "b.txt", Kind: "modified", Comparison: committed},
			},
		},
		{
			name: "deleted",
			out:  "D\x00gone.txt\x00",
			want: []Change{{Path: "gone.txt", Kind: "deleted", Comparison: committed}},
		},
		{
			name: "renamed",
			out:  "R100\x00old name.txt\x00new name ü.txt\x00",
			want: []Change{{Path: "new name ü.txt", OldPath: "old name.txt", Kind: "renamed", Comparison: committed}},
		},
		{
			name: "copied",
			out:  "C075\x00source.txt\x00destination.txt\x00",
			want: []Change{{Path: "destination.txt", OldPath: "source.txt", Kind: "copied", Comparison: committed}},
		},
		{name: "unterminated output", out: "A\x00a.txt", wantErr: true},
		{name: "empty status", out: "\x00a.txt\x00", wantErr: true},
		{name: "unknown status", out: "X\x00a.txt\x00", wantErr: true},
		{name: "unmerged status", out: "U\x00a.txt\x00", wantErr: true},
		{name: "status with trailing text", out: "M2\x00a.txt\x00", wantErr: true},
		{name: "rename without score", out: "R\x00old.txt\x00new.txt\x00", wantErr: true},
		{name: "rename with non-numeric score", out: "Rhigh\x00old.txt\x00new.txt\x00", wantErr: true},
		{name: "rename without destination", out: "R100\x00only.txt\x00", wantErr: true},
		{name: "added without path", out: "A\x00", wantErr: true},
		{name: "empty path", out: "A\x00\x00", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			changes, err := parseCommitChanges([]byte(tt.out))
			if tt.wantErr {
				if err == nil {
					t.Fatalf("parseCommitChanges(%q) = %v, want an error", tt.out, changes)
				}
				return
			}
			if err != nil {
				t.Fatalf("parseCommitChanges(%q): %v", tt.out, err)
			}
			if !reflect.DeepEqual(changes, tt.want) {
				t.Fatalf("parseCommitChanges(%q) = %v, want %v", tt.out, changes, tt.want)
			}
		})
	}
}

// gitFixtureFails runs a fixture command that must exit unsuccessfully and
// returns its combined output.
func gitFixtureFails(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = os.Environ()
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("git %s in %s succeeded, want a failure\n%s", strings.Join(args, " "), dir, out)
	}
	return string(out)
}
