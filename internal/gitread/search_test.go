package gitread

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// These tests read real repositories because the bytes of git grep output are
// defined by the system Git. They cover the worktree and commit views, the
// ignore and symlink boundaries, the context grouping and unusual pathnames.

func TestSearchWorktree(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)

	writeFile(t, root, ".gitignore", "ignored.txt\n")
	writeFile(t, root, "context.txt", strings.Join([]string{
		"line1", "line2", "line3", "line4",
		"needle one",
		"line6", "line7", "line8", "line9", "line10", "line11", "line12",
		"needle two",
		"line14", "line15", "line16", "",
	}, "\n"))
	writeFile(t, root, "case.txt", "Needle\nNEEDLE\nneedle\n")
	writeFile(t, root, "utf8.txt", "前 needle 後 needle\n")
	writeFile(t, root, "worktree.txt", "needle head\n")
	writeFile(t, root, "staged.txt", "needle head\n")
	gitFixture(t, root, "add", "-A")
	gitFixture(t, root, "commit", "-q", "-m", "base")

	writeFile(t, root, "worktree.txt", "needle worktree\n")
	writeFile(t, root, "staged.txt", "needle staged\n")
	gitFixture(t, root, "add", "staged.txt")
	writeFile(t, root, "staged.txt", "no match here\n")
	writeFile(t, root, "untracked.txt", "needle untracked\n")
	writeFile(t, root, "ignored.txt", "needle ignored\n")
	writeFile(t, filepath.Join(root, ".git"), "hidden-needle.txt", "needle hidden\n")

	repo := mustDiscover(t, root)
	result, err := repo.Search(context.Background(), "", "needle")
	if err != nil {
		t.Fatalf("Search(worktree): %v", err)
	}
	if result.Truncated {
		t.Fatal("Search(worktree) truncated a small result")
	}

	wantPaths := []string{"case.txt", "context.txt", "untracked.txt", "utf8.txt", "worktree.txt"}
	if got := searchPaths(result); !reflect.DeepEqual(got, wantPaths) {
		t.Fatalf("Search(worktree) paths = %v, want %v", got, wantPaths)
	}

	assertSearchLines(t, searchFile(t, result, "context.txt"), []SearchLine{
		{Number: 3, Text: "line3"},
		{Number: 4, Text: "line4"},
		{Number: 5, Text: "needle one", Ranges: []SearchRange{{Start: 0, End: 6}}},
		{Number: 6, Text: "line6"},
		{Number: 7, Text: "line7"},
		{Number: 11, Text: "line11"},
		{Number: 12, Text: "line12"},
		{Number: 13, Text: "needle two", Ranges: []SearchRange{{Start: 0, End: 6}}},
		{Number: 14, Text: "line14"},
		{Number: 15, Text: "line15"},
	})

	assertSearchLines(t, searchFile(t, result, "case.txt"), []SearchLine{
		{Number: 1, Text: "Needle"},
		{Number: 2, Text: "NEEDLE"},
		{Number: 3, Text: "needle", Ranges: []SearchRange{{Start: 0, End: 6}}},
	})

	assertSearchLines(t, searchFile(t, result, "utf8.txt"), []SearchLine{{
		Number: 1,
		Text:   "前 needle 後 needle",
		Ranges: []SearchRange{{Start: 2, End: 8}, {Start: 11, End: 17}},
	}})

	assertSearchLines(t, searchFile(t, result, "worktree.txt"), []SearchLine{{
		Number: 1,
		Text:   "needle worktree",
		Ranges: []SearchRange{{Start: 0, End: 6}},
	}})

	assertSearchLines(t, searchFile(t, result, "untracked.txt"), []SearchLine{{
		Number: 1,
		Text:   "needle untracked",
		Ranges: []SearchRange{{Start: 0, End: 6}},
	}})
}

func TestSearchWorktreeUnbornHead(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	writeFile(t, root, "untracked.txt", "needle unborn\n")

	repo := mustDiscover(t, root)
	result, err := repo.Search(context.Background(), "", "needle")
	if err != nil {
		t.Fatalf("Search(unborn worktree): %v", err)
	}
	assertSearchLines(t, searchFile(t, result, "untracked.txt"), []SearchLine{{
		Number: 1,
		Text:   "needle unborn",
		Ranges: []SearchRange{{Start: 0, End: 6}},
	}})
}

