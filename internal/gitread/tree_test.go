package gitread

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// These tests build real repositories with the system Git CLI, because tree and
// index record formats are defined by Git rather than by this package.

const (
	oidA = "1111111111111111111111111111111111111111"
	oidB = "2222222222222222222222222222222222222222"
	oidC = "3333333333333333333333333333333333333333"
	oidD = "4444444444444444444444444444444444444444"
)

func TestParseCommitTree(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want []TreeEntry
	}{
		{
			name: "regular, executable, symlink and gitlink modes",
			in: "100644 blob " + oidA + "\ta.txt\x00" +
				"100755 blob " + oidB + "\trun.sh\x00" +
				"120000 blob " + oidC + "\tlink\x00" +
				"160000 commit " + oidD + "\tsub\x00",
			want: []TreeEntry{
				{Path: "a.txt", Mode: "100644", OID: oidA},
				{Path: "run.sh", Mode: "100755", OID: oidB},
				{Path: "link", Mode: "120000", OID: oidC},
				{Path: "sub", Mode: "160000", OID: oidD},
			},
		},
		{
			name: "path may contain a tab",
			in:   "100644 blob " + oidA + "\tname\twith\ttabs.txt\x00",
			want: []TreeEntry{{Path: "name\twith\ttabs.txt", Mode: "100644", OID: oidA}},
		},
		{
			name: "path may contain a newline",
			in:   "100644 blob " + oidA + "\tline\nbreak.txt\x00",
			want: []TreeEntry{{Path: "line\nbreak.txt", Mode: "100644", OID: oidA}},
		},
		{
			name: "empty output",
			in:   "",
			want: nil,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := parseCommitTree([]byte(tt.in))
			if err != nil {
				t.Fatalf("parseCommitTree: %v", err)
			}
			assertTreeEntries(t, got, tt.want)
		})
	}
}

func TestParseCommitTreeErrors(t *testing.T) {
	tests := []struct {
		name string
		in   string
	}{
		{name: "missing final NUL", in: "100644 blob " + oidA + "\ta.txt"},
		{name: "empty record", in: "100644 blob " + oidA + "\ta.txt\x00\x00"},
		{name: "missing path delimiter", in: "100644 blob " + oidA + " a.txt\x00"},
		{name: "too few metadata fields", in: "100644 blob\x00"},
		{name: "too many metadata fields", in: "100644 blob " + oidA + " extra\ta.txt\x00"},
		{name: "malformed mode", in: "10064 blob " + oidA + "\ta.txt\x00"},
		{name: "unexpected object type", in: "100644 tree " + oidA + "\ta.txt\x00"},
		{name: "abbreviated object name", in: "100644 blob 1111111\ta.txt\x00"},
		{name: "empty path", in: "100644 blob " + oidA + "\t\x00"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if _, err := parseCommitTree([]byte(tt.in)); err == nil {
				t.Fatalf("parseCommitTree accepted %q, want error", tt.in)
			}
		})
	}
}

func TestParseIndexTree(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want []TreeEntry
	}{
		{
			name: "merged entries keep stage zero",
			in:   indexRecord("100644", oidA, 0, "a.txt") + indexRecord("100755", oidB, 0, "run.sh"),
			want: []TreeEntry{
				{Path: "a.txt", Mode: "100644", OID: oidA},
				{Path: "run.sh", Mode: "100755", OID: oidB},
			},
		},
		{
			name: "conflict prefers ours whatever the record order",
			in:   indexRecord("100644", oidC, 3, "f.txt") + indexRecord("100644", oidB, 1, "f.txt") + indexRecord("100644", oidA, 2, "f.txt"),
			want: []TreeEntry{{Path: "f.txt", Mode: "100644", OID: oidA}},
		},
		{
			name: "conflict without ours prefers theirs over base",
			in:   indexRecord("100644", oidB, 1, "f.txt") + indexRecord("100644", oidC, 3, "f.txt"),
			want: []TreeEntry{{Path: "f.txt", Mode: "100644", OID: oidC}},
		},
		{
			name: "add/add conflict prefers ours over theirs",
			in:   indexRecord("100644", oidC, 3, "f.txt") + indexRecord("100644", oidA, 2, "f.txt"),
			want: []TreeEntry{{Path: "f.txt", Mode: "100644", OID: oidA}},
		},
		{
			name: "conflict with only a base entry keeps base",
			in:   indexRecord("100644", oidB, 1, "f.txt"),
			want: []TreeEntry{{Path: "f.txt", Mode: "100644", OID: oidB}},
		},
		{
			name: "paths with several stages stay unique in first path order",
			in:   indexRecord("100644", oidB, 1, "b.txt") + indexRecord("100644", oidC, 2, "b.txt") + indexRecord("100644", oidA, 0, "a.txt"),
			want: []TreeEntry{
				{Path: "b.txt", Mode: "100644", OID: oidC},
				{Path: "a.txt", Mode: "100644", OID: oidA},
			},
		},
		{
			name: "path may contain a tab",
			in:   indexRecord("100644", oidA, 0, "tab\tname.txt"),
			want: []TreeEntry{{Path: "tab\tname.txt", Mode: "100644", OID: oidA}},
		},
		{
			name: "path may contain a newline",
			in:   indexRecord("100644", oidA, 0, "line\nbreak.txt"),
			want: []TreeEntry{{Path: "line\nbreak.txt", Mode: "100644", OID: oidA}},
		},
		{
			name: "empty output",
			in:   "",
			want: nil,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := parseIndexTree([]byte(tt.in))
			if err != nil {
				t.Fatalf("parseIndexTree: %v", err)
			}
			assertTreeEntries(t, got, tt.want)
		})
	}
}

