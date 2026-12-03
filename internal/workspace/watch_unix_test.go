//go:build unix

package workspace

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestMonitorReportsRegistrationErrorWithGeneration(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("directory permissions do not apply to root")
	}
	repo := newWorktreeFixture(t)

	m := newTestMonitor(t)
	target := repo.target()
	updates, cancel, err := m.Subscribe(target)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer cancel()
	before := m.Generation(target)

	// A directory that cannot be read fails the recursive registration of the
	// directory it appears in.
	unreadable := filepath.Join(repo.root, "unreadable")
	if err := os.Mkdir(unreadable, 0o000); err != nil {
		t.Fatalf("create unreadable directory: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(unreadable, 0o755) })

	// The registration error and the generation it happened at arrive as one
	// update, so a newer update cannot hide the failure.
	update := waitUpdate(t, updates, before+1)
	if !errors.Is(update.Err, ErrWatchRegistration) {
		t.Fatalf("watch error = %v, want a registration failure", update.Err)
	}
	if update.Generation != before+1 {
		t.Fatalf("generation with registration error = %d, want %d", update.Generation, before+1)
	}
}