func TestSearchQueryIsNeverAnOption(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	writeFile(t, root, "options.txt", "-n\n--untracked\n[ab]\n")
	gitFixture(t, root, "add", "-A")
	gitFixture(t, root, "commit", "-q", "-m", "base")
	repo := mustDiscover(t, root)
	ctx := context.Background()

	tests := []struct {
		query string
		line  int
	}{
		{query: "-n", line: 1},
		{query: "--untracked", line: 2},
		{query: "[ab]", line: 3},
	}
	for _, tt := range tests {
		result, err := repo.Search(ctx, "", tt.query)
		if err != nil {
			t.Fatalf("Search(%q): %v", tt.query, err)
		}
		file := searchFile(t, result, "options.txt")
		if len(file.Lines) != 3 {
			t.Fatalf("Search(%q) lines = %+v, want the match and its context", tt.query, file.Lines)
		}
		for _, line := range file.Lines {
			wantsRanges := line.Number == tt.line
			if (len(line.Ranges) > 0) != wantsRanges {
				t.Fatalf("Search(%q) line %d ranges = %+v, want match=%t", tt.query, line.Number, line.Ranges, wantsRanges)
			}
		}
	}
}

func TestSearchCommitAndWorktreeDiffer(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)

	writeFile(t, root, "fixed.txt", "fixed old\n")
	writeFile(t, root, "dir/space name ü.txt", "fixed space\n")
	writeFile(t, root, "dir/-dash.txt", "fixed dash\n")
	wantCommitPaths := []string{"dir/-dash.txt", "dir/space name ü.txt", "fixed.txt"}
	if runtime.GOOS != "windows" {
		for _, path := range []string{"dir/tab\tname.txt", "dir/line\nbreak.txt", "dir/a:b.txt"} {
			writeFile(t, root, path, "fixed unusual name\n")
			wantCommitPaths = append(wantCommitPaths, path)
		}
		slices.Sort(wantCommitPaths)
	}
	gitFixture(t, root, "add", "-A")
	gitFixture(t, root, "commit", "-q", "-m", "first")
	first := revParse(t, root, "HEAD")

	writeFile(t, root, "fixed.txt", "fixed new\n")
	gitFixture(t, root, "add", "-A")
	gitFixture(t, root, "commit", "-q", "-m", "second")
	second := revParse(t, root, "HEAD")
	writeFile(t, root, "untracked.txt", "fixed untracked\n")

	repo := mustDiscover(t, root)
	ctx := context.Background()

	old, err := repo.Search(ctx, first, "fixed")
	if err != nil {
		t.Fatalf("Search(first commit): %v", err)
	}
	assertSearchLines(t, searchFile(t, old, "fixed.txt"), []SearchLine{{
		Number: 1,
		Text:   "fixed old",
		Ranges: []SearchRange{{Start: 0, End: 5}},
	}})
	if got := searchPaths(old); !reflect.DeepEqual(got, wantCommitPaths) {
		t.Fatalf("Search(first commit) paths = %v, want %v", got, wantCommitPaths)
	}

	current, err := repo.Search(ctx, second, "fixed")
	if err != nil {
		t.Fatalf("Search(second commit): %v", err)
	}
	assertSearchLines(t, searchFile(t, current, "fixed.txt"), []SearchLine{{
		Number: 1,
		Text:   "fixed new",
		Ranges: []SearchRange{{Start: 0, End: 5}},
	}})
	if paths := searchPaths(current); len(paths) != len(wantCommitPaths) {
		t.Fatalf("Search(second commit) paths = %v, want %d files", paths, len(wantCommitPaths))
	}

	worktree, err := repo.Search(ctx, "", "fixed")
	if err != nil {
		t.Fatalf("Search(worktree): %v", err)
	}
	assertSearchLines(t, searchFile(t, worktree, "fixed.txt"), []SearchLine{{
		Number: 1,
		Text:   "fixed new",
		Ranges: []SearchRange{{Start: 0, End: 5}},
	}})
	assertSearchLines(t, searchFile(t, worktree, "untracked.txt"), []SearchLine{{
		Number: 1,
		Text:   "fixed untracked",
		Ranges: []SearchRange{{Start: 0, End: 5}},
	}})
}

func TestSearchBareRepository(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	writeFile(t, root, "bare.txt", "fixed bare\n")
	gitFixture(t, root, "add", "-A")
	gitFixture(t, root, "commit", "-q", "-m", "base")
	oid := revParse(t, root, "HEAD")

	bare := filepath.Join(t.TempDir(), "bare.git")
	gitFixture(t, root, "clone", "--bare", "-q", root, bare)
	repo := mustDiscover(t, bare)

	result, err := repo.Search(context.Background(), oid, "fixed")
	if err != nil {
		t.Fatalf("Search(bare commit): %v", err)
	}
	assertSearchLines(t, searchFile(t, result, "bare.txt"), []SearchLine{{
		Number: 1,
		Text:   "fixed bare",
		Ranges: []SearchRange{{Start: 0, End: 5}},
	}})

	if result, err := repo.Search(context.Background(), "", "fixed"); err == nil {
		t.Fatalf("Search(bare worktree) = %+v, want an error", result)
	}
}

func TestSearchDoesNotFollowSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not record worktree symlinks as mode 120000 by default")
	}
	requireGit(t)
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	writeFile(t, root, "inside.txt", "inside\n")

	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("OUTSIDE-NEEDLE\n"), 0o600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "tracked-link")); err != nil {
		t.Skipf("cannot create symlink: %v", err)
	}
	gitFixture(t, root, "add", "-A")
	gitFixture(t, root, "commit", "-q", "-m", "base")
	if err := os.Symlink(outside, filepath.Join(root, "untracked-link")); err != nil {
		t.Skipf("cannot create symlink: %v", err)
	}

	repo := mustDiscover(t, root)
	ctx := context.Background()
	for _, oid := range []string{"", revParse(t, root, "HEAD")} {
		result, err := repo.Search(ctx, oid, "OUTSIDE-NEEDLE")
		if err != nil {
			t.Fatalf("Search(%q): %v", oid, err)
		}
		if len(result.Files) != 0 {
			t.Fatalf("Search(%q) followed a symlink: %+v", oid, result)
		}
	}
}

func TestSearchIgnoresUserGitConfig(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	writeFile(t, root, "config.txt", "a.c\nabc\nUPPER\nupper\n")
	writeFile(t, root, "space name.txt", "a.c\n")
	gitFixture(t, root, "add", "-A")
	gitFixture(t, root, "commit", "-q", "-m", "base")

	for key, value := range map[string]string{
		"color.ui":         "always",
		"color.grep.match": "bold red",
		"core.quotePath":   "true",
		"grep.column":      "true",
		"grep.fullName":    "false",
		"grep.lineNumber":  "false",
		"grep.patternType": "perl",
		"grep.threads":     "4",
	} {
		gitFixture(t, root, "config", key, value)
	}

	repo := mustDiscover(t, root)
	ctx := context.Background()

	literal, err := repo.Search(ctx, "", "a.c")
	if err != nil {
		t.Fatalf("Search(literal): %v", err)
	}
	if got := searchPaths(literal); !reflect.DeepEqual(got, []string{"config.txt", "space name.txt"}) {
		t.Fatalf("Search(literal) paths = %v, want the two literal matches", got)
	}
	assertSearchLines(t, searchFile(t, literal, "config.txt"), []SearchLine{
		{Number: 1, Text: "a.c", Ranges: []SearchRange{{Start: 0, End: 3}}},
		{Number: 2, Text: "abc"},
		{Number: 3, Text: "UPPER"},
	})
	assertSearchLines(t, searchFile(t, literal, "space name.txt"), []SearchLine{{
		Number: 1,
		Text:   "a.c",
		Ranges: []SearchRange{{Start: 0, End: 3}},
	}})

	sensitive, err := repo.Search(ctx, "", "upper")
	if err != nil {
		t.Fatalf("Search(case): %v", err)
	}
	assertSearchLines(t, searchFile(t, sensitive, "config.txt"), []SearchLine{
		{Number: 2, Text: "abc"},
		{Number: 3, Text: "UPPER"},
		{Number: 4, Text: "upper", Ranges: []SearchRange{{Start: 0, End: 5}}},
	})

	for _, file := range literal.Files {
		for _, line := range file.Lines {
			if strings.ContainsRune(line.Text, '\x1b') {
				t.Fatalf("Search output contains a color escape: %q", line.Text)
			}
		}
	}
}

