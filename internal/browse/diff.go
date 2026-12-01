package browse

import (
	"fmt"
	"strconv"
	"strings"
)

// DiffResult is one parsed patch.
//
// Files are in the order Git printed them, and an empty patch is an empty
// result rather than an error.
type DiffResult struct {
	Files []DiffFile `json:"files"`
}

// DiffFile is one file section of a patch.
//
// Kind is one of "added", "deleted", "modified", "renamed" or "copied" and
// comes from the section's own metadata lines, not from its paths or from the
// presence of hunks. It describes the change even when the section has no text:
// a mode-only change is modified, an empty file is added or deleted, and a
// binary file is added, deleted or modified with Binary set and no hunks.
//
// Path is the path in the compared version. It is the old path for a deleted
// file, which has no new version. OldPath is the previous path of a rename or
// copy, and is empty for the other kinds.
//
// Binary reports that Git printed a binary payload or a binary-file marker
// instead of text hunks.
type DiffFile struct {
	Path    string `json:"path"`
	OldPath string `json:"oldPath,omitempty"`
	Kind    string `json:"kind"`
	Binary  bool   `json:"binary"`
	Hunks   []Hunk `json:"hunks"`
}

// Hunk is one change region, as Git prints it between @@ markers.
//
// The four counters are the numbers from the hunk header, so a hunk that only
// inserts lines has an old start and count of zero. Every line carries the line
// number it has in the compared versions: OldLine for a context or deleted
// line, NewLine for a context or added line, and zero for a line that exists
// only on the other side. The numbers are what a gutter shows.
type Hunk struct {
	OldStart int        `json:"oldStart"`
	OldCount int        `json:"oldCount"`
	NewStart int        `json:"newStart"`
	NewCount int        `json:"newCount"`
	Lines    []DiffLine `json:"lines"`
}

// DiffLine is one line of a hunk.
//
// Kind is one of "context", "added", "deleted" or "note". Text is the line
// content after the one-character prefix that context, added and deleted lines
// carry. A note keeps Git's marker text as it is printed, "\ No newline at end
// of file", and has no line numbers.
type DiffLine struct {
	Kind    string `json:"kind"`
	Text    string `json:"text"`
	OldLine int    `json:"oldLine"`
	NewLine int    `json:"newLine"`
}

// The pieces of a patch this package reads. The prefixes and quoting are fixed
// by the diff options Repository.Patch passes, so a patch that does not have
// them is not a patch this parser can describe.
const (
	diffHeader = "diff --git "
	srcPrefix  = "a/"
	dstPrefix  = "b/"
	devNull    = "/dev/null"
)

// ParsePatch reads the patch Git prints for one comparison.
//
// The input is the output of one Repository.Patch call, so the diff options are
// known: a/ and b/ prefixes, core.quotePath=false, full index lines, three lines
// of context with no inter-hunk context, binary payloads and rename detection.
// Paths are taken from the headers Git writes for each section and are never
// guessed from a pattern. Git's C quoting is decoded, so a tab, newline, quote,
// backslash or non-ASCII byte in a name survives; an escape outside the set Git
// emits is an error.
//
// A section that Git prints without text still reports its kind, path and
// binary flag, with no hunks. A hunk's line numbers and counters come from the
// header, and a section whose lines do not add up to its counters is an error:
// a patch that is only partly understood would show the wrong comparison.
func ParsePatch(raw []byte) (DiffResult, error) {
	lines := patchLines(raw)
	files := make([]DiffFile, 0)
	for i := 0; i < len(lines); {
		if !strings.HasPrefix(lines[i], diffHeader) {
			return DiffResult{}, fmt.Errorf("browse: patch: line %d: expected %q, got %q", i+1, diffHeader, previewLine(lines[i]))
		}
		file, next, err := parseDiffFile(lines, i)
		if err != nil {
			return DiffResult{}, fmt.Errorf("browse: patch: line %d: %w", i+1, err)
		}
		files = append(files, file)
		i = next
	}
	return DiffResult{Files: files}, nil
}

