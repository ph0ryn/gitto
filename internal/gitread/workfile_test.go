package gitread

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
)

// These tests read real files from a temporary worktree, because the point of
// the reader is what the filesystem does: which entry an open resolves, what a
// concurrent rename sees, and which file types are refused.

func TestReadWorktreeFileRejectsInvalidPath(t *testing.T) {
	repo := Repository{Root: t.TempDir()}
	type pathCase struct {
		name string
		path string
	}
	tests := []pathCase{
		{"empty", ""},
		{"absolute", "/etc/passwd"},
		{"parent", "../outside"},
		{"inner parent", "dir/../file"},
		{"dot", "./file"},
		{"double slash", "dir//file"},
		{"trailing slash", "dir/"},
		{"nul byte", "file\x00name"},
		{"git directory", ".git"},
		{"git metadata", ".git/config"},
		{"nested git directory", "sub/.git/HEAD"},
		{"git uppercase", ".GIT/config"},
		{"git last segment", "sub/.git"},
	}
	if runtime.GOOS == "windows" {
		tests = append(tests,
			pathCase{"backslash", `dir\file`},
			pathCase{"drive relative", `C:file`},
			pathCase{"alternate data stream", `file:stream`},
			pathCase{"reserved device name", `NUL`},
			pathCase{"git with trailing dot", `.git.`},
		)
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := repo.ReadWorktreeFile(test.path, 1<<20)
			if !errors.Is(err, errWorktreePath) {
				t.Fatalf("ReadWorktreeFile(%q) error = %v, want invalid path", test.path, err)
			}
			if errors.Is(err, fs.ErrNotExist) {
				t.Fatalf("ReadWorktreeFile(%q) reported an invalid path as missing: %v", test.path, err)
			}
		})
	}
}

func TestReadWorktreeFileRequiresWorktreeRoot(t *testing.T) {
	if _, err := (Repository{}).ReadWorktreeFile("file.txt", 1<<20); err == nil {
		t.Fatal("ReadWorktreeFile on a repository without a root succeeded")
	}

	root := t.TempDir()
	mustWriteWorktreeFile(t, root, "file.txt", []byte("content\n"))
	bare := Repository{Root: root, Bare: true}
	if _, err := bare.ReadWorktreeFile("file.txt", 1<<20); err == nil {
		t.Fatal("ReadWorktreeFile on a bare repository succeeded")
	}
}

func TestReadWorktreeFileRegular(t *testing.T) {
	root := t.TempDir()
	content := []byte("first line\nsecond line\n")
	mustWriteWorktreeFile(t, root, "dir/notes.txt", content)
	repo := Repository{Root: root}

	got := mustReadWorktreeFile(t, repo, "dir/notes.txt", 1<<20)
	checkWorktreeFile(t, got, WorktreeFileBlob, content, int64(len(content)), false)

	mustWriteWorktreeFile(t, root, "dir/empty.txt", nil)
	empty := mustReadWorktreeFile(t, repo, "dir/empty.txt", 1<<20)
	checkWorktreeFile(t, empty, WorktreeFileBlob, nil, 0, false)

	binary := []byte{0x00, 0xff, 'a', 0x00, '\n'}
	mustWriteWorktreeFile(t, root, "binary.bin", binary)
	checkWorktreeFile(t, mustReadWorktreeFile(t, repo, "binary.bin", 1<<20), WorktreeFileBlob, binary, int64(len(binary)), false)

	// The path keeps its exact case; it is never folded or cleaned.
	mustWriteWorktreeFile(t, root, "Dir/AbC.txt", []byte("mixed case\n"))
	checkWorktreeFile(t, mustReadWorktreeFile(t, repo, "Dir/AbC.txt", 1<<20), WorktreeFileBlob, []byte("mixed case\n"), int64(len("mixed case\n")), false)
}

func TestReadWorktreeFileTruncatesAtMaxBytes(t *testing.T) {
	root := t.TempDir()
	content := []byte("0123456789")
	mustWriteWorktreeFile(t, root, "digits.txt", content)
	repo := Repository{Root: root}

	tests := []struct {
		name      string
		maxBytes  int64
		want      []byte
		truncated bool
	}{
		{"larger limit", 1 << 20, content, false},
		{"exact limit", int64(len(content)), content, false},
		{"one byte short", int64(len(content)) - 1, content[:len(content)-1], true},
		{"zero limit", 0, nil, true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := mustReadWorktreeFile(t, repo, "digits.txt", test.maxBytes)
			checkWorktreeFile(t, got, WorktreeFileBlob, test.want, int64(len(content)), test.truncated)
		})
	}

	if _, err := repo.ReadWorktreeFile("digits.txt", -1); err == nil {
		t.Fatal("ReadWorktreeFile with a negative maximum size succeeded")
	}
}

