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

// Update reports that a watched target changed. Err carries a watcher failure;
// Generation then keeps its previous value.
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
	pending     map[string]struct{}     // event paths of the current batch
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
		pending:     map[string]struct{}{},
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
	m.pending = map[string]struct{}{}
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
			m.record(ev.Name)
		case err, ok := <-errs:
			if !ok {
				errs = nil
				continue
			}
			m.fail(err)
		}
	}
}

// record adds path to the pending batch and restarts the coalescing timer.
func (m *Monitor) record(path string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	if len(m.pending) == 0 {
		m.first = time.Now()
	}
	m.pending[path] = struct{}{}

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
// once and notifies its subscribers.
func (m *Monitor) flush() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || len(m.pending) == 0 {
		return
	}
	batch := m.pending
	m.pending = map[string]struct{}{}
	m.timer = nil
	m.first = time.Time{}

	affected := m.attributeLocked(batch)
	for path := range batch {
		m.syncLocked(path, affected)
	}
	for key, t := range affected {
		m.generations[key]++
		update := Update{Generation: m.generations[key]}
		for s := range t.subs {
			s.send(update)
		}
	}
}

// attributeLocked maps the batch to the targets whose scope contains an event
// path.
func (m *Monitor) attributeLocked(batch map[string]struct{}) map[string]*targetState {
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

// syncLocked keeps registrations in step with path: a directory that appeared
// is registered recursively, and a directory that disappeared is released.
func (m *Monitor) syncLocked(path string, affected map[string]*targetState) {
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			m.pruneLocked(path)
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
			m.notifyLocked(t, err)
		}
	}
}

// pruneLocked releases path and everything below it. fsnotify drops watches of
// removed directories on its own; the bookkeeping must follow so that a
// directory created again later is registered afresh.
func (m *Monitor) pruneLocked(path string) {
	prefix := path + string(filepath.Separator)
	for watched := range m.watched {
		if watched != path && !strings.HasPrefix(watched, prefix) {
			continue
		}
		for _, t := range m.targets {
			m.removePathLocked(t, watched)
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
		m.notifyLocked(t, err)
	}
}

func (m *Monitor) notifyLocked(t *targetState, err error) {
	update := Update{Generation: m.generations[t.key], Err: err}
	for s := range t.subs {
		s.send(update)
	}
}

// registerLocked adds the watch paths of a target. The worktree root, the
// worktree-local refs, and the shared refs are watched recursively; the git
// directories themselves are watched so that atomic replacement of HEAD, the
// index, and packed-refs is seen.
func (m *Monitor) registerLocked(t *targetState) error {
	if t.spec.Bare {
		return m.addTreeLocked(t, t.spec.Root)
	}
	if err := m.addTreeLocked(t, t.spec.Root); err != nil {
		return err
	}
	if err := m.addPathLocked(t, t.spec.GitDir); err != nil {
		return err
	}
	if err := m.addPathLocked(t, t.spec.CommonDir); err != nil {
		return err
	}
	// A worktree-local refs directory may be absent until it is first used;
	// creating it below the watched git directory registers it again.
	refs := []string{
		filepath.Join(t.spec.GitDir, "refs"),
		filepath.Join(t.spec.CommonDir, "refs"),
	}
	for _, dir := range refs {
		if err := m.addTreeLocked(t, dir); err != nil {
			return err
		}
	}
	return nil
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

func (m *Monitor) removePathLocked(t *targetState, path string) {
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
	if err != nil && !errors.Is(err, fsnotify.ErrNonExistentWatch) && !errors.Is(err, fsnotify.ErrClosed) {
		m.notifyLocked(t, err)
	}
}

func (m *Monitor) releaseTargetLocked(t *targetState) {
	for path := range t.paths {
		m.removePathLocked(t, path)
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