// patchLines splits the patch into lines without the newline that ends each
// one. Git ends the patch with a newline, so the last empty element is not a
// line of its own.
func patchLines(raw []byte) []string {
	text := strings.TrimSuffix(string(raw), "\n")
	if text == "" {
		return nil
	}
	return strings.Split(text, "\n")
}

// diffSection collects one file section while its kind and paths are still
// undecided. Git names a path in several places, so every place is read before
// the result is built.
type diffSection struct {
	header      string
	newFile     bool
	deletedFile bool
	renameFrom  string
	renameTo    string
	copyFrom    string
	copyTo      string
	oldSide     patchSide
	newSide     patchSide
	binary      bool
	hunks       []Hunk
}

// patchSide is the path Git printed for one side of a section. A side is
// absent when the section has no --- or +++ line, and null when the line names
// /dev/null, which an addition or a deletion has on one side.
type patchSide struct {
	seen bool
	null bool
	path string
}

// parseDiffFile reads the section that starts at lines[start] and returns the
// index of the next section.
func parseDiffFile(lines []string, start int) (DiffFile, int, error) {
	section := diffSection{header: strings.TrimPrefix(lines[start], diffHeader)}

	i := start + 1
	for i < len(lines) && !strings.HasPrefix(lines[i], diffHeader) {
		line := lines[i]
		switch {
		case line == "GIT binary patch":
			section.binary = true
			i++
			// The payload uses Git's base85 alphabet, which has no space, so
			// no payload line can be mistaken for a section header.
			for i < len(lines) && !strings.HasPrefix(lines[i], diffHeader) {
				i++
			}
			continue

		case strings.HasPrefix(line, "Binary files "):
			section.binary = true

		case strings.HasPrefix(line, "@@ -"):
			hunk, next, err := parseHunk(lines, i)
			if err != nil {
				return DiffFile{}, 0, err
			}
			section.hunks = append(section.hunks, hunk)
			i = next
			continue

		case strings.HasPrefix(line, "--- "):
			side, err := parseSidePath(strings.TrimPrefix(line, "--- "), srcPrefix)
			if err != nil {
				return DiffFile{}, 0, err
			}
			section.oldSide = side

		case strings.HasPrefix(line, "+++ "):
			side, err := parseSidePath(strings.TrimPrefix(line, "+++ "), dstPrefix)
			if err != nil {
				return DiffFile{}, 0, err
			}
			section.newSide = side

		case strings.HasPrefix(line, "new file mode "):
			section.newFile = true

		case strings.HasPrefix(line, "deleted file mode "):
			section.deletedFile = true

		case strings.HasPrefix(line, "rename from "):
			name, err := parsePathName(strings.TrimPrefix(line, "rename from "))
			if err != nil {
				return DiffFile{}, 0, err
			}
			section.renameFrom = name

		case strings.HasPrefix(line, "rename to "):
			name, err := parsePathName(strings.TrimPrefix(line, "rename to "))
			if err != nil {
				return DiffFile{}, 0, err
			}
			section.renameTo = name

		case strings.HasPrefix(line, "copy from "):
			name, err := parsePathName(strings.TrimPrefix(line, "copy from "))
			if err != nil {
				return DiffFile{}, 0, err
			}
			section.copyFrom = name

		case strings.HasPrefix(line, "copy to "):
			name, err := parsePathName(strings.TrimPrefix(line, "copy to "))
			if err != nil {
				return DiffFile{}, 0, err
			}
			section.copyTo = name

		case strings.HasPrefix(line, "old mode "),
			strings.HasPrefix(line, "new mode "),
			strings.HasPrefix(line, "index "),
			strings.HasPrefix(line, "similarity index "),
			strings.HasPrefix(line, "dissimilarity index "):
			// Metadata that decides neither the kind nor the paths.

		default:
			return DiffFile{}, 0, fmt.Errorf("unexpected line %q", previewLine(line))
		}
		i++
	}

	file, err := section.diffFile()
	if err != nil {
		return DiffFile{}, 0, err
	}
	return file, i, nil
}

