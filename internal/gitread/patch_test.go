package gitread

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// These tests read real repositories because the bytes of a patch are defined
// by the system Git. They assert the comparison sides, the first-parent rule,
// the literal pathspecs and the diff options that make the output stable.

func TestPatchComparisonValues(t *testing.T) {
	tests := []struct {
		compare Comparison
		want    string
	}{
		{Staged, "staged"},
		{Unstaged, "unstaged"},
		{Untracked, "untracked"},
		{Committed, "committed"},
	}
	for _, tt := range tests {
		if got := string(tt.compare); got != tt.want {
			t.Errorf("Comparison value = %q, want %q", got, tt.want)
		}
	}
}

func TestPatchPinsSubmoduleFormat(t *testing.T) {
	isolateGitEnv(t)
	dir := filepath.Join(t.TempDir(), "repo")
	initRepository(t, dir)
	commitFile(t, dir, "a", "one\n", "one")
	before := strings.TrimSpace(gitFixture(t, dir, "rev-parse", "HEAD"))
	commitFile(t, dir, "b", "two\n", "two")
	after := strings.TrimSpace(gitFixture(t, dir, "rev-parse", "HEAD"))
	gitFixture(t, dir, "update-index", "--add", "--cacheinfo", "160000,"+before+",sub")
	gitFixture(t, dir, "commit", "-qm", "add submodule")
	gitFixture(t, dir, "update-index", "--cacheinfo", "160000,"+after+",sub")
	gitFixture(t, dir, "config", "diff.submodule", "log")
	patch, err := mustDiscover(t, dir).Patch(context.Background(), Staged, "")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(patch), "diff --git a/sub b/sub\n") {
		t.Fatalf("unexpected Git patch: %s", patch)
	}
}

func TestPatchStagedAndUnstaged(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "file.txt", "one\nhead\n", "base")
	repo := mustDiscover(t, root)
	ctx := context.Background()

	writeFile(t, root, "file.txt", "one\nindex\n")
	gitFixture(t, root, "add", "file.txt")
	writeFile(t, root, "file.txt", "one\nworktree\n")

	staged, err := repo.Patch(ctx, Staged, "", "file.txt")
	if err != nil {
		t.Fatalf("Patch(staged): %v", err)
	}
	assertPatchContains(t, staged,
		"diff --git a/file.txt b/file.txt",
		"-head",
		"+index",
	)
	assertPatchExcludes(t, staged, "worktree")

	unstaged, err := repo.Patch(ctx, Unstaged, "", "file.txt")
	if err != nil {
		t.Fatalf("Patch(unstaged): %v", err)
	}
	assertPatchContains(t, unstaged,
		"diff --git a/file.txt b/file.txt",
		"-index",
		"+worktree",
	)
	assertPatchExcludes(t, unstaged, "head")
}

func TestPatchStagedUnbornHead(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	writeFile(t, root, "staged.txt", "staged\n")
	gitFixture(t, root, "add", "staged.txt")
	repo := mustDiscover(t, root)

	patch, err := repo.Patch(context.Background(), Staged, "", "staged.txt")
	if err != nil {
		t.Fatalf("Patch(staged) on an unborn HEAD: %v", err)
	}
	assertPatchContains(t, patch,
		"diff --git a/staged.txt b/staged.txt",
		"new file mode 100644",
		"--- /dev/null",
		"+++ b/staged.txt",
		"+staged",
	)
}