func TestSearchRejectsBadInput(t *testing.T) {
	requireGit(t)
	isolateGitEnv(t)
	root := filepath.Join(t.TempDir(), "repo")
	initRepository(t, root)
	writeFile(t, root, "a.txt", "needle\n")
	gitFixture(t, root, "add", "-A")
	gitFixture(t, root, "commit", "-q", "-m", "base")
	repo := mustDiscover(t, root)
	ctx := context.Background()

	for _, query := range []string{
		"",
		"\n",
		"two\nlines",
		"two\rlines",
		"has\x00nul",
		strings.Repeat("x", searchMaxQueryRunes+1),
	} {
		result, err := repo.Search(ctx, "", query)
		if err == nil {
			t.Fatalf("Search(query %q) = %+v, want an error", query, result)
		}
		var cmdErr *CommandError
		if errors.As(err, &cmdErr) {
			t.Fatalf("Search(query %q) error = %v, want a caller error", query, err)
		}
	}

	if _, err := repo.Search(ctx, "", strings.Repeat("x", searchMaxQueryRunes)); err != nil {
		t.Fatalf("Search(max query length): %v", err)
	}

	for _, oid := range []string{"HEAD", "abc1234", "main", strings.Repeat("g", 40)} {
		if result, err := repo.Search(ctx, oid, "needle"); err == nil {
			t.Fatalf("Search(oid %q) = %+v, want an error", oid, result)
		}
	}

	_, err := repo.Search(ctx, strings.Repeat("0", 40), "needle")
	var cmdErr *CommandError
	if !errors.As(err, &cmdErr) {
		t.Fatalf("Search(unknown commit) error = %v, want *CommandError", err)
	}

	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := repo.Search(cancelled, "", "needle"); !errors.Is(err, context.Canceled) {
		t.Fatalf("Search(cancelled) error = %v, want context.Canceled", err)
	}
}

func TestParseSearchOutput(t *testing.T) {
	tests := []struct {
		name  string
		in    string
		oid   string
		query string
		want  SearchResult
	}{
		{
			name:  "empty output",
			query: "needle",
			want:  SearchResult{Files: []SearchFile{}},
		},
		{
			name: "context groups and separators",
			in: "a.txt\x001\x00alpha\n" +
				"a.txt\x002\x00context\n" +
				"--\n" +
				"a.txt\x004\x00alpha alpha\n" +
				"b.txt\x003\x00ALPHA\n",
			query: "alpha",
			want: SearchResult{Files: []SearchFile{
				{Path: "a.txt", Lines: []SearchLine{
					{Number: 1, Text: "alpha", Ranges: []SearchRange{{Start: 0, End: 5}}},
					{Number: 2, Text: "context"},
					{Number: 4, Text: "alpha alpha", Ranges: []SearchRange{{Start: 0, End: 5}, {Start: 6, End: 11}}},
				}},
				{Path: "b.txt", Lines: []SearchLine{{Number: 3, Text: "ALPHA"}}},
			}},
		},
		{
			name:  "commit output removes only the object ID prefix",
			in:    oidA + ":dir/name with space: ü.txt\x001\x00alpha\n",
			oid:   oidA,
			query: "alpha",
			want: SearchResult{Files: []SearchFile{{
				Path:  "dir/name with space: ü.txt",
				Lines: []SearchLine{{Number: 1, Text: "alpha", Ranges: []SearchRange{{Start: 0, End: 5}}}},
			}}},
		},
		{
			name:  "path may contain a newline and a tab",
			in:    "dir/line\nbreak\tü.txt\x001\x00alpha\n",
			query: "alpha",
			want: SearchResult{Files: []SearchFile{{
				Path:  "dir/line\nbreak\tü.txt",
				Lines: []SearchLine{{Number: 1, Text: "alpha", Ranges: []SearchRange{{Start: 0, End: 5}}}},
			}}},
		},
		{
			name:  "ranges count code points",
			in:    "u.txt\x001\x00前 needle 後 needle\n",
			query: "needle",
			want: SearchResult{Files: []SearchFile{{
				Path: "u.txt",
				Lines: []SearchLine{{
					Number: 1,
					Text:   "前 needle 後 needle",
					Ranges: []SearchRange{{Start: 2, End: 8}, {Start: 11, End: 17}},
				}},
			}}},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := parseSearchOutput([]byte(tt.in), tt.oid, tt.query)
			if err != nil {
				t.Fatalf("parseSearchOutput: %v", err)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("parseSearchOutput = %+v, want %+v", got, tt.want)
			}
		})
	}
}

func TestParseSearchOutputErrors(t *testing.T) {
	tests := []struct {
		name string
		in   string
		oid  string
	}{
		{name: "path is not NUL terminated", in: "a.txt"},
		{name: "line number is not NUL terminated", in: "a.txt\x001"},
		{name: "line has no terminator", in: "a.txt\x001\x00alpha"},
		{name: "line number is not numeric", in: "a.txt\x00x\x00alpha\n"},
		{name: "line number is zero", in: "a.txt\x000\x00alpha\n"},
		{name: "line number is negative", in: "a.txt\x00-1\x00alpha\n"},
		{name: "path is empty", in: "\x001\x00alpha\n"},
		{name: "dangling group separator", in: "a.txt\x001\x00alpha\n--\n"},
		{name: "commit path has no object prefix", in: "a.txt\x001\x00alpha\n", oid: oidA},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got, err := parseSearchOutput([]byte(tt.in), tt.oid, "alpha"); err == nil {
				t.Fatalf("parseSearchOutput = %+v, want an error", got)
			}
		})
	}
}