// diffFile turns the collected section lines into a result.
func (s diffSection) diffFile() (DiffFile, error) {
	kind, path, oldPath, err := s.paths()
	if err != nil {
		return DiffFile{}, err
	}
	if path == "" {
		return DiffFile{}, fmt.Errorf("%s section has no path", kind)
	}
	hunks := s.hunks
	if hunks == nil {
		hunks = make([]Hunk, 0)
	}
	return DiffFile{
		Path:    path,
		OldPath: oldPath,
		Kind:    kind,
		Binary:  s.binary,
		Hunks:   hunks,
	}, nil
}

// paths decides the kind of the change and the paths to report. A rename or a
// copy names its two path lines. Every other section reports the path of each
// side, which for an addition or a deletion marks /dev/null on the missing
// side; a section without those lines, such as a mode-only change, an empty
// file or a binary file, takes its single path from the diff --git header.
func (s diffSection) paths() (kind, path, oldPath string, err error) {
	switch {
	case s.copyFrom != "" || s.copyTo != "":
		if s.copyFrom == "" || s.copyTo == "" {
			return "", "", "", fmt.Errorf("copy section names only %q and %q", s.copyFrom, s.copyTo)
		}
		if s.renameFrom != "" || s.renameTo != "" {
			return "", "", "", fmt.Errorf("section is both a copy and a rename")
		}
		return "copied", s.copyTo, s.copyFrom, nil

	case s.renameFrom != "" || s.renameTo != "":
		if s.renameFrom == "" || s.renameTo == "" {
			return "", "", "", fmt.Errorf("rename section names only %q and %q", s.renameFrom, s.renameTo)
		}
		return "renamed", s.renameTo, s.renameFrom, nil
	}

	oldSide, newSide, err := s.sides()
	if err != nil {
		return "", "", "", err
	}
	switch {
	case s.newFile || (s.oldSide.seen && s.oldSide.null):
		return "added", newSide, "", nil
	case s.deletedFile || (s.newSide.seen && s.newSide.null):
		return "deleted", oldSide, "", nil
	default:
		if s.oldSide.seen && s.newSide.seen && !s.oldSide.null && !s.newSide.null && s.oldSide.path != s.newSide.path {
			return "", "", "", fmt.Errorf("section names %q and %q without a rename or copy header", s.oldSide.path, s.newSide.path)
		}
		return "modified", newSide, "", nil
	}
}

// sides returns the path of each side, filling a side that has no --- or +++
// line from the diff --git header. A section without those lines names the same
// path on both sides: a mode change, an empty file or a binary file.
func (s diffSection) sides() (oldPath, newPath string, err error) {
	if s.oldSide.seen && s.newSide.seen {
		return s.oldSide.path, s.newSide.path, nil
	}
	headerPath, err := parseDiffHeader(s.header)
	if err != nil {
		return "", "", err
	}
	oldPath, newPath = headerPath, headerPath
	if s.oldSide.seen {
		oldPath = s.oldSide.path
	}
	if s.newSide.seen {
		newPath = s.newSide.path
	}
	return oldPath, newPath, nil
}

