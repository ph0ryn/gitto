//go:build windows

package gitread

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Every open shares delete so that the viewer never stops an editor or Git from
// renaming or replacing a file that is being read.
const worktreeShareMode = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE

// worktreeOpenOptions opens the entry itself rather than following a reparse
// point. FILE_OPEN_REPARSE_POINT works on every supported Windows version for a
// single component, so no older-build fallback is needed.
const worktreeOpenOptions = windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT | windows.FILE_OPEN_FOR_BACKUP_INTENT

// validateWorktreePath rejects the characters and names that Windows gives a
// meaning beyond being part of a file name. A backslash is a separator, a colon
// starts a drive-relative path or an alternate data stream, and names such as
// NUL are devices.
func validateWorktreePath(relPath string) error {
	if strings.ContainsAny(relPath, `\:`) {
		return fmt.Errorf("%w: Windows separator or stream", errWorktreePath)
	}
	if !filepath.IsLocal(relPath) {
		return fmt.Errorf("%w: not a local Windows path", errWorktreePath)
	}
	return nil
}

// isWorktreeGitMetadata reports whether a component names Git metadata. Windows
// ignores trailing dots and spaces when it resolves a name, so .git. and .git
// (with a trailing space) reach the same entry as .git.
func isWorktreeGitMetadata(part string) bool {
	return strings.EqualFold(strings.TrimRight(part, ". "), ".git")
}

func readWorktreeFile(root, relPath string, parts []string, maxBytes int64) (WorktreeFile, error) {
	rootName, err := windows.UTF16PtrFromString(root)
	if err != nil {
		return WorktreeFile{}, worktreeOpenError(relPath, err)
	}
	rootHandle, err := windows.CreateFile(
		rootName,
		windows.FILE_LIST_DIRECTORY|windows.FILE_READ_ATTRIBUTES|windows.SYNCHRONIZE,
		worktreeShareMode,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return WorktreeFile{}, worktreeOpenError(relPath, err)
	}
	dirHandle := rootHandle
	defer func() { _ = windows.CloseHandle(dirHandle) }()

	var rootInfo windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(rootHandle, &rootInfo); err != nil {
		return WorktreeFile{}, worktreeOpenError(relPath, err)
	}
	if rootInfo.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return WorktreeFile{}, worktreeRejectError(relPath, errWorktreeSymlink)
	}
	if rootInfo.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		return WorktreeFile{}, worktreeRejectError(relPath, errWorktreeDirectory)
	}

	for _, part := range parts[:len(parts)-1] {
		nextHandle, err := openWorktreeComponent(dirHandle, part, windows.FILE_DIRECTORY_FILE)
		if err != nil {
			return WorktreeFile{}, worktreeOpenError(relPath, err)
		}
		var info windows.ByHandleFileInformation
		if err := windows.GetFileInformationByHandle(nextHandle, &info); err != nil {
			windows.CloseHandle(nextHandle)
			return WorktreeFile{}, worktreeOpenError(relPath, err)
		}
		if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			windows.CloseHandle(nextHandle)
			return WorktreeFile{}, worktreeRejectError(relPath, errWorktreeSymlink)
		}
		if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			windows.CloseHandle(nextHandle)
			return WorktreeFile{}, worktreeOpenError(relPath, fs.ErrNotExist)
		}
		_ = windows.CloseHandle(dirHandle)
		dirHandle = nextHandle
	}

	handle, err := openWorktreeComponent(dirHandle, parts[len(parts)-1], 0)
	if err != nil {
		return WorktreeFile{}, worktreeOpenError(relPath, err)
	}
	return readWorktreeHandle(handle, relPath, maxBytes)
}

// openWorktreeComponent opens exactly one component relative to an open parent
// directory. The name therefore never contains a separator, and
// FILE_OPEN_REPARSE_POINT keeps the kernel from following that component.
func openWorktreeComponent(dirHandle windows.Handle, name string, options uint32) (windows.Handle, error) {
	objectName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return 0, err
	}
	attributes := &windows.OBJECT_ATTRIBUTES{
		Length:        uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})),
		RootDirectory: dirHandle,
		ObjectName:    objectName,
		Attributes:    windows.OBJ_CASE_INSENSITIVE,
	}
	var handle windows.Handle
	err = windows.NtCreateFile(
		&handle,
		windows.FILE_GENERIC_READ|windows.FILE_READ_ATTRIBUTES|windows.SYNCHRONIZE,
		attributes,
		&windows.IO_STATUS_BLOCK{},
		nil,
		windows.FILE_ATTRIBUTE_NORMAL,
		worktreeShareMode,
		windows.FILE_OPEN,
		worktreeOpenOptions|options,
		0,
		0,
	)
	if err != nil {
		return 0, err
	}
	return handle, nil
}

