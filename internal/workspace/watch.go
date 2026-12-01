package workspace

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
)

const (
	// coalesceQuiet is how long a batch waits for further events.
	coalesceQuiet = 50 * time.Millisecond
	// coalesceMax bounds how long a continuous stream of events delays an
	// update.
	coalesceMax = 500 * time.Millisecond
)

// WatchTarget identifies one repository view to watch. Root is the worktree
// root, or the git directory of a bare repository. GitDir is the
// worktree-local git directory and CommonDir the shared git directory; a bare
// target uses Root for both.
type WatchTarget struct {
	Root      string
	GitDir    string
	CommonDir string
	Bare      bool
}

// Update reports that a watched target changed. Generation is the update
// generation of the target; Err carries a watcher failure. A registration
// failure reports the generation of the batch that found it, so the error and
// the refresh it needs arrive together; other failures keep the previous
// generation.
type Update struct {
	Generation uint64
	Err        error
}

// Monitor watches registered repository targets with fsnotify and reports
// coalesced generation bumps. One Monitor is shared by all viewers of a
// server; watch registrations are shared between subscriptions of the same
// target and between targets whose scopes overlap.
type Monitor struct {
	watcher *fsnotify.Watcher

	mu          sync.Mutex
	closed      bool
	targets     map[string]*targetState // target key -> active subscriptions
	watched     map[string]int          // watch path -> number of targets needing it
	generations map[string]uint64       // target key -> update generation
	pending     map[string]fsnotify.Op  // event paths and operations of the current batch
	rescan      bool                    // the current batch rescans the whole scope
	first       time.Time               // first event of the current batch
	timer       *time.Timer
	done        sync.WaitGroup
}

// targetState is one watched target. It exists while at least one subscription
// refers to it.
type targetState struct {
	spec  WatchTarget
	key   string
	paths map[string]struct{} // watch paths this target registered
	subs  map[*subscriber]struct{}
}

type subscriber struct {
	ch chan Update
}

// NewMonitor starts a shared file watcher. The caller must close it to release
// the underlying file descriptors.
func NewMonitor() (*Monitor, error) {
	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		return nil, fmt.Errorf("workspace: start file watcher: %w", err)
	}
	m := &Monitor{
		watcher:     watcher,
		targets:     map[string]*targetState{},
		watched:     map[string]int{},
		generations: map[string]uint64{},
		pending:     map[string]fsnotify.Op{},
	}
	m.done.Add(1)
	go m.run()
	return m, nil
}

// Subscribe starts watching target and returns the updates it causes together
// with a function that ends the subscription. The function is idempotent; the
// watch paths are released when the last subscription of a target ends. The
// channel carries the latest generation only: intermediate generations are
// dropped, so callers that need the current value use Generation.
func (m *Monitor) Subscribe(target WatchTarget) (<-chan Update, func(), error) {
	spec, key, err := normalizeTarget(target)
	if err != nil {
		return nil, nil, err
	}
	info, err := os.Stat(spec.Root)
	if err != nil {
		return nil, nil, fmt.Errorf("workspace: watch root %s: %w", spec.Root, err)
	}
	if !info.IsDir() {
		return nil, nil, fmt.Errorf("workspace: watch root %s is not a directory", spec.Root)
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, nil, fmt.Errorf("workspace: watch monitor is closed")
	}
	t := m.targets[key]
	if t == nil {
		t = &targetState{
			spec:  spec,
			key:   key,
			paths: map[string]struct{}{},
			subs:  map[*subscriber]struct{}{},
		}
		if err := m.registerLocked(t); err != nil {
			m.releaseTargetLocked(t)
			return nil, nil, fmt.Errorf("workspace: watch %s: %w", spec.Root, err)
		}
		m.targets[key] = t
	}
	s := &subscriber{ch: make(chan Update, 1)}
	t.subs[s] = struct{}{}
	return s.ch, func() { m.unsubscribe(key, s) }, nil
}

// Generation reports the update generation of target. It survives the end of a
// subscription, so a client can compare the generation it read earlier with
// the current one. An invalid target reports zero.
func (m *Monitor) Generation(target WatchTarget) uint64 {
	_, key, err := normalizeTarget(target)
	if err != nil {
		return 0
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.generations[key]
}

// Close ends the watcher and closes every subscription channel. It is safe to
// call more than once.
func (m *Monitor) Close() error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil
	}
	m.closed = true
	if m.timer != nil {
		m.timer.Stop()
		m.timer = nil
	}
	for _, t := range m.targets {
		for s := range t.subs {
			close(s.ch)
			delete(t.subs, s)
		}
		t.paths = map[string]struct{}{}
	}
	m.targets = map[string]*targetState{}
	m.watched = map[string]int{}
	m.pending = map[string]fsnotify.Op{}
	m.rescan = false
	m.mu.Unlock()

	err := m.watcher.Close()
	m.done.Wait()
	if err != nil {
		return fmt.Errorf("workspace: close file watcher: %w", err)
	}
	return nil
}