func TestReadWorktreeFileMissing(t *testing.T) {
	root := t.TempDir()
	mustWriteWorktreeFile(t, root, "file.txt", []byte("content\n"))
	repo := Repository{Root: root}

	// A path whose parent is a file is missing too: no file can exist there.
	for _, path := range []string{"missing.txt", "missing/file.txt", "file.txt/child"} {
		_, err := repo.ReadWorktreeFile(path, 1<<20)
		if !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("ReadWorktreeFile(%q) error = %v, want not exist", path, err)
		}
	}
}

func TestReadWorktreeFileRejectsDirectory(t *testing.T) {
	root := t.TempDir()
	mustWriteWorktreeFile(t, root, "dir/sub/file.txt", []byte("content\n"))
	repo := Repository{Root: root}

	for _, path := range []string{"dir", "dir/sub"} {
		_, err := repo.ReadWorktreeFile(path, 1<<20)
		if !errors.Is(err, errWorktreeDirectory) {
			t.Fatalf("ReadWorktreeFile(%q) error = %v, want directory rejection", path, err)
		}
	}
}

func TestReadWorktreeFileRejectsSymlinkedRoot(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "root")
	mustWriteWorktreeFile(t, root, "file.txt", []byte("content\n"))
	link := filepath.Join(base, "root-link")
	mustSymlinkWorktree(t, root, link)

	repo := Repository{Root: link}
	if _, err := repo.ReadWorktreeFile("file.txt", 1<<20); err == nil {
		t.Fatal("ReadWorktreeFile through a symlinked root succeeded")
	}
}

func TestReadWorktreeFileFinalSymlink(t *testing.T) {
	root := t.TempDir()
	secret := []byte("target content\n")
	mustWriteWorktreeFile(t, root, "dir/target.txt", secret)
	outside := t.TempDir()
	mustWriteWorktreeFile(t, outside, "secret.txt", []byte("outside content\n"))

	mustSymlinkWorktree(t, "dir/target.txt", filepath.Join(root, "relative-link"))
	mustSymlinkWorktree(t, filepath.Join(root, "dir", "target.txt"), filepath.Join(root, "absolute-link"))
	mustSymlinkWorktree(t, outside, filepath.Join(root, "outside-link"))
	mustSymlinkWorktree(t, "missing.txt", filepath.Join(root, "dangling-link"))
	mustSymlinkWorktree(t, "dir", filepath.Join(root, "directory-link"))

	repo := Repository{Root: root}
	tests := []struct {
		path   string
		target string
	}{
		{"relative-link", "dir/target.txt"},
		{"dangling-link", "missing.txt"},
		{"directory-link", "dir"},
		{"outside-link", outside},
		{"absolute-link", filepath.Join(root, "dir", "target.txt")},
	}
	for _, test := range tests {
		t.Run(test.path, func(t *testing.T) {
			got := mustReadWorktreeFile(t, repo, test.path, 1<<20)
			if got.Kind != WorktreeFileSymlink {
				t.Fatalf("ReadWorktreeFile(%q).Kind = %q, want %q", test.path, got.Kind, WorktreeFileSymlink)
			}
			if bytes.Contains(got.Content, secret) || bytes.Contains(got.Content, []byte("outside content")) {
				t.Fatalf("ReadWorktreeFile(%q) read the link target instead of the link text", test.path)
			}
			if got.Size != int64(len(got.Content)) || got.Truncated {
				t.Fatalf("ReadWorktreeFile(%q) = size %d, truncated %v for %d content bytes", test.path, got.Size, got.Truncated, len(got.Content))
			}
			// Windows reports a reparse target with its own separators and an
			// absolute NT prefix, so only the Unix link text is asserted here.
			if runtime.GOOS != "windows" && string(got.Content) != test.target {
				t.Fatalf("ReadWorktreeFile(%q) content = %q, want %q", test.path, got.Content, test.target)
			}
		})
	}

	// maxBytes caps a file's content, not the value of a link.
	full := mustReadWorktreeFile(t, repo, "relative-link", 1<<20)
	small := mustReadWorktreeFile(t, repo, "relative-link", 4)
	if small.Truncated || small.Size != full.Size || !bytes.Equal(small.Content, full.Content) {
		t.Fatalf("symlink read with a small limit = %+v, want the whole link text %q", small, full.Content)
	}
}

