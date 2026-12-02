package browse

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/ph0ryn/gitto/internal/gitread"
)

// These tests build real repositories and parse the patch Repository.Patch
// prints, because the section headers, the quoting and the hunk numbers are
// defined by the system Git rather than by this package.

func TestParsePatchStagedWorktree(t *testing.T) {
	isolateGitEnv(t)
	dir := filepath.Join(t.TempDir(), "repo")
	initRepository(t, dir)

	commitFile(t, dir, "context.txt", "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n", "base")
	commitFile(t, dir, "deleted.txt", "deleted\n", "base")
	commitFile(t, dir, "old name.txt", strings.Repeat("line\n", 20), "base")
	commitFile(t, dir, "pure old.txt", strings.Repeat("pure\n", 5), "base")
	commitFile(t, dir, "no newline.txt", "no newline", "base")
	commitFile(t, dir, "blank.txt", "one\n\ntwo\n", "base")
	commitFile(t, dir, "café ü.txt", "base accent\n", "base")
	commitFile(t, dir, "data.bin", "\x00\x01base\x00\n", "base")

	writeWorktreeFile(t, dir, "context.txt", "1\n2\n3\n4\nX\n6\n7\n8\n9\n10\n")
	writeWorktreeFile(t, dir, "no newline.txt", "changed")
	writeWorktreeFile(t, dir, "blank.txt", "one\n\ntwo changed\n")
	writeWorktreeFile(t, dir, "café ü.txt", "changed accent\n")
	writeWorktreeFile(t, dir, "data.bin", "\x00\x01changed\x00\n")
	writeWorktreeFile(t, dir, "added.txt", "added\n")
	writeWorktreeFile(t, dir, "empty added.txt", "")
	if err := os.Remove(filepath.Join(dir, "deleted.txt")); err != nil {
		t.Fatalf("remove deleted.txt: %v", err)
	}
	git(t, dir, "mv", "old name.txt", "new name.txt")
	appendFile(t, dir, "new name.txt", "extra\n")
	git(t, dir, "mv", "pure old.txt", "pure new.txt")
	git(t, dir, "add", "-A")

	repo := mustDiscover(t, dir)
	patch, err := repo.Patch(context.Background(), gitread.Staged, "")
	if err != nil {
		t.Fatalf("Patch(staged): %v", err)
	}
	result, err := ParsePatch(patch)
	if err != nil {
		t.Fatalf("ParsePatch: %v\npatch:\n%s", err, patch)
	}

	want := map[string]DiffFile{
		"added.txt": diffFile("added.txt", "", "added", false,
			hunk(0, 0, 1, 1, addedLine("added", 1))),
		"blank.txt": diffFile("blank.txt", "", "modified", false,
			hunk(1, 3, 1, 3,
				contextLine("one", 1, 1),
				contextLine("", 2, 2),
				deletedLine("two", 3),
				addedLine("two changed", 3))),
		"café ü.txt": diffFile("café ü.txt", "", "modified", false,
			hunk(1, 1, 1, 1,
				deletedLine("base accent", 1),
				addedLine("changed accent", 1))),
		"context.txt": diffFile("context.txt", "", "modified", false,
			hunk(2, 7, 2, 7,
				contextLine("2", 2, 2),
				contextLine("3", 3, 3),
				contextLine("4", 4, 4),
				deletedLine("5", 5),
				addedLine("X", 5),
				contextLine("6", 6, 6),
				contextLine("7", 7, 7),
				contextLine("8", 8, 8))),
		"data.bin":        diffFile("data.bin", "", "modified", true),
		"deleted.txt":     diffFile("deleted.txt", "", "deleted", false, hunk(1, 1, 0, 0, deletedLine("deleted", 1))),
		"empty added.txt": diffFile("empty added.txt", "", "added", false),
		"new name.txt": diffFile("new name.txt", "old name.txt", "renamed", false,
			hunk(18, 3, 18, 4,
				contextLine("line", 18, 18),
				contextLine("line", 19, 19),
				contextLine("line", 20, 20),
				addedLine("extra", 21))),
		"no newline.txt": diffFile("no newline.txt", "", "modified", false,
			hunk(1, 1, 1, 1,
				deletedLine("no newline", 1),
				noteLine(),
				addedLine("changed", 1),
				noteLine())),
		"pure new.txt": diffFile("pure new.txt", "pure old.txt", "renamed", false),
	}
	assertParsedFiles(t, patch, result, want)
}