// run forwards watcher events into the coalescing batch until the watcher is
// closed.
func (m *Monitor) run() {
	defer m.done.Done()
	events, errs := m.watcher.Events, m.watcher.Errors
	for events != nil || errs != nil {
		select {
		case ev, ok := <-events:
			if !ok {
				events = nil
				continue
			}
			m.record(ev)
		case err, ok := <-errs:
			if !ok {
				errs = nil
				continue
			}
			m.handleError(err)
		}
	}
}

// record adds the event path and its operations to the pending batch and
// restarts the coalescing timer.
func (m *Monitor) record(ev fsnotify.Event) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	m.beginLocked()
	m.pending[ev.Name] |= ev.Op
	m.scheduleLocked()
}

// handleError reacts to a watcher failure. An overflow means that events were
// lost, so the scope is rescanned instead of forwarding the failure; any other
// failure is reported without changing the generation.
func (m *Monitor) handleError(err error) {
	if errors.Is(err, fsnotify.ErrEventOverflow) {
		m.scheduleRescan()
		return
	}
	m.fail(err)
}

// scheduleRescan marks a rescan for the next flush and coalesces it with the
// events that are still pending.
func (m *Monitor) scheduleRescan() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	m.beginLocked()
	m.rescan = true
	m.scheduleLocked()
}

// beginLocked starts a new coalescing batch when none is pending.
func (m *Monitor) beginLocked() {
	if len(m.pending) == 0 && !m.rescan {
		m.first = time.Now()
	}
}

// scheduleLocked stops a running batch after the quiet period, or at the
// latest when the batch reaches its maximum age.
func (m *Monitor) scheduleLocked() {
	delay := coalesceQuiet
	if remaining := coalesceMax - time.Since(m.first); remaining < delay {
		delay = remaining
	}
	if delay < time.Millisecond {
		delay = time.Millisecond
	}
	if m.timer != nil {
		m.timer.Stop()
	}
	m.timer = time.AfterFunc(delay, m.flush)
}

// flush applies the pending batch: it keeps the recursive registration in step
// with the file system, then advances the generation of every affected target
// once and hands its subscribers one update carrying that generation and the
// registration errors of the batch.
func (m *Monitor) flush() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || (len(m.pending) == 0 && !m.rescan) {
		return
	}
	batch := m.pending
	rescan := m.rescan
	m.pending = map[string]fsnotify.Op{}
	m.rescan = false
	m.timer = nil
	m.first = time.Time{}

	errs := map[string]error{}
	var affected map[string]*targetState
	if rescan {
		affected = m.allTargetsLocked()
		m.rescanLocked(errs)
	} else {
		affected = m.attributeLocked(batch)
		for path, op := range batch {
			// fsnotify drops the watch of a removed or renamed directory
			// itself; the bookkeeping follows here so that a directory
			// created at the same path is registered afresh.
			if op&(fsnotify.Remove|fsnotify.Rename) != 0 && m.watched[path] > 0 {
				m.pruneLocked(path, errs)
			}
		}
		for path := range batch {
			m.syncLocked(path, affected, errs)
		}
	}
	for key, t := range affected {
		m.generations[key]++
		m.publishLocked(t, m.generations[key], errs[key])
	}
}

// rescanLocked rebuilds the registrations of every target from the file
// system. Lost events leave registrations missing for directories that appeared
// and pointing at directories that were replaced, so every registration is
// released and the current scope is registered again.
func (m *Monitor) rescanLocked(errs map[string]error) {
	keys := make([]string, 0, len(m.targets))
	for key := range m.targets {
		keys = append(keys, key)
	}
	for _, key := range keys {
		m.releaseTargetLocked(m.targets[key])
	}
	for _, key := range keys {
		if err := m.registerLocked(m.targets[key]); err != nil {
			recordErr(errs, key, err)
		}
	}
}

// attributeLocked maps the batch to the targets whose scope contains an event
// path.
func (m *Monitor) attributeLocked(batch map[string]fsnotify.Op) map[string]*targetState {
	affected := make(map[string]*targetState, len(m.targets))
	for _, t := range m.targets {
		for path := range batch {
			if t.watches(path) {
				affected[t.key] = t
				break
			}
		}
	}
	return affected
}

