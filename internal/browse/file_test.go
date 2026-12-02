package browse

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/ph0ryn/gitto/internal/gitread"
)

func TestReadFileIgnoresSuppressBlankEmpty(t *testing.T) {
	isolateGitEnv(t)
	dir := filepath.Join(t.TempDir(), "repo")
	initRepository(t, dir)
	commitFile(t, dir, "blank.txt", "one\n\ntwo\nthree\n", "base")
	writeWorktreeFile(t, dir, "blank.txt", "one\n\ntwo changed\nthree\n")
	git(t, dir, "config", "diff.suppressBlankEmpty", "true")

	ctx := context.Background()
	repo := mustDiscover(t, dir)
	head, err := repo.Head(ctx)
	if err != nil {
		t.Fatal(err)
	}
	value, err := ReadFile(ctx, repo, Target{Working: true, OID: head.OID, Head: head},
		FileRequest{Path: "blank.txt", Compare: gitread.Unstaged})
	if err != nil {
		t.Fatalf("ReadFile(unstaged): %v", err)
	}
	if value.Text != "one\n\ntwo changed\nthree\n" {
		t.Fatalf("ReadFile(unstaged) text = %q", value.Text)
	}
	want := []FileMark{{Line: 3, Kind: "modified"}}
	if !reflect.DeepEqual(value.Marks, want) {
		t.Fatalf("ReadFile(unstaged) marks = %+v, want %+v", value.Marks, want)
	}
}

func TestReadFileComparisonVersions(t *testing.T) {
	ctx := context.Background()
	repo := newTreeFixture(t)
	head, err := repo.Head(ctx)
	if err != nil {
		t.Fatal(err)
	}
	live := Target{Working: true, OID: head.OID, Head: head}
	fixed := Target{OID: head.OID, Head: head}
	for _, test := range []struct {
		target  Target
		compare gitread.Comparison
		side    string
		path    string
		text    string
		deleted bool
	}{
		{live, gitread.Worktree, "", "src/partial.txt", "disk\n", false},
		{live, gitread.Staged, "", "src/partial.txt", "index\n", false},
		{live, gitread.Staged, "old", "src/partial.txt", "HEAD\n", false},
		{live, gitread.Unstaged, "old", "src/partial.txt", "index\n", false},
		{live, gitread.Unstaged, "", "deleted.txt", "deleted\n", true},
		{live, gitread.Untracked, "", "src/new.txt", "untracked\n", false},
		{fixed, gitread.Committed, "", "src/partial.txt", "HEAD\n", false},
	} {
		req := FileRequest{Path: test.path, Compare: test.compare, Side: test.side}
		value, err := ReadFile(ctx, repo, test.target, req)
		if err != nil || value.Text != test.text || value.Deleted != test.deleted {
			t.Errorf("ReadFile(%+v) = %+v, %v; want %q, deleted=%v", req, value, err, test.text, test.deleted)
		}
	}
	diff, err := ReadDiff(ctx, repo, live, FileRequest{Path: "src/new.txt", Compare: gitread.Untracked})
	if err != nil || len(diff.Files) != 1 || diff.Files[0].Hunks[0].Lines[0].Text != "untracked" {
		t.Fatalf("untracked patch = %+v, %v", diff, err)
	}
}

