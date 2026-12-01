// Package workspace owns the persistent registration ledger and file watching.
package workspace

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"sync"
)

// Entry is one registered worktree. Root is the normalized absolute root
// supplied by Git discovery: the worktree root, or the Git directory for a
// bare repository.
type Entry struct {
	ID   string `json:"id"`
	Root string `json:"root"`
	Bare bool   `json:"bare"`
}

// Registry is the persistent ledger of registered worktrees. The server is the
// only writer. A registration is written to disk before Get can see it.
type Registry struct {
	path    string
	mu      sync.Mutex
	entries map[string]Entry // keyed by ID; the root is unique too
}

// OpenRegistry loads the ledger at path. A missing file is an empty ledger; an
// unreadable or malformed file is an error.
func OpenRegistry(path string) (*Registry, error) {
	r := &Registry{path: path, entries: map[string]Entry{}}

	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return r, nil
	}
	if err != nil {
		return nil, fmt.Errorf("workspace registry: read %s: %w", path, err)
	}

	var entries []Entry
	if err := json.Unmarshal(data, &entries); err != nil {
		return nil, fmt.Errorf("workspace registry: parse %s: %w", path, err)
	}
	if entries == nil {
		return nil, fmt.Errorf("workspace registry: %s: expected an array of registrations", path)
	}

	roots := make(map[string]string, len(entries)) // root -> ID
	for _, e := range entries {
		if e.ID == "" || e.Root == "" {
			return nil, fmt.Errorf("workspace registry: %s: entry with empty id or root", path)
		}
		if _, ok := r.entries[e.ID]; ok {
			return nil, fmt.Errorf("workspace registry: %s: duplicate id %q", path, e.ID)
		}
		if id, ok := roots[e.Root]; ok {
			return nil, fmt.Errorf("workspace registry: %s: root %q registered as both %q and %q", path, e.Root, id, e.ID)
		}
		r.entries[e.ID] = e
		roots[e.Root] = e.ID
	}
	return r, nil
}

// Register returns the entry for root, assigning and persisting a new ID when
// root is not registered yet. root must already be the normalized absolute root
// from Git discovery; it is used as the registration key as given. Concurrent
// and repeated registrations of the same root yield the same entry. The
// in-memory view changes only after the ledger replacement succeeds.
func (r *Registry) Register(root string, bare bool) (Entry, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	for _, e := range r.entries {
		if e.Root != root {
			continue
		}
		if e.Bare != bare {
			return Entry{}, fmt.Errorf("workspace registry: root %q is registered as bare=%t", root, e.Bare)
		}
		return e, nil
	}

	id, err := r.newID()
	if err != nil {
		return Entry{}, err
	}
	entry := Entry{ID: id, Root: root, Bare: bare}

	entries := make([]Entry, 0, len(r.entries)+1)
	for _, e := range r.entries {
		entries = append(entries, e)
	}
	entries = append(entries, entry)
	sort.Slice(entries, func(i, j int) bool { return entries[i].Root < entries[j].Root })

	if err := r.commit(entries); err != nil {
		return Entry{}, err
	}
	r.entries[entry.ID] = entry
	return entry, nil
}

// Get returns the entry registered under id.
func (r *Registry) Get(id string) (Entry, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()

	e, ok := r.entries[id]
	return e, ok
}

// idBytes is the entropy behind an ID: 64 random bits rendered as 11 URL-safe
// characters, short enough to read in a display URL.
const idBytes = 8

// newID generates an unused ID. Callers hold r.mu.
func (r *Registry) newID() (string, error) {
	for range 10 {
		b := make([]byte, idBytes)
		if _, err := rand.Read(b); err != nil {
			return "", fmt.Errorf("workspace registry: generate id: %w", err)
		}
		id := base64.RawURLEncoding.EncodeToString(b)
		if _, ok := r.entries[id]; !ok {
			return id, nil
		}
	}
	return "", errors.New("workspace registry: could not generate a unique id")
}

// commit replaces the ledger with entries. Callers hold r.mu.
func (r *Registry) commit(entries []Entry) error {
	data, err := json.MarshalIndent(entries, "", "  ")
	if err != nil {
		return fmt.Errorf("workspace registry: encode %s: %w", r.path, err)
	}
	data = append(data, '\n')
	return writeFileAtomic(r.path, data)
}

// writeFileAtomic writes data to a private temporary file next to path and
// replaces path with it, so a reader sees either the old or the new ledger.
func writeFileAtomic(path string, data []byte) (err error) {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, ".registry-*.tmp")
	if err != nil {
		return fmt.Errorf("workspace registry: create temp file in %s: %w", dir, err)
	}
	tmp := f.Name()
	defer func() {
		if err != nil {
			os.Remove(tmp)
		}
	}()

	if _, err = f.Write(data); err != nil {
		f.Close()
		return fmt.Errorf("workspace registry: write %s: %w", tmp, err)
	}
	if err = f.Sync(); err != nil {
		f.Close()
		return fmt.Errorf("workspace registry: sync %s: %w", tmp, err)
	}
	if err = f.Close(); err != nil {
		return fmt.Errorf("workspace registry: close %s: %w", tmp, err)
	}
	if err = os.Rename(tmp, path); err != nil {
		return fmt.Errorf("workspace registry: replace %s: %w", path, err)
	}
	return nil
}