func TestPatchLiteralAndFilteredPaths(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	writeFile(t, root, "a.txt", "a\n")
	writeFile(t, root, "[ab].txt", "bracket\n")
	writeFile(t, root, "name with space ü.txt", "space\n")
	writeFile(t, root, "-dash.txt", "dash\n")
	gitFixture(t, root, "add", "-A")
	gitFixture(t, root, "commit", "-q", "-m", "base")

	writeFile(t, root, "a.txt", "a changed\n")
	writeFile(t, root, "[ab].txt", "bracket changed\n")
	writeFile(t, root, "name with space ü.txt", "space changed\n")
	writeFile(t, root, "-dash.txt", "dash changed\n")
	repo := mustDiscover(t, root)
	ctx := context.Background()

	// Without --literal-pathspecs, "[ab].txt" would also match a.txt.
	patch, err := repo.Patch(ctx, Unstaged, "", "[ab].txt")
	if err != nil {
		t.Fatalf("Patch([ab].txt): %v", err)
	}
	assertPatchContains(t, patch,
		"diff --git a/[ab].txt b/[ab].txt",
		"+bracket changed",
	)
	assertPatchExcludes(t, patch,
		"diff --git a/a.txt b/a.txt",
		"name with space",
		"diff --git a/-dash.txt b/-dash.txt",
	)

	patch, err = repo.Patch(ctx, Unstaged, "", "name with space ü.txt")
	if err != nil {
		t.Fatalf("Patch(name with space): %v", err)
	}
	assertPatchContains(t, patch,
		"diff --git a/name with space ü.txt b/name with space ü.txt",
		"+space changed",
	)
	assertPatchExcludes(t, patch, "diff --git a/a.txt b/a.txt", "diff --git a/[ab].txt b/[ab].txt")

	// A leading dash is a path after -- and with literal pathspecs.
	patch, err = repo.Patch(ctx, Unstaged, "", "-dash.txt")
	if err != nil {
		t.Fatalf("Patch(-dash.txt): %v", err)
	}
	assertPatchContains(t, patch,
		"diff --git a/-dash.txt b/-dash.txt",
		"+dash changed",
	)
	assertPatchExcludes(t, patch, "diff --git a/a.txt b/a.txt", "diff --git a/[ab].txt b/[ab].txt")
}

func TestPatchRename(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	content := strings.Repeat("line\n", 20)
	commitFile(t, root, "old name.txt", content, "base")
	gitFixture(t, root, "mv", "old name.txt", "new name.txt")
	writeFile(t, root, "new name.txt", content+"extra\n")
	gitFixture(t, root, "add", "-A")
	repo := mustDiscover(t, root)

	patch, err := repo.Patch(context.Background(), Staged, "")
	if err != nil {
		t.Fatalf("Patch(staged rename): %v", err)
	}
	assertPatchContains(t, patch,
		"diff --git a/old name.txt b/new name.txt",
		"rename from old name.txt",
		"rename to new name.txt",
		"+extra",
	)
}

func TestPatchRootCommit(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "root.txt", "root\n", "root")
	rootOID := revParseOID(t, root, "HEAD")
	commitFile(t, root, "later.txt", "later\n", "later")
	repo := mustDiscover(t, root)

	patch, err := repo.Patch(context.Background(), Committed, rootOID, "root.txt")
	if err != nil {
		t.Fatalf("Patch(root commit): %v", err)
	}
	blob := strings.TrimSpace(gitFixture(t, root, "rev-parse", rootOID+":root.txt"))
	want := strings.Join([]string{
		"diff --git a/root.txt b/root.txt",
		"new file mode 100644",
		"index " + strings.Repeat("0", len(blob)) + ".." + blob,
		"--- /dev/null",
		"+++ b/root.txt",
		"@@ -0,0 +1 @@",
		"+root",
		"",
	}, "\n")
	if got := string(patch); got != want {
		t.Fatalf("Patch(root commit) =\n%s\nwant:\n%s", got, want)
	}
}