func TestParsePatchRootCommit(t *testing.T) {
	isolateGitEnv(t)
	dir := filepath.Join(t.TempDir(), "repo")
	initRepository(t, dir)
	writeWorktreeFile(t, dir, "root.txt", "root\n")
	writeWorktreeFile(t, dir, "data.bin", "\x00\x01root\x00\n")
	writeWorktreeFile(t, dir, "empty.txt", "")
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-q", "-m", "root")
	rootOID := revParseOID(t, dir, "HEAD")

	repo := mustDiscover(t, dir)
	patch, err := repo.Patch(context.Background(), gitread.Committed, rootOID)
	if err != nil {
		t.Fatalf("Patch(root commit): %v", err)
	}
	result, err := ParsePatch(patch)
	if err != nil {
		t.Fatalf("ParsePatch: %v\npatch:\n%s", err, patch)
	}

	// A root commit is compared with the empty tree, so every file is added.
	want := map[string]DiffFile{
		"root.txt":  diffFile("root.txt", "", "added", false, hunk(0, 0, 1, 1, addedLine("root", 1))),
		"data.bin":  diffFile("data.bin", "", "added", true),
		"empty.txt": diffFile("empty.txt", "", "added", false),
	}
	assertParsedFiles(t, patch, result, want)
}

func TestParsePatchModeOnly(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a Windows worktree has no executable bit, so a mode change is not a diff")
	}
	isolateGitEnv(t)
	dir := filepath.Join(t.TempDir(), "repo")
	initRepository(t, dir)
	// The name contains " b/", which the diff --git header prints without
	// quoting, so the path has to be split out of a header that repeats it.
	commitFile(t, dir, "x b/y.txt", "x\n", "base")
	if err := os.Chmod(filepath.Join(dir, "x b/y.txt"), 0o755); err != nil {
		t.Fatalf("chmod x b/y.txt: %v", err)
	}
	git(t, dir, "add", "-A")

	repo := mustDiscover(t, dir)
	patch, err := repo.Patch(context.Background(), gitread.Staged, "")
	if err != nil {
		t.Fatalf("Patch(staged): %v", err)
	}
	result, err := ParsePatch(patch)
	if err != nil {
		t.Fatalf("ParsePatch: %v\npatch:\n%s", err, patch)
	}

	want := map[string]DiffFile{
		"x b/y.txt": diffFile("x b/y.txt", "", "modified", false),
	}
	assertParsedFiles(t, patch, result, want)
}

func TestParsePatchQuotedPaths(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a tab, a quote, a backslash or a newline cannot be in a Windows file name")
	}
	isolateGitEnv(t)
	dir := filepath.Join(t.TempDir(), "repo")
	initRepository(t, dir)

	names := []string{
		"newline\nname.txt",
		"control\x01name.txt",
		"bell\aname.txt",
		"backspace\bname.txt",
		"formfeed\fname.txt",
		"return\rname.txt",
		"vertical\vname.txt",
		`quote"name.txt`,
		`back\slash.txt`,
		"café.txt",
	}
	// A tab in a name is quoted, and renaming it quotes the rename lines and
	// the --- and +++ lines as well.
	commitFile(t, dir, "tab\tname.txt", strings.Repeat("line\n", 20), "base")
	// A mode-only change has no --- or +++ lines, so its quoted path has to
	// come from the diff --git header.
	commitFile(t, dir, "mode\ttab.txt", "content\n", "base")
	for _, name := range names {
		commitFile(t, dir, name, "base\n", "base")
	}
	for _, name := range names {
		writeWorktreeFile(t, dir, name, "changed\n")
	}
	git(t, dir, "mv", "tab\tname.txt", "moved\ttab.txt")
	appendFile(t, dir, "moved\ttab.txt", "extra\n")
	// A mode-only change and an empty file have no --- or +++ lines, so their
	// quoted path has to come from the diff --git header.
	if err := os.Chmod(filepath.Join(dir, "mode\ttab.txt"), 0o755); err != nil {
		t.Fatalf("chmod mode\\ttab.txt: %v", err)
	}
	writeWorktreeFile(t, dir, "empty \"quote\".txt", "")
	git(t, dir, "add", "-A")

	repo := mustDiscover(t, dir)
	patch, err := repo.Patch(context.Background(), gitread.Staged, "")
	if err != nil {
		t.Fatalf("Patch(staged): %v", err)
	}
	result, err := ParsePatch(patch)
	if err != nil {
		t.Fatalf("ParsePatch: %v\npatch:\n%s", err, patch)
	}

	want := make(map[string]DiffFile, len(names)+3)
	for _, name := range names {
		want[name] = diffFile(name, "", "modified", false,
			hunk(1, 1, 1, 1, deletedLine("base", 1), addedLine("changed", 1)))
	}
	want["moved\ttab.txt"] = diffFile("moved\ttab.txt", "tab\tname.txt", "renamed", false,
		hunk(18, 3, 18, 4,
			contextLine("line", 18, 18),
			contextLine("line", 19, 19),
			contextLine("line", 20, 20),
			addedLine("extra", 21)))
	want["mode\ttab.txt"] = diffFile("mode\ttab.txt", "", "modified", false)
	want[`empty "quote".txt`] = diffFile(`empty "quote".txt`, "", "added", false)
	assertParsedFiles(t, patch, result, want)
}

