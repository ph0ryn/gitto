package gitread

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// Object is the body of a Git tree or index entry. A limit is checked before
// reading a blob, so a truncated object carries its size and no partial data.
type Object struct {
	Kind      string
	Content   []byte
	Size      int64
	Truncated bool
}

// CommitEntry locates one exact repository-relative path in a commit.
func (repo Repository) CommitEntry(ctx context.Context, oid, path string) (*TreeEntry, error) {
	if oid == "" {
		return nil, nil
	}
	if !fullOID(oid) || path == "" {
		return nil, errors.New("gitread: commit file requires a full commit ID and path")
	}
	out, err := repo.Run(ctx, "--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", oid, "--", path)
	if err != nil {
		return nil, err
	}
	entries, err := parseCommitTree(out)
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if entry.Path == path {
			return &entry, nil
		}
	}
	return nil, nil
}

// IndexStages locates the existing index entries for path, using stage numbers
// as array indices. Stage zero is the normal entry, other stages are conflicts.
func (repo Repository) IndexStages(ctx context.Context, path string) ([4]*TreeEntry, error) {
	var stages [4]*TreeEntry
	if path == "" {
		return stages, errors.New("gitread: index file requires a path")
	}
	out, err := repo.Run(ctx, "--literal-pathspecs", "ls-files", "-z", "--stage", "--full-name", "--", path)
	if err != nil {
		return stages, err
	}
	records, err := splitNULRecords(out, "index stages")
	if err != nil {
		return stages, err
	}
	for _, record := range records {
		staged, err := parseIndexRecord(record)
		if err != nil {
			return stages, err
		}
		if staged.entry.Path == path {
			stages[staged.stage] = &staged.entry
		}
	}
	return stages, nil
}

// ReadObject reads a resolved tree or index entry by object ID. A gitlink
// records a commit reference and does not require the submodule repository.
func (repo Repository) ReadObject(ctx context.Context, entry TreeEntry, limit int64) (Object, error) {
	if limit < 1 || !fullOID(entry.OID) {
		return Object{}, errors.New("gitread: invalid object size limit or ID")
	}
	object := Object{Kind: "blob"}
	switch entry.Mode {
	case "120000":
		object.Kind = "symlink"
	case "160000":
		object.Content = []byte("Subproject commit " + entry.OID + "\n")
		object.Size = int64(len(object.Content))
		object.Kind = "submodule"
		if object.Size > limit {
			object.Content = nil
			object.Truncated = true
		}
		return object, nil
	}
	out, err := repo.Run(ctx, "cat-file", "-s", entry.OID)
	if err != nil {
		return Object{}, err
	}
	object.Size, err = strconv.ParseInt(strings.TrimSuffix(string(out), "\n"), 10, 64)
	if err != nil || object.Size < 0 {
		return Object{}, fmt.Errorf("gitread: unexpected object size for %s: %q", entry.OID, out)
	}
	if object.Size > limit {
		object.Truncated = true
		return object, nil
	}
	object.Content, err = repo.Run(ctx, "cat-file", "blob", entry.OID)
	if err != nil {
		return Object{}, err
	}
	if int64(len(object.Content)) != object.Size {
		return Object{}, fmt.Errorf("gitread: unexpected object length for %s", entry.OID)
	}
	return object, nil
}
