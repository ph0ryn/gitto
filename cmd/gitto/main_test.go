package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSecretIsStableAndRejectsInvalidData(t *testing.T) {
	state := t.TempDir()
	first, err := controlSecret(state)
	if err != nil {
		t.Fatal(err)
	}
	second, err := controlSecret(state)
	if err != nil || first != second || len(first) != 64 {
		t.Fatalf("reopened secret changed or failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(state, secretName), []byte("invalid"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := controlSecret(state); err == nil {
		t.Fatal("invalid control data was accepted")
	}
}

func TestValidWorktreeID(t *testing.T) {
	for input, want := range map[string]bool{
		"": false, "url_Safe-1": true, "A": true, "//host": false, "some.weird": false,
	} {
		if got := validWorktreeID(input); got != want {
			t.Errorf("validWorktreeID(%q) = %t, want %t", input, got, want)
		}
	}
}