func TestParsePatchCopy(t *testing.T) {
	// Repository.Patch does not ask Git to detect copies, so a copy section is
	// exercised with the header form Git prints when it does.
	const patch = `diff --git a/source.txt b/target.txt
similarity index 100%
copy from source.txt
copy to target.txt
diff --git a/source.txt b/changed.txt
similarity index 90%
copy from source.txt
copy to changed.txt
index 1111111111111111111111111111111111111111..2222222222222222222222222222222222222222 100644
--- a/source.txt
+++ b/changed.txt
@@ -1 +1,2 @@
 base
+more
`
	result, err := ParsePatch([]byte(patch))
	if err != nil {
		t.Fatalf("ParsePatch: %v", err)
	}
	want := map[string]DiffFile{
		"target.txt":  diffFile("target.txt", "source.txt", "copied", false),
		"changed.txt": diffFile("changed.txt", "source.txt", "copied", false, hunk(1, 1, 1, 2, contextLine("base", 1, 1), addedLine("more", 2))),
	}
	assertParsedFiles(t, []byte(patch), result, want)
}

func TestParsePatchBinaryMarker(t *testing.T) {
	// A patch without --binary prints a marker instead of a payload; the same
	// header-only section still names the file.
	const patch = `diff --git a/data.bin b/data.bin
index 1111111111111111111111111111111111111111..2222222222222222222222222222222222222222 100644
Binary files a/data.bin and b/data.bin differ
`
	result, err := ParsePatch([]byte(patch))
	if err != nil {
		t.Fatalf("ParsePatch: %v", err)
	}
	want := map[string]DiffFile{
		"data.bin": diffFile("data.bin", "", "modified", true),
	}
	assertParsedFiles(t, []byte(patch), result, want)
}

func TestParsePatchEmpty(t *testing.T) {
	for _, raw := range [][]byte{nil, {}, []byte("\n")} {
		result, err := ParsePatch(raw)
		if err != nil {
			t.Fatalf("ParsePatch(%q): %v", raw, err)
		}
		if result.Files == nil {
			t.Fatalf("ParsePatch(%q).Files = nil, want an empty slice", raw)
		}
		if len(result.Files) != 0 {
			t.Fatalf("ParsePatch(%q).Files = %+v, want none", raw, result.Files)
		}
	}
}

