package gitread

import (
	"context"
	"fmt"
	"strings"
)

// Comparison names the two versions a change is read between. A partially
// staged file has one entry per applicable side.
const (
	comparisonStaged    = "staged"    // HEAD → index
	comparisonUnstaged  = "unstaged"  // index → worktree
	comparisonConflict  = "conflict"  // unmerged index entries
	comparisonUntracked = "untracked" // empty → worktree
)

// Change is one file entry of a worktree status, split by comparison side. A
// path staged and then edited again is two changes with the same Path.
//
// OldPath is set only for Kind renamed or copied, where it names the source.
// Kind is one of added, modified, deleted, renamed, copied, conflicted or
// untracked.
type Change struct {
	Path       string `json:"path"`
	OldPath    string `json:"oldPath,omitempty"`
	Kind       string `json:"kind"`
	Comparison string `json:"comparison"`
}

// Status lists the worktree's changes relative to HEAD and the index.
//
// Each comparison side is reported separately, so a partially staged file is
// two changes. Untracked files are listed individually and ignored files are
// omitted. A merge conflict is one change even though the index holds several
// stages, and an unborn HEAD reports staged additions instead of failing.
func (repo Repository) Status(ctx context.Context) ([]Change, error) {
	out, err := repo.Run(ctx,
		"status",
		"--porcelain=v2",
		"-z",
		"--untracked-files=all",
		"--find-renames",
	)
	if err != nil {
		return nil, err
	}
	return parseStatus(out)
}

// parseStatus reads NUL-delimited porcelain v2 output. Records are one per
// field except a rename or copy, whose original path follows the record as its
// own NUL-terminated field.
func parseStatus(out []byte) ([]Change, error) {
	fields := strings.Split(string(out), "\x00")
	var changes []Change

	for i := 0; i < len(fields); i++ {
		field := fields[i]
		if field == "" {
			continue
		}

		switch field[0] {
		case '1':
			parts := strings.SplitN(field, " ", 9)
			if len(parts) != 9 {
				return nil, fmt.Errorf("gitread: status: malformed ordinary record %q", field)
			}
			sideChanges, err := sideChanges(parts[1], parts[8], "")
			if err != nil {
				return nil, err
			}
			changes = append(changes, sideChanges...)

		case '2':
			parts := strings.SplitN(field, " ", 10)
			if len(parts) != 10 {
				return nil, fmt.Errorf("gitread: status: malformed rename record %q", field)
			}
			i++
			if i == len(fields) || fields[i] == "" {
				return nil, fmt.Errorf("gitread: status: rename record %q has no original path", field)
			}
			sideChanges, err := sideChanges(parts[1], parts[9], fields[i])
			if err != nil {
				return nil, err
			}
			changes = append(changes, sideChanges...)

		case 'u':
			parts := strings.SplitN(field, " ", 11)
			if len(parts) != 11 {
				return nil, fmt.Errorf("gitread: status: malformed unmerged record %q", field)
			}
			changes = append(changes, Change{
				Path:       parts[10],
				Kind:       "conflicted",
				Comparison: comparisonConflict,
			})

		case '?':
			path, err := recordPath(field)
			if err != nil {
				return nil, err
			}
			changes = append(changes, Change{
				Path:       path,
				Kind:       "untracked",
				Comparison: comparisonUntracked,
			})

		case '!':
			// Ignored files are not part of the view.

		case '#':
			// Branch headers; requested only with --branch.

		default:
			return nil, fmt.Errorf("gitread: status: unknown record %q", field)
		}
	}
	return changes, nil
}

// sideChanges maps the two status letters of an ordinary, rename or copy
// record to one change per changed side. oldPath is empty for ordinary
// records and the source path for renames and copies.
func sideChanges(xy, path, oldPath string) ([]Change, error) {
	if len(xy) != 2 {
		return nil, fmt.Errorf("gitread: status: malformed XY %q for %q", xy, path)
	}
	sides := [...]struct {
		status     byte
		comparison string
	}{
		{xy[0], comparisonStaged},
		{xy[1], comparisonUnstaged},
	}

	changes := make([]Change, 0, len(sides))
	for _, side := range sides {
		kind, ok, err := kindOf(side.status)
		if err != nil {
			return nil, fmt.Errorf("gitread: status: %q: %w", path, err)
		}
		if !ok {
			continue
		}
		change := Change{Path: path, Kind: kind, Comparison: side.comparison}
		if kind == "renamed" || kind == "copied" {
			change.OldPath = oldPath
		}
		changes = append(changes, change)
	}
	return changes, nil
}

// kindOf maps a porcelain status letter to a change kind. ok is false for an
// unchanged side.
func kindOf(status byte) (kind string, ok bool, err error) {
	switch status {
	case '.':
		return "", false, nil
	case 'M', 'T':
		return "modified", true, nil
	case 'A':
		return "added", true, nil
	case 'D':
		return "deleted", true, nil
	case 'R':
		return "renamed", true, nil
	case 'C':
		return "copied", true, nil
	}
	return "", false, fmt.Errorf("unknown status %q", status)
}

// recordPath returns the path of an untracked record, which has no fields
// before it.
func recordPath(field string) (string, error) {
	if len(field) < 3 {
		return "", fmt.Errorf("gitread: status: malformed record %q", field)
	}
	return field[2:], nil
}
