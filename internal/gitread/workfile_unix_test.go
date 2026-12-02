//go:build unix

package gitread

import (
	"bytes"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestReadWorktreeFileKeepsUnixNames(t *testing.T) {
	root := t.TempDir()
	repo := Repository{Root: root}
	for _, name := range []string{`back\slash.txt`, `colon:name.txt`, `NUL`} {
		content := []byte("content of " + name + "\n")
		mustWriteWorktreeFile(t, root, name, content)
		checkWorktreeFile(t, mustReadWorktreeFile(t, repo, name, 1<<20), WorktreeFileBlob, content, int64(len(content)), false)
	}
}

func TestReadWorktreeFileClosesDescriptorsOnFailedTraversal(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "directory"), 0o755); err != nil {
		t.Fatal(err)
	}
	countDescriptors := func() int {
		count := 0
		for fd := range 256 {
			if _, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0); err == nil {
				count++
			}
		}
		return count
	}
	before := countDescriptors()
	repo := Repository{Root: root}
	for range 20 {
		if _, err := repo.ReadWorktreeFile("directory/absent/file", 1024); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("missing intermediate directory: %v", err)
		}
	}
	if after := countDescriptors(); after > before {
		t.Fatalf("descriptor count grew from %d to %d", before, after)
	}
}

func TestReadWorktreeFileRejectsSpecialFiles(t *testing.T) {
	root := t.TempDir()
	repo := Repository{Root: root}

	fifo := filepath.Join(root, "fifo")
	if err := unix.Mkfifo(fifo, 0o600); err != nil {
		t.Fatalf("create FIFO: %v", err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := repo.ReadWorktreeFile("fifo", 1<<20)
		done <- err
	}()
	select {
	case err := <-done:
		if !errors.Is(err, errWorktreeSpecial) {
			t.Fatalf("ReadWorktreeFile(fifo) error = %v, want special file rejection", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ReadWorktreeFile(fifo) blocked on a FIFO without a writer")
	}

	// A Unix socket path must fit in the short sockaddr_un buffer, so it gets
	// its own small temporary directory instead of the nested test directory.
	socketRoot, err := os.MkdirTemp("", "g")
	if err != nil {
		t.Fatalf("create socket directory: %v", err)
	}
	t.Cleanup(func() { os.RemoveAll(socketRoot) })
	listener, err := net.Listen("unix", filepath.Join(socketRoot, "s"))
	if err != nil {
		t.Fatalf("create Unix socket: %v", err)
	}
	defer listener.Close()
	socketRepo := Repository{Root: socketRoot}
	if _, err := socketRepo.ReadWorktreeFile("s", 1<<20); !errors.Is(err, errWorktreeSpecial) {
		t.Fatalf("ReadWorktreeFile(socket) error = %v, want special file rejection", err)
	}

	// A final symlink is read as its link text without opening the target, so
	// a symlink to a FIFO must return immediately.
	mustSymlinkWorktree(t, "fifo", filepath.Join(root, "fifo-link"))
	got := mustReadWorktreeFile(t, repo, "fifo-link", 1<<20)
	if got.Kind != WorktreeFileSymlink || string(got.Content) != "fifo" {
		t.Fatalf("ReadWorktreeFile(fifo-link) = %+v, want symlink text %q", got, "fifo")
	}
}

func TestReadWorktreeFileRejectsSymlinkToFileAsParent(t *testing.T) {
	root := t.TempDir()
	mustWriteWorktreeFile(t, root, "file.txt", []byte("content\n"))
	mustSymlinkWorktree(t, "file.txt", filepath.Join(root, "file-link"))
	repo := Repository{Root: root}

	if _, err := repo.ReadWorktreeFile("file-link/child", 1<<20); !errors.Is(err, errWorktreeSymlink) {
		t.Fatalf("ReadWorktreeFile(file-link/child) error = %v, want intermediate symlink rejection", err)
	}
}

func TestReadWorktreeFileAtomicSymlinkSwap(t *testing.T) {
	root := t.TempDir()
	repo := Repository{Root: root}
	entry := filepath.Join(root, "entry")
	const regular = "regular contents\n"
	const linkText = "link-target"
	if err := os.WriteFile(entry, []byte(regular), 0o644); err != nil {
		t.Fatalf("write %s: %v", entry, err)
	}

	stop := make(chan struct{})
	failures := make(chan error, 4)
	var readers sync.WaitGroup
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
				got, err := repo.ReadWorktreeFile("entry", 1<<20)
				if err != nil {
					failures <- fmt.Errorf("read during symlink swap: %w", err)
					return
				}
				switch got.Kind {
				case WorktreeFileBlob:
					if string(got.Content) != regular {
						failures <- fmt.Errorf("read during symlink swap returned blob %q", got.Content)
						return
					}
				case WorktreeFileSymlink:
					if string(got.Content) != linkText {
						failures <- fmt.Errorf("read during symlink swap returned link text %q", got.Content)
						return
					}
				default:
					failures <- fmt.Errorf("read during symlink swap returned kind %q", got.Kind)
					return
				}
			}
		}()
	}

	for i := 0; i < 200; i++ {
		temporary := filepath.Join(root, fmt.Sprintf(".swap-%d", i))
		if i%2 == 0 {
			if err := os.WriteFile(temporary, []byte(regular), 0o644); err != nil {
				t.Fatalf("write %s: %v", temporary, err)
			}
		} else if err := os.Symlink(linkText, temporary); err != nil {
			t.Fatalf("create symlink %s: %v", temporary, err)
		}
		if err := os.Rename(temporary, entry); err != nil {
			t.Fatalf("rename over %s: %v", entry, err)
		}
	}
	close(stop)
	readers.Wait()

	select {
	case err := <-failures:
		t.Fatal(err)
	default:
	}
}

func TestReadWorktreeFileFinalSymlinkKeepsUnixText(t *testing.T) {
	root := t.TempDir()
	mustWriteWorktreeFile(t, root, "target.txt", []byte("content\n"))
	mustSymlinkWorktree(t, "target.txt", filepath.Join(root, "link"))
	repo := Repository{Root: root}

	got := mustReadWorktreeFile(t, repo, "link", 1<<20)
	if !bytes.Equal(got.Content, []byte("target.txt")) {
		t.Fatalf("ReadWorktreeFile(link).Content = %q, want %q", got.Content, "target.txt")
	}
}
