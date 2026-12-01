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

func TestApplicationAddress(t *testing.T) {
	for input, want := range map[string]string{
		"": "127.0.0.1:47319", "49152": "127.0.0.1:49152",
		"0": "", "65536": "", "0.0.0.0:9000": "", "bad": "",
	} {
		got, err := applicationAddress(input)
		if got != want || ((err != nil) != (want == "")) {
			t.Errorf("applicationAddress(%q) = %q, %v; want %q", input, got, err, want)
		}
	}
}