// readWorktreeHandle inspects the opened handle and reads from it, so the type
// and the bytes always describe the same entry even if the name is replaced.
func readWorktreeHandle(handle windows.Handle, relPath string, maxBytes int64) (WorktreeFile, error) {
	fileType, err := windows.GetFileType(handle)
	if err != nil {
		windows.CloseHandle(handle)
		return WorktreeFile{}, worktreeOpenError(relPath, err)
	}
	if fileType != windows.FILE_TYPE_DISK {
		windows.CloseHandle(handle)
		return WorktreeFile{}, worktreeRejectError(relPath, errWorktreeSpecial)
	}

	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		windows.CloseHandle(handle)
		return WorktreeFile{}, worktreeOpenError(relPath, err)
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		target, err := readWorktreeSymlinkHandle(handle)
		windows.CloseHandle(handle)
		if err != nil {
			if errors.Is(err, errWorktreeSpecial) {
				return WorktreeFile{}, worktreeRejectError(relPath, errWorktreeSpecial)
			}
			return WorktreeFile{}, worktreeOpenError(relPath, err)
		}
		return worktreeSymlinkFile(target), nil
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		windows.CloseHandle(handle)
		return WorktreeFile{}, worktreeRejectError(relPath, errWorktreeDirectory)
	}

	file := os.NewFile(uintptr(handle), relPath)
	if file == nil {
		windows.CloseHandle(handle)
		return WorktreeFile{}, worktreeReadError(relPath, errors.New("file handle is not open"))
	}
	defer file.Close()
	size := int64(info.FileSizeHigh)<<32 | int64(info.FileSizeLow)
	out, err := readWorktreeContent(file, size, maxBytes)
	if err != nil {
		return WorktreeFile{}, worktreeReadError(relPath, err)
	}
	return out, nil
}

// readWorktreeSymlinkHandle reads the target of a symbolic link reparse point.
// A junction or any other reparse point is not a Git symlink and is rejected.
func readWorktreeSymlinkHandle(handle windows.Handle) ([]byte, error) {
	buffer := make([]byte, windows.MAXIMUM_REPARSE_DATA_BUFFER_SIZE)
	var returned uint32
	if err := windows.DeviceIoControl(
		handle,
		windows.FSCTL_GET_REPARSE_POINT,
		nil,
		0,
		&buffer[0],
		uint32(len(buffer)),
		&returned,
		nil,
	); err != nil {
		return nil, err
	}
	if returned < 8 {
		return nil, errors.New("reparse data is too short")
	}
	if binary.LittleEndian.Uint32(buffer[0:4]) != windows.IO_REPARSE_TAG_SYMLINK {
		return nil, errWorktreeSpecial
	}
	dataLength := int(binary.LittleEndian.Uint16(buffer[4:6]))
	if dataLength < 8 || 8+dataLength > int(returned) {
		return nil, errors.New("malformed symbolic link reparse data")
	}
	// The symbolic link buffer holds four offsets and a flags word before its
	// UTF-16 path buffer.
	data := buffer[8 : 8+dataLength]
	offset := int(binary.LittleEndian.Uint16(data[0:2]))
	length := int(binary.LittleEndian.Uint16(data[2:4]))
	path := data[8:]
	if offset%2 != 0 || length%2 != 0 || offset > len(path) || length > len(path)-offset {
		return nil, errors.New("malformed symbolic link target")
	}
	units := make([]uint16, (offset+length)/2)
	for i := range units {
		units[i] = binary.LittleEndian.Uint16(path[2*i:])
	}
	return []byte(normalizeWorktreeSymlinkTarget(windows.UTF16ToString(units[offset/2:]))), nil
}

// normalizeWorktreeSymlinkTarget removes the NT object-manager prefix from an
// absolute target, as os.Readlink does, so callers see a usable Windows path.
// A relative target and its separators are returned as stored.
func normalizeWorktreeSymlinkTarget(target string) string {
	rest, ok := strings.CutPrefix(target, `\??\`)
	if !ok {
		return target
	}
	if len(rest) >= 2 && rest[1] == ':' {
		return rest
	}
	if len(rest) >= 4 && strings.EqualFold(rest[:4], `UNC\`) {
		return `\\` + rest[4:]
	}
	return target
}

func worktreeOpenError(relPath string, err error) error {
	var status windows.NTStatus
	if errors.As(err, &status) {
		switch status {
		case windows.STATUS_OBJECT_NAME_NOT_FOUND,
			windows.STATUS_OBJECT_PATH_NOT_FOUND,
			windows.STATUS_NOT_A_DIRECTORY:
			// A parent component that is not a directory means no file can
			// exist at the path.
			return worktreeReadError(relPath, fmt.Errorf("%w: %w", fs.ErrNotExist, err))
		}
	}
	if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
		return worktreeReadError(relPath, fmt.Errorf("%w: %w", fs.ErrNotExist, err))
	}
	return worktreeReadError(relPath, err)
}
