//go:build unix

package gitread

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

// validateWorktreePath accepts every byte that a Unix file name can hold. A
// backslash, a colon and names such as NUL are ordinary characters here.
func validateWorktreePath(string) error {
	return nil
}

// isWorktreeGitMetadata reports whether a component names Git metadata. Unix
// file names are case-sensitive, but Git itself treats .git case-insensitively
// on the case-insensitive filesystems Unix-like systems can mount.
func isWorktreeGitMetadata(part string) bool {
	return strings.EqualFold(part, ".git")
}

func readWorktreeFile(root, relPath string, parts []string, read worktreeContentReader) (WorktreeFile, error) {
	rootFD, err := openWorktreeDir(unix.AT_FDCWD, root)
	if err != nil {
		return WorktreeFile{}, worktreeOpenError(relPath, err)
	}
	dirFD := rootFD
	defer func() { _ = unix.Close(dirFD) }()
	for _, part := range parts[:len(parts)-1] {
		nextFD, err := openWorktreeDir(dirFD, part)
		if err != nil {
			return WorktreeFile{}, worktreeComponentError(dirFD, part, relPath, err)
		}
		_ = unix.Close(dirFD)
		dirFD = nextFD
	}

	return readWorktreeLeaf(dirFD, parts[len(parts)-1], relPath, read)
}

// openWorktreeDir opens one directory component without following a symlink.
// O_DIRECTORY makes a non-directory fail in the kernel, so a regular file
// cannot be mistaken for a directory while the path is walked.
func openWorktreeDir(dirFD int, name string) (int, error) {
	return openatRetry(dirFD, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC)
}

// readWorktreeLeaf opens the last component with O_NOFOLLOW. The descriptor it
// gets back describes exactly the entry that was opened, so a later rename of
// that name cannot change what is read. O_NONBLOCK stops a FIFO without a
// writer from blocking the open; the file type is checked before any read.
func readWorktreeLeaf(dirFD int, leaf, relPath string, read worktreeContentReader) (WorktreeFile, error) {
	flags := unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_CLOEXEC
	for attempt := 0; ; attempt++ {
		fd, err := openatRetry(dirFD, leaf, flags)
		if err != nil {
			if !isWorktreeSymlinkOpenError(err) {
				return WorktreeFile{}, worktreeOpenError(relPath, err)
			}
			target, linkErr := readlinkatRetry(dirFD, leaf)
			if linkErr == nil {
				return worktreeSymlinkFile(target), nil
			}
			if errors.Is(linkErr, unix.EINVAL) && attempt == 0 {
				// The entry stopped being a symlink between the two calls.
				continue
			}
			return WorktreeFile{}, worktreeOpenError(relPath, linkErr)
		}
		return readWorktreeOpenFile(fd, relPath, read)
	}
}

// readWorktreeOpenFile checks the type of the entry it opened and reads only a
// regular file. The type comes from the descriptor, not from the path, so a
// concurrent replacement cannot make a special file look regular.
func readWorktreeOpenFile(fd int, relPath string, read worktreeContentReader) (WorktreeFile, error) {
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		unix.Close(fd)
		return WorktreeFile{}, worktreeOpenError(relPath, err)
	}
	switch st.Mode & unix.S_IFMT {
	case unix.S_IFREG:
		file := os.NewFile(uintptr(fd), relPath)
		if file == nil {
			unix.Close(fd)
			return WorktreeFile{}, worktreeReadError(relPath, errors.New("file descriptor is not open"))
		}
		defer file.Close()
		out, err := read(file, st.Size)
		if err != nil {
			return WorktreeFile{}, worktreeReadError(relPath, err)
		}
		return out, nil
	case unix.S_IFDIR:
		unix.Close(fd)
		return WorktreeFile{}, worktreeRejectError(relPath, errWorktreeDirectory)
	default:
		unix.Close(fd)
		return WorktreeFile{}, worktreeRejectError(relPath, errWorktreeSpecial)
	}
}

// worktreeComponentError distinguishes a symbolic link from a non-directory
// component. Linux reports ELOOP for the link, while macOS reports ENOTDIR for
// both a link and a regular file, so the entry is checked once more only to
// classify the failure. The open already refused to follow it.
func worktreeComponentError(dirFD int, name, relPath string, err error) error {
	if errors.Is(err, unix.ENOTDIR) || isWorktreeSymlinkOpenError(err) {
		if _, linkErr := unix.Readlinkat(dirFD, name, make([]byte, 1)); linkErr == nil {
			return worktreeRejectError(relPath, errWorktreeSymlink)
		}
	}
	return worktreeOpenError(relPath, err)
}

func openatRetry(dirFD int, name string, flags int) (int, error) {
	for {
		fd, err := unix.Openat(dirFD, name, flags, 0)
		if !errors.Is(err, unix.EINTR) {
			return fd, err
		}
	}
}

// readlinkatRetry reads the link text, growing the buffer until the kernel
// returns less than its size. A link target is short, so the loop is bounded.
func readlinkatRetry(dirFD int, name string) ([]byte, error) {
	buffer := make([]byte, 256)
	for {
		n, err := unix.Readlinkat(dirFD, name, buffer)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if n < len(buffer) {
			return buffer[:n], nil
		}
		if len(buffer) >= 1<<16 {
			return nil, unix.ENAMETOOLONG
		}
		buffer = make([]byte, len(buffer)*2)
	}
}

// isWorktreeSymlinkOpenError reports the errors an open of a symbolic link
// produces when O_NOFOLLOW is set. Linux and the BSDs spell it differently.
func isWorktreeSymlinkOpenError(err error) bool {
	return errors.Is(err, unix.ELOOP) || errors.Is(err, unix.EMLINK)
}

func worktreeOpenError(relPath string, err error) error {
	switch {
	case errors.Is(err, unix.ENOENT), errors.Is(err, unix.ENOTDIR):
		// A parent component that is not a directory means no such file can
		// exist at the path, so a deleted file stays a deletion.
		return worktreeReadError(relPath, fmt.Errorf("%w: %w", fs.ErrNotExist, err))
	case errors.Is(err, unix.ELOOP), errors.Is(err, unix.EMLINK):
		return worktreeRejectError(relPath, errWorktreeSymlink)
	case errors.Is(err, unix.ENXIO), errors.Is(err, unix.ENODEV),
		errors.Is(err, unix.ENOTSUP), errors.Is(err, unix.EOPNOTSUPP):
		// Opening a socket or a device node itself fails this way.
		return worktreeRejectError(relPath, errWorktreeSpecial)
	default:
		return worktreeReadError(relPath, err)
	}
}
