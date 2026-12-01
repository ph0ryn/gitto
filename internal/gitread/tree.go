package gitread

import (
	"bytes"
	"context"
	"fmt"
	"strings"
)

// TreeEntry is one file recorded in a commit tree or in the index.
//
// Path is relative to the repository root. Mode is the six-digit octal file
// mode Git prints, so a symlink is 120000 and a submodule is 160000. OID is the
// full object name of the recorded blob or gitlink commit. Directories are not
// entries: the caller groups the paths into levels.
type TreeEntry struct {
	Path string `json:"path"`
	Mode string `json:"mode"`
	OID  string `json:"oid"`
}

// CommitTree lists the files recorded in a commit's tree.
//
// oid must be the complete object name of a commit; a revision expression is
// resolved by the caller and is never built here from a path. Paths are
// relative to the repository root, and subdirectories are not listed. An empty
// commit tree is an empty result, not an error. Untracked and deleted files are
// not part of a commit tree: the caller adds them from the worktree status.
func (repo Repository) CommitTree(ctx context.Context, oid string) ([]TreeEntry, error) {
	if !isFullObjectName(oid) {
		return nil, fmt.Errorf("gitread: commit tree: %q is not a full object name", oid)
	}
	out, err := repo.Run(ctx, "ls-tree", "-r", "-z", "--full-tree", oid)
	if err != nil {
		return nil, err
	}
	return parseCommitTree(out)
}

// IndexTree lists the files recorded in the repository index.
//
// Paths are relative to the worktree root, and subdirectories are not listed.
// A path in a merge conflict has several index entries but is returned once:
// stage 0 when the path is merged, otherwise ours (2), then theirs (3), then
// base (1). Untracked files and paths staged for deletion are absent, and the
// caller adds them from the worktree status. An empty or missing index is an
// empty result, not an error. A bare repository has no index and yields no
// entries.
func (repo Repository) IndexTree(ctx context.Context) ([]TreeEntry, error) {
	out, err := repo.Run(ctx, "ls-files", "--stage", "-z", "--full-name")
	if err != nil {
		return nil, err
	}
	return parseIndexTree(out)
}

// stagedEntry is the chosen index entry for a path and the stage it came from.
type stagedEntry struct {
	entry TreeEntry
	stage int
}

// indexStageRank orders the index stages from the most to the least preferred
// entry for one path: merged, ours, theirs, base.
var indexStageRank = [4]int{0, 3, 1, 2}

// parseCommitTree reads NUL-delimited recursive ls-tree records. A record is
// "<mode> SP <type> SP <oid> TAB <path>"; the path is not quoted and may itself
// contain a tab.
func parseCommitTree(out []byte) ([]TreeEntry, error) {
	records, err := splitNULRecords(out, "commit tree")
	if err != nil {
		return nil, err
	}

	var entries []TreeEntry
	for _, record := range records {
		meta, path, ok := strings.Cut(string(record), "\t")
		if !ok {
			return nil, fmt.Errorf("gitread: commit tree: record %q has no path delimiter", record)
		}
		fields := strings.Split(meta, " ")
		if len(fields) != 3 || fields[0] == "" || fields[1] == "" || fields[2] == "" {
			return nil, fmt.Errorf("gitread: commit tree: malformed metadata %q", meta)
		}
		mode, objectType, oid := fields[0], fields[1], fields[2]
		if !isTreeMode(mode) {
			return nil, fmt.Errorf("gitread: commit tree: malformed mode %q", mode)
		}
		if objectType != "blob" && objectType != "commit" {
			return nil, fmt.Errorf("gitread: commit tree: unexpected object type %q", objectType)
		}
		if !isFullObjectName(oid) {
			return nil, fmt.Errorf("gitread: commit tree: malformed object name %q", oid)
		}
		if path == "" {
			return nil, fmt.Errorf("gitread: commit tree: record %q has no path", record)
		}
		entries = append(entries, TreeEntry{Path: path, Mode: mode, OID: oid})
	}
	return entries, nil
}

// parseIndexTree reads NUL-delimited ls-files --stage records. A record is
// "<mode> SP <oid> SP <stage> TAB <path>"; the path is not quoted and may
// itself contain a tab.
func parseIndexTree(out []byte) ([]TreeEntry, error) {
	records, err := splitNULRecords(out, "index tree")
	if err != nil {
		return nil, err
	}

	byPath := make(map[string]stagedEntry, len(records))
	order := make([]string, 0, len(records))
	for _, record := range records {
		meta, path, ok := strings.Cut(string(record), "\t")
		if !ok {
			return nil, fmt.Errorf("gitread: index tree: record %q has no path delimiter", record)
		}
		fields := strings.Split(meta, " ")
		if len(fields) != 3 || fields[0] == "" || fields[1] == "" || fields[2] == "" {
			return nil, fmt.Errorf("gitread: index tree: malformed metadata %q", meta)
		}
		mode, oid, stageText := fields[0], fields[1], fields[2]
		if !isTreeMode(mode) {
			return nil, fmt.Errorf("gitread: index tree: malformed mode %q", mode)
		}
		if !isFullObjectName(oid) {
			return nil, fmt.Errorf("gitread: index tree: malformed object name %q", oid)
		}
		if len(stageText) != 1 || stageText[0] < '0' || stageText[0] > '3' {
			return nil, fmt.Errorf("gitread: index tree: unexpected stage %q", stageText)
		}
		if path == "" {
			return nil, fmt.Errorf("gitread: index tree: record %q has no path", record)
		}
		stage := int(stageText[0] - '0')

		current, seen := byPath[path]
		if !seen {
			order = append(order, path)
			byPath[path] = stagedEntry{entry: TreeEntry{Path: path, Mode: mode, OID: oid}, stage: stage}
			continue
		}
		if indexStageRank[stage] < indexStageRank[current.stage] {
			current.entry = TreeEntry{Path: path, Mode: mode, OID: oid}
			current.stage = stage
			byPath[path] = current
		}
	}

	var entries []TreeEntry
	for _, path := range order {
		entries = append(entries, byPath[path].entry)
	}
	return entries, nil
}

// splitNULRecords splits NUL-delimited machine output into its records. Every
// record Git prints for -z ends with NUL, so a non-empty output must end with
// one, and an empty record is malformed.
func splitNULRecords(out []byte, command string) ([][]byte, error) {
	if len(out) == 0 {
		return nil, nil
	}
	if out[len(out)-1] != 0 {
		return nil, fmt.Errorf("gitread: %s: output is not NUL-terminated", command)
	}
	records := bytes.Split(out[:len(out)-1], []byte{0})
	for _, record := range records {
		if len(record) == 0 {
			return nil, fmt.Errorf("gitread: %s: empty record", command)
		}
	}
	return records, nil
}

// isTreeMode reports whether mode is a six-digit octal file mode as Git prints
// it for a tree or index entry.
func isTreeMode(mode string) bool {
	if len(mode) != 6 {
		return false
	}
	for i := 0; i < len(mode); i++ {
		if mode[i] < '0' || mode[i] > '7' {
			return false
		}
	}
	return true
}

// isFullObjectName reports whether s is a complete SHA-1 or SHA-256 object
// name. Abbreviated names and revision expressions are not accepted, so a
// caller cannot smuggle an option or a path into an object argument.
func isFullObjectName(s string) bool {
	if len(s) != 40 && len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F' {
			continue
		}
		return false
	}
	return true
}