// A file that Git reports as added in the index and gone from the worktree has
// no worktree version, so the Files pane shows the content the deletion removed:
// the index while it still holds the file, HEAD once the deletion is staged.
func TestReadFileDeletedContent(t *testing.T) {
	ctx := context.Background()
	isolateGitEnv(t)
	dir := filepath.Join(t.TempDir(), "repo")
	initRepository(t, dir)
	commitFile(t, dir, "partial.txt", "HEAD 1\nHEAD 2\nHEAD 3\n", "first")
	commitFile(t, dir, "removed.txt", "removed 1\nremoved 2\n", "second")
	writeWorktreeFile(t, dir, "partial.txt", "index\n")
	git(t, dir, "add", "--", "partial.txt")
	writeWorktreeFile(t, dir, "added.txt", "staged 1\nstaged 2\n")
	git(t, dir, "add", "--", "added.txt")
	writeWorktreeFile(t, dir, "untracked.txt", "untracked\n")
	for _, name := range []string{"added.txt", "partial.txt", "removed.txt", "untracked.txt"} {
		if err := os.Remove(filepath.Join(dir, name)); err != nil {
			t.Fatalf("remove %s: %v", name, err)
		}
	}
	git(t, dir, "rm", "-q", "--", "removed.txt")
	repo := mustDiscover(t, dir)
	head, err := repo.Head(ctx)
	if err != nil {
		t.Fatal(err)
	}
	live := Target{Working: true, OID: head.OID, Head: head}

	for _, test := range []struct {
		path  string
		text  string
		lines int
	}{
		{"added.txt", "staged 1\nstaged 2\n", 2},
		{"partial.txt", "index\n", 1},
		{"removed.txt", "removed 1\nremoved 2\n", 2},
	} {
		value, err := ReadFile(ctx, repo, live, FileRequest{Path: test.path, Compare: gitread.Worktree})
		if err != nil {
			t.Errorf("ReadFile(%s) = %v", test.path, err)
			continue
		}
		want := make([]FileMark, 0, test.lines)
		for line := 1; line <= test.lines; line++ {
			want = append(want, FileMark{Line: line, Kind: "deleted"})
		}
		if value.Text != test.text || !value.Deleted || !reflect.DeepEqual(value.Marks, want) {
			t.Errorf("ReadFile(%s) = %+v, want %q, deleted with marks %+v", test.path, value, test.text, want)
		}
	}

	// The old side of the worktree comparison is HEAD even when the index holds
	// another version, because the diff line the viewer jumped from is HEAD's.
	oldValue, err := ReadFile(ctx, repo, live, FileRequest{Path: "partial.txt", Compare: gitread.Worktree, Side: "old"})
	oldMarks := []FileMark{{Line: 1, Kind: "deleted"}, {Line: 2, Kind: "deleted"}, {Line: 3, Kind: "deleted"}}
	if err != nil || oldValue.Text != "HEAD 1\nHEAD 2\nHEAD 3\n" || oldValue.Deleted || !reflect.DeepEqual(oldValue.Marks, oldMarks) {
		t.Fatalf("ReadFile(partial.txt old side) = %+v, %v; want HEAD with marks %+v", oldValue, err, oldMarks)
	}

	if _, err := ReadFile(ctx, repo, live, FileRequest{Path: "untracked.txt", Compare: gitread.Worktree}); !errors.Is(err, ErrFileNotFound) {
		t.Errorf("ReadFile(untracked.txt) = %v, want %v", err, ErrFileNotFound)
	}
}

func TestReadFileStagedNewFileDeletedBeforeFirstCommit(t *testing.T) {
	ctx := context.Background()
	isolateGitEnv(t)
	dir := filepath.Join(t.TempDir(), "repo")
	initRepository(t, dir)
	writeWorktreeFile(t, dir, "new.txt", "staged\n")
	git(t, dir, "add", "--", "new.txt")
	if err := os.Remove(filepath.Join(dir, "new.txt")); err != nil {
		t.Fatalf("remove new.txt: %v", err)
	}
	repo := mustDiscover(t, dir)
	head, err := repo.Head(ctx)
	if err != nil {
		t.Fatal(err)
	}
	live := Target{Working: true, Head: head}
	value, err := ReadFile(ctx, repo, live, FileRequest{Path: "new.txt", Compare: gitread.Worktree})
	if want := []FileMark{{Line: 1, Kind: "deleted"}}; err != nil || value.Text != "staged\n" || !value.Deleted || !reflect.DeepEqual(value.Marks, want) {
		t.Fatalf("ReadFile(new.txt) = %+v, %v; want %q, deleted with marks %+v", value, err, "staged\n", want)
	}
}