func TestParseIndexTreeErrors(t *testing.T) {
	tests := []struct {
		name string
		in   string
	}{
		{name: "missing final NUL", in: "100644 " + oidA + " 0\ta.txt"},
		{name: "empty record", in: indexRecord("100644", oidA, 0, "a.txt") + "\x00"},
		{name: "missing path delimiter", in: "100644 " + oidA + " 0 a.txt\x00"},
		{name: "too few metadata fields", in: "100644 " + oidA + "\ta.txt\x00"},
		{name: "too many metadata fields", in: "100644 " + oidA + " 0 extra\ta.txt\x00"},
		{name: "malformed mode", in: "10064 " + oidA + " 0\ta.txt\x00"},
		{name: "abbreviated object name", in: "100644 1111111 0\ta.txt\x00"},
		{name: "stage out of range", in: indexRecord("100644", oidA, 4, "a.txt")},
		{name: "stage not one digit", in: "100644 " + oidA + " 00\ta.txt\x00"},
		{name: "empty path", in: "100644 " + oidA + " 0\t\x00"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if _, err := parseIndexTree([]byte(tt.in)); err == nil {
				t.Fatalf("parseIndexTree accepted %q, want error", tt.in)
			}
		})
	}
}

func TestCommitTreeListsRepoFiles(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	dir := t.TempDir()
	initRepository(t, dir)

	writeFile(t, dir, "plain.txt", "plain\n")
	writeFile(t, dir, "dir/nested file.txt", "nested\n")
	writeFile(t, dir, "-leading.txt", "dash\n")
	writeFile(t, dir, "ünïcode/naïve.txt", "unicode\n")
	if runtime.GOOS != "windows" {
		writeFile(t, dir, "tab\tname.txt", "tab\n")
		writeFile(t, dir, "new\nline.txt", "newline\n")
	}
	writeFile(t, dir, "run.sh", "#!/bin/sh\n")
	if err := os.Chmod(filepath.Join(dir, "run.sh"), 0o755); err != nil {
		t.Fatalf("make run.sh executable: %v", err)
	}

	gitFixture(t, dir, "add", "-A")
	gitFixture(t, dir, "commit", "-q", "-m", "files")

	runMode := "100644"
	if runtime.GOOS != "windows" {
		runMode = "100755"
	}
	want := []TreeEntry{
		{Path: "-leading.txt", Mode: "100644", OID: revParse(t, dir, "HEAD:-leading.txt")},
		{Path: "dir/nested file.txt", Mode: "100644", OID: revParse(t, dir, "HEAD:dir/nested file.txt")},
		{Path: "plain.txt", Mode: "100644", OID: revParse(t, dir, "HEAD:plain.txt")},
		{Path: "run.sh", Mode: runMode, OID: revParse(t, dir, "HEAD:run.sh")},
		{Path: "ünïcode/naïve.txt", Mode: "100644", OID: revParse(t, dir, "HEAD:ünïcode/naïve.txt")},
	}
	if runtime.GOOS != "windows" {
		want = append(want,
			TreeEntry{Path: "new\nline.txt", Mode: "100644", OID: revParse(t, dir, "HEAD:new\nline.txt")},
			TreeEntry{Path: "tab\tname.txt", Mode: "100644", OID: revParse(t, dir, "HEAD:tab\tname.txt")},
		)
	}

	repo := mustDiscover(t, dir)
	assertTreeEntries(t, mustCommitTree(t, repo, revParse(t, dir, "HEAD")), want)
}

func TestCommitTreeSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not record worktree symlinks as mode 120000 by default")
	}
	requireGit(t)
	isolateGitEnv(t)
	dir := t.TempDir()
	initRepository(t, dir)

	writeFile(t, dir, "target.txt", "target\n")
	if err := os.Symlink("target.txt", filepath.Join(dir, "link")); err != nil {
		t.Skipf("cannot create symlink: %v", err)
	}
	gitFixture(t, dir, "add", "-A")
	gitFixture(t, dir, "commit", "-q", "-m", "symlink")

	repo := mustDiscover(t, dir)
	assertTreeEntries(t, mustCommitTree(t, repo, revParse(t, dir, "HEAD")), []TreeEntry{
		{Path: "link", Mode: "120000", OID: revParse(t, dir, "HEAD:link")},
		{Path: "target.txt", Mode: "100644", OID: revParse(t, dir, "HEAD:target.txt")},
	})
}

func TestCommitTreeGitlink(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	dir := t.TempDir()
	initRepository(t, dir)

	writeFile(t, dir, "file.txt", "file\n")
	gitFixture(t, dir, "add", "-A")
	gitFixture(t, dir, "commit", "-q", "-m", "first")
	first := revParse(t, dir, "HEAD")

	gitFixture(t, dir, "update-index", "--add", "--cacheinfo", "160000,"+first+",submodule")
	gitFixture(t, dir, "commit", "-q", "-m", "gitlink")

	repo := mustDiscover(t, dir)
	assertTreeEntries(t, mustCommitTree(t, repo, revParse(t, dir, "HEAD")), []TreeEntry{
		{Path: "file.txt", Mode: "100644", OID: revParse(t, dir, "HEAD:file.txt")},
		{Path: "submodule", Mode: "160000", OID: first},
	})
	assertTreeEntries(t, mustCommitTree(t, repo, first), []TreeEntry{
		{Path: "file.txt", Mode: "100644", OID: revParse(t, dir, "HEAD:file.txt")},
	})
}

func TestCommitTreeReadsSelectedCommit(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	dir := t.TempDir()
	initRepository(t, dir)

	commitFile(t, dir, "one.txt", "one\n", "one")
	first := revParse(t, dir, "HEAD")
	commitFile(t, dir, "two.txt", "two\n", "two")
	second := revParse(t, dir, "HEAD")
	if first == second {
		t.Fatal("the two commits share an object name")
	}

	repo := mustDiscover(t, dir)
	assertTreeEntries(t, mustCommitTree(t, repo, first), []TreeEntry{
		{Path: "one.txt", Mode: "100644", OID: revParse(t, dir, "HEAD~1:one.txt")},
	})
	assertTreeEntries(t, mustCommitTree(t, repo, second), []TreeEntry{
		{Path: "one.txt", Mode: "100644", OID: revParse(t, dir, "HEAD:one.txt")},
		{Path: "two.txt", Mode: "100644", OID: revParse(t, dir, "HEAD:two.txt")},
	})
}

func TestCommitTreeEmptyCommit(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	dir := t.TempDir()
	initRepository(t, dir)
	gitFixture(t, dir, "commit", "-q", "--allow-empty", "-m", "empty")

	repo := mustDiscover(t, dir)
	entries := mustCommitTree(t, repo, revParse(t, dir, "HEAD"))
	if len(entries) != 0 {
		t.Fatalf("CommitTree of an empty commit = %+v, want no entries", entries)
	}
}

func TestCommitTreeBare(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	base := t.TempDir()
	source := filepath.Join(base, "source")
	initRepository(t, source)
	commitFile(t, source, "dir/a.txt", "a\n", "first")

	bare := filepath.Join(base, "bare.git")
	gitFixture(t, base, "clone", "-q", "--bare", source, bare)

	repo := mustDiscover(t, bare)
	assertTreeEntries(t, mustCommitTree(t, repo, revParse(t, bare, "HEAD")), []TreeEntry{
		{Path: "dir/a.txt", Mode: "100644", OID: revParse(t, bare, "HEAD:dir/a.txt")},
	})
}

