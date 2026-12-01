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
}
