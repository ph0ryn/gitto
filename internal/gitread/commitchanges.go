package gitread

import (
	"context"
	"errors"
	"fmt"
	"strings"
)

// CommitChanges lists the files a commit changes relative to its first parent,
// or relative to the empty tree when it is a root commit. A merge commit is
// compared with its first parent rather than with a combined diff, so the
// result matches the patch [Repository.Patch] reads for the same commit.
//
// The paths come from diff-tree's name-status output, not from a parsed patch,
// so listing a commit's files reads no blob contents. A shallow boundary commit
// has a parent that is missing locally: it is not a root commit, so it reports
// no changes rather than the whole repository as added.
func (repo Repository) CommitChanges(ctx context.Context, oid string) ([]Change, error) {
	if !fullOID(oid) {
		return nil, fmt.Errorf("gitread: commit changes: %q is not a full object ID", oid)
	}

	parent, err := repo.FirstParent(ctx, oid)
	if errors.Is(err, ErrParentUnavailable) {
		return []Change{}, nil
	}
	if err != nil {
		return nil, err
	}

	args := []string{
		// -z keeps every path unquoted and NUL-delimited, so a path with a
		// space, a non-ASCII character or a newline stays one field.
		"-c", "core.quotePath=false",
		"--literal-pathspecs",
		"diff-tree", "-r", "-z", "--no-commit-id", "--name-status",
		"--find-renames",
		"--no-ext-diff", "--no-textconv",
	}
	if parent == "" {
		args = append(args, "--root", oid)
	} else {
		args = append(args, parent, oid)
	}
	out, err := repo.Run(ctx, args...)
	if err != nil {
		return nil, err
	}
	return parseCommitChanges(out)
}

// parseCommitChanges reads NUL-delimited diff-tree name-status records. A
// record is "<status> NUL <path> NUL", and a rename or copy puts the source
// path before the destination path. The status is the change kind plus, for a
// rename or copy, the similarity score.
func parseCommitChanges(out []byte) ([]Change, error) {
	if len(out) == 0 {
		return nil, nil
	}
	if out[len(out)-1] != 0 {
		return nil, errors.New("gitread: commit changes: output is not NUL-terminated")
	}
	fields := strings.Split(string(out[:len(out)-1]), "\x00")

	var changes []Change
	for i := 0; i < len(fields); {
		status := fields[i]
		i++
		kind, hasSource, err := commitChangeKind(status)
		if err != nil {
			return nil, fmt.Errorf("gitread: commit changes: %w", err)
		}
		change := Change{Kind: kind, Comparison: string(Committed)}
		if hasSource {
			if len(fields)-i < 2 {
				return nil, fmt.Errorf("gitread: commit changes: status %q is followed by one path, want a source and a destination", status)
			}
			change.OldPath = fields[i]
			i++
		} else if len(fields)-i < 1 {
			return nil, fmt.Errorf("gitread: commit changes: status %q has no path", status)
		}
		change.Path = fields[i]
		i++
		if change.Path == "" || hasSource && change.OldPath == "" {
			return nil, fmt.Errorf("gitread: commit changes: status %q has an empty path", status)
		}
		changes = append(changes, change)
	}
	return changes, nil
}

// commitChangeKind maps a diff-tree name-status code to a change kind. It also
// reports whether the record carries a source path, which only a rename or a
// copy does.
func commitChangeKind(status string) (kind string, hasSource bool, err error) {
	if status == "" {
		return "", false, errors.New("empty status")
	}
	switch status[0] {
	case 'A':
		kind = "added"
	case 'M', 'T':
		kind = "modified"
	case 'D':
		kind = "deleted"
	case 'R':
		kind, hasSource = "renamed", true
	case 'C':
		kind, hasSource = "copied", true
	default:
		return "", false, fmt.Errorf("unknown status %q", status)
	}
	if !hasSource {
		if len(status) != 1 {
			return "", false, fmt.Errorf("unknown status %q", status)
		}
		return kind, false, nil
	}
	if len(status) == 1 {
		return "", false, fmt.Errorf("malformed status %q", status)
	}
	for _, c := range status[1:] {
		if c < '0' || c > '9' {
			return "", false, fmt.Errorf("malformed status %q", status)
		}
	}
	return kind, true, nil
}