// parseHunk reads the hunk that starts at lines[start] and returns the index of
// the first line after it. Context, added and deleted lines are consecutive and
// carry a one-character prefix; a note follows the line without a newline.
func parseHunk(lines []string, start int) (Hunk, int, error) {
	hunk, err := parseHunkHeader(lines[start])
	if err != nil {
		return Hunk{}, 0, err
	}

	oldLine, newLine := hunk.OldStart, hunk.NewStart
	oldUsed, newUsed := 0, 0
	i := start + 1
lines:
	for ; i < len(lines); i++ {
		line := lines[i]
		if line == "" {
			break
		}
		switch line[0] {
		case ' ':
			hunk.Lines = append(hunk.Lines, DiffLine{
				Kind:    "context",
				Text:    line[1:],
				OldLine: oldLine,
				NewLine: newLine,
			})
			oldLine++
			newLine++
			oldUsed++
			newUsed++
		case '+':
			hunk.Lines = append(hunk.Lines, DiffLine{
				Kind:    "added",
				Text:    line[1:],
				NewLine: newLine,
			})
			newLine++
			newUsed++
		case '-':
			hunk.Lines = append(hunk.Lines, DiffLine{
				Kind:    "deleted",
				Text:    line[1:],
				OldLine: oldLine,
			})
			oldLine++
			oldUsed++
		case '\\':
			hunk.Lines = append(hunk.Lines, DiffLine{Kind: "note", Text: line})
		default:
			break lines
		}
	}

	if oldUsed != hunk.OldCount || newUsed != hunk.NewCount {
		return Hunk{}, 0, fmt.Errorf("hunk @@ -%d,%d +%d,%d @@ has %d old and %d new lines",
			hunk.OldStart, hunk.OldCount, hunk.NewStart, hunk.NewCount, oldUsed, newUsed)
	}
	if len(hunk.Lines) == 0 {
		return Hunk{}, 0, fmt.Errorf("hunk @@ -%d,%d +%d,%d @@ has no lines",
			hunk.OldStart, hunk.OldCount, hunk.NewStart, hunk.NewCount)
	}
	return hunk, i, nil
}

// parseHunkHeader reads the counters from a line such as
// "@@ -1,3 +1,3 @@ section heading". The heading is not part of the result.
func parseHunkHeader(line string) (Hunk, error) {
	rest, ok := strings.CutPrefix(line, "@@ -")
	if !ok {
		return Hunk{}, fmt.Errorf("hunk header %q does not start with %q", previewLine(line), "@@ -")
	}
	oldRange, rest, ok := strings.Cut(rest, " +")
	if !ok {
		return Hunk{}, fmt.Errorf("hunk header %q has no new range", previewLine(line))
	}
	newRange, _, ok := strings.Cut(rest, " @@")
	if !ok {
		return Hunk{}, fmt.Errorf("hunk header %q is not closed", previewLine(line))
	}

	oldStart, oldCount, err := parseHunkRange(oldRange)
	if err != nil {
		return Hunk{}, fmt.Errorf("hunk header %q: %w", previewLine(line), err)
	}
	newStart, newCount, err := parseHunkRange(newRange)
	if err != nil {
		return Hunk{}, fmt.Errorf("hunk header %q: %w", previewLine(line), err)
	}
	return Hunk{OldStart: oldStart, OldCount: oldCount, NewStart: newStart, NewCount: newCount}, nil
}

// parseHunkRange reads one side of a hunk header. Git omits a count of one.
func parseHunkRange(text string) (start, count int, err error) {
	startText, countText, hasCount := strings.Cut(text, ",")
	start, err = parsePatchNumber(startText)
	if err != nil {
		return 0, 0, err
	}
	count = 1
	if hasCount {
		count, err = parsePatchNumber(countText)
		if err != nil {
			return 0, 0, err
		}
	}
	return start, count, nil
}

func parsePatchNumber(text string) (int, error) {
	if text == "" {
		return 0, fmt.Errorf("empty number")
	}
	for i := 0; i < len(text); i++ {
		if text[i] < '0' || text[i] > '9' {
			return 0, fmt.Errorf("malformed number %q", text)
		}
	}
	number, err := strconv.Atoi(text)
	if err != nil {
		return 0, fmt.Errorf("malformed number %q", text)
	}
	return number, nil
}

