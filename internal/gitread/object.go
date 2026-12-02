package gitread

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
)

// Object is the body of a Git tree or index entry. A limit is checked before
// reading a blob, so a truncated object carries its size and no partial data.
type Object struct {
	Kind      string
	Content   []byte
	Size      int64
	Truncated bool
}

type objectCache struct {
	mu    sync.Mutex
	blobs map[string][]byte
}

// WithObjectCache reuses small immutable blobs across reads of a repository.
func (repo Repository) WithObjectCache() Repository {
	repo.objects = &objectCache{blobs: make(map[string][]byte)}
	return repo
}

func (c *objectCache) get(oid string) ([]byte, bool) {
	if c == nil {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	data, found := c.blobs[oid]
	return data, found
}

func (c *objectCache) put(oid string, data []byte) {
	if c == nil || len(data) > 1<<20 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.blobs) >= 16 {
		clear(c.blobs)
	}
	c.blobs[oid] = bytes.Clone(data)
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
	if entry.Mode == "120000" {
		object.Kind = "symlink"
	}
	if entry.Mode == "160000" {
		object.Content = []byte("Subproject commit " + entry.OID + "\n")
		object.Size = int64(len(object.Content))
		object.Kind = "submodule"
		if object.Size > limit {
			object.Content = nil
			object.Truncated = true
		}
		return object, nil
	}
	if data, found := repo.objects.get(entry.OID); found {
		object.Size = int64(len(data))
		object.Truncated = object.Size > limit
		if !object.Truncated {
			object.Content = bytes.Clone(data)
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
	repo.objects.put(entry.OID, object.Content)
	return object, nil
}

// ReadObjects reads several named entries in order, checking sizes in batch
// before asking Git for their contents. Oversized blobs stay in the result
// with their full size but do not cross the subprocess boundary.
func (repo Repository) ReadObjects(ctx context.Context, entries []TreeEntry, limit int64) ([]Object, error) {
	if limit < 1 || repo.Root == "" {
		return nil, errors.New("gitread: invalid batch object limit or repository")
	}
	objects := make([]Object, len(entries))
	var pending []int
	var checks strings.Builder
	for i, entry := range entries {
		if !fullOID(entry.OID) {
			return nil, fmt.Errorf("gitread: invalid batch object ID %q", entry.OID)
		}
		switch entry.Mode {
		case "160000":
			object, err := repo.ReadObject(ctx, entry, limit)
			if err != nil {
				return nil, err
			}
			objects[i] = object
			continue
		case "120000":
			objects[i].Kind = "symlink"
		default:
			objects[i].Kind = "blob"
		}
		pending = append(pending, i)
		fmt.Fprintln(&checks, entry.OID)
	}
	if len(pending) == 0 {
		return objects, nil
	}
	out, err := runGitInput(ctx, repo.Root, strings.NewReader(checks.String()), "cat-file", "--batch-check")
	if err != nil {
		return nil, err
	}
	info := strings.Split(strings.TrimSuffix(string(out), "\n"), "\n")
	if len(info) != len(pending) {
		return nil, errors.New("gitread: unexpected number of batch object headers")
	}
	contentIndexes := make([]int, 0, len(pending))
	var request strings.Builder
	for j, i := range pending {
		size, err := batchSize(info[j], entries[i].OID)
		if err != nil {
			return nil, err
		}
		objects[i].Size = size
		objects[i].Truncated = size > limit
		if !objects[i].Truncated {
			contentIndexes = append(contentIndexes, i)
			fmt.Fprintln(&request, entries[i].OID)
		}
	}
	if len(contentIndexes) == 0 {
		return objects, nil
	}
	out, err = runGitInput(ctx, repo.Root, strings.NewReader(request.String()), "cat-file", "--batch")
	if err != nil {
		return nil, err
	}
	for _, i := range contentIndexes {
		header, rest, found := bytes.Cut(out, []byte{'\n'})
		size, err := batchSize(string(header), entries[i].OID)
		if err != nil {
			return nil, err
		}
		if !found || size != objects[i].Size || size >= int64(len(rest)) || rest[size] != '\n' {
			return nil, fmt.Errorf("gitread: unexpected batch object body for %s", entries[i].OID)
		}
		objects[i].Content = rest[:size:size]
		out = rest[size+1:]
	}
	if len(out) != 0 {
		return nil, errors.New("gitread: unexpected data after batch objects")
	}
	return objects, nil
}

func batchSize(line, oid string) (int64, error) {
	fields := strings.Fields(line)
	if len(fields) == 3 && strings.EqualFold(fields[0], oid) && fields[1] == "blob" {
		size, err := strconv.ParseInt(fields[2], 10, 64)
		if err == nil && size >= 0 {
			return size, nil
		}
	}
	return 0, fmt.Errorf("gitread: unexpected batch object header for %s: %q", oid, line)
}