func TestReadWorktreeFileRejectsIntermediateSymlink(t *testing.T) {
	root := t.TempDir()
	mustWriteWorktreeFile(t, root, "real/file.txt", []byte("inside\n"))
	mustWriteWorktreeFile(t, root, ".git/config", []byte("[core]\n"))
	outside := t.TempDir()
	mustWriteWorktreeFile(t, outside, "file.txt", []byte("outside\n"))

	mustSymlinkWorktree(t, "real", filepath.Join(root, "relative-link"))
	mustSymlinkWorktree(t, filepath.Join(root, "real"), filepath.Join(root, "absolute-link"))
	mustSymlinkWorktree(t, outside, filepath.Join(root, "escape"))
	// The path does not name .git itself; it reaches it through a symlink.
	mustSymlinkWorktree(t, ".git", filepath.Join(root, "git-link"))

	repo := Repository{Root: root}
	for _, path := range []string{
		"relative-link/file.txt",
		"absolute-link/file.txt",
		"escape/file.txt",
		"git-link/config",
	} {
		_, err := repo.ReadWorktreeFile(path, 1<<20)
		if !errors.Is(err, errWorktreeSymlink) {
			t.Fatalf("ReadWorktreeFile(%q) error = %v, want intermediate symlink rejection", path, err)
		}
	}
}

func TestReadWorktreeFileAtomicSave(t *testing.T) {
	root := t.TempDir()
	repo := Repository{Root: root}
	files, err := os.OpenRoot(root)
	if err != nil {
		t.Fatalf("open worktree root: %v", err)
	}
	defer files.Close()
	target := filepath.Join(root, "target.txt")
	if err := os.WriteFile(target, []byte("v1"), 0o644); err != nil {
		t.Fatalf("write %s: %v", target, err)
	}

	stop := make(chan struct{})
	failures := make(chan error, 4)
	var readers sync.WaitGroup
	defer func() {
		close(stop)
		readers.Wait()
		select {
		case err := <-failures:
			t.Error(err)
		default:
		}
	}()
	for i := 0; i < 4; i++ {
		readers.Add(1)
		go func() {
			defer readers.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				got, err := repo.ReadWorktreeFile("target.txt", 1<<20)
				if err != nil {
					failures <- fmt.Errorf("read during atomic save: %w", err)
					return
				}
				if got.Kind != WorktreeFileBlob || (string(got.Content) != "v1" && string(got.Content) != "v2") {
					failures <- fmt.Errorf("read during atomic save = %q (%s), want a complete v1 or v2", got.Content, got.Kind)
					return
				}
			}
		}()
	}

	for i := 0; i < 200; i++ {
		content := "v2"
		if i%2 == 0 {
			content = "v1"
		}
		temporary := fmt.Sprintf(".save-%d", i)
		if err := files.WriteFile(temporary, []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", temporary, err)
		}
		// On Windows Root.Rename requests POSIX replacement semantics,
		// allowing the old file to keep serving readers during the save.
		if err := files.Rename(temporary, "target.txt"); err != nil {
			t.Fatalf("rename over %s: %v", target, err)
		}
	}
}

func mustWriteWorktreeFile(t *testing.T, root, name string, content []byte) {
	t.Helper()
	path := filepath.Join(root, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("create directory for %s: %v", name, err)
	}
	if err := os.WriteFile(path, content, 0o644); err != nil {
		t.Fatalf("write %s: %v", name, err)
	}
}

func mustSymlinkWorktree(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("create symlink %s -> %s: %v", link, target, err)
		}
		t.Fatalf("create symlink %s -> %s: %v", link, target, err)
	}
}

func mustReadWorktreeFile(t *testing.T, repo Repository, path string, maxBytes int64) WorktreeFile {
	t.Helper()
	got, err := repo.ReadWorktreeFile(path, maxBytes)
	if err != nil {
		t.Fatalf("ReadWorktreeFile(%q, %d): %v", path, maxBytes, err)
	}
	return got
}

func checkWorktreeFile(t *testing.T, got WorktreeFile, kind string, content []byte, size int64, truncated bool) {
	t.Helper()
	if got.Kind != kind {
		t.Fatalf("Kind = %q, want %q", got.Kind, kind)
	}
	if !bytes.Equal(got.Content, content) {
		t.Fatalf("Content = %q, want %q", got.Content, content)
	}
	if got.Size != size {
		t.Fatalf("Size = %d, want %d", got.Size, size)
	}
	if got.Truncated != truncated {
		t.Fatalf("Truncated = %v, want %v", got.Truncated, truncated)
	}
}