// parseSidePath reads the path of a --- or +++ line. The prefix is a/ for the
// old side and b/ for the new side; /dev/null marks the side absent.
func parseSidePath(text, prefix string) (patchSide, error) {
	if text == devNull {
		return patchSide{seen: true, null: true}, nil
	}
	if strings.HasPrefix(text, `"`) {
		value, rest, err := readQuotedPath(text)
		if err != nil {
			return patchSide{}, err
		}
		if rest != "" {
			return patchSide{}, fmt.Errorf("path %q has trailing text %q", previewLine(text), rest)
		}
		path, err := cutPatchPrefix(value, prefix)
		if err != nil {
			return patchSide{}, err
		}
		return patchSide{seen: true, path: path}, nil
	}
	// Git appends a tab after an unquoted path that contains a space. A path
	// with a tab in it is quoted, so the tab is never part of the name.
	path, err := cutPatchPrefix(strings.TrimSuffix(text, "\t"), prefix)
	if err != nil {
		return patchSide{}, err
	}
	return patchSide{seen: true, path: path}, nil
}

// parsePathName reads the path of a rename or copy line, which has no a/ or b/
// prefix and is quoted when the name needs it.
func parsePathName(text string) (string, error) {
	if strings.HasPrefix(text, `"`) {
		value, rest, err := readQuotedPath(text)
		if err != nil {
			return "", err
		}
		if rest != "" {
			return "", fmt.Errorf("path %q has trailing text %q", previewLine(text), rest)
		}
		if value == "" {
			return "", fmt.Errorf("path is empty")
		}
		return value, nil
	}
	if text == "" {
		return "", fmt.Errorf("path is empty")
	}
	return text, nil
}

// parseDiffHeader reads the one path a section without --- and +++ lines names.
//
// Git prints both sides in the diff --git header, and such a section has the
// same path on both sides. A section whose paths differ states them in rename,
// copy or --- and +++ lines, so a header that cannot be split into two equal
// paths does not describe a section this parser can build.
func parseDiffHeader(header string) (string, error) {
	if strings.HasPrefix(header, `"`) {
		oldName, rest, err := readQuotedPath(header)
		if err != nil {
			return "", fmt.Errorf("header %q: %w", previewLine(header), err)
		}
		if !strings.HasPrefix(rest, ` "`) {
			return "", fmt.Errorf("header %q does not name two quoted paths", previewLine(header))
		}
		newName, rest, err := readQuotedPath(rest[1:])
		if err != nil {
			return "", fmt.Errorf("header %q: %w", previewLine(header), err)
		}
		if rest != "" {
			return "", fmt.Errorf("header %q has trailing text %q", previewLine(header), rest)
		}
		oldPath, err := cutPatchPrefix(oldName, srcPrefix)
		if err != nil {
			return "", fmt.Errorf("header %q: %w", previewLine(header), err)
		}
		newPath, err := cutPatchPrefix(newName, dstPrefix)
		if err != nil {
			return "", fmt.Errorf("header %q: %w", previewLine(header), err)
		}
		if oldPath != newPath {
			return "", fmt.Errorf("header %q names different paths %q and %q", previewLine(header), oldPath, newPath)
		}
		return oldPath, nil
	}

	if !strings.HasPrefix(header, srcPrefix) {
		return "", fmt.Errorf("header %q does not start with %q", previewLine(header), srcPrefix)
	}
	// The separator is " b/", and a path may contain that sequence, so every
	// position is tried and the one that splits the header into equal paths is
	// the separator Git wrote.
	separator := " " + dstPrefix
	path, found := "", false
	for offset := 0; offset < len(header); {
		index := strings.Index(header[offset:], separator)
		if index < 0 {
			break
		}
		split := offset + index
		oldName, newName := header[:split], header[split+1:]
		if candidate, ok := strings.CutPrefix(oldName, srcPrefix); ok && strings.HasPrefix(newName, dstPrefix) && candidate == newName[len(dstPrefix):] {
			if found && candidate != path {
				return "", fmt.Errorf("header %q is ambiguous", previewLine(header))
			}
			path, found = candidate, true
		}
		offset = split + 1
	}
	if !found {
		return "", fmt.Errorf("header %q does not name the same path on both sides", previewLine(header))
	}
	return path, nil
}

