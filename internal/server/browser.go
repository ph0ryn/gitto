package server

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ph0ryn/gitto/internal/browse"
	"github.com/ph0ryn/gitto/internal/gitread"
	"github.com/ph0ryn/gitto/internal/version"
	"github.com/ph0ryn/gitto/internal/workspace"
)

type browser struct {
	registry *workspace.Registry
	monitor  *workspace.Monitor
	epoch    string
	mu       sync.Mutex
	repos    map[string]*viewRepository
}

type viewRepository struct {
	repo         gitread.Repository
	watch        workspace.WatchTarget
	mu           sync.Mutex
	live         *overview
	fixedDiff    fixedRead[browse.DiffResult]
	fixedChanges fixedRead[[]gitread.Change]
	fixedStats   fixedRead[gitread.ChangeStats]
}

// fixedRead caches one read of an immutable commit and shares reads that are
// already running, so requests that open the same commit at the same time run
// one Git command instead of one each. The cached value belongs to the OID it
// was read for; a read for another OID replaces it.
type fixedRead[T any] struct {
	mu      sync.Mutex
	oid     string
	value   T
	valid   bool
	flights map[string]*fixedFlight[T]
}

// fixedFlight is one running read. It is cancelled when its last caller leaves,
// so an abandoned read stops early while callers that are still waiting keep it.
type fixedFlight[T any] struct {
	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}
	oid    string
	left   int // callers waiting on the read; guarded by fixedRead.mu
	value  T
	err    error
}

// get returns the read for oid, running read once for concurrent callers of the
// same commit. A caller that is cancelled returns its own error without
// cancelling a read that another caller still waits for.
func (c *fixedRead[T]) get(ctx context.Context, oid string, read func(context.Context) (T, error)) (T, error) {
	c.mu.Lock()
	if c.valid && c.oid == oid {
		value := c.value
		c.mu.Unlock()
		return value, nil
	}
	flight := c.flights[oid]
	if flight == nil {
		flightCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
		flight = &fixedFlight[T]{ctx: flightCtx, cancel: cancel, done: make(chan struct{}), oid: oid}
		if c.flights == nil {
			c.flights = make(map[string]*fixedFlight[T])
		}
		c.flights[oid] = flight
		go c.run(flight, read)
	}
	flight.left++
	c.mu.Unlock()

	select {
	case <-flight.done:
		return flight.value, flight.err
	case <-ctx.Done():
		c.leave(flight)
		var zero T
		return zero, ctx.Err()
	}
}

func (c *fixedRead[T]) run(flight *fixedFlight[T], read func(context.Context) (T, error)) {
	value, err := read(flight.ctx)
	c.mu.Lock()
	if err == nil {
		c.oid, c.value, c.valid = flight.oid, value, true
	}
	c.endLocked(flight)
	flight.value, flight.err = value, err
	c.mu.Unlock()
	flight.cancel()
	close(flight.done)
}

// leave drops one waiting caller and cancels the read once nobody waits for it.
func (c *fixedRead[T]) leave(flight *fixedFlight[T]) {
	c.mu.Lock()
	defer c.mu.Unlock()
	flight.left--
	if flight.left > 0 {
		return
	}
	c.endLocked(flight)
	flight.cancel()
}

// endLocked stops sharing a read that finished or lost its last caller.
func (c *fixedRead[T]) endLocked(flight *fixedFlight[T]) {
	if c.flights[flight.oid] == flight {
		delete(c.flights, flight.oid)
	}
}

type overview struct {
	Bare           bool             `json:"bare,omitempty"`
	DeletedFolders []string         `json:"deletedFolders,omitempty"`
	Root           string           `json:"root"`
	Name           string           `json:"name"`
	Target         browse.Target    `json:"target"`
	Refs           []gitread.Ref    `json:"refs"`
	Changes        []gitread.Change `json:"changes"`
	Generation     string           `json:"generation"`
	Version        string           `json:"version"`
}