// allTargetsLocked returns every target; the shared watcher makes a rescan
// touch all of them.
func (m *Monitor) allTargetsLocked() map[string]*targetState {
	affected := make(map[string]*targetState, len(m.targets))
	for key, t := range m.targets {
		affected[key] = t
	}
	return affected
}

// recordErr keeps the first registration error of a target for the update of
// the current flush and joins later ones.
func recordErr(errs map[string]error, key string, err error) {
	if previous, ok := errs[key]; ok {
		errs[key] = errors.Join(previous, err)
		return
	}
	errs[key] = err
}

// syncLocked keeps registrations in step with path: a directory that appeared
// is registered recursively, and a directory that disappeared is released.
func (m *Monitor) syncLocked(path string, affected map[string]*targetState, errs map[string]error) {
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			m.pruneLocked(path, errs)
		}
		return
	}
	if !info.IsDir() {
		return
	}
	for _, t := range affected {
		if !t.scans(path) {
			continue
		}
		if err := m.addTreeLocked(t, path); err != nil {
			recordErr(errs, t.key, err)
		}
	}
}

// pruneLocked releases path and everything below it. fsnotify drops watches of
// removed directories on its own; the bookkeeping must follow so that a
// directory created again later is registered afresh.
func (m *Monitor) pruneLocked(path string, errs map[string]error) {
	prefix := path + string(filepath.Separator)
	for watched := range m.watched {
		if watched != path && !strings.HasPrefix(watched, prefix) {
			continue
		}
		for _, t := range m.targets {
			m.removePathLocked(t, watched, errs)
		}
	}
}

// unsubscribe ends one subscription. The last subscription of a target
// releases its watch paths.
func (m *Monitor) unsubscribe(key string, s *subscriber) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t := m.targets[key]
	if t == nil {
		return
	}
	if _, ok := t.subs[s]; !ok {
		return
	}
	delete(t.subs, s)
	close(s.ch)
	if len(t.subs) == 0 {
		m.releaseTargetLocked(t)
		delete(m.targets, key)
	}
}

// fail reports a watcher failure to every subscriber.
func (m *Monitor) fail(err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	for _, t := range m.targets {
		m.publishLocked(t, m.generations[t.key], err)
	}
}

// publishLocked hands the current generation and an optional error to the
// subscribers of a target.
func (m *Monitor) publishLocked(t *targetState, generation uint64, err error) {
	update := Update{Generation: generation, Err: err}
	for s := range t.subs {
		s.send(update)
	}
}

// registerLocked adds the watch paths of a target. The worktree root, the
// worktree-local refs, and the shared refs are watched recursively; the git
// directories themselves are watched so that atomic replacement of HEAD, the
// index, and packed-refs is seen.
func (m *Monitor) registerLocked(t *targetState) error {
	var errs []error
	for _, entry := range t.scope() {
		var err error
		if entry.tree {
			err = m.addTreeLocked(t, entry.path)
		} else {
			err = m.addPathLocked(t, entry.path)
		}
		if err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// addTreeLocked registers dir and all directories below it, skipping git
// metadata. Directories reached through a symlink are not followed.
func (m *Monitor) addTreeLocked(t *targetState, dir string) error {
	return filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			return err
		}
		if !entry.IsDir() {
			return nil
		}
		if path != dir && t.skipTree(path) {
			return fs.SkipDir
		}
		if err := m.addPathLocked(t, path); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return fs.SkipDir
			}
			return err
		}
		return nil
	})
}

func (m *Monitor) addPathLocked(t *targetState, path string) error {
	if _, ok := t.paths[path]; ok {
		return nil
	}
	if m.watched[path] == 0 {
		if err := m.watcher.Add(path); err != nil {
			return err
		}
	}
	m.watched[path]++
	t.paths[path] = struct{}{}
	return nil
}

func (m *Monitor) removePathLocked(t *targetState, path string, errs map[string]error) {
	if _, ok := t.paths[path]; !ok {
		return
	}
	delete(t.paths, path)
	m.watched[path]--
	if m.watched[path] > 0 {
		return
	}
	delete(m.watched, path)
	err := m.watcher.Remove(path)
	if err == nil || errors.Is(err, fsnotify.ErrNonExistentWatch) || errors.Is(err, fsnotify.ErrClosed) {
		return
	}
	if errs == nil {
		m.publishLocked(t, m.generations[t.key], err)
		return
	}
	recordErr(errs, t.key, err)
}

func (m *Monitor) releaseTargetLocked(t *targetState) {
	for path := range t.paths {
		m.removePathLocked(t, path, nil)
	}
}

// scopeEntry is one path of a target's watch scope.
type scopeEntry struct {
	path string
	tree bool // register the directory and all directories below it
}