// cutPatchPrefix removes the a/ or b/ prefix Git puts on a path it prints.
func cutPatchPrefix(value, prefix string) (string, error) {
	path, ok := strings.CutPrefix(value, prefix)
	if !ok || path == "" {
		return "", fmt.Errorf("path %q does not start with the %q prefix", previewLine(value), prefix)
	}
	return path, nil
}

// readQuotedPath reads one C-quoted path from the start of text and returns the
// value and the text after the closing quote.
func readQuotedPath(text string) (value, rest string, err error) {
	if !strings.HasPrefix(text, `"`) {
		return "", "", fmt.Errorf("path %q does not start with a quote", previewLine(text))
	}
	for i := 1; i < len(text); i++ {
		switch text[i] {
		case '\\':
			i++
		case '"':
			value, err := unquotePath(text[:i+1])
			if err != nil {
				return "", "", err
			}
			return value, text[i+1:], nil
		}
	}
	return "", "", fmt.Errorf("path %q is not closed", previewLine(text))
}

// unquotePath decodes one C-quoted path Git printed.
//
// Git uses only the escapes \a \b \f \n \r \t \v \\ \" and three-digit octal,
// and copies every other byte as it is. strconv.Unquote is not used because its
// escape set is wider and it rejects bytes that are not valid UTF-8, while a
// path may hold any byte. An escape Git does not emit is an error instead of a
// guess.
func unquotePath(quoted string) (string, error) {
	if len(quoted) < 2 || quoted[0] != '"' || quoted[len(quoted)-1] != '"' {
		return "", fmt.Errorf("path %q is not one quoted string", previewLine(quoted))
	}
	body := quoted[1 : len(quoted)-1]
	var path strings.Builder
	path.Grow(len(body))
	for i := 0; i < len(body); i++ {
		char := body[i]
		switch char {
		case '"':
			return "", fmt.Errorf("path %q has an unescaped quote", previewLine(quoted))
		case '\\':
		default:
			path.WriteByte(char)
			continue
		}

		i++
		if i == len(body) {
			return "", fmt.Errorf("path %q ends with a backslash", previewLine(quoted))
		}
		switch escape := body[i]; escape {
		case 'a':
			path.WriteByte('\a')
		case 'b':
			path.WriteByte('\b')
		case 'f':
			path.WriteByte('\f')
		case 'n':
			path.WriteByte('\n')
		case 'r':
			path.WriteByte('\r')
		case 't':
			path.WriteByte('\t')
		case 'v':
			path.WriteByte('\v')
		case '\\':
			path.WriteByte('\\')
		case '"':
			path.WriteByte('"')
		case '0', '1', '2', '3', '4', '5', '6', '7':
			if i+2 >= len(body) || body[i+1] < '0' || body[i+1] > '7' || body[i+2] < '0' || body[i+2] > '7' {
				return "", fmt.Errorf("path %q has a malformed octal escape", previewLine(quoted))
			}
			value := int(escape-'0')<<6 | int(body[i+1]-'0')<<3 | int(body[i+2]-'0')
			if value > 0xff {
				return "", fmt.Errorf("path %q has an octal escape above a byte", previewLine(quoted))
			}
			path.WriteByte(byte(value))
			i += 2
		default:
			return "", fmt.Errorf("path %q has the unsupported escape \\%c", previewLine(quoted), escape)
		}
	}
	return path.String(), nil
}

// previewLine keeps an error message short when the line it quotes is a long
// line of file content.
func previewLine(line string) string {
	const limit = 100
	if len(line) <= limit {
		return line
	}
	return line[:limit] + "..."
}
