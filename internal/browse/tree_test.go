package browse

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	"github.com/ph0ryn/gitto/internal/gitread"
)

func TestTreeCombinesWorktreeStates(t *testing.T) {
	ctx := context.Background()
	repo := newTreeFixture(t)
	status, err := repo.Status(ctx)
	if err != nil {
		t.Fatal(err)
	}
	root, err := ListTree(ctx, repo, Target{Working: true}, "", status)
	if err != nil {
		t.Fatal(err)
	}
	wantRoot := []Node{
		{Path: "src", Name: "src", Kind: "tree", Change: "modified"},
		{Path: "deleted.txt", Name: "deleted.txt", Kind: "blob", Change: "deleted"},
	}
	if !reflect.DeepEqual(root, wantRoot) {
		t.Fatalf("root = %#v, want %#v", root, wantRoot)
	}
	children, err := ListTree(ctx, repo, Target{Working: true}, "src", status)
	if err != nil {
		t.Fatal(err)
	}
	wantChildren := []Node{
		{Path: "src/deleted.txt", Name: "deleted.txt", Kind: "blob", Change: "deleted"},
		{Path: "src/new.txt", Name: "new.txt", Kind: "blob", Change: "untracked"},
		{Path: "src/partial.txt", Name: "partial.txt", Kind: "blob", Change: "modified"},
	}
	if !reflect.DeepEqual(children, wantChildren) {
		t.Fatalf("children = %#v, want %#v", children, wantChildren)
	}
	head, err := repo.Head(ctx)
	if err != nil {
		t.Fatal(err)
	}
	fixed, err := ListTree(ctx, repo, Target{OID: head.OID}, "src", nil)
	if err != nil {
		t.Fatal(err)
	}
	wantFixed := []Node{
		{Path: "src/deleted.txt", Name: "deleted.txt", Kind: "blob"},
		{Path: "src/partial.txt", Name: "partial.txt", Kind: "blob"},
	}
	if !reflect.DeepEqual(fixed, wantFixed) {
		t.Fatalf("fixed = %#v, want %#v", fixed, wantFixed)
	}
}

func TestDeletedFolderWithUnchangedSibling(t *testing.T) {
	ctx := context.Background()
	isolateGitEnv(t)
	dir := t.TempDir()
	initRepository(t, dir)
	commitFile(t, dir, "src/keep", "keep", "keep")
	commitFile(t, dir, "src/old/file", "old", "old")
	git(t, dir, "rm", "-r", "src/old")
	repo := mustDiscover(t, dir)
	status, err := repo.Status(ctx)
	if err != nil {
		t.Fatal(err)
	}
	checkDeleted := func(target Target, changes []gitread.Change, want ...string) {
		t.Helper()
		got, err := DeletedFolders(ctx, repo, target, changes)
		if err != nil || !slices.Equal(got, want) {
			t.Fatalf("deleted folders = %v, %v; want %v", got, err, want)
		}
	}
	checkDeleted(Target{Working: true}, status, "src/old")
	nodes, err := ListTree(ctx, repo, Target{Working: true}, "src", status)
	if err != nil {
		t.Fatal(err)
	}
	if len(nodes) != 2 || nodes[0].Path != "src/old" || nodes[0].Change != "deleted" {
		t.Fatalf("src children = %#v", nodes)
	}
	git(t, dir, "commit", "-m", "remove old folder")
	head, err := repo.Head(ctx)
	if err != nil {
		t.Fatal(err)
	}
	checkDeleted(Target{OID: head.OID}, []gitread.Change{{Path: "src/old/file", Kind: "deleted", Comparison: "committed"}}, "src/old")
}

func newTreeFixture(t *testing.T) gitread.Repository {
	t.Helper()
	isolateGitEnv(t)
	dir := filepath.Join(t.TempDir(), "repo")
	initRepository(t, dir)
	commitFile(t, dir, "src/partial.txt", "HEAD\n", "first")
	commitFile(t, dir, "deleted.txt", "deleted\n", "second")
	commitFile(t, dir, "src/deleted.txt", "deleted\n", "third")
	write := func(path, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, path), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("src/partial.txt", "index\n")
	git(t, dir, "add", "src/partial.txt")
	write("src/partial.txt", "disk\n")
	write("src/new.txt", "untracked\n")
	if err := os.Remove(filepath.Join(dir, "deleted.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, "src/deleted.txt")); err != nil {
		t.Fatal(err)
	}
	return mustDiscover(t, dir)
}
