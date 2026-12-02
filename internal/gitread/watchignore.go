package gitread

import (
	"context"
	"fmt"
	"strings"
)

// IgnoredDirectories lists worktree directories that Git ignores and that hold
// no tracked entries.
//
// Each path is slash-separated and relative to the worktree root, without a
// trailing slash, so a file watcher can use the result as the set of
// directories to leave out of its recursive registration. An ignored file in a
// directory that is not itself ignored does not make that directory a prune
// point, and a directory holding a tracked file is never listed even when it is
// below an ignored parent or was force-added with git add -f.
//
// The listing is one git ls-files invocation with --exclude-standard, so the
// repository's own .gitignore files, .git/info/exclude and the configured
// global excludes apply exactly as they do for the rest of the viewer. Git
// reports directories that exist in the worktree now, so a directory that was
// removed is not part of the result. A bare repository has no worktree and
// returns no directories.
func (repo Repository) IgnoredDirectories(ctx context.Context) ([]string, error) {
	if repo.Bare {
		return nil, nil
	}
	out, err := repo.Run(ctx,
		"ls-files",
		"--others",
		"--ignored",
		"--exclude-standard",
		"--directory",
		"--full-name",
		"-z",
	)
	if err != nil {
		return nil, fmt.Errorf("gitread: list ignored directories: %w", err)
	}
	return parseIgnoredDirectories(out)
}

// parseIgnoredDirectories reads NUL-delimited ls-files --directory output.
// Git marks a directory record with a trailing slash; a record without one is
// an ignored file in a directory that is not itself ignored.
func parseIgnoredDirectories(out []byte) ([]string, error) {
	records, err := splitNULRecords(out, "ignored directories")
	if err != nil {
		return nil, err
	}

	var dirs []string
	for _, record := range records {
		dir, isDirectory := strings.CutSuffix(string(record), "/")
		if !isDirectory {
			continue
		}
		if dir == "" {
			return nil, fmt.Errorf("gitread: ignored directories: empty directory path")
		}
		dirs = append(dirs, dir)
	}
	return dirs, nil
}
