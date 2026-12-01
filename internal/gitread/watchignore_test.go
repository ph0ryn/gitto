package gitread

import (
	"context"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strings"
	"testing"
)

// These tests read real repositories because which directories Git ignores,
// and whether a directory holds tracked entries, is defined by the system Git.

func TestParseIgnoredDirectories(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want []string
	}{
		{
			name: "empty output",
			in:   "",
			want: nil,
		},
		{
			name: "directories lose their trailing slash and files are skipped",
			in:   "node_modules/\x00top.log\x00space dir/\x00",
			want: []string{"node_modules", "space dir"},
		},
		{
			name: "path with a newline",
			in:   "new\nline/\x00",
			want: []string{"new\nline"},
		},
		{
			name: "only ignored files",
			in:   "a.log\x00b.log\x00",
			want: nil,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := parseIgnoredDirectories([]byte(tt.in))
			if err != nil {
				t.Fatalf("parseIgnoredDirectories: %v", err)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("parseIgnoredDirectories(%q) = %v, want %v", tt.in, got, tt.want)
			}
		})
	}
}

func TestParseIgnoredDirectoriesErrors(t *testing.T) {
	tests := []struct {
		name string
		in   string
	}{
		{name: "unterminated output", in: "node_modules/"},
		{name: "empty record", in: "\x00"},
		{name: "empty directory path", in: "/\x00"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if _, err := parseIgnoredDirectories([]byte(tt.in)); err == nil {
				t.Fatalf("parseIgnoredDirectories accepted %q, want error", tt.in)
			}
		})
	}
}

func TestIgnoredDirectories(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)

	writeFile(t, root, ".gitignore", strings.Join([]string{
		"node_modules/",
		"generated/",
		"logs/*.log",
		"!logs/keep.log",
		"packages/*",
		"!packages/keep/",
		"nested/cache/",
		"nested/logs/",
		"weird*/",
	}, "\n")+"\n")

	// A wholly ignored directory at the root.
	writeFile(t, root, "node_modules/pkg/index.js", "ignored\n")

	// An ignored file in a directory that is not ignored. The directory is not
	// a prune point because its other entries can still change.
	writeFile(t, root, "logs/drop.log", "ignored\n")
	writeFile(t, root, "logs/keep.log", "not ignored\n")

	// A tracked file force-added below an ignored parent keeps the parent in
	// the walk. Its ignored child has no tracked entries, so that child is a
	// prune point.
	writeFile(t, root, "generated/keep.txt", "tracked\n")
	writeFile(t, root, "generated/cache/cache.bin", "ignored\n")

	// A negation re-includes one subtree while the other stays ignored.
	writeFile(t, root, "packages/keep/note.txt", "not ignored\n")
	writeFile(t, root, "packages/drop/drop.txt", "ignored\n")

	// Ignored directories below a directory that is itself not ignored.
	writeFile(t, root, "nested/cache/cache.bin", "ignored\n")
	writeFile(t, root, "nested/logs/log.txt", "ignored\n")
	writeFile(t, root, "nested/untracked.txt", "not ignored\n")

	weird := []string{
		"weird space",
		"weird ü",
		"weird #hash",
		"weird [bracket]",
		"weird -dash",
		"weird 'quote'",
	}
	if runtime.GOOS != "windows" {
		weird = append(weird, "weird\nnewline", "weird\ttab", `weird"double"`)
	}
	for _, name := range weird {
		writeFile(t, root, filepath.Join(name, "file.txt"), "ignored\n")
	}

	gitFixture(t, root, "add", "--", ".gitignore")
	gitFixture(t, root, "add", "-f", "--", "generated/keep.txt")
	gitFixture(t, root, "commit", "-q", "-m", "base")

	want := append([]string{
		"generated/cache",
		"node_modules",
		"nested/cache",
		"nested/logs",
		"packages/drop",
	}, weird...)
	sort.Strings(want)

	got, err := mustDiscover(t, root).IgnoredDirectories(context.Background())
	if err != nil {
		t.Fatalf("IgnoredDirectories: %v", err)
	}
	sort.Strings(got)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("IgnoredDirectories = %v, want %v", got, want)
	}
}

func TestIgnoredDirectoriesBare(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	base := t.TempDir()
	source := filepath.Join(base, "source")
	initRepository(t, source)
	commitFile(t, source, "a.txt", "content\n", "first")

	bare := filepath.Join(base, "bare.git")
	gitFixture(t, base, "clone", "-q", "--bare", source, bare)

	dirs, err := mustDiscover(t, bare).IgnoredDirectories(context.Background())
	if err != nil {
		t.Fatalf("IgnoredDirectories in a bare repository: %v", err)
	}
	if len(dirs) != 0 {
		t.Fatalf("IgnoredDirectories in a bare repository = %v, want no directories", dirs)
	}
}
