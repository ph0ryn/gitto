package gitread

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"
)

func TestParseStatus(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want []Change
	}{
		{
			name: "staged and unstaged modification stay separate",
			in:   "1 MM N... 100644 100644 100644 1111111 2222222 notes.txt\x00",
			want: []Change{
				{Path: "notes.txt", Kind: "modified", Comparison: "staged"},
				{Path: "notes.txt", Kind: "modified", Comparison: "unstaged"},
			},
		},
		{
			name: "staged addition",
			in:   "1 A. N... 000000 100644 100644 0000000 3333333 new.txt\x00",
			want: []Change{{Path: "new.txt", Kind: "added", Comparison: "staged"}},
		},
		{
			name: "unstaged deletion",
			in:   "1 .D N... 100644 100644 000000 4444444 0000000 gone.txt\x00",
			want: []Change{{Path: "gone.txt", Kind: "deleted", Comparison: "unstaged"}},
		},
		{
			name: "staged addition deleted from the worktree",
			in:   "1 AD N... 000000 100644 000000 0000000 5555555 dropped.txt\x00",
			want: []Change{
				{Path: "dropped.txt", Kind: "added", Comparison: "staged"},
				{Path: "dropped.txt", Kind: "deleted", Comparison: "unstaged"},
			},
		},
		{
			name: "type change counts as modification",
			in:   "1 .T N... 100644 120000 120000 6666666 7777777 link\x00",
			want: []Change{{Path: "link", Kind: "modified", Comparison: "unstaged"}},
		},
		{
			name: "rename keeps both paths, including spaces and newlines",
			in:   "2 R. N... 100644 100644 100644 aaaaaaa bbbbbbb R100 new\nname ü.txt\x00old name.txt\x00",
			want: []Change{{
				Path: "new\nname ü.txt", OldPath: "old name.txt", Kind: "renamed", Comparison: "staged",
			}},
		},
		{
			name: "rename with a later worktree edit",
			in:   "2 RM N... 100644 100644 100644 aaaaaaa bbbbbbb R087 renamed.txt\x00before.txt\x00",
			want: []Change{
				{Path: "renamed.txt", OldPath: "before.txt", Kind: "renamed", Comparison: "staged"},
				{Path: "renamed.txt", Kind: "modified", Comparison: "unstaged"},
			},
		},
		{
			name: "copy keeps both paths",
			in:   "2 C. N... 100644 100644 100644 aaaaaaa bbbbbbb C075 copy of.txt\x00source.txt\x00",
			want: []Change{{
				Path: "copy of.txt", OldPath: "source.txt", Kind: "copied", Comparison: "staged",
			}},
		},
		{
			name: "conflict is one change with an unusual path",
			in:   "u UU N... 100644 100644 100644 100644 aaaaaaa bbbbbbb ccccccc conflicted\nfile.txt\x00",
			want: []Change{{Path: "conflicted\nfile.txt", Kind: "conflicted", Comparison: "conflict"}},
		},
		{
			name: "untracked is listed and ignored is skipped",
			in:   "? a b.txt\x00! ignored.log\x00?  leading space.txt\x00",
			want: []Change{
				{Path: "a b.txt", Kind: "untracked", Comparison: "untracked"},
				{Path: " leading space.txt", Kind: "untracked", Comparison: "untracked"},
			},
		},
		{
			name: "branch headers are not changes",
			in:   "# branch.oid 1111111111111111111111111111111111111111\x00# branch.head main\x00? file.txt\x00",
			want: []Change{{Path: "file.txt", Kind: "untracked", Comparison: "untracked"}},
		},
		{
			name: "empty output",
			in:   "",
			want: nil,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := parseStatus([]byte(tt.in))
			if err != nil {
				t.Fatalf("parseStatus: %v", err)
			}
			assertChanges(t, got, tt.want)
		})
	}
}

func TestParseStatusErrors(t *testing.T) {
	tests := []struct {
		name string
		in   string
	}{
		{name: "ordinary record without a path", in: "1 MM N... 100644\x00"},
		{name: "unknown index status", in: "1 ZM N... 100644 100644 100644 a b p\x00"},
		{name: "unknown worktree status", in: "1 MZ N... 100644 100644 100644 a b p\x00"},
		{name: "rename without the original path", in: "2 R. N... 100644 100644 100644 a b R100 new.txt\x00"},
		{name: "unmerged record without a path", in: "u UU N... 100644\x00"},
		{name: "unknown record type", in: "x unexpected\x00"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if _, err := parseStatus([]byte(tt.in)); err == nil {
				t.Fatalf("parseStatus accepted %q, want error", tt.in)
			}
		})
	}
}

