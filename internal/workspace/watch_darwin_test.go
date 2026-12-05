package workspace

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/fsnotify/fsnotify"
)

func TestMonitorIgnoresRepeatedReadMetadataAndReportsModeChange(t *testing.T) {
	repo := newWorktreeFixture(t)
	path := filepath.Join(repo.root, "notes.txt")
	writeFile(t, path, "notes")
	m := newTestMonitor(t)
	updates, cancel, err := m.Subscribe(repo.target())
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()

	metadata := fsnotify.Event{Name: path, Op: fsnotify.Chmod}
	m.record(metadata)
	waitGeneration(t, updates, 1)
	m.record(metadata)
	select {
	case update := <-updates:
		t.Fatalf("repeated metadata event triggered an update: %+v", update)
	case <-time.After(4 * coalesceQuiet):
	}

	if err := os.Chmod(path, 0o755); err != nil {
		t.Fatal(err)
	}
	m.record(metadata)
	waitGeneration(t, updates, 2)
}