// scope lists the paths a target watches. The worktree root, the
// worktree-local refs, and the shared refs are watched recursively; the git
// directories themselves are watched so that atomic replacement of HEAD, the
// index, and packed-refs is seen.
func (t *targetState) scope() []scopeEntry {
	if t.spec.Bare {
		return []scopeEntry{{path: t.spec.Root, tree: true}}
	}
	return []scopeEntry{
		{path: t.spec.Root, tree: true},
		{path: t.spec.GitDir},
		{path: t.spec.CommonDir},
		// A worktree-local refs directory may be absent until it is first
		// used; creating it below the watched git directory registers it
		// again.
		{path: filepath.Join(t.spec.GitDir, "refs"), tree: true},
		{path: filepath.Join(t.spec.CommonDir, "refs"), tree: true},
	}
}

// watches reports whether an event at path is caused by the target.
func (t *targetState) watches(path string) bool {
	if t.spec.Bare {
		return within(path, t.spec.Root)
	}
	// Local metadata (HEAD, index, packed-refs, lock files) and the refs it
	// stores directly below it.
	if filepath.Dir(path) == t.spec.GitDir || within(path, filepath.Join(t.spec.GitDir, "refs")) {
		return true
	}
	if within(path, filepath.Join(t.spec.CommonDir, "refs")) {
		return true
	}
	if path == filepath.Join(t.spec.CommonDir, "packed-refs") {
		return true
	}
	// Another worktree's git directory can live inside the worktree root; it
	// must not be mistaken for a worktree file.
	if !within(path, t.spec.Root) {
		return false
	}
	if within(path, t.spec.CommonDir) {
		return false
	}
	rel, err := filepath.Rel(t.spec.Root, path)
	if err != nil {
		return false
	}
	return !hasGitComponent(rel)
}

// scans reports whether path is a directory whose descendants the target
// registers recursively.
func (t *targetState) scans(path string) bool {
	if t.spec.Bare {
		return within(path, t.spec.Root) && !within(path, filepath.Join(t.spec.Root, "objects"))
	}
	if within(path, filepath.Join(t.spec.GitDir, "refs")) || within(path, filepath.Join(t.spec.CommonDir, "refs")) {
		return true
	}
	if within(path, t.spec.GitDir) || within(path, t.spec.CommonDir) {
		return false
	}
	rel, err := filepath.Rel(t.spec.Root, path)
	if err != nil {
		return false
	}
	return !hasGitComponent(rel)
}

// skipTree reports a directory that must not be part of the recursive
// registration of a target.
func (t *targetState) skipTree(path string) bool {
	if filepath.Base(path) == ".git" {
		return true
	}
	return t.spec.Bare && path == filepath.Join(t.spec.Root, "objects")
}

// send hands the update to the subscriber without blocking the monitor. A full
// channel keeps only the newest update.
func (s *subscriber) send(update Update) {
	select {
	case s.ch <- update:
		return
	default:
	}
	select {
	case <-s.ch:
	default:
	}
	select {
	case s.ch <- update:
	default:
	}
}

func within(path, dir string) bool {
	if path == dir {
		return true
	}
	return strings.HasPrefix(path, dir+string(filepath.Separator))
}

func hasGitComponent(rel string) bool {
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if part == ".git" {
			return true
		}
	}
	return false
}

// normalizeTarget resolves a target to absolute paths and the key that ties
// subscriptions and generations together.
func normalizeTarget(target WatchTarget) (WatchTarget, string, error) {
	if target.Root == "" {
		return WatchTarget{}, "", fmt.Errorf("workspace: watch target needs a root")
	}
	root, err := filepath.Abs(target.Root)
	if err != nil {
		return WatchTarget{}, "", fmt.Errorf("workspace: resolve root %q: %w", target.Root, err)
	}
	if target.Bare {
		return WatchTarget{Root: root, Bare: true}, "bare\x00" + root, nil
	}
	if target.GitDir == "" || target.CommonDir == "" {
		return WatchTarget{}, "", fmt.Errorf("workspace: watch target %s needs a git directory and a common directory", root)
	}
	gitDir, err := filepath.Abs(target.GitDir)
	if err != nil {
		return WatchTarget{}, "", fmt.Errorf("workspace: resolve git directory %q: %w", target.GitDir, err)
	}
	commonDir, err := filepath.Abs(target.CommonDir)
	if err != nil {
		return WatchTarget{}, "", fmt.Errorf("workspace: resolve common directory %q: %w", target.CommonDir, err)
	}
	spec := WatchTarget{Root: root, GitDir: gitDir, CommonDir: commonDir}
	return spec, strings.Join([]string{"worktree", root, gitDir, commonDir}, "\x00"), nil
}
