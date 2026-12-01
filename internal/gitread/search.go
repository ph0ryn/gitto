package gitread

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Search limits. The query is a single-line search field, so the result and
// the input are bounded explicitly; a search that reaches a limit reports
// Truncated instead of growing without bound.
const (
	// searchContextLines is the number of lines shown before and after each
	// match.
	searchContextLines = 2
	// searchMaxQueryRunes bounds the query in Unicode code points, which is
	// the unit the result positions use.
	searchMaxQueryRunes = 512
	// searchMaxFiles is the number of files a result keeps.
	searchMaxFiles = 100
	// searchMaxLines is the total number of matching and context lines a
	// result keeps.
	searchMaxLines = 1000
)

// SearchResult is the result of a repository search. Files are in Git's output
// order, one entry per matching path. Truncated reports that the result limits
// dropped additional files or lines.
type SearchResult struct {
	Files     []SearchFile `json:"files"`
	Truncated bool         `json:"truncated"`
}

// SearchFile is one matching file with its matching and context lines in line
// order. Context lines have no Ranges.
type SearchFile struct {
	Path  string       `json:"path"`
	Lines []SearchLine `json:"lines"`
}

// SearchLine is one line of a matching file. Number is Git's one-based line
// number, Text is the line without its terminating newline, and Ranges are the
// literal query occurrences on a matching line.
type SearchLine struct {
	Number int           `json:"number"`
	Text   string        `json:"text"`
	Ranges []SearchRange `json:"ranges,omitempty"`
}

// SearchRange is one occurrence of the query in a line. Start is inclusive and
// End is exclusive; both count Unicode code points from the start of the line,
// so a caller can split the text with Array.from() and highlight the same
// positions.
type SearchRange struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

// searchOptions make git grep's output independent of the user's Git
// configuration. In particular, color, column numbers, filename suppression,
// case folding and the pattern type are all fixed here, and the NUL filename
// delimiter keeps unusual paths parseable. The only variable parts are the
// context width, the worktree or commit view, and the query.
var searchOptions = []string{
	"-F",
	"--no-ignore-case",
	"-n",
	"--null",
	"-I",
	"--no-column",
	"-H",
	"--full-name",
	"--no-heading",
	"--no-break",
	"--no-color",
	"--no-textconv",
	"--no-text",
	"--no-cached",
	"--no-recurse-submodules",
}

// Search finds the literal, case-sensitive query in the worktree or in a
// commit tree.
//
// An empty oid searches the live worktree: tracked files are read from disk,
// untracked files are included unless ignored, and neither .git nor a symlink
// is followed. A full oid searches that commit's tree, so worktree edits and
// untracked files are not part of the result. A bare repository has no
// worktree and requires an oid.
//
// The query must be non-empty, fit on one line without a NUL, and stay within
// a fixed code-point limit. The result keeps a fixed maximum of files and lines
// and reports any dropped data as Truncated.
//
// git grep exits 1 without output when nothing matches, which is an empty
// result. Other Git failures, including an unknown commit, keep their exit
// status as a [*CommandError]. A cancelled context terminates Git and the error
// wraps the context error.
func (repo Repository) Search(ctx context.Context, oid, query string) (SearchResult, error) {
	if err := validateSearchQuery(query); err != nil {
		return SearchResult{}, err
	}
	switch {
	case oid == "" && repo.Bare:
		return SearchResult{}, errors.New("gitread: search: bare repository has no worktree; pass a commit")
	case oid != "" && !isFullObjectName(oid):
		return SearchResult{}, fmt.Errorf("gitread: search: %q is not a full object name", oid)
	}

	args := make([]string, 0, len(searchOptions)+10)
	args = append(args, "-c", "core.quotePath=false", "grep")
	args = append(args, searchOptions...)
	args = append(args, "-C", strconv.Itoa(searchContextLines))
	if oid == "" {
		args = append(args, "--untracked", "--exclude-standard")
	} else {
		args = append(args, "--no-untracked")
	}
	args = append(args, "-e", query)
	if oid != "" {
		args = append(args, oid)
	}
	args = append(args, "--")

	out, err := repo.Run(ctx, args...)
	if err != nil {
		var cmdErr *CommandError
		if errors.As(err, &cmdErr) && cmdErr.ExitCode == 1 {
			// git grep uses exit status 1 for "no match", with no output.
			return SearchResult{Files: []SearchFile{}}, nil
		}
		return SearchResult{}, fmt.Errorf("gitread: search: %w", err)
	}
	return parseSearchOutput(out, oid, query)
}

// validateSearchQuery checks the single-line search field before it becomes a
// Git argument.
func validateSearchQuery(query string) error {
	if query == "" {
		return errors.New("gitread: search: query is empty")
	}
	if strings.ContainsAny(query, "\n\r\x00") {
		return errors.New("gitread: search: query must be a single line without a NUL")
	}
	if utf8.RuneCountInString(query) > searchMaxQueryRunes {
		return fmt.Errorf("gitread: search: query exceeds %d code points", searchMaxQueryRunes)
	}
	return nil
}

