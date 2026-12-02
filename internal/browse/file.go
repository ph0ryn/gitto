package browse

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"strings"
	"unicode/utf8"

	"github.com/ph0ryn/gitto/internal/gitread"
)

const fileLimit = 1 << 20

// FileRequest carries the comparison and the optional old side of a line jump.
type FileRequest struct {
	Path    string
	OldPath string
	Compare gitread.Comparison
	Side    string
}

type FileMark struct {
	Line int    `json:"line"`
	Kind string `json:"kind"`
}

type FileVersion struct {
	Label     string `json:"label"`
	Text      string `json:"text"`
	Binary    bool   `json:"binary,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
}

// FileContent is a source preview and the gutter marks from its comparison.
type FileContent struct {
	Path      string        `json:"path"`
	Text      string        `json:"text"`
	Size      int64         `json:"size"`
	Kind      string        `json:"kind,omitempty"`
	Binary    bool          `json:"binary,omitempty"`
	Truncated bool          `json:"truncated,omitempty"`
	Deleted   bool          `json:"deleted,omitempty"`
	Marks     []FileMark    `json:"marks,omitempty"`
	Versions  []FileVersion `json:"versions,omitempty"`
}

const conflict gitread.Comparison = "conflict"

var ErrFileNotFound = errors.New("file does not exist in the selected versions")

func checkedFileRequest(target Target, req FileRequest) (FileRequest, error) {
	if req.Compare == "" {
		req.Compare = gitread.Committed
		if target.Working {
			req.Compare = gitread.Worktree
		}
	}
	for _, path := range []string{req.Path, req.OldPath} {
		if path == "" {
			continue
		}
		if !fs.ValidPath(path) || path == "." || strings.ContainsRune(path, 0) {
			return req, errors.New("invalid file path")
		}
		for part := range strings.SplitSeq(path, "/") {
			if strings.EqualFold(part, ".git") {
				return req, errors.New("invalid file path")
			}
		}
	}
	if req.Side != "" && req.Side != "old" && req.Side != "new" {
		return req, errors.New("invalid comparison side")
	}
	switch req.Compare {
	case gitread.Worktree, gitread.Staged, gitread.Unstaged, gitread.Untracked, conflict:
		if target.Working {
			return req, nil
		}
	case gitread.Committed:
		if !target.Working {
			return req, nil
		}
	}
	return req, errors.New("comparison does not apply to the selected revision")
}

// ReadDiff builds a preview for one file or for a fixed commit as a whole.
func ReadDiff(ctx context.Context, repo gitread.Repository, target Target, req FileRequest) (DiffResult, error) {
	req, err := checkedFileRequest(target, req)
	if err != nil {
		return DiffResult{}, err
	}
	return readDiff(ctx, repo, target, req)
}

func readDiff(ctx context.Context, repo gitread.Repository, target Target, req FileRequest) (DiffResult, error) {
	switch {
	case req.Compare == conflict:
		return DiffResult{}, errors.New("conflicts have separate Base, Ours, Theirs and worktree versions")
	case req.Compare == gitread.Untracked, req.Compare == gitread.Worktree && target.OID == "":
		object, err := diskFile(repo, req.Path)
		if err != nil {
			return DiffResult{}, err
		}
		if object == nil {
			return DiffResult{Files: []DiffFile{}}, nil
		}
		return additionDiff(req.Path, *object)
	case req.Compare == gitread.Committed && target.OID == "":
		return DiffResult{Files: []DiffFile{}}, nil
	}
	var paths []string
	if req.Path != "" {
		paths = append(paths, req.Path)
		if req.OldPath != "" && req.OldPath != req.Path {
			paths = append(paths, req.OldPath)
		}
	}
	patch, err := repo.Patch(ctx, req.Compare, target.OID, paths...)
	if err != nil {
		return DiffResult{}, err
	}
	result, err := ParsePatch(patch)
	if err != nil {
		return DiffResult{}, err
	}
	if req.Compare == gitread.Worktree && req.Path != "" && len(result.Files) == 0 {
		head, err := repo.CommitEntry(ctx, target.OID, req.Path)
		if err != nil || head != nil {
			return result, err
		}
		object, err := diskFile(repo, req.Path)
		if err != nil || object == nil {
			return result, err
		}
		return additionDiff(req.Path, *object)
	}
	return result, nil
}

func additionDiff(path string, object gitread.Object) (DiffResult, error) {
	if object.Truncated {
		return DiffResult{}, errors.New("file exceeds the diff preview limit")
	}
	data := preview(path, object)
	file := DiffFile{Path: path, Kind: "added", Binary: data.Binary, Hunks: []Hunk{}}
	if !data.Binary && len(object.Content) > 0 {
		text := strings.Split(strings.TrimSuffix(data.Text, "\n"), "\n")
		lines := make([]DiffLine, 0, len(text)+1)
		for i, line := range text {
			lines = append(lines, DiffLine{Kind: "added", Text: line, NewLine: i + 1})
		}
		if !strings.HasSuffix(data.Text, "\n") {
			lines = append(lines, DiffLine{Kind: "note", Text: `\ No newline at end of file`})
		}
		file.Hunks = append(file.Hunks, Hunk{NewStart: 1, NewCount: len(text), Lines: lines})
	}
	return DiffResult{Files: []DiffFile{file}}, nil
}

// ReadFile returns a named version. When the compared side no longer has the
// file, it opens the content the deletion removed and labels it deleted; a diff
// line can select either side instead.
func ReadFile(ctx context.Context, repo gitread.Repository, target Target, req FileRequest) (FileContent, error) {
	req, err := checkedFileRequest(target, req)
	if err != nil {
		return FileContent{}, err
	}
	if req.Path == "" {
		return FileContent{}, errors.New("file path is required")
	}
	if req.Compare == conflict {
		return readConflict(ctx, repo, req.Path)
	}
	previous := req.OldPath
	if previous == "" {
		previous = req.Path
	}
	oldSide := req.Side == "old"
	object, err := comparedFile(ctx, repo, target, req, previous, oldSide)
	if err != nil {
		return FileContent{}, err
	}
	deleted := object == nil && !oldSide
	if deleted {
		object, err = deletedFile(ctx, repo, target, req, previous)
		if err != nil {
			return FileContent{}, err
		}
	}
	if object == nil {
		return FileContent{}, ErrFileNotFound
	}
	data := preview(req.Path, *object)
	data.Deleted = deleted
	if oldSide && req.OldPath != "" {
		data.Path = req.OldPath
	}
	if !data.Binary && !data.Truncated {
		if deleted {
			data.Marks = deletedMarks(lineCount(data.Text))
		} else {
			patch, err := readDiff(ctx, repo, target, req)
			if err != nil {
				return FileContent{}, err
			}
			for _, file := range patch.Files {
				if file.Path == req.Path {
					data.Marks = gutterMarks(file.Hunks, oldSide, lineCount(data.Text))
					break
				}
			}
		}
	}
	return data, nil
}

// deletedFile returns the content a deletion removed. The Files pane compares
// HEAD with the worktree, so an unstaged deletion still has its content in the
// index while a staged deletion only has it in HEAD.
func deletedFile(ctx context.Context, repo gitread.Repository, target Target, req FileRequest, previous string) (*gitread.Object, error) {
	if req.Compare == gitread.Worktree {
		object, err := indexFile(ctx, repo, previous, 0)
		if err != nil || object != nil {
			return object, err
		}
	}
	return comparedFile(ctx, repo, target, req, previous, true)
}

func comparedFile(ctx context.Context, repo gitread.Repository, target Target, req FileRequest, previous string, old bool) (*gitread.Object, error) {
	if old {
		switch req.Compare {
		case gitread.Untracked:
			return nil, nil
		case gitread.Unstaged:
			return indexFile(ctx, repo, previous, 0)
		case gitread.Committed:
			parent, err := repo.FirstParent(ctx, target.OID)
			if err != nil {
				return nil, err
			}
			return commitFileObject(ctx, repo, parent, previous)
		default:
			return commitFileObject(ctx, repo, target.OID, previous)
		}
	}
	switch req.Compare {
	case gitread.Staged:
		return indexFile(ctx, repo, req.Path, 0)
	case gitread.Committed:
		return commitFileObject(ctx, repo, target.OID, req.Path)
	default:
		return diskFile(repo, req.Path)
	}
}

func diskFile(repo gitread.Repository, path string) (*gitread.Object, error) {
	file, err := repo.ReadWorktreeFile(path, fileLimit)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &gitread.Object{Kind: file.Kind, Content: file.Content, Size: file.Size, Truncated: file.Truncated}, nil
}

func indexFile(ctx context.Context, repo gitread.Repository, path string, stage int) (*gitread.Object, error) {
	stages, err := repo.IndexStages(ctx, path)
	if err != nil {
		return nil, err
	}
	return readEntry(ctx, repo, stages[stage])
}

func commitFileObject(ctx context.Context, repo gitread.Repository, oid, path string) (*gitread.Object, error) {
	entry, err := repo.CommitEntry(ctx, oid, path)
	if err != nil {
		return nil, err
	}
	return readEntry(ctx, repo, entry)
}

func readEntry(ctx context.Context, repo gitread.Repository, entry *gitread.TreeEntry) (*gitread.Object, error) {
	if entry == nil {
		return nil, nil
	}
	value, err := repo.ReadObject(ctx, *entry, fileLimit)
	if err != nil {
		return nil, err
	}
	return &value, nil
}

func readConflict(ctx context.Context, repo gitread.Repository, path string) (FileContent, error) {
	stages, err := repo.IndexStages(ctx, path)
	if err != nil {
		return FileContent{}, err
	}
	data := FileContent{Path: path}
	disk, err := diskFile(repo, path)
	if err != nil {
		return FileContent{}, err
	}
	if disk == nil {
		data.Deleted = true
	} else {
		data = preview(path, *disk)
	}
	var labels []string
	var entries []gitread.TreeEntry
	for i, label := range [...]string{"Base", "Ours", "Theirs"} {
		if entry := stages[i+1]; entry != nil {
			labels = append(labels, label)
			entries = append(entries, *entry)
		}
	}
	if len(entries) == 0 {
		return FileContent{}, errors.New("file has no unmerged index stages")
	}
	objects, err := repo.ReadObjects(ctx, entries, fileLimit)
	if err != nil {
		return FileContent{}, fmt.Errorf("read conflict versions: %w", err)
	}
	for i, object := range objects {
		value := preview(path, object)
		data.Versions = append(data.Versions, FileVersion{Label: labels[i], Text: value.Text, Binary: value.Binary, Truncated: value.Truncated})
	}
	return data, nil
}

func preview(path string, object gitread.Object) FileContent {
	data := FileContent{Path: path, Size: object.Size, Kind: object.Kind, Truncated: object.Truncated}
	if !object.Truncated {
		data.Binary = bytes.Contains(object.Content, []byte{0}) || !utf8.Valid(object.Content)
		if !data.Binary {
			data.Text = string(object.Content)
		}
	}
	return data
}

func lineCount(text string) int {
	if text == "" {
		return 0
	}
	return 1 + strings.Count(strings.TrimSuffix(text, "\n"), "\n")
}

func gutterMarks(hunks []Hunk, old bool, total int) []FileMark {
	var marks []FileMark
	for _, hunk := range hunks {
		nextNew := hunk.NewStart
		for i := 0; i < len(hunk.Lines); {
			line := hunk.Lines[i]
			if line.Kind == "context" || line.Kind == "note" {
				if line.NewLine > 0 {
					nextNew = line.NewLine + 1
				}
				i++
				continue
			}
			var removed, added []int
			for ; i < len(hunk.Lines); i++ {
				line = hunk.Lines[i]
				switch line.Kind {
				case "deleted":
					removed = append(removed, line.OldLine)
				case "added":
					added = append(added, line.NewLine)
					nextNew = line.NewLine + 1
				case "note":
					continue
				default:
					goto endBlock
				}
			}
		endBlock:
			marks = append(marks, blockMarks(removed, added, old, nextNew, total)...)
		}
	}
	return marks
}

func blockMarks(removed, added []int, old bool, nextNew, total int) []FileMark {
	var marks []FileMark
	if old {
		for _, line := range removed {
			marks = append(marks, FileMark{Line: line, Kind: "deleted"})
		}
		return marks
	}
	for i, line := range added {
		kind := "added"
		if i < len(removed) {
			kind = "modified"
		}
		marks = append(marks, FileMark{Line: line, Kind: kind})
	}
	if len(removed) > len(added) && total > 0 {
		marks = append(marks, FileMark{Line: min(max(nextNew, 1), total), Kind: "boundary"})
	}
	return marks
}

// deletedMarks marks a whole version in place of a file that is gone from the
// worktree, because none of its lines is left on disk.
func deletedMarks(total int) []FileMark {
	marks := make([]FileMark, 0, total)
	for line := 1; line <= total; line++ {
		marks = append(marks, FileMark{Line: line, Kind: "deleted"})
	}
	return marks
}