// NewBrowser creates the read-only, same-origin HTTP handler for a server run.
func NewBrowser(host string, registry *workspace.Registry, monitor *workspace.Monitor, assets fs.FS) http.Handler {
	b := &browser{
		registry: registry, monitor: monitor, epoch: rand.Text(),
		repos: make(map[string]*viewRepository),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/w/{id}/view", b.request(b.view))
	mux.HandleFunc("GET /api/w/{id}/tree", b.request(b.tree))
	mux.HandleFunc("GET /api/w/{id}/history", b.request(b.history))
	mux.HandleFunc("GET /api/w/{id}/search", b.request(b.search))
	mux.HandleFunc("GET /api/w/{id}/file", b.request(b.file))
	mux.HandleFunc("GET /api/w/{id}/diff", b.request(b.diff))
	mux.HandleFunc("GET /api/w/{id}/change-stats", b.request(b.changeStats))
	mux.HandleFunc("GET /api/w/{id}/events", b.request(b.events))
	mux.HandleFunc("/api/", http.NotFound)
	if assets != nil {
		page := func(w http.ResponseWriter, r *http.Request) {
			data, err := fs.ReadFile(assets, "index.html")
			if err != nil {
				http.Error(w, "web viewer is unavailable", http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
			_, _ = w.Write(data)
		}
		mux.HandleFunc("GET /{$}", page)
		mux.HandleFunc("GET /w/{id}", page)
		mux.Handle("GET /assets/", http.FileServerFS(assets))
		mux.Handle("GET /favicon.ico", http.FileServerFS(assets))
		mux.Handle("GET /gitto.png", http.FileServerFS(assets))
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		origin := r.Header.Get("Origin")
		if r.Host != host || (origin != "" && origin != "http://"+host) ||
			(strings.HasPrefix(r.URL.Path, "/api/") && r.Header.Get("Sec-Fetch-Site") == "cross-site") {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (b *browser) request(next func(http.ResponseWriter, *http.Request, *viewRepository)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		entry, found := b.registry.Get(id)
		if !found {
			http.Error(w, "worktree is not registered", http.StatusNotFound)
			return
		}
		state, err := b.repository(r.Context(), entry)
		if err != nil {
			http.Error(w, err.Error(), http.StatusUnprocessableEntity)
			return
		}
		next(w, r, state)
	}
}

func (b *browser) repository(ctx context.Context, entry workspace.Entry) (*viewRepository, error) {
	b.mu.Lock()
	state := b.repos[entry.ID]
	b.mu.Unlock()
	if state != nil {
		return state, nil
	}
	repo, err := gitread.Discover(ctx, entry.Root)
	if err != nil {
		return nil, err
	}
	if repo.Root != entry.Root || repo.Bare != entry.Bare {
		return nil, fmt.Errorf("registered worktree changed at %s", entry.Root)
	}
	state = &viewRepository{
		repo:  repo.WithObjectCache(),
		watch: workspace.WatchTarget{Root: repo.Root, Bare: repo.Bare, GitDir: repo.GitDir, CommonDir: repo.CommonDir},
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if existing := b.repos[entry.ID]; existing != nil {
		return existing, nil
	}
	b.repos[entry.ID] = state
	return state, nil
}

func (b *browser) generation(state *viewRepository) string {
	return b.generationValue(b.monitor.Generation(state.watch))
}

func (b *browser) generationValue(value uint64) string {
	return b.epoch + "/" + strconv.FormatUint(value, 10)
}

func (b *browser) view(w http.ResponseWriter, r *http.Request, state *viewRepository) {
	ctx := r.Context()
	q := r.URL.Query()
	generation := b.generation(state)
	selector := browse.Selector{Kind: q.Get("kind"), Name: q.Get("name")}
	target, err := browse.Resolve(ctx, state.repo, selector)
	if err != nil {
		http.Error(w, err.Error(), http.StatusUnprocessableEntity)
		return
	}
	refs, err := state.repo.Refs(ctx)
	if err != nil {
		b.readError(w, err)
		return
	}
	var changes []gitread.Change
	if target.Working {
		changes, err = state.repo.Status(ctx)
	} else if selector.Kind != "branch" {
		changes, err = state.committedChanges(ctx, target)
	}
	if err != nil {
		b.readError(w, err)
		return
	}
	deletedFolders, err := browse.DeletedFolders(ctx, state.repo, target, changes)
	if err != nil {
		b.readError(w, err)
		return
	}
	// A fixed commit is immutable, so only the worktree can move while it is
	// read; reporting a fixed commit as stale would discard a correct answer.
	if target.Working && generation != b.generation(state) {
		b.stale(w)
		return
	}
	data := overview{
		Bare:           state.repo.Bare,
		DeletedFolders: deletedFolders,
		Root:           state.repo.Root, Name: filepath.Base(state.repo.Root), Target: target,
		Refs: append([]gitread.Ref{}, refs...), Changes: append([]gitread.Change{}, changes...),
		Generation: generation, Version: version.Current(),
	}
	if target.Working {
		state.mu.Lock()
		state.live = &data
		state.mu.Unlock()
	}
	writeJSON(w, data)
}

func (b *browser) readTarget(w http.ResponseWriter, r *http.Request, state *viewRepository) (browse.Target, []gitread.Change, bool) {
	q := r.URL.Query()
	working, err := strconv.ParseBool(q.Get("working"))
	if err != nil {
		http.Error(w, "invalid target", http.StatusBadRequest)
		return browse.Target{}, nil, false
	}
	target := browse.Target{Working: working, OID: q.Get("oid")}
	if !working {
		return target, nil, true
	}
	generation := q.Get("generation")
	state.mu.Lock()
	data := state.live
	state.mu.Unlock()
	if data == nil || generation != data.Generation || target.OID != data.Target.OID || generation != b.generation(state) {
		b.stale(w)
		return browse.Target{}, nil, false
	}
	return data.Target, data.Changes, true
}

func (b *browser) tree(w http.ResponseWriter, r *http.Request, state *viewRepository) {
	target, changes, ok := b.readTarget(w, r, state)
	if !ok {
		return
	}
	q := r.URL.Query()
	dir := q.Get("dir")
	if dir != "" && (!fs.ValidPath(dir) || dir == ".") {
		http.Error(w, "invalid directory", http.StatusBadRequest)
		return
	}
	includeChanges := true
	if q.Has("changes") {
		var err error
		includeChanges, err = strconv.ParseBool(q.Get("changes"))
		if err != nil {
			http.Error(w, "invalid changes option", http.StatusBadRequest)
			return
		}
	}
	if !includeChanges {
		changes = nil
	} else if !target.Working {
		fixed, err := state.committedChanges(r.Context(), target)
		if err != nil {
			b.readError(w, err)
			return
		}
		changes = fixed
	}
	nodes, err := browse.ListTree(r.Context(), state.repo, target, dir, changes)
	if err != nil {
		b.readError(w, err)
		return
	}
	if b.isStale(r, state, target) {
		b.stale(w)
		return
	}
	writeJSON(w, map[string][]browse.Node{"nodes": nodes})
}

func (b *browser) history(w http.ResponseWriter, r *http.Request, state *viewRepository) {
	q := r.URL.Query()
	offset := 0
	if text := q.Get("offset"); text != "" {
		value, err := strconv.Atoi(text)
		if err != nil || value < 0 {
			http.Error(w, "invalid history offset", http.StatusBadRequest)
			return
		}
		offset = value
	}
	const pageSize = 50
	oid := q.Get("oid")
	commits, err := state.repo.History(r.Context(), oid, offset, pageSize+1)
	if err != nil {
		b.readError(w, err)
		return
	}
	hasMore := len(commits) > pageSize
	if hasMore {
		commits = commits[:pageSize]
	}
	total := len(commits)
	if offset != 0 || hasMore {
		total, err = state.repo.HistoryCount(r.Context(), oid)
		if err != nil {
			b.readError(w, err)
			return
		}
	}
	writeJSON(w, struct {
		Commits []gitread.Commit `json:"commits"`
		HasMore bool             `json:"hasMore"`
		Total   int              `json:"total"`
	}{append([]gitread.Commit{}, commits...), hasMore, total})
}

func (b *browser) search(w http.ResponseWriter, r *http.Request, state *viewRepository) {
	target, _, ok := b.readTarget(w, r, state)
	if !ok {
		return
	}
	oid := target.OID
	if target.Working {
		oid = ""
	} else if oid == "" {
		writeJSON(w, gitread.SearchResult{Files: []gitread.SearchFile{}})
		return
	}
	result, err := state.repo.Search(r.Context(), oid, r.URL.Query().Get("q"))
	if err != nil {
		b.readError(w, err)
		return
	}
	if b.isStale(r, state, target) {
		b.stale(w)
		return
	}
	writeJSON(w, result)
}

func (b *browser) file(w http.ResponseWriter, r *http.Request, state *viewRepository) {
	target, changes, ok := b.readTarget(w, r, state)
	if !ok {
		return
	}
	req := fileRequest(r)
	if !b.allowFile(w, r, state, target, changes, req.Path) {
		return
	}
	result, err := browse.ReadFile(r.Context(), state.repo, target, req)
	if err != nil {
		b.readError(w, err)
		return
	}
	if b.isStale(r, state, target) {
		b.stale(w)
		return
	}
	writeJSON(w, result)
}

func (b *browser) diff(w http.ResponseWriter, r *http.Request, state *viewRepository) {
	target, changes, ok := b.readTarget(w, r, state)
	if !ok {
		return
	}
	req := fileRequest(r)
	if !b.allowFile(w, r, state, target, changes, req.Path) {
		return
	}
	var result browse.DiffResult
	var err error
	if !target.Working && req.Path == "" && (req.Compare == "" || req.Compare == gitread.Committed) {
		result, err = state.committedDiff(r.Context(), target)
	} else {
		result, err = browse.ReadDiff(r.Context(), state.repo, target, req)
	}
	if err != nil {
		b.readError(w, err)
		return
	}
	if b.isStale(r, state, target) {
		b.stale(w)
		return
	}
	writeJSON(w, result)
}

func (b *browser) changeStats(w http.ResponseWriter, r *http.Request, state *viewRepository) {
	target, changes, ok := b.readTarget(w, r, state)
	if !ok {
		return
	}
	ctx := r.Context()
	var result gitread.ChangeStats
	var err error
	if target.Working {
		result, err = state.repo.WorkingChangeStats(ctx, changes)
	} else {
		result, err = state.fixedStats.get(ctx, target.OID, func(ctx context.Context) (gitread.ChangeStats, error) {
			return state.repo.CommitStats(ctx, target.OID)
		})
	}
	if b.isStale(r, state, target) {
		b.stale(w)
		return
	}
	if err != nil {
		b.readError(w, err)
		return
	}
	writeJSON(w, result)
}

func fileRequest(r *http.Request) browse.FileRequest {
	query := r.URL.Query()
	return browse.FileRequest{
		Path: query.Get("path"), OldPath: query.Get("oldPath"),
		Side: query.Get("side"), Compare: gitread.Comparison(query.Get("compare")),
	}
}

func (b *browser) allowFile(w http.ResponseWriter, r *http.Request, state *viewRepository, target browse.Target, changes []gitread.Change, path string) bool {
	if !target.Working || path == "" {
		return true
	}
	if slices.ContainsFunc(changes, func(c gitread.Change) bool { return c.Path == path || c.OldPath == path }) {
		return true
	}
	stages, err := state.repo.IndexStages(r.Context(), path)
	if err != nil {
		b.readError(w, err)
		return false
	}
	for _, entry := range stages {
		if entry != nil {
			return true
		}
	}
	http.Error(w, "file is absent from the selected worktree", http.StatusNotFound)
	return false
}

func (s *viewRepository) committedDiff(ctx context.Context, target browse.Target) (browse.DiffResult, error) {
	return s.fixedDiff.get(ctx, target.OID, func(ctx context.Context) (browse.DiffResult, error) {
		return browse.ReadDiff(ctx, s.repo, target, browse.FileRequest{Compare: gitread.Committed})
	})
}

func (s *viewRepository) committedChanges(ctx context.Context, target browse.Target) ([]gitread.Change, error) {
	if target.OID == "" {
		return []gitread.Change{}, nil
	}
	return s.fixedChanges.get(ctx, target.OID, func(ctx context.Context) ([]gitread.Change, error) {
		return s.repo.CommitChanges(ctx, target.OID)
	})
}

func (b *browser) events(w http.ResponseWriter, r *http.Request, state *viewRepository) {
	rc := http.NewResponseController(w)
	updates, release, err := b.monitor.Subscribe(state.watch)
	if err != nil {
		w.Header().Set("Content-Type", "text/event-stream")
		log.Printf("gitto: subscribe to filesystem updates: %v", err)
		sendEvent(w, b.generation(state), workspace.ErrWatchRegistration)
		return
	}
	defer release()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	sendEvent(w, b.generation(state), nil)
	if err := rc.Flush(); err != nil {
		return
	}
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case update, open := <-updates:
			if !open {
				return
			}
			sendEvent(w, b.generationValue(update.Generation), update.Err)
		case <-heartbeat.C:
			_, _ = fmt.Fprint(w, ": heartbeat\n\n")
		}
		if err := rc.Flush(); err != nil {
			return
		}
	}
}

func sendEvent(w http.ResponseWriter, generation string, err error) {
	event := map[string]string{"generation": generation}
	if errors.Is(err, workspace.ErrWatchRegistration) {
		event["error"] = "watch-unavailable"
	}
	data, _ := json.Marshal(event)
	_, _ = fmt.Fprintf(w, "data: %s\n\n", data)
}

func (b *browser) isStale(r *http.Request, state *viewRepository, target browse.Target) bool {
	return target.Working && r.URL.Query().Get("generation") != b.generation(state)
}

func (b *browser) stale(w http.ResponseWriter) {
	http.Error(w, "worktree changed; refresh the view", http.StatusConflict)
}

func (b *browser) readError(w http.ResponseWriter, err error) {
	http.Error(w, err.Error(), http.StatusUnprocessableEntity)
}

func writeJSON(w http.ResponseWriter, payload any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(payload)
}
