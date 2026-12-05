package workspace

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/ph0ryn/gitto/internal/gitread"
)

const (
	// coalesceQuiet is how long a batch waits for further events.
	coalesceQuiet = 50 * time.Millisecond
	// coalesceMax bounds how long a continuous stream of events delays an
	// update.
	coalesceMax = 500 * time.Millisecond
	// ignoreTimeout bounds the Git read that takes the ignore snapshot, so a
	// stalled Git cannot hold the monitor or a subscription indefinitely.
	ignoreTimeout = 5 * time.Second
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

// ErrWatchRegistration identifies an update whose watch coverage is incomplete.
var ErrWatchRegistration = errors.New("workspace: incomplete watch registration")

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
	targets     map[string]*targetState         // target key -> active subscriptions
	watched     map[string]int                  // watch path -> number of targets needing it
	fileChanges map[string]map[string]time.Time // watched directory -> file name -> last ctime
	generations map[string]uint64               // target key -> update generation
	pending     map[string]fsnotify.Op          // event paths and operations of the current batch
	rescan      bool                            // the current batch rescans the whole scope
	first       time.Time                       // first event of the current batch
	timer       *time.Timer
	done        sync.WaitGroup
	ignoreReads int // ignore snapshots taken; tests use it to bound Git reads
}

