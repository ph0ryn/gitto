package gitread

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestReadGitObjectFromNamedVersions(t *testing.T) {
	isolateGitEnv(t)
	ctx := context.Background()
	dir := filepath.Join(t.TempDir(), "repo")
	initRepository(t, dir)
	const file = "nested/[literal].txt"
	commitFile(t, dir, file, "head\n", "one")
	if err := os.WriteFile(filepath.Join(dir, file), []byte("index\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitFixture(t, dir, "--literal-pathspecs", "add", "--", file)
	repo := mustDiscover(t, dir)
	head, err := repo.Head(ctx)
	if err != nil {
		t.Fatal(err)
	}
	entry, err := repo.CommitEntry(ctx, head.OID, file)
	if err != nil || entry == nil {
		t.Fatalf("commit entry = %+v, %v", entry, err)
	}
	stages, err := repo.IndexStages(ctx, file)
	if err != nil || stages[0] == nil || stages[0].OID == entry.OID {
		t.Fatalf("index stages = %+v, %v", stages, err)
	}
	for _, test := range []struct {
		entry *TreeEntry
		want  string
	}{{entry, "head\n"}, {stages[0], "index\n"}} {
		object, err := repo.ReadObject(ctx, *test.entry, 100)
		if err != nil || string(object.Content) != test.want || object.Size != int64(len(test.want)) || object.Truncated {
			t.Fatalf("ReadObject = %+v, %v, want %q", object, err, test.want)
		}
	}
	object, err := repo.ReadObject(ctx, *entry, 3)
	if err != nil || object.Size != 5 || len(object.Content) != 0 || !object.Truncated {
		t.Fatalf("limited object = %+v, %v", object, err)
	}
	absent, err := repo.CommitEntry(ctx, head.OID, "missing.txt")
	if err != nil || absent != nil {
		t.Fatalf("missing object = %+v, %v", absent, err)
	}

	objects, err := repo.ReadObjects(ctx, []TreeEntry{*stages[0], *entry, *stages[0]}, 100)
	if err != nil || len(objects) != 3 {
		t.Fatalf("batch objects = %+v, %v", objects, err)
	}
	for i, want := range []string{"index\n", "head\n", "index\n"} {
		if string(objects[i].Content) != want {
			t.Fatalf("batch object %d = %+v, want %q", i, objects[i], want)
		}
	}
	large, err := repo.ReadObjects(ctx, []TreeEntry{*entry}, 3)
	if err != nil || len(large) != 1 || !large[0].Truncated || large[0].Size != 5 || len(large[0].Content) != 0 {
		t.Fatalf("limited batch objects = %+v, %v", large, err)
	}
	missing := *entry
	missing.OID = "0000000000000000000000000000000000000000"
	if _, err := repo.ReadObjects(ctx, []TreeEntry{missing}, 100); err == nil {
		t.Fatal("batch read accepted a missing object")
	}
}

func TestObjectCacheKeepsBytesIndependentOfModeAndCallers(t *testing.T) {
	isolateGitEnv(t)
	ctx := context.Background()
	dir := filepath.Join(t.TempDir(), "repo")
	initRepository(t, dir)
	commitFile(t, dir, "body", "bytes\n", "one")
	repo := mustDiscover(t, dir).WithObjectCache()
	head, err := repo.Head(ctx)
	if err != nil {
		t.Fatal(err)
	}
	entry, err := repo.CommitEntry(ctx, head.OID, "body")
	if err != nil || entry == nil {
		t.Fatalf("commit entry = %+v, %v", entry, err)
	}
	first, err := repo.ReadObject(ctx, *entry, 100)
	if err != nil {
		t.Fatal(err)
	}
	first.Content[0] = 'x'
	link := *entry
	link.Mode = "120000"
	second, err := repo.ReadObject(ctx, link, 100)
	if err != nil || second.Kind != "symlink" || string(second.Content) != "bytes\n" {
		t.Fatalf("cached read = %+v, %v", second, err)
	}
	limited, err := repo.ReadObject(ctx, *entry, 1)
	if err != nil || !limited.Truncated || len(limited.Content) != 0 || limited.Size != 6 {
		t.Fatalf("cached limited read = %+v, %v", limited, err)
	}
}
