package gitread

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
)

// ErrParentUnavailable reports that a commit records a parent commit that is
// not present in the local object store. A shallow clone keeps the parent
// header of its boundary commit while the parent object itself is absent, so
// such a commit is not a root commit and its changes cannot be read without
// fetching the missing parent.
var ErrParentUnavailable = errors.New("gitread: parent commit is not available locally")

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
	if errors.Is(err, ErrParentUnavailable) {
		// The first parent is missing, so the commit is a shallow boundary
		// rather than a root commit. Reading it as a root commit would report
		// every repository file as added by that commit.
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if parent == "" {
		return repo.patchDiff(ctx, "diff-tree", []string{"--root", "--no-commit-id", oid}, paths)
	}
	return repo.patchDiff(ctx, "diff-tree", []string{"--no-commit-id", parent, oid}, paths)
}

// FirstParent returns the first parent of oid, or the empty string when oid is
// a true root commit. A recorded parent that is missing from the local object
// store is reported as [ErrParentUnavailable] instead, because rev-list hides
// such a parent: on a shallow clone rev-list --parents prints the boundary
// commit without its parent even though the commit object records one. The
// parent is therefore read from the commit header and then checked against the
// local object store.
func (repo Repository) FirstParent(ctx context.Context, oid string) (string, error) {
	if !fullOID(oid) {
		return "", fmt.Errorf("gitread: %q is not a full object ID", oid)
	}
	out, err := repo.Run(ctx, "cat-file", "-p", oid)
	if err != nil {
		return "", fmt.Errorf("gitread: patch: parents of %s: %w", oid, err)
	}
	parent, err := parseCommitParent(out)
	if err != nil {
		return "", fmt.Errorf("gitread: patch: parents of %s: %w", oid, err)
	}
	if parent == "" {
		return "", nil
	}
	// A parent that exists locally resolves to a commit; a missing one keeps
	// the Git exit status and never becomes a root commit.
	if _, err := repo.Run(ctx, "cat-file", "-e", parent+"^{commit}"); err != nil {
		var cmdErr *CommandError
		if errors.As(err, &cmdErr) {
			return "", ErrParentUnavailable
		}
		return "", fmt.Errorf("gitread: patch: parent %s of %s: %w", parent, oid, err)
	}
	return parent, nil
}

// parseCommitParent reads the first parent from the header of a raw commit
// object. The header ends at the first blank line, so a parent named in the
// message or in a signature is never read as the commit's parent.
func parseCommitParent(out []byte) (string, error) {
	header, _, terminated := bytes.Cut(out, []byte("\n\n"))
	if !terminated {
		return "", errors.New("commit object has no header terminator")
	}
	lines := strings.Split(string(header), "\n")
	if tree, ok := strings.CutPrefix(lines[0], "tree "); !ok || !fullOID(tree) {
		return "", fmt.Errorf("unexpected first commit header line %q", lines[0])
	}
	for _, line := range lines[1:] {
		// Continuation lines of a multi-line header such as a signature start
		// with a space and are not headers of their own.
		if line == "" || line[0] == ' ' {
			continue
		}
		value, ok := strings.CutPrefix(line, "parent ")
		if !ok {
			continue
		}
		if !fullOID(value) {
			return "", fmt.Errorf("malformed parent %q", value)
		}
		return value, nil
	}
	return "", nil
}