func TestPatchMergeCommitUsesFirstParent(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "base.txt", "base\n", "base")

	gitFixture(t, root, "checkout", "-q", "-b", "side")
	commitFile(t, root, "side.txt", "side\n", "side")
	gitFixture(t, root, "checkout", "-q", "main")
	commitFile(t, root, "main.txt", "main\n", "main")
	gitFixture(t, root, "merge", "--no-ff", "-m", "merge", "side")

	mergeOID := revParseOID(t, root, "HEAD")
	parents := strings.Fields(strings.TrimSpace(gitFixture(t, root, "rev-list", "--parents", "-n", "1", mergeOID)))
	if len(parents) != 3 {
		t.Fatalf("merge parents = %v, want two parents", parents)
	}
	repo := mustDiscover(t, root)

	patch, err := repo.Patch(context.Background(), Committed, mergeOID)
	if err != nil {
		t.Fatalf("Patch(merge commit): %v", err)
	}
	blob := strings.TrimSpace(gitFixture(t, root, "rev-parse", mergeOID+":side.txt"))
	want := strings.Join([]string{
		"diff --git a/side.txt b/side.txt",
		"new file mode 100644",
		"index " + strings.Repeat("0", len(blob)) + ".." + blob,
		"--- /dev/null",
		"+++ b/side.txt",
		"@@ -0,0 +1 @@",
		"+side",
		"",
	}, "\n")
	if got := string(patch); got != want {
		t.Fatalf("Patch(merge commit) =\n%s\nwant the first-parent diff:\n%s", got, want)
	}
	// A merge diff must not be empty and must not be a combined diff.
	assertPatchExcludes(t, patch, "diff --cc", "main.txt")
}

func TestPatchBinaryDisablesTextconvAndExternalDiff(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	writeFile(t, root, ".gitattributes", "*.bin diff=binary\n*.txt diff=converted\n")
	writeFile(t, root, "data.bin", "\x00\x01base\x00\n")
	writeFile(t, root, "note.txt", "base\n")
	gitFixture(t, root, "add", "-A")
	gitFixture(t, root, "commit", "-q", "-m", "base")

	script := filepath.Join(t.TempDir(), "external-diff.sh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho EXTERNAL-DIFF-RAN\n"), 0o755); err != nil {
		t.Fatalf("write external diff script: %v", err)
	}
	gitFixture(t, root, "config", "diff.binary.textconv", "echo TEXTCONV-RAN")
	gitFixture(t, root, "config", "diff.converted.command", script)

	writeFile(t, root, "data.bin", "\x00\x01changed\x00\n")
	writeFile(t, root, "note.txt", "changed\n")
	gitFixture(t, root, "add", "-A")

	// Premise: without the diff options Git would use both helpers.
	premise := gitFixture(t, root, "diff", "--cached")
	for _, marker := range []string{"TEXTCONV-RAN", "EXTERNAL-DIFF-RAN"} {
		if !strings.Contains(premise, marker) {
			t.Fatalf("plain git diff did not use %s, so the fixture proves nothing:\n%s", marker, premise)
		}
	}

	repo := mustDiscover(t, root)
	patch, err := repo.Patch(context.Background(), Staged, "")
	if err != nil {
		t.Fatalf("Patch(binary): %v", err)
	}
	assertPatchContains(t, patch, "Binary files ", "+changed")
	assertPatchExcludes(t, patch, "TEXTCONV-RAN", "EXTERNAL-DIFF-RAN")
}

