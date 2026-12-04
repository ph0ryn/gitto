package gitread

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"strconv"
	"strings"
)

type LineStats struct {
	Additions int  `json:"additions"`
	Deletions int  `json:"deletions"`
	Binary    bool `json:"binary,omitempty"`
}

// ChangeStats indexes line counts by comparison and destination path.
type ChangeStats map[string]map[string]LineStats

// WorkingChangeStats reads each status side in bulk. Git's unstaged numstat
// includes the worktree comparison for conflicts, using index stage 2.
func (repo Repository) WorkingChangeStats(ctx context.Context, changes []Change) (ChangeStats, error) {
	sides := make(map[string][]string)
	for _, change := range changes {
		sides[change.Comparison] = append(sides[change.Comparison], change.Path)
	}
	stats := make(ChangeStats)
	if len(sides[comparisonStaged]) > 0 {
		staged, err := repo.numstat(ctx, "diff", "--cached")
		if err != nil {
			return nil, err
		}
		stats[comparisonStaged] = staged
	}
	if len(sides[comparisonUnstaged])+len(sides[comparisonConflict]) > 0 {
		unstaged, err := repo.numstat(ctx, "diff")
		if err != nil {
			return nil, err
		}
		conflicts := make(map[string]LineStats, len(sides[comparisonConflict]))
		for _, path := range sides[comparisonConflict] {
			if lines, ok := unstaged[path]; ok {
				conflicts[path] = lines
				delete(unstaged, path)
			}
		}
		stats[comparisonUnstaged] = unstaged
		stats[comparisonConflict] = conflicts
	}
	if paths := sides[comparisonUntracked]; len(paths) > 0 {
		untracked := make(map[string]LineStats, len(paths))
		for _, path := range paths {
			if strings.HasSuffix(path, "/") {
				// Status can list an embedded repository as one entry.
				continue
			}
			lines, err := repo.untrackedStats(ctx, path)
			if errors.Is(err, fs.ErrNotExist) || errors.Is(err, errWorktreeDirectory) {
				// The entry changed since status listed it.
				continue
			}
			if err != nil {
				return nil, err
			}
			untracked[path] = lines
		}
		stats[comparisonUntracked] = untracked
	}
	return stats, nil
}

// CommitStats uses the same first-parent and root comparisons as CommitChanges.
func (repo Repository) CommitStats(ctx context.Context, oid string) (ChangeStats, error) {
	parent, err := repo.FirstParent(ctx, oid)
	if errors.Is(err, ErrParentUnavailable) {
		return ChangeStats{}, nil
	}
	if err != nil {
		return nil, err
	}
	revisions := []string{parent, oid}
	if parent == "" {
		revisions[0] = "--root"
	}
	args := append([]string{"-r", "--no-commit-id"}, revisions...)
	lines, err := repo.numstat(ctx, "diff-tree", args...)
	if err != nil {
		return nil, err
	}
	return ChangeStats{string(Committed): lines}, nil
}

func (repo Repository) numstat(ctx context.Context, command string, options ...string) (map[string]LineStats, error) {
	args := []string{command, "--numstat", "-z", "--find-renames", "--submodule=short", "--no-ext-diff", "--no-textconv"}
	out, err := repo.Run(ctx, append(args, options...)...)
	if err != nil {
		return nil, err
	}
	return parseNumstat(string(out))
}

func parseNumstat(out string) (map[string]LineStats, error) {
	stats := make(map[string]LineStats)
	for out != "" {
		record, next, ok := strings.Cut(out, "\x00")
		fields := strings.SplitN(record, "\t", 3)
		if !ok || len(fields) != 3 {
			return nil, fmt.Errorf("gitread: malformed numstat record %q", record)
		}
		out = next
		path := fields[2]
		if path == "" {
			// Git prefixes rename/copy paths with an extra NUL, then emits the
			// old and new names as separate fields.
			oldPath, rest, hasOld := strings.Cut(out, "\x00")
			path, out, ok = strings.Cut(rest, "\x00")
			if !hasOld || !ok || oldPath == "" || path == "" {
				return nil, errors.New("gitread: malformed numstat rename or copy")
			}
		}
		if fields[0] == "-" && fields[1] == "-" {
			stats[path] = LineStats{Binary: true}
			continue
		}
		additions, addErr := strconv.Atoi(fields[0])
		deletions, delErr := strconv.Atoi(fields[1])
		if addErr != nil || delErr != nil || additions < 0 || deletions < 0 {
			return nil, fmt.Errorf("gitread: invalid numstat counts in %q", record)
		}
		// For an unmerged path Git prints the unmerged marker (0/0) first,
		// then the actual worktree counts when that comparison is available.
		stats[path] = LineStats{Additions: additions, Deletions: deletions}
	}
	return stats, nil
}

func (repo Repository) untrackedStats(ctx context.Context, path string) (LineStats, error) {
	var stats LineStats
	file, err := repo.readWorktree(path, func(reader io.Reader, _ int64) (WorktreeFile, error) {
		var err error
		stats, err = countNewFileLines(ctx, reader)
		return WorktreeFile{}, err
	})
	if err == nil && file.Kind == WorktreeFileSymlink {
		return countNewFileLines(ctx, bytes.NewReader(file.Content))
	}
	return stats, err
}

func countNewFileLines(ctx context.Context, reader io.Reader) (LineStats, error) {
	// Git's default binary detection checks the first 8000 bytes for NUL.
	var buffer [8000]byte
	count, err := io.ReadFull(reader, buffer[:])
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return LineStats{}, err
	}
	if bytes.IndexByte(buffer[:count], 0) >= 0 {
		return LineStats{Binary: true}, nil
	}

	lines := 0
	var last byte = '\n'
	for {
		if err := ctx.Err(); err != nil {
			return LineStats{}, err
		}
		if count > 0 {
			lines += bytes.Count(buffer[:count], []byte{'\n'})
			last = buffer[count-1]
		}
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			break
		}
		count, err = reader.Read(buffer[:])
		if err != nil && err != io.EOF {
			return LineStats{}, err
		}
	}
	if last != '\n' {
		lines++
	}
	return LineStats{Additions: lines}, nil
}
