package browse

import (
	"context"
	"maps"
	"path"
	"slices"
	"strings"

	"github.com/ph0ryn/gitto/internal/gitread"
)

// Node is a child of the directory shown in the Files pane.
type Node struct {
	Path   string `json:"path"`
	Name   string `json:"name"`
	Kind   string `json:"kind"`
	Change string `json:"change,omitempty"`
}

func treeEntries(ctx context.Context, repo gitread.Repository, target Target) ([]gitread.TreeEntry, error) {
	if target.Working {
		return repo.IndexTree(ctx)
	}
	if target.OID != "" {
		return repo.CommitTree(ctx, target.OID)
	}
	return nil, nil
}

// DeletedFolders returns ancestors of deleted paths absent from the target Git tree.
func DeletedFolders(ctx context.Context, repo gitread.Repository, target Target, changes []gitread.Change) ([]string, error) {
	if !slices.ContainsFunc(changes, func(c gitread.Change) bool { return c.Kind == "deleted" }) {
		return nil, nil
	}
	entries, err := treeEntries(ctx, repo, target)
	if err != nil {
		return nil, err
	}
	return slices.Sorted(maps.Keys(deletedFolders(entries, changes))), nil
}

func deletedFolders(entries []gitread.TreeEntry, changes []gitread.Change) map[string]bool {
	folders := make(map[string]bool)
	missingFromWorktree := make(map[string]bool)
	for _, change := range changes {
		if change.Kind != "deleted" {
			continue
		}
		for dir := path.Dir(change.Path); dir != "."; dir = path.Dir(dir) {
			folders[dir] = true
		}
		if change.Comparison == "unstaged" {
			missingFromWorktree[change.Path] = true
		}
	}
	if len(folders) == 0 {
		return folders
	}
	keepParents := func(file string) {
		for dir := path.Dir(file); dir != "."; dir = path.Dir(dir) {
			delete(folders, dir)
		}
	}
	for _, entry := range entries {
		if !missingFromWorktree[entry.Path] {
			keepParents(entry.Path)
		}
	}
	for _, change := range changes {
		if change.Kind == "untracked" {
			keepParents(change.Path)
		}
	}
	return folders
}

// ListTree lists one level. The status supplied by the overview adds paths
// missing from the index and provides decorations for files and directories.
func ListTree(ctx context.Context, repo gitread.Repository, target Target, dir string, changes []gitread.Change) ([]Node, error) {
	entries, err := treeEntries(ctx, repo, target)
	if err != nil {
		return nil, err
	}

	files := make(map[string]Node, len(entries))
	for _, entry := range entries {
		kind := "blob"
		switch entry.Mode {
		case "120000":
			kind = "symlink"
		case "160000":
			kind = "submodule"
		}
		files[entry.Path] = Node{Path: entry.Path, Name: path.Base(entry.Path), Kind: kind}
	}
	for _, change := range changes {
		if !target.Working && change.Kind == "deleted" {
			continue
		}
		node, known := files[change.Path]
		if !known {
			node = Node{Path: change.Path, Name: path.Base(change.Path), Kind: "blob"}
		}
		state := change.Kind
		if state == "renamed" || state == "copied" {
			state = "modified"
		}
		node.Change = strongerChange(node.Change, state)
		files[node.Path] = node
	}

	prefix := ""
	if dir != "" {
		prefix = dir + "/"
	}
	folders := make(map[string]Node)
	children := make([]Node, 0)
	for _, file := range files {
		relative, ok := strings.CutPrefix(file.Path, prefix)
		if !ok || relative == "" {
			continue
		}
		name, _, nested := strings.Cut(relative, "/")
		if !nested {
			children = append(children, file)
			continue
		}
		folderChange := file.Change
		if folderChange == "deleted" {
			folderChange = "modified"
		}
		folder := folders[name]
		folder = Node{Path: prefix + name, Name: name, Kind: "tree", Change: strongerChange(folder.Change, folderChange)}
		folders[name] = folder
	}
	deleted := deletedFolders(entries, changes)
	for _, folder := range folders {
		if deleted[folder.Path] {
			folder.Change = "deleted"
		}
		children = append(children, folder)
	}
	slices.SortFunc(children, func(a, b Node) int {
		switch {
		case a.Kind == "tree" && b.Kind != "tree":
			return -1
		case a.Kind != "tree" && b.Kind == "tree":
			return 1
		default:
			return strings.Compare(a.Name, b.Name)
		}
	})
	return children, nil
}

func strongerChange(a, b string) string {
	priority := [...]string{"untracked", "added", "modified", "deleted", "conflicted"}
	if slices.Index(priority[:], a) > slices.Index(priority[:], b) {
		return a
	}
	return b
}