func TestParseSearchOutputTruncates(t *testing.T) {
	t.Run("line limit", func(t *testing.T) {
		var out strings.Builder
		for i := 1; i <= searchMaxLines+1; i++ {
			fmt.Fprintf(&out, "many.txt\x00%d\x00needle\n", i)
		}
		got, err := parseSearchOutput([]byte(out.String()), "", "needle")
		if err != nil {
			t.Fatalf("parseSearchOutput: %v", err)
		}
		if !got.Truncated {
			t.Fatal("parseSearchOutput did not report the line truncation")
		}
		if len(got.Files) != 1 || len(got.Files[0].Lines) != searchMaxLines {
			t.Fatalf("parseSearchOutput kept %d files and %d lines, want one file with %d lines",
				len(got.Files), len(got.Files[0].Lines), searchMaxLines)
		}
	})

	t.Run("file limit", func(t *testing.T) {
		var out strings.Builder
		for i := 0; i <= searchMaxFiles; i++ {
			fmt.Fprintf(&out, "f%03d.txt\x001\x00needle\n", i)
		}
		got, err := parseSearchOutput([]byte(out.String()), "", "needle")
		if err != nil {
			t.Fatalf("parseSearchOutput: %v", err)
		}
		if !got.Truncated {
			t.Fatal("parseSearchOutput did not report the file truncation")
		}
		if len(got.Files) != searchMaxFiles {
			t.Fatalf("parseSearchOutput kept %d files, want %d", len(got.Files), searchMaxFiles)
		}
	})

	t.Run("exact limits are not truncated", func(t *testing.T) {
		var lines strings.Builder
		for i := 1; i <= searchMaxLines; i++ {
			fmt.Fprintf(&lines, "many.txt\x00%d\x00needle\n", i)
		}
		got, err := parseSearchOutput([]byte(lines.String()), "", "needle")
		if err != nil {
			t.Fatalf("parseSearchOutput: %v", err)
		}
		if got.Truncated {
			t.Fatal("parseSearchOutput truncated a line result exactly at the limit")
		}

		var files strings.Builder
		for i := 0; i < searchMaxFiles; i++ {
			fmt.Fprintf(&files, "f%03d.txt\x001\x00needle\n", i)
		}
		got, err = parseSearchOutput([]byte(files.String()), "", "needle")
		if err != nil {
			t.Fatalf("parseSearchOutput: %v", err)
		}
		if got.Truncated || len(got.Files) != searchMaxFiles {
			t.Fatalf("parseSearchOutput truncated a file result exactly at the limit: %d files, truncated=%t",
				len(got.Files), got.Truncated)
		}
	})
}

func TestSearchResultJSON(t *testing.T) {
	result := SearchResult{
		Files: []SearchFile{{
			Path: "a.txt",
			Lines: []SearchLine{
				{Number: 1, Text: "needle", Ranges: []SearchRange{{Start: 0, End: 6}}},
				{Number: 2, Text: "context"},
			},
		}},
		Truncated: true,
	}
	got, err := json.Marshal(result)
	if err != nil {
		t.Fatalf("marshal SearchResult: %v", err)
	}
	want := `{"files":[{"path":"a.txt","lines":[` +
		`{"number":1,"text":"needle","ranges":[{"start":0,"end":6}]},` +
		`{"number":2,"text":"context"}]}],"truncated":true}`
	if string(got) != want {
		t.Fatalf("SearchResult JSON = %s, want %s", got, want)
	}
}

func searchPaths(result SearchResult) []string {
	paths := make([]string, len(result.Files))
	for i, file := range result.Files {
		paths[i] = file.Path
	}
	return paths
}

func searchFile(t *testing.T, result SearchResult, path string) SearchFile {
	t.Helper()
	for _, file := range result.Files {
		if file.Path == path {
			return file
		}
	}
	t.Fatalf("search result has no file %q: %+v", path, searchPaths(result))
	return SearchFile{}
}

func assertSearchLines(t *testing.T, file SearchFile, want []SearchLine) {
	t.Helper()
	if !reflect.DeepEqual(file.Lines, want) {
		t.Fatalf("%s lines = %+v, want %+v", file.Path, file.Lines, want)
	}
}
