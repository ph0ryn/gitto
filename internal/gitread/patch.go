package gitread

import (
	"context"
	"errors"
	"fmt"
	"strings"
)

// Comparison names the two versions a patch is read between. The values of the
// worktree comparisons match the Comparison field of [Change].
type Comparison string

const (
	// Staged compares HEAD with the index. An unborn HEAD is the empty tree,
	// so the staged content of a new repository is still readable.
	Staged Comparison = "staged"
	// Worktree compares the selected HEAD with files on disk.
	Worktree Comparison = "worktree"
	// Unstaged compares the index with the worktree.
	Unstaged Comparison = "unstaged"
	// Untracked has no Git patch because the file is not in the index; the
	// caller reads the worktree content instead.
	Untracked Comparison = "untracked"
	// Committed compares a commit with its first parent, or with the empty
	// tree when it is a root commit.
	Committed Comparison = "committed"
)

// patchOptions are the diff options every patch read shares. They make the
// bytes independent of the user's diff configuration: no color, no external
// diff driver, no textconv filter, full object names, and the
// usual a/ and b/ prefixes. Rename detection is requested explicitly so a
// rename is a rename regardless of the configured default.
var patchOptions = []string{
	"--patch",
	"--no-color",
	"--no-ext-diff",
	"--no-textconv",
	"--full-index",
	"--find-renames",
	"--src-prefix=a/",
	"--dst-prefix=b/",
	"--unified=3",
	"--inter-hunk-context=0",
	"--submodule=short",
}

// Patch returns the diff for one comparison side as Git prints it.
//
// paths are literal pathspecs: a path is matched as written, without glob or
// magic interpretation, and an empty list means the whole repository. The
// returned bytes are not parsed, so a binary change carries Git's binary-file
// marker and a rename carries its rename headers.
//
// Staged reads HEAD to index and Unstaged reads index to worktree; oid is
// unused for both, and an unborn HEAD still works for Staged. Committed reads
// the first parent of the full commit oid to the commit, or the empty tree for
// a root commit, so a merge commit is compared with its first parent rather
// than with a combined diff. Untracked has no patch and returns an error.
//
// Run disables optional locks, replace refs and lazy fetching for every diff
// command. A cancelled context terminates Git, and a Git failure keeps its
// exit status as a [*CommandError].
func (repo Repository) Patch(ctx context.Context, compare Comparison, oid string, paths ...string) ([]byte, error) {
	for _, path := range paths {
		if path == "" {
			return nil, errors.New("gitread: patch: path is empty")
		}
	}

	switch compare {
	case Staged:
		return repo.patchDiff(ctx, "diff", []string{"--cached"}, paths)
	case Worktree:
		if !fullOID(oid) {
			return nil, fmt.Errorf("gitread: patch: %q is not a full object ID", oid)
		}
		return repo.patchDiff(ctx, "diff", []string{oid}, paths)
	case Unstaged:
		return repo.patchDiff(ctx, "diff", nil, paths)
	case Committed:
		return repo.commitPatch(ctx, oid, paths)
	case Untracked:
		return nil, fmt.Errorf("gitread: patch: %q comparison has no Git diff; read the worktree content", compare)
	default:
		return nil, fmt.Errorf("gitread: patch: unknown comparison %q", compare)
	}
}

// patchDiff runs one diff command with the shared options, the command-specific
// options and the literal pathspecs.
func (repo Repository) patchDiff(ctx context.Context, command string, commandOptions, paths []string) ([]byte, error) {
	args := make([]string, 0, len(patchOptions)+len(commandOptions)+len(paths)+8)
	args = append(args,
		// The configured diff configuration must not change the patch bytes:
		// an unquoted path keeps the sections readable and an empty context
		// line keeps its one-character prefix, which the hunk counters and the
		// parser rely on.
		"-c", "core.quotePath=false",
		"-c", "diff.suppressBlankEmpty=false",
		"--literal-pathspecs",
		command,
	)
	args = append(args, patchOptions...)
	args = append(args, commandOptions...)
	if len(paths) > 0 {
		args = append(args, "--")
		args = append(args, paths...)
	}
	return repo.Run(ctx, args...)
}

// commitPatch reads one commit's full diff against its first parent or, for a
// root commit, against the empty tree. Both forms produce one diff output.
func (repo Repository) commitPatch(ctx context.Context, oid string, paths []string) ([]byte, error) {
	if !fullOID(oid) {
		return nil, fmt.Errorf("gitread: patch: %q is not a full object ID", oid)
	}

	parent, err := repo.FirstParent(ctx, oid)
	if err != nil {
		return nil, err
	}
	if parent == "" {
		return repo.patchDiff(ctx, "diff-tree", []string{"--root", "--no-commit-id", oid}, paths)
	}
	return repo.patchDiff(ctx, "diff-tree", []string{"--no-commit-id", parent, oid}, paths)
}

// FirstParent returns the first parent of oid, or the empty string when oid is
// a root commit. The parents come from rev-list because diff-tree given a
// single merge commit prints no diff at all.
func (repo Repository) FirstParent(ctx context.Context, oid string) (string, error) {
	if !fullOID(oid) {
		return "", fmt.Errorf("gitread: %q is not a full object ID", oid)
	}
	out, err := repo.Run(ctx, "rev-list", "--parents", "-n", "1", oid)
	if err != nil {
		return "", fmt.Errorf("gitread: patch: parents of %s: %w", oid, err)
	}

	line := strings.TrimSuffix(string(out), "\n")
	if line == "" || strings.ContainsAny(line, "\r\n") {
		return "", fmt.Errorf("gitread: patch: parents of %s: unexpected output %q", oid, out)
	}
	fields := strings.Fields(line)
	if len(fields) == 0 || !strings.EqualFold(fields[0], oid) {
		return "", fmt.Errorf("gitread: patch: parents of %s: unexpected output %q", oid, out)
	}
	if len(fields) == 1 {
		return "", nil
	}
	if !fullOID(fields[1]) {
		return "", fmt.Errorf("gitread: patch: parents of %s: malformed parent %q", oid, fields[1])
	}
	return fields[1], nil
}