func TestCommitTreeRejectsRevisionExpressions(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	dir := t.TempDir()
	initRepository(t, dir)
	commitFile(t, dir, "a.txt", "a\n", "first")
	repo := mustDiscover(t, dir)

	tests := []struct{ name, oid string }{
		{name: "empty", oid: ""},
		{name: "HEAD", oid: "HEAD"},
		{name: "branch", oid: "main"},
		{name: "path expression", oid: "HEAD:a.txt"},
		{name: "abbreviated", oid: "e69de29"},
		{name: "39 characters", oid: strings.Repeat("a", 39)},
		{name: "41 characters", oid: strings.Repeat("a", 41)},
		{name: "not hexadecimal", oid: strings.Repeat("g", 40)},
		{name: "option", oid: "--help"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			entries, err := repo.CommitTree(context.Background(), tt.oid)
			if err == nil {
				t.Fatalf("CommitTree(%q) = %+v, want an error", tt.oid, entries)
			}
			var cmdErr *CommandError
			if errors.As(err, &cmdErr) {
				t.Fatalf("CommitTree(%q) ran Git, want a usage error: %v", tt.oid, err)
			}
		})
	}
}

func TestCommitTreeUnknownObject(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	dir := t.TempDir()
	initRepository(t, dir)
	repo := mustDiscover(t, dir)

	_, err := repo.CommitTree(context.Background(), strings.Repeat("0", 40))
	var cmdErr *CommandError
	if !errors.As(err, &cmdErr) {
		t.Fatalf("CommitTree of a missing object error = %v, want *CommandError", err)
	}
}