// targetState is one watched target. It exists while at least one subscription
// refers to it.
type targetState struct {
	spec    WatchTarget
	key     string
	paths   map[string]struct{} // watch paths this target registered
	ignored map[string]struct{} // absolute directories left out of the recursion
	subs    map[*subscriber]struct{}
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
		fileChanges: map[string]map[string]time.Time{},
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
		// The prune set has to be known before the tree is walked, so the
		// first subscription of a target reads it once here.
		if _, err := m.readIgnoreLocked(t); err != nil {
			return nil, nil, fmt.Errorf("workspace: watch %s: %w", spec.Root, err)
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
	clear(m.fileChanges)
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
	// Windows reports changes to a directory's last-write time as Write
	// events on the directory itself. The child events carry the paths
	// needed for attribution, so a directory-only Write is redundant.
	if ev.Op == fsnotify.Write {
		if info, err := os.Lstat(ev.Name); err == nil && info.IsDir() {
			return
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	dir, name := filepath.Dir(ev.Name), filepath.Base(ev.Name)
	if ev.Op&(fsnotify.Create|fsnotify.Remove|fsnotify.Rename) != 0 {
		delete(m.fileChanges[dir], name)
	}
	if (ev.Op == fsnotify.Chmod || ev.Op&(fsnotify.Write|fsnotify.Create) != 0) && m.watched[dir] > 0 {
		if changedAt, ok := fileChangeTime(ev.Name); ok {
			files := m.fileChanges[dir]
			if files == nil {
				files = make(map[string]time.Time)
				m.fileChanges[dir] = files
			}
			if ev.Op == fsnotify.Chmod && files[name].Equal(changedAt) {
				return
			}
			files[name] = changedAt
		}
	}
	m.beginLocked()
	m.pending[ev.Name] |= ev.Op
	m.scheduleLocked()
}

// handleError reacts to a watcher failure. An overflow means that events were
// lost, so the scope is rescanned. Other backend errors are logged because
// they are shared across targets.
func (m *Monitor) handleError(err error) {
	if errors.Is(err, fsnotify.ErrEventOverflow) {
		m.scheduleRescan()
		return
	}
	log.Printf("gitto: filesystem watcher: %v", err)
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
		// A directory that appeared or a file that holds ignore rules can
		// change which directories Git ignores, so the snapshot is re-read
		// before the registrations follow the batch.
		created := createdDirs(batch)
		for _, t := range affected {
			if !t.rereadsIgnore(batch, created) {
				continue
			}
			changed, err := m.readIgnoreLocked(t)
			if err != nil {
				recordErr(errs, t.key, err)
				continue
			}
			if changed {
				m.rewatchLocked(t, errs)
			}
		}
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
		t := m.targets[key]
		// Lost events can also mean that the ignore rules changed unobserved.
		if _, err := m.readIgnoreLocked(t); err != nil {
			recordErr(errs, key, err)
		}
		m.rewatchLocked(t, errs)
	}
}

// readIgnoreLocked replaces the ignore snapshot of t with the directories Git
// ignores now and reports whether the set changed. A repository without a
// worktree has nothing to prune. The Git read is bounded by ignoreTimeout and a
// failure keeps the previous snapshot, so the caller decides how to report it.
func (m *Monitor) readIgnoreLocked(t *targetState) (bool, error) {
	if t.spec.Bare {
		return false, nil
	}
	m.ignoreReads++
	ctx, cancel := context.WithTimeout(context.Background(), ignoreTimeout)
	defer cancel()
	dirs, err := gitread.Repository{
		Root:      t.spec.Root,
		GitDir:    t.spec.GitDir,
		CommonDir: t.spec.CommonDir,
	}.IgnoredDirectories(ctx)
	if err != nil {
		return false, fmt.Errorf("workspace: resolve ignored directories for %s: %w", t.spec.Root, err)
	}
	ignored := make(map[string]struct{}, len(dirs))
	for _, dir := range dirs {
		path, err := ignoredPath(t.spec.Root, dir)
		if err != nil {
			return false, err
		}
		ignored[path] = struct{}{}
	}
	changed := len(ignored) != len(t.ignored)
	if !changed {
		for path := range ignored {
			if _, ok := t.ignored[path]; !ok {
				changed = true
				break
			}
		}
	}
	t.ignored = ignored
	return changed, nil
}

// ignoredPath resolves a slash-separated prune path from Git below root.
func ignoredPath(root, dir string) (string, error) {
	path := filepath.Join(root, filepath.FromSlash(dir))
	if path == root || !within(path, root) {
		return "", fmt.Errorf("workspace: ignored directory %q is outside the worktree %s", dir, root)
	}
	return path, nil
}

// rewatchLocked releases the registrations of t and registers its scope again.
// A changed ignore snapshot changes which directories the recursive walk
// enters, so the tree is rebuilt from the file system.
func (m *Monitor) rewatchLocked(t *targetState, errs map[string]error) {
	m.releaseTargetLocked(t)
	if err := m.registerLocked(t); err != nil {
		recordErr(errs, t.key, fmt.Errorf("%w: %w", ErrWatchRegistration, err))
	}
}

// attributeLocked maps the batch to the targets whose scope contains an event
// path.
func (m *Monitor) attributeLocked(batch map[string]fsnotify.Op) map[string]*targetState {
	affected := make(map[string]*targetState, len(m.targets))
	for _, t := range m.targets {
		for path, op := range batch {
			// Git can touch the index and shared index timestamps while
			// reading them. Writes and replacements still affect the view.
			if op == fsnotify.Chmod && filepath.Dir(path) == t.spec.GitDir {
				name := filepath.Base(path)
				if name == "index" || strings.HasPrefix(name, "sharedindex.") {
					continue
				}
			}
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

// createdDirs lists the directories that appeared in the batch. A directory
// moved into the worktree arrives as a creation too, and either can match an
// ignore rule that was already in force.
func createdDirs(batch map[string]fsnotify.Op) []string {
	var dirs []string
	for path, op := range batch {
		if op&fsnotify.Create == 0 {
			continue
		}
		if info, err := os.Stat(path); err == nil && info.IsDir() {
			dirs = append(dirs, path)
		}
	}
	return dirs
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
			recordErr(errs, t.key, fmt.Errorf("%w: %w", ErrWatchRegistration, err))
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

// publishLocked hands the current generation and an optional error to the
// subscribers of a target.
func (m *Monitor) publishLocked(t *targetState, generation uint64, err error) {
	if err != nil {
		log.Printf("gitto: watch %s: %v", t.spec.Root, err)
	}
	update := Update{Generation: generation, Err: err}
	for s := range t.subs {
		s.send(update)
	}
}

// registerLocked adds the watch paths of a target. The worktree root, the
// worktree-local refs, the shared refs and the shared info directory are watched
// recursively; the git directories themselves are watched so that atomic
// replacement of HEAD, the index, and packed-refs is seen.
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
		// An ignored directory is left out even when it is the root of this
		// walk, which is how a directory created below the worktree root is
		// tested against the current ignore snapshot.
		if t.pruned(path) {
			return fs.SkipDir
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
	delete(m.fileChanges, path)
	err := m.watcher.Remove(path)
	if err == nil || errors.Is(err, fs.ErrNotExist) || errors.Is(err, fsnotify.ErrNonExistentWatch) || errors.Is(err, fsnotify.ErrClosed) {
		return
	}
	if errs == nil {
		log.Printf("gitto: watch %s: %v", t.spec.Root, err)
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
// worktree-local refs, the shared refs and the shared info directory are watched
// recursively; the git directories themselves are watched so that atomic
// replacement of HEAD, the index, and packed-refs is seen.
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
		// The shared exclude file is an ignore rule of the worktree, and the
		// info directory may not exist until it is written.
		{path: filepath.Join(t.spec.CommonDir, "info"), tree: true},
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
	if within(path, filepath.Join(t.spec.CommonDir, "info")) {
		return true
	}
	if path == filepath.Join(t.spec.CommonDir, "packed-refs") || path == filepath.Join(t.spec.CommonDir, "config") {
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
	if hasGitComponent(rel) {
		return false
	}
	// A path below a pruned directory is not caused by this target, even when
	// another target registers that directory for its own view.
	return !t.pruned(path)
}

// scans reports whether path is a directory whose descendants the target
// registers recursively.
func (t *targetState) scans(path string) bool {
	if t.spec.Bare {
		return within(path, t.spec.Root) && !within(path, filepath.Join(t.spec.Root, "objects"))
	}
	if within(path, filepath.Join(t.spec.GitDir, "refs")) || within(path, filepath.Join(t.spec.CommonDir, "refs")) ||
		within(path, filepath.Join(t.spec.CommonDir, "info")) {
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

// pruned reports whether path lies in a directory Git ignores for the target
// and whose contents it therefore leaves out of the recursive registration.
func (t *targetState) pruned(path string) bool {
	for p := path; within(p, t.spec.Root); p = filepath.Dir(p) {
		if _, ok := t.ignored[p]; ok {
			return true
		}
		if p == t.spec.Root {
			return false
		}
	}
	return false
}

// rereadsIgnore reports whether the batch can change the set of directories Git
// ignores for the target. An ordinary edit of a watched file cannot: only a
// file that holds ignore rules, the index, HEAD or a configuration file changes
// the rules, and only a directory that appeared can become a new prune point.
// A metadata-only change is no rule change: reading the index updates its
// access time, and treating that as a rule change would make the Git read renew
// itself.
func (t *targetState) rereadsIgnore(batch map[string]fsnotify.Op, created []string) bool {
	if t.spec.Bare {
		return false
	}
	for path, op := range batch {
		if op != fsnotify.Chmod && t.rules(path) {
			return true
		}
	}
	for _, dir := range created {
		if within(dir, t.spec.Root) && !within(dir, t.spec.GitDir) && !within(dir, t.spec.CommonDir) {
			return true
		}
	}
	return false
}

// rules reports whether path holds an ignore rule the target depends on, or is
// the index, HEAD or configuration that applies the rules to this checkout.
func (t *targetState) rules(path string) bool {
	if within(path, t.spec.Root) && !within(path, t.spec.GitDir) && !within(path, t.spec.CommonDir) &&
		filepath.Base(path) == ".gitignore" {
		return true
	}
	switch path {
	case filepath.Join(t.spec.GitDir, "index"),
		filepath.Join(t.spec.GitDir, "HEAD"),
		filepath.Join(t.spec.GitDir, "config"),
		filepath.Join(t.spec.GitDir, "config.worktree"),
		filepath.Join(t.spec.CommonDir, "config"),
		filepath.Join(t.spec.CommonDir, "info", "exclude"):
		return true
	}
	return false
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
