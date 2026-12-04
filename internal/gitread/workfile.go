package gitread

import (
	"errors"
	"fmt"
	"io"
	"math"
	"strings"
)

// Worktree file kinds reported by [Repository.ReadWorktreeFile].
const (
	// WorktreeFileBlob is the content of a regular file in the worktree.
	WorktreeFileBlob = "blob"
	// WorktreeFileSymlink is the text of a symbolic link in the worktree.
	WorktreeFileSymlink = "symlink"
)

// WorktreeFile is one entry of the worktree read without following symlinks.
//
// Kind is [WorktreeFileBlob] for a regular file or [WorktreeFileSymlink] for a
// symbolic link. Content is at most the requested number of regular file bytes,
// or the complete link text. A symbolic link is never resolved, so its Content
// is the text stored in the entry, not the target's content.
//
// Size is the complete size of the regular file or link text, even when a
// regular file's Content is cut short. Truncated reports that Content holds only
// a prefix of a regular file; link text is never truncated.
type WorktreeFile struct {
	Kind      string `json:"kind"`
	Content   []byte `json:"content"`
	Size      int64  `json:"size"`
	Truncated bool   `json:"truncated"`
}

// Rejections of a worktree read. The caller treats a missing entry with
// fs.ErrNotExist; these identify the other ways an existing entry is refused.
var (
	errWorktreePath      = errors.New("gitread: invalid worktree path")
	errWorktreeSymlink   = errors.New("gitread: symlink in worktree path")
	errWorktreeDirectory = errors.New("gitread: worktree path is a directory")
	errWorktreeSpecial   = errors.New("gitread: worktree path is not a regular file or symlink")
)

// ReadWorktreeFile reads one file of the worktree without leaving Root or
// following any symbolic link.
//
// relPath is a slash-separated path relative to Root, such as "src/main.go".
// It is used as written, so its case is preserved. A path that is absolute or
// has an empty, "." or ".." component is rejected, as is a path with a .git
// component in any case: Git metadata is read through Git, not as a worktree
// file. On Windows a backslash, a colon or a reserved device name is rejected
// too; on Unix those characters are ordinary parts of a file name.
//
// Only a regular file or a symbolic link is read. A directory, FIFO, socket or
// device is an error, and a symbolic link in a parent directory is an error
// rather than being followed. A final symbolic link is read as its link text
// and its target is never opened, so the link may point outside Root or be
// dangling. A missing entry is reported as an error wrapping fs.ErrNotExist,
// which a caller uses to treat the file as deleted.
//
// At most maxBytes bytes of a regular file's Content are returned. A larger
// file is truncated and reported with Truncated set, while Size keeps the
// complete size. A symbolic link's text is returned whole because it is the
// value of the entry, not a prefix of a file. A negative maxBytes is an error.
//
// The path is resolved component by component from an open root, so a
// concurrent save that replaces an entry by rename is read as either the old or
// the new entry, never as a mixture of both.
func (r Repository) ReadWorktreeFile(relPath string, maxBytes int64) (WorktreeFile, error) {
	if maxBytes < 0 {
		return WorktreeFile{}, fmt.Errorf("gitread: read worktree file %q: negative maximum size %d", relPath, maxBytes)
	}
	return r.readWorktree(relPath, func(file io.Reader, size int64) (WorktreeFile, error) {
		return readWorktreeContent(file, size, maxBytes)
	})
}

type worktreeContentReader func(io.Reader, int64) (WorktreeFile, error)

// readWorktree provides a safe file handle to the regular-file reader.
// Symlinks still return the link text through WorktreeFile.
func (r Repository) readWorktree(relPath string, read worktreeContentReader) (WorktreeFile, error) {
	if r.Root == "" {
		return WorktreeFile{}, errors.New("gitread: read worktree file: repository has no root")
	}
	if r.Bare {
		return WorktreeFile{}, fmt.Errorf("gitread: read worktree file %q: repository has no worktree", relPath)
	}
	parts, err := splitWorktreePath(relPath)
	if err != nil {
		return WorktreeFile{}, worktreeReadError(relPath, err)
	}
	return readWorktreeFile(r.Root, relPath, parts, read)
}

// splitWorktreePath checks that relPath is a relative slash-separated path
// inside the worktree and returns its components. The path is not cleaned, so
// the exact spelling of every component reaches the filesystem.
func splitWorktreePath(relPath string) ([]string, error) {
	if relPath == "" {
		return nil, fmt.Errorf("%w: empty path", errWorktreePath)
	}
	if strings.IndexByte(relPath, 0) >= 0 {
		return nil, fmt.Errorf("%w: NUL byte", errWorktreePath)
	}
	if err := validateWorktreePath(relPath); err != nil {
		return nil, err
	}
	parts := strings.Split(relPath, "/")
	for _, part := range parts {
		switch part {
		case "":
			return nil, fmt.Errorf("%w: empty component", errWorktreePath)
		case ".", "..":
			return nil, fmt.Errorf("%w: %q component", errWorktreePath, part)
		}
		if isWorktreeGitMetadata(part) {
			return nil, fmt.Errorf("%w: .git component", errWorktreePath)
		}
	}
	return parts, nil
}

// readWorktreeContent reads at most maxBytes+1 bytes, which is enough to tell
// that a regular file is longer than the caller asked for. size is the file
// size reported when it was opened.
func readWorktreeContent(r io.Reader, size, maxBytes int64) (WorktreeFile, error) {
	content, err := io.ReadAll(io.LimitReader(r, worktreeReadLimit(maxBytes)))
	if err != nil {
		return WorktreeFile{}, err
	}
	if int64(len(content)) > maxBytes {
		if size < int64(len(content)) {
			size = int64(len(content))
		}
		return WorktreeFile{
			Kind:      WorktreeFileBlob,
			Content:   content[:maxBytes],
			Size:      size,
			Truncated: true,
		}, nil
	}
	return WorktreeFile{Kind: WorktreeFileBlob, Content: content, Size: int64(len(content))}, nil
}

// worktreeSymlinkFile returns the link text whole. maxBytes applies to regular
// file content, not to the value of a link.
func worktreeSymlinkFile(target []byte) WorktreeFile {
	return WorktreeFile{Kind: WorktreeFileSymlink, Content: target, Size: int64(len(target))}
}

// worktreeReadLimit is the number of bytes to read to tell a complete file from
// a truncated one.
func worktreeReadLimit(maxBytes int64) int64 {
	if maxBytes == math.MaxInt64 {
		return maxBytes
	}
	return maxBytes + 1
}

func worktreeReadError(relPath string, err error) error {
	return fmt.Errorf("gitread: read worktree file %q: %w", relPath, err)
}

func worktreeRejectError(relPath string, reason error) error {
	return fmt.Errorf("gitread: read worktree file %q: %w", relPath, reason)
}