func TestParsePatchRejectsMalformedPatch(t *testing.T) {
	tests := []struct {
		name  string
		patch string
		want  string
	}{
		{
			name:  "no file header",
			patch: "@@ -1 +1 @@\n-a\n+b\n",
			want:  `expected "diff --git "`,
		},
		{
			name:  "hunk counts do not add up",
			patch: "diff --git a/x b/x\n@@ -1,2 +1,2 @@\n-a\n+b\n",
			want:  "has 1 old and 1 new lines",
		},
		{
			name:  "malformed hunk number",
			patch: "diff --git a/x b/x\n@@ -x +1 @@\n-a\n+b\n",
			want:  `malformed number "x"`,
		},
		{
			name:  "unfinished rename",
			patch: "diff --git a/x b/y\nrename from x\n",
			want:  "rename section",
		},
		{
			name:  "unsupported escape",
			patch: "diff --git a/x b/x\n--- \"a/x\\q\"\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
			want:  "unsupported escape",
		},
		{
			name:  "unexpected line",
			patch: "diff --git a/x b/x\ngarbage\n",
			want:  "unexpected line",
		},
		{
			name:  "wrong path prefix",
			patch: "diff --git a/x b/x\n--- c/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
			want:  `does not start with the "a/" prefix`,
		},
		{
			name:  "header without two paths",
			patch: "diff --git a/x\n",
			want:  "does not name the same path",
		},
		{
			name:  "header with mixed quoting",
			patch: "diff --git \"a/x\" b/x\n",
			want:  "does not name two quoted paths",
		},
		{
			name:  "two paths without a rename header",
			patch: "diff --git a/old b/new\n--- a/old\n+++ b/new\n@@ -1 +1 @@\n-a\n+b\n",
			want:  "without a rename or copy header",
		},
		{
			name:  "unclosed quoted path",
			patch: "diff --git a/x b/x\n--- \"a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
			want:  "is not closed",
		},
		{
			name:  "trailing text after a side path",
			patch: "diff --git a/x b/x\n--- \"a/x\" junk\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
			want:  "trailing text",
		},
		{
			name:  "unclosed header quote",
			patch: "diff --git \"a/x b/x\n",
			want:  "is not closed",
		},
		{
			name:  "hunk without a new range",
			patch: "diff --git a/x b/x\n@@ -1 @@\n-a\n+b\n",
			want:  "has no new range",
		},
		{
			name:  "unclosed hunk header",
			patch: "diff --git a/x b/x\n@@ -1 +1\n-a\n+b\n",
			want:  "is not closed",
		},
		{
			name:  "empty hunk count",
			patch: "diff --git a/x b/x\n@@ -1, +1 @@\n-a\n+b\n",
			want:  "empty number",
		},
		{
			name:  "rename with trailing text",
			patch: "diff --git a/x b/y\nrename from \"x\" junk\nrename to y\n",
			want:  "trailing text",
		},
		{
			name:  "section without a path",
			patch: "diff --git a/x b/x\n--- /dev/null\n+++ /dev/null\n",
			want:  "no path",
		},
		{
			name:  "hunk without lines",
			patch: "diff --git a/x b/x\n@@ -0,0 +0,0 @@\n",
			want:  "has no lines",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			result, err := ParsePatch([]byte(tt.patch))
			if err == nil {
				t.Fatalf("ParsePatch(%q) = %+v, want an error", tt.patch, result)
			}
			if !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("ParsePatch(%q) error = %v, want it to mention %q", tt.patch, err, tt.want)
			}
		})
	}
}

func TestDiffJSONNames(t *testing.T) {
	result := DiffResult{Files: []DiffFile{
		{Path: "new name.txt", OldPath: "old name.txt", Kind: "renamed", Hunks: []Hunk{}},
		{Path: "deleted.txt", Kind: "deleted", Hunks: []Hunk{{
			OldStart: 1,
			OldCount: 1,
			NewStart: 0,
			NewCount: 0,
			Lines:    []DiffLine{{Kind: "deleted", Text: "gone", OldLine: 1}},
		}}},
		{Path: "data.bin", Kind: "modified", Binary: true, Hunks: []Hunk{}},
	}}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatalf("marshal diff: %v", err)
	}
	want := `{"files":[` +
		`{"path":"new name.txt","oldPath":"old name.txt","kind":"renamed","binary":false,"hunks":[]},` +
		`{"path":"deleted.txt","kind":"deleted","binary":false,"hunks":[{"oldStart":1,"oldCount":1,"newStart":0,"newCount":0,"lines":[{"kind":"deleted","text":"gone","oldLine":1,"newLine":0}]}]},` +
		`{"path":"data.bin","kind":"modified","binary":true,"hunks":[]}` +
		`]}`
	if string(encoded) != want {
		t.Fatalf("diff JSON =\n%s\nwant:\n%s", encoded, want)
	}
}