// searchAccumulator groups parsed records into files while applying the result
// limits.
type searchAccumulator struct {
	result SearchResult
	index  map[string]int
	lines  int
}

func newSearchAccumulator() *searchAccumulator {
	return &searchAccumulator{
		result: SearchResult{Files: []SearchFile{}},
		index:  make(map[string]int),
	}
}

func (a *searchAccumulator) add(path string, line SearchLine) {
	if a.lines >= searchMaxLines {
		a.result.Truncated = true
		return
	}
	fileIndex, seen := a.index[path]
	if !seen {
		if len(a.result.Files) >= searchMaxFiles {
			a.result.Truncated = true
			return
		}
		fileIndex = len(a.result.Files)
		a.index[path] = fileIndex
		a.result.Files = append(a.result.Files, SearchFile{Path: path, Lines: []SearchLine{}})
	}
	a.result.Files[fileIndex].Lines = append(a.result.Files[fileIndex].Lines, line)
	a.lines++
}

// parseSearchOutput reads git grep output written with --null, -n and context.
//
// Each line is "<path> NUL <line number> NUL <text> LF". A group of context
// lines is separated from the next group by a bare "--" line, which is not a
// result line and is dropped. In a commit search Git prefixes the path with
// "<oid>:", which is removed here. Context lines look the same as matching
// lines in this format, so a line's ranges identify the matches.
func parseSearchOutput(out []byte, oid, query string) (SearchResult, error) {
	accumulator := newSearchAccumulator()
	separator := []byte("--\n")

	for at := 0; at < len(out); {
		if bytes.HasPrefix(out[at:], separator) {
			at += len(separator)
			if at == len(out) {
				return SearchResult{}, errors.New("gitread: search: dangling group separator")
			}
			continue
		}

		path, next, err := readSearchField(out, at, "path")
		if err != nil {
			return SearchResult{}, err
		}
		numberText, next, err := readSearchField(out, next, "line number")
		if err != nil {
			return SearchResult{}, err
		}
		lineEnd := bytes.IndexByte(out[next:], '\n')
		if lineEnd < 0 {
			return SearchResult{}, errors.New("gitread: search: line text is not newline-terminated")
		}
		text := string(out[next : next+lineEnd])
		at = next + lineEnd + 1

		if path == "" {
			return SearchResult{}, errors.New("gitread: search: empty path")
		}
		if oid != "" {
			path, err = commitSearchPath(path, oid)
			if err != nil {
				return SearchResult{}, err
			}
		}

		number, err := parseSearchLineNumber(numberText)
		if err != nil {
			return SearchResult{}, err
		}
		accumulator.add(path, SearchLine{
			Number: number,
			Text:   text,
			Ranges: searchRanges(text, query),
		})
	}
	return accumulator.result, nil
}

// readSearchField reads one NUL-terminated field and returns the field and the
// offset after its delimiter.
func readSearchField(out []byte, at int, name string) (string, int, error) {
	end := bytes.IndexByte(out[at:], 0)
	if end < 0 {
		return "", 0, fmt.Errorf("gitread: search: %s is not NUL-terminated", name)
	}
	return string(out[at : at+end]), at + end + 1, nil
}

func commitSearchPath(path, oid string) (string, error) {
	rest, ok := strings.CutPrefix(path, oid+":")
	if !ok {
		return "", fmt.Errorf("gitread: search: commit path %q has no %q prefix", path, oid+":")
	}
	if rest == "" {
		return "", errors.New("gitread: search: commit path is empty")
	}
	return rest, nil
}

func parseSearchLineNumber(text string) (int, error) {
	if text == "" {
		return 0, errors.New("gitread: search: line number is empty")
	}
	for i := 0; i < len(text); i++ {
		if text[i] < '0' || text[i] > '9' {
			return 0, fmt.Errorf("gitread: search: line number %q is not a positive decimal", text)
		}
	}
	number, err := strconv.Atoi(text)
	if err != nil || number <= 0 {
		return 0, fmt.Errorf("gitread: search: line number %q is not a positive decimal", text)
	}
	return number, nil
}

// searchRanges finds the literal occurrences of query in text. It advances past
// each match, so overlapping occurrences of a short query are reported once.
func searchRanges(text, query string) []SearchRange {
	pattern := []rune(query)
	if len(pattern) == 0 {
		return nil
	}
	line := []rune(text)
	var ranges []SearchRange
	for at := 0; at+len(pattern) <= len(line); {
		if slices.Equal(line[at:at+len(pattern)], pattern) {
			ranges = append(ranges, SearchRange{Start: at, End: at + len(pattern)})
			at += len(pattern)
			continue
		}
		at++
	}
	return ranges
}
