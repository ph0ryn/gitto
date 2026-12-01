package browse

import (
	"context"
	"testing"

	"github.com/ph0ryn/gitto/internal/gitread"
)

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