// assertParsedFiles compares the parsed files by path, because Git's order for
// quoted names is not what the test wants to pin down.
func assertParsedFiles(t *testing.T, patch []byte, result DiffResult, want map[string]DiffFile) {
	t.Helper()
	if len(result.Files) != len(want) {
		t.Fatalf("ParsePatch found %d files, want %d:\n%s", len(result.Files), len(want), patch)
	}
	got := make(map[string]DiffFile, len(result.Files))
	for _, file := range result.Files {
		if _, exists := got[file.Path]; exists {
			t.Fatalf("ParsePatch lists %q twice:\n%s", file.Path, patch)
		}
		got[file.Path] = file
	}
	for path, wantFile := range want {
		gotFile, ok := got[path]
		if !ok {
			t.Errorf("ParsePatch is missing %q:\n%s", path, patch)
			continue
		}
		if !reflect.DeepEqual(gotFile, wantFile) {
			t.Errorf("file %q = %#v, want %#v", path, gotFile, wantFile)
		}
	}
}

func TestReadDiffIgnoresSuppressBlankEmpty(t *testing.T) {
	isolateGitEnv(t)
	dir := filepath.Join(t.TempDir(), "repo")
	initRepository(t, dir)
	commitFile(t, dir, "blank.txt", "one\n\ntwo\n", "base")
	writeWorktreeFile(t, dir, "blank.txt", "one\n\ntwo changed\n")
	git(t, dir, "config", "diff.suppressBlankEmpty", "true")

	result, err := ReadDiff(context.Background(), mustDiscover(t, dir), Target{Working: true},
		FileRequest{Path: "blank.txt", Compare: gitread.Unstaged})
	if err != nil {
		t.Fatalf("ReadDiff(unstaged): %v", err)
	}
	want := diffFile("blank.txt", "", "modified", false,
		hunk(1, 3, 1, 3,
			contextLine("one", 1, 1),
			contextLine("", 2, 2),
			deletedLine("two", 3),
			addedLine("two changed", 3)))
	if !reflect.DeepEqual(result.Files, []DiffFile{want}) {
		t.Fatalf("ReadDiff(unstaged) files = %+v, want %+v", result.Files, []DiffFile{want})
	}
}

func diffFile(path, oldPath, kind string, binary bool, hunks ...Hunk) DiffFile {
	if hunks == nil {
		hunks = []Hunk{}
	}
	return DiffFile{Path: path, OldPath: oldPath, Kind: kind, Binary: binary, Hunks: hunks}
}

func hunk(oldStart, oldCount, newStart, newCount int, lines ...DiffLine) Hunk {
	if lines == nil {
		lines = []DiffLine{}
	}
	return Hunk{OldStart: oldStart, OldCount: oldCount, NewStart: newStart, NewCount: newCount, Lines: lines}
}

func contextLine(text string, oldLine, newLine int) DiffLine {
	return DiffLine{Kind: "context", Text: text, OldLine: oldLine, NewLine: newLine}
}

func addedLine(text string, newLine int) DiffLine {
	return DiffLine{Kind: "added", Text: text, NewLine: newLine}
}

func deletedLine(text string, oldLine int) DiffLine {
	return DiffLine{Kind: "deleted", Text: text, OldLine: oldLine}
}

func noteLine() DiffLine {
	return DiffLine{Kind: "note", Text: `\ No newline at end of file`}
}

func writeWorktreeFile(t *testing.T, dir, name, content string) {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("create directory for %q: %v", name, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %q: %v", name, err)
	}
}

func appendFile(t *testing.T, dir, name, content string) {
	t.Helper()
	path := filepath.Join(dir, name)
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatalf("open %q: %v", name, err)
	}
	if _, err := file.WriteString(content); err != nil {
		file.Close()
		t.Fatalf("append to %q: %v", name, err)
	}
	if err := file.Close(); err != nil {
		t.Fatalf("close %q: %v", name, err)
	}
}