func TestIndexTreeUnbornHead(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	dir := t.TempDir()
	initRepository(t, dir)
	repo := mustDiscover(t, dir)

	entries, err := repo.IndexTree(context.Background())
	if err != nil {
		t.Fatalf("IndexTree of an empty index: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("IndexTree of an empty index = %+v, want no entries", entries)
	}

	writeFile(t, dir, "staged.txt", "staged\n")
	writeFile(t, dir, "dir/nested file.txt", "nested\n")
	if runtime.GOOS != "windows" {
		writeFile(t, dir, "tab\tname.txt", "tab\n")
		writeFile(t, dir, "new\nline.txt", "newline\n")
	}
	writeFile(t, dir, "untracked.txt", "untracked\n")
	gitFixture(t, dir, "add", "staged.txt", "dir")
	if runtime.GOOS != "windows" {
		gitFixture(t, dir, "add", "new\nline.txt", "tab\tname.txt")
	}

	want := []TreeEntry{
		{Path: "dir/nested file.txt", Mode: "100644", OID: revParse(t, dir, ":dir/nested file.txt")},
		{Path: "staged.txt", Mode: "100644", OID: revParse(t, dir, ":staged.txt")},
	}
	if runtime.GOOS != "windows" {
		want = append(want,
			TreeEntry{Path: "new\nline.txt", Mode: "100644", OID: revParse(t, dir, ":new\nline.txt")},
			TreeEntry{Path: "tab\tname.txt", Mode: "100644", OID: revParse(t, dir, ":tab\tname.txt")},
		)
	}
	assertTreeEntries(t, mustIndexTree(t, repo), want)
}

func TestIndexTreeReflectsIndex(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	dir := t.TempDir()
	initRepository(t, dir)

	writeFile(t, dir, "keep.txt", "keep\n")
	writeFile(t, dir, "modified.txt", "before\n")
	writeFile(t, dir, "gone.txt", "gone\n")
	gitFixture(t, dir, "add", "-A")
	gitFixture(t, dir, "commit", "-q", "-m", "base")

	writeFile(t, dir, "modified.txt", "after\n")
	gitFixture(t, dir, "add", "modified.txt")
	writeFile(t, dir, "run.sh", "#!/bin/sh\n")
	if err := os.Chmod(filepath.Join(dir, "run.sh"), 0o755); err != nil {
		t.Fatalf("make run.sh executable: %v", err)
	}
	gitFixture(t, dir, "add", "run.sh")
	gitFixture(t, dir, "rm", "-q", "gone.txt")
	writeFile(t, dir, "untracked.txt", "untracked\n")

	runMode := "100644"
	if runtime.GOOS != "windows" {
		runMode = "100755"
	}
	want := []TreeEntry{
		{Path: "keep.txt", Mode: "100644", OID: revParse(t, dir, ":keep.txt")},
		{Path: "modified.txt", Mode: "100644", OID: revParse(t, dir, ":modified.txt")},
		{Path: "run.sh", Mode: runMode, OID: revParse(t, dir, ":run.sh")},
	}
	assertTreeEntries(t, mustIndexTree(t, mustDiscover(t, dir)), want)
}

func TestIndexTreeConflictPrefersOurs(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	dir := t.TempDir()
	initRepository(t, dir)

	writeFile(t, dir, "f.txt", "base\n")
	gitFixture(t, dir, "add", "-A")
	gitFixture(t, dir, "commit", "-q", "-m", "base")

	gitFixture(t, dir, "checkout", "-q", "-b", "side")
	writeFile(t, dir, "f.txt", "side\n")
	gitFixture(t, dir, "commit", "-q", "-am", "side")

	gitFixture(t, dir, "checkout", "-q", "main")
	writeFile(t, dir, "f.txt", "main\n")
	gitFixture(t, dir, "commit", "-q", "-am", "main")

	merge := exec.Command("git", "merge", "-q", "side")
	merge.Dir = dir
	merge.Env = os.Environ()
	if err := merge.Run(); err == nil {
		t.Fatal("git merge side succeeded, want a conflict")
	}

	ours := revParse(t, dir, ":2:f.txt")
	base, theirs := revParse(t, dir, ":1:f.txt"), revParse(t, dir, ":3:f.txt")
	if ours == base || ours == theirs || base == theirs {
		t.Fatalf("conflict stages are not distinct: base %s, ours %s, theirs %s", base, ours, theirs)
	}

	assertTreeEntries(t, mustIndexTree(t, mustDiscover(t, dir)), []TreeEntry{
		{Path: "f.txt", Mode: "100644", OID: ours},
	})
}

func TestIndexTreeBare(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	base := t.TempDir()
	source := filepath.Join(base, "source")
	initRepository(t, source)
	commitFile(t, source, "a.txt", "a\n", "first")

	bare := filepath.Join(base, "bare.git")
	gitFixture(t, base, "clone", "-q", "--bare", source, bare)

	entries, err := mustDiscover(t, bare).IndexTree(context.Background())
	if err != nil {
		t.Fatalf("IndexTree in a bare repository: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("IndexTree in a bare repository = %+v, want no entries", entries)
	}
}

func requireGit(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("system git is not available")
	}
}

func indexRecord(mode, oid string, stage int, path string) string {
	return mode + " " + oid + " " + strconv.Itoa(stage) + "\t" + path + "\x00"
}

func revParse(t *testing.T, dir, expression string) string {
	t.Helper()
	return strings.TrimSpace(gitFixture(t, dir, "rev-parse", "--verify", expression))
}

func mustCommitTree(t *testing.T, repo Repository, oid string) []TreeEntry {
	t.Helper()
	entries, err := repo.CommitTree(context.Background(), oid)
	if err != nil {
		t.Fatalf("CommitTree(%s): %v", oid, err)
	}
	return entries
}

func mustIndexTree(t *testing.T, repo Repository) []TreeEntry {
	t.Helper()
	entries, err := repo.IndexTree(context.Background())
	if err != nil {
		t.Fatalf("IndexTree: %v", err)
	}
	return entries
}

func assertTreeEntries(t *testing.T, got, want []TreeEntry) {
	t.Helper()
	if len(got) == 0 && len(want) == 0 {
		return
	}
	got, want = sortedTreeEntries(got), sortedTreeEntries(want)
	if !reflect.DeepEqual(got, want) {
		t.Errorf("tree entries = %+v, want %+v", got, want)
	}
}

// sortedTreeEntries makes comparisons independent of Git's output order.
func sortedTreeEntries(entries []TreeEntry) []TreeEntry {
	out := append([]TreeEntry(nil), entries...)
	sort.Slice(out, func(i, j int) bool {
		if out[i].Path != out[j].Path {
			return out[i].Path < out[j].Path
		}
		if out[i].Mode != out[j].Mode {
			return out[i].Mode < out[j].Mode
		}
		return out[i].OID < out[j].OID
	})
	return out
}