func TestPatchIgnoresSuppressBlankEmpty(t *testing.T) {
	isolateGitEnv(t)
	// fixture builds a repository whose only change is a hunk with an empty
	// context line, read under diff.suppressBlankEmpty=true.
	fixture := func(t *testing.T) (Repository, string) {
		t.Helper()
		root := filepath.Join(t.TempDir(), "repo")
		initRepository(t, root)
		commitFile(t, root, "blank.txt", "one\n\ntwo\n", "base")
		writeFile(t, root, "blank.txt", "one\n\ntwo changed\n")
		gitFixture(t, root, "config", "diff.suppressBlankEmpty", "true")
		return mustDiscover(t, root), root
	}
	// The hunk keeps the one-character prefix on every line, so the empty
	// context line stays " " rather than becoming an empty line.
	const hunkLines = " one\n \n-two\n+two changed\n"

	t.Run("worktree patch from git diff", func(t *testing.T) {
		repo, root := fixture(t)

		// Premise: plain Git under that configuration drops the prefix.
		premise := gitFixture(t, root, "diff")
		if !strings.Contains(premise, "\n one\n\n-two\n+two changed\n") {
			t.Fatalf("plain git diff did not suppress the empty context line prefix, so the fixture proves nothing:\n%q", premise)
		}

		patch, err := repo.Patch(context.Background(), Unstaged, "")
		if err != nil {
			t.Fatalf("Patch(unstaged): %v", err)
		}
		assertPatchContains(t, patch, hunkLines)
	})

	t.Run("committed patch from git diff-tree", func(t *testing.T) {
		repo, root := fixture(t)
		gitFixture(t, root, "commit", "-qam", "change")
		oid := strings.TrimSpace(gitFixture(t, root, "rev-parse", "HEAD"))

		patch, err := repo.Patch(context.Background(), Committed, oid)
		if err != nil {
			t.Fatalf("Patch(committed): %v", err)
		}
		assertPatchContains(t, patch, hunkLines)
	})
}

func TestPatchRejectsUnsupportedInput(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "a\n", "base")
	repo := mustDiscover(t, root)
	ctx := context.Background()

	t.Run("untracked has no patch", func(t *testing.T) {
		writeFile(t, root, "untracked.txt", "content\n")

		patch, err := repo.Patch(ctx, Untracked, "", "untracked.txt")
		if err == nil {
			t.Fatalf("Patch(untracked) = %q, want an error", patch)
		}
		if patch != nil {
			t.Fatalf("Patch(untracked) returned %q with the error", patch)
		}
		if !strings.Contains(err.Error(), "untracked") || !strings.Contains(err.Error(), "no Git diff") {
			t.Fatalf("Patch(untracked) error = %v, want an explicit unsupported error", err)
		}
		var cmdErr *CommandError
		if errors.As(err, &cmdErr) {
			t.Fatalf("Patch(untracked) error = %v, want a caller error, not a Git failure", err)
		}
	})

	t.Run("unknown comparison", func(t *testing.T) {
		if _, err := repo.Patch(ctx, Comparison("worktree"), ""); err == nil {
			t.Fatal("Patch(unknown comparison) succeeded, want an error")
		}
	})

	t.Run("committed requires a full object ID", func(t *testing.T) {
		for _, oid := range []string{"", "HEAD", "abc1234", strings.Repeat("g", 40)} {
			if patch, err := repo.Patch(ctx, Committed, oid); err == nil {
				t.Fatalf("Patch(committed, %q) = %q, want an error", oid, patch)
			}
		}
	})

	t.Run("unknown commit keeps the Git exit status", func(t *testing.T) {
		_, err := repo.Patch(ctx, Committed, strings.Repeat("0", 40))
		var cmdErr *CommandError
		if !errors.As(err, &cmdErr) {
			t.Fatalf("Patch(unknown commit) error = %v, want *CommandError", err)
		}
	})
}

func TestPatchRejectsEmptyPath(t *testing.T) {
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	commitFile(t, root, "a.txt", "a\n", "base")
	repo := mustDiscover(t, root)

	if patch, err := repo.Patch(context.Background(), Unstaged, "", ""); err == nil {
		t.Fatalf("Patch(empty path) = %q, want an error", patch)
	}
}

func assertPatchContains(t *testing.T, patch []byte, wants ...string) {
	t.Helper()
	text := string(patch)
	for _, want := range wants {
		if !strings.Contains(text, want) {
			t.Errorf("patch does not contain %q:\n%s", want, text)
		}
	}
}

func assertPatchExcludes(t *testing.T, patch []byte, notWants ...string) {
	t.Helper()
	text := string(patch)
	for _, notWant := range notWants {
		if strings.Contains(text, notWant) {
			t.Errorf("patch unexpectedly contains %q:\n%s", notWant, text)
		}
	}
}