func TestStatusWorktree(t *testing.T) {
	repo, dir := initStatusRepo(t)

	// Staged only.
	writeFile(t, dir, "staged.txt", "base\nstaged\n")
	gitFixture(t, dir, "add", "staged.txt")

	// Staged and then edited again: one entry per comparison side.
	writeFile(t, dir, "both.txt", "base\nstaged\n")
	gitFixture(t, dir, "add", "both.txt")
	writeFile(t, dir, "both.txt", "base\nstaged\nunstaged\n")

	// Rename with spaces and non-ASCII characters in both names.
	renamed, untracked := "new\nname ü.txt", "new\nline ü.txt"
	if runtime.GOOS == "windows" {
		renamed, untracked = "new name ü.txt", "new line ü.txt"
	}
	gitFixture(t, dir, "mv", "old name.txt", renamed)

	// Deleted from the worktree only.
	removeFile(t, dir, "gone.txt")

	// Added to the index and then deleted from the worktree.
	writeFile(t, dir, "dropped.txt", "temporary\n")
	gitFixture(t, dir, "add", "dropped.txt")
	removeFile(t, dir, "dropped.txt")

	// Untracked files are listed individually, including below directories,
	// and paths are never quoted. ignored.log must not appear.
	writeFile(t, dir, untracked, "untracked\n")
	writeFile(t, dir, "dir/nested file.txt", "untracked\n")
	writeFile(t, dir, "ignored.log", "ignored\n")

	want := []Change{
		{Path: "staged.txt", Kind: "modified", Comparison: "staged"},
		{Path: "both.txt", Kind: "modified", Comparison: "staged"},
		{Path: "both.txt", Kind: "modified", Comparison: "unstaged"},
		{Path: renamed, OldPath: "old name.txt", Kind: "renamed", Comparison: "staged"},
		{Path: "gone.txt", Kind: "deleted", Comparison: "unstaged"},
		{Path: "dropped.txt", Kind: "added", Comparison: "staged"},
		{Path: "dropped.txt", Kind: "deleted", Comparison: "unstaged"},
		{Path: untracked, Kind: "untracked", Comparison: "untracked"},
		{Path: "dir/nested file.txt", Kind: "untracked", Comparison: "untracked"},
	}

	assertStatus(t, repo, want)
}

func TestStatusClean(t *testing.T) {
	repo, _ := initStatusRepo(t)

	changes, err := repo.Status(context.Background())
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if len(changes) != 0 {
		t.Errorf("Status on a clean worktree = %+v, want no changes", changes)
	}
}

func TestStatusUnmerged(t *testing.T) {
	repo, dir := initStatusRepo(t)

	gitFixture(t, dir, "checkout", "-q", "-b", "side", "HEAD")
	writeFile(t, dir, "unchanged.txt", "side\n")
	gitFixture(t, dir, "commit", "-q", "-am", "side")
	gitFixture(t, dir, "checkout", "-q", "main")
	writeFile(t, dir, "unchanged.txt", "main\n")
	gitFixture(t, dir, "commit", "-q", "-am", "main")

	// The merge conflict is expected; a failed merge is the fixture.
	merge := exec.Command("git", "merge", "-q", "side")
	merge.Dir = dir
	merge.Env = os.Environ()
	if err := merge.Run(); err == nil {
		t.Fatalf("git merge side succeeded, want a conflict")
	}

	assertStatus(t, repo, []Change{
		{Path: "unchanged.txt", Kind: "conflicted", Comparison: "conflict"},
	})
}

func TestStatusUnbornHead(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("system git is not available")
	}
	isolateGitEnv(t)
	dir := t.TempDir()
	initRepository(t, dir)

	writeFile(t, dir, "staged.txt", "staged\n")
	gitFixture(t, dir, "add", "staged.txt")
	writeFile(t, dir, "untracked.txt", "untracked\n")

	repo, err := Discover(context.Background(), dir)
	if err != nil {
		t.Fatalf("Discover: %v", err)
	}
	assertStatus(t, repo, []Change{
		{Path: "staged.txt", Kind: "added", Comparison: "staged"},
		{Path: "untracked.txt", Kind: "untracked", Comparison: "untracked"},
	})
}

// initStatusRepo creates a committed worktree used by the status fixtures.
func initStatusRepo(t *testing.T) (Repository, string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("system git is not available")
	}
	isolateGitEnv(t)
	dir := t.TempDir()
	initRepository(t, dir)
	writeFile(t, dir, ".gitignore", "ignored.log\n")
	writeFile(t, dir, "staged.txt", "base\n")
	writeFile(t, dir, "both.txt", "base\n")
	writeFile(t, dir, "old name.txt", "base\n")
	writeFile(t, dir, "gone.txt", "base\n")
	writeFile(t, dir, "unchanged.txt", "base\n")
	gitFixture(t, dir, "add", "-A")
	gitFixture(t, dir, "commit", "-q", "-m", "base")

	repo, err := Discover(context.Background(), dir)
	if err != nil {
		t.Fatalf("Discover: %v", err)
	}
	return repo, dir
}

func assertStatus(t *testing.T, repo Repository, want []Change) {
	t.Helper()
	got, err := repo.Status(context.Background())
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	assertChanges(t, got, want)
}

func assertChanges(t *testing.T, got, want []Change) {
	t.Helper()
	if len(got) == 0 && len(want) == 0 {
		return
	}
	if !reflect.DeepEqual(sortedChanges(got), sortedChanges(want)) {
		t.Errorf("changes = %+v, want %+v", sortedChanges(got), sortedChanges(want))
	}
}

// sortedChanges makes comparisons independent of Git's output order.
func sortedChanges(changes []Change) []Change {
	out := append([]Change(nil), changes...)
	for i := range out {
		for j := i + 1; j < len(out); j++ {
			if lessChange(out[j], out[i]) {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out
}

func lessChange(a, b Change) bool {
	if a.Path != b.Path {
		return a.Path < b.Path
	}
	if a.Comparison != b.Comparison {
		return a.Comparison < b.Comparison
	}
	return a.Kind < b.Kind
}

func writeFile(t *testing.T, dir, name, content string) {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("create %s directory: %v", name, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", name, err)
	}
}

func removeFile(t *testing.T, dir, name string) {
	t.Helper()
	if err := os.Remove(filepath.Join(dir, name)); err != nil {
		t.Fatalf("remove %s: %v", name, err)
	}
}
