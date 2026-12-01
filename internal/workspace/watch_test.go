package workspace

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fsnotify/fsnotify"
)

// fixture is a real repository created with the system Git.
type fixture struct {
	base      string
	root      string
	gitDir    string
	commonDir string
	bare      bool
}

func (f fixture) target() WatchTarget {
	return WatchTarget{Root: f.root, GitDir: f.gitDir, CommonDir: f.commonDir, Bare: f.bare}
}

func TestMonitorSubscribeAtomicSave(t *testing.T) {
	repo := newWorktreeFixture(t)
	m := newTestMonitor(t)
	target := repo.target()

	updates, cancel, err := m.Subscribe(target)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer cancel()
	if got := m.Generation(target); got != 0 {
		t.Fatalf("initial generation = %d, want 0", got)
	}

	atomicWrite(t, filepath.Join(repo.root, "notes.txt"), "second")

	if got := waitGeneration(t, updates, 1); got != 1 {
		t.Fatalf("generation after atomic save = %d, want 1", got)
	}
	// Creating the temporary file and renaming it are one batch.
	time.Sleep(4 * coalesceQuiet)
	if got := m.Generation(target); got != 1 {
		t.Fatalf("generation after coalescing = %d, want 1", got)
	}
}

func TestMonitorWatchesRecursiveAndMovedDirectories(t *testing.T) {
	repo := newWorktreeFixture(t)
	existing := filepath.Join(repo.root, "existing", "nested")
	if err := os.MkdirAll(existing, 0o755); err != nil {
		t.Fatalf("create nested directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(existing, "file.txt"), []byte("one"), 0o644); err != nil {
		t.Fatalf("write nested file: %v", err)
	}

	m := newTestMonitor(t)
	target := repo.target()
	updates, cancel, err := m.Subscribe(target)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer cancel()

	// A directory below the root was registered when the target was added.
	if err := os.WriteFile(filepath.Join(existing, "file.txt"), []byte("two"), 0o644); err != nil {
		t.Fatalf("update nested file: %v", err)
	}
	if got := waitGeneration(t, updates, 1); got != 1 {
		t.Fatalf("generation after nested write = %d, want 1", got)
	}

	// A directory tree moved into the worktree is registered recursively.
	staging := filepath.Join(repo.base, "staging")
	moved := filepath.Join(staging, "deep", "deeper")
	if err := os.MkdirAll(moved, 0o755); err != nil {
		t.Fatalf("create staging directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(moved, "file.txt"), []byte("before"), 0o644); err != nil {
		t.Fatalf("write staging file: %v", err)
	}
	if err := os.Rename(filepath.Join(staging, "deep"), filepath.Join(repo.root, "vendor")); err != nil {
		t.Fatalf("move directory into worktree: %v", err)
	}
	if got := waitGeneration(t, updates, 2); got != 2 {
		t.Fatalf("generation after directory move = %d, want 2", got)
	}

	// Writes below the moved directory arrive without subscribing again.
	movedFile := filepath.Join(repo.root, "vendor", "deeper", "file.txt")
	if err := os.WriteFile(movedFile, []byte("after"), 0o644); err != nil {
		t.Fatalf("write moved file: %v", err)
	}
	if got := waitGeneration(t, updates, 3); got != 3 {
		t.Fatalf("generation after write in moved directory = %d, want 3", got)
	}
}

func TestMonitorReregistersReplacedDirectory(t *testing.T) {
	repo := newWorktreeFixture(t)
	dir := filepath.Join(repo.root, "dir")
	file := filepath.Join(dir, "sub", "file.txt")
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatalf("create directory: %v", err)
	}
	if err := os.WriteFile(file, []byte("before"), 0o644); err != nil {
		t.Fatalf("write file: %v", err)
	}

	m := newTestMonitor(t)
	target := repo.target()
	updates, cancel, err := m.Subscribe(target)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer cancel()

	// Replace a watched directory with a new one at the same path inside one
	// coalescing interval: the removal and the creation arrive as one batch.
	if err := os.Rename(dir, filepath.Join(repo.root, "retired")); err != nil {
		t.Fatalf("rename directory away: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatalf("recreate directory: %v", err)
	}
	if err := os.WriteFile(file, []byte("after"), 0o644); err != nil {
		t.Fatalf("write recreated file: %v", err)
	}
	waitGeneration(t, updates, 1)
	time.Sleep(4 * coalesceQuiet)
	settled := m.Generation(target)

	// The replacement is watched, so a later write below the same path is
	// reported without subscribing again.
	if err := os.WriteFile(file, []byte("again"), 0o644); err != nil {
		t.Fatalf("update recreated file: %v", err)
	}
	if got := waitGeneration(t, updates, settled+1); got < settled+1 {
		t.Fatalf("generation after write in replaced directory = %d, want at least %d", got, settled+1)
	}
}

func TestMonitorReregistersDirectoryMovedIn(t *testing.T) {
	repo := newWorktreeFixture(t)
	dir := filepath.Join(repo.root, "dir")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatalf("create directory: %v", err)
	}
	staging := filepath.Join(repo.base, "staging")
	if err := os.MkdirAll(filepath.Join(staging, "deeper"), 0o755); err != nil {
		t.Fatalf("create staging directory: %v", err)
	}
	file := filepath.Join(dir, "deeper", "file.txt")
	if err := os.WriteFile(filepath.Join(staging, "deeper", "file.txt"), []byte("before"), 0o644); err != nil {
		t.Fatalf("write staging file: %v", err)
	}

	m := newTestMonitor(t)
	target := repo.target()
	updates, cancel, err := m.Subscribe(target)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer cancel()

	// Replace a watched directory with one moved in from outside inside one
	// coalescing interval: the events of the removal and the move arrive as one
	// batch.
	if err := os.Rename(dir, filepath.Join(repo.root, "retired")); err != nil {
		t.Fatalf("rename directory away: %v", err)
	}
	if err := os.Rename(staging, dir); err != nil {
		t.Fatalf("move directory in: %v", err)
	}
	waitGeneration(t, updates, 1)
	time.Sleep(4 * coalesceQuiet)
	settled := m.Generation(target)

	// The moved-in tree is watched without subscribing again.
	if err := os.WriteFile(file, []byte("after"), 0o644); err != nil {
		t.Fatalf("update moved-in file: %v", err)
	}
	if got := waitGeneration(t, updates, settled+1); got < settled+1 {
		t.Fatalf("generation after write in moved-in directory = %d, want at least %d", got, settled+1)
	}
}

func TestMonitorRescanRecoversLostRegistrations(t *testing.T) {
	repo := newWorktreeFixture(t)
	nested := filepath.Join(repo.root, "nested")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("create nested directory: %v", err)
	}

	m := newTestMonitor(t)
	target := repo.target()
	updates, cancel, err := m.Subscribe(target)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer cancel()

	// Withdraw the registration of a watched directory behind the monitor's
	// back, the way an event queue overflow leaves it: the monitor still counts
	// the path as watched, but the file system changes below it are lost.
	m.mu.Lock()
	err = m.watcher.Remove(nested)
	m.mu.Unlock()
	if err != nil {
		t.Fatalf("remove watch: %v", err)
	}

	lost := filepath.Join(nested, "lost")
	if err := os.MkdirAll(lost, 0o755); err != nil {
		t.Fatalf("create lost directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(lost, "file.txt"), []byte("one"), 0o644); err != nil {
		t.Fatalf("write lost file: %v", err)
	}
	time.Sleep(4 * coalesceQuiet)
	if got := m.Generation(target); got != 0 {
		t.Fatalf("generation after an unseen change = %d, want 0", got)
	}

	// An overflow makes the monitor rescan the scope and report a generation
	// so that viewers refresh.
	m.handleError(fsnotify.ErrEventOverflow)
	if got := waitGeneration(t, updates, 1); got != 1 {
		t.Fatalf("generation after overflow = %d, want 1", got)
	}

	// The rescan restored the registration of the directory that appeared
	// while the events were lost.
	if err := os.WriteFile(filepath.Join(lost, "file.txt"), []byte("two"), 0o644); err != nil {
		t.Fatalf("update lost file: %v", err)
	}
	if got := waitGeneration(t, updates, 2); got != 2 {
		t.Fatalf("generation after write below the lost directory = %d, want 2", got)
	}
}

func TestMonitorReportsRegistrationErrorWithGeneration(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("directory permissions do not apply to root")
	}
	repo := newWorktreeFixture(t)

	m := newTestMonitor(t)
	target := repo.target()
	updates, cancel, err := m.Subscribe(target)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer cancel()
	before := m.Generation(target)

	// A directory that cannot be read fails the recursive registration of the
	// directory it appears in.
	unreadable := filepath.Join(repo.root, "unreadable")
	if err := os.Mkdir(unreadable, 0o000); err != nil {
		t.Fatalf("create unreadable directory: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(unreadable, 0o755) })

	// The registration error and the generation it happened at arrive as one
	// update, so a newer update cannot hide the failure.
	update := waitUpdate(t, updates, before+1)
	if update.Err == nil {
		t.Fatal("registration error was not reported with the generation")
	}
	if update.Generation != before+1 {
		t.Fatalf("generation with registration error = %d, want %d", update.Generation, before+1)
	}
}

func TestMonitorSharesAndReleasesSubscriptions(t *testing.T) {
	repo := newWorktreeFixture(t)
	m := newTestMonitor(t)
	target := repo.target()

	first, cancelFirst, err := m.Subscribe(target)
	if err != nil {
		t.Fatalf("first Subscribe: %v", err)
	}
	defer cancelFirst()
	second, cancelSecond, err := m.Subscribe(target)
	if err != nil {
		t.Fatalf("second Subscribe: %v", err)
	}

	atomicWrite(t, filepath.Join(repo.root, "notes.txt"), "one")
	if got := waitGeneration(t, first, 1); got != 1 {
		t.Fatalf("first subscription generation = %d, want 1", got)
	}
	if got := waitGeneration(t, second, 1); got != 1 {
		t.Fatalf("second subscription generation = %d, want 1", got)
	}

	// Ending a subscription leaves the shared registrations in place.
	cancelFirst()
	cancelFirst()
	atomicWrite(t, filepath.Join(repo.root, "notes.txt"), "two")
	if got := waitGeneration(t, second, 2); got != 2 {
		t.Fatalf("generation after first subscription ended = %d, want 2", got)
	}

	// The last subscription releases the watch paths.
	cancelSecond()
	time.Sleep(4 * coalesceQuiet)
	released := m.Generation(target)
	atomicWrite(t, filepath.Join(repo.root, "notes.txt"), "three")
	time.Sleep(4 * coalesceQuiet)
	if got := m.Generation(target); got != released {
		t.Fatalf("generation after last subscription ended = %d, want %d", got, released)
	}
	if _, ok := <-second; ok {
		t.Fatal("subscription channel is still open after cancel")
	}

	// The generation belongs to the target, so it survives the gap between
	// subscriptions.
	again, cancelAgain, err := m.Subscribe(target)
	if err != nil {
		t.Fatalf("Subscribe again: %v", err)
	}
	defer cancelAgain()
	if got := m.Generation(target); got != released {
		t.Fatalf("generation after resubscribing = %d, want %d", got, released)
	}
	atomicWrite(t, filepath.Join(repo.root, "notes.txt"), "four")
	if got := waitGeneration(t, again, released+1); got != released+1 {
		t.Fatalf("generation after write on new subscription = %d, want %d", got, released+1)
	}
}

func TestMonitorSharesCommonRefsAndKeepsIndexesLocal(t *testing.T) {
	mainRepo, linkedRepo := newLinkedWorktreeFixture(t)
	m := newTestMonitor(t)
	mainTarget, linkedTarget := mainRepo.target(), linkedRepo.target()

	mainUpdates, cancelMain, err := m.Subscribe(mainTarget)
	if err != nil {
		t.Fatalf("Subscribe main worktree: %v", err)
	}
	defer cancelMain()
	linkedUpdates, cancelLinked, err := m.Subscribe(linkedTarget)
	if err != nil {
		t.Fatalf("Subscribe linked worktree: %v", err)
	}
	defer cancelLinked()

	// A branch is stored in the shared refs and reaches both worktrees.
	git(t, mainRepo.root, "branch", "shared-branch")
	if got := waitGeneration(t, mainUpdates, 1); got != 1 {
		t.Fatalf("main generation after shared ref = %d, want 1", got)
	}
	if got := waitGeneration(t, linkedUpdates, 1); got != 1 {
		t.Fatalf("linked generation after shared ref = %d, want 1", got)
	}

	// The index of one worktree is not the index of the other.
	if err := os.WriteFile(filepath.Join(linkedRepo.root, "staged.txt"), []byte("linked"), 0o644); err != nil {
		t.Fatalf("write linked file: %v", err)
	}
	if got := waitGeneration(t, linkedUpdates, 2); got < 2 {
		t.Fatalf("linked generation after staging = %d, want at least 2", got)
	}
	git(t, linkedRepo.root, "add", "staged.txt")
	settled := m.Generation(linkedTarget)
	if got := waitGeneration(t, linkedUpdates, settled+1); got != settled+1 {
		t.Fatalf("linked generation after add = %d, want %d", got, settled+1)
	}
	time.Sleep(4 * coalesceQuiet)
	if got := m.Generation(mainTarget); got != 1 {
		t.Fatalf("main generation changed by the linked index: got %d, want 1", got)
	}

	// HEAD belongs to one worktree only.
	git(t, linkedRepo.root, "symbolic-ref", "HEAD", "refs/heads/shared-branch")
	time.Sleep(4 * coalesceQuiet)
	if got := m.Generation(linkedTarget); got <= settled+1 {
		t.Fatalf("linked generation after HEAD change = %d, want more than %d", got, settled+1)
	}
	if got := m.Generation(mainTarget); got != 1 {
		t.Fatalf("main generation changed by the linked HEAD: got %d, want 1", got)
	}

	// The shared refs stay watched while another subscription still needs them.
	mainBefore := m.Generation(mainTarget)
	linkedBefore := m.Generation(linkedTarget)
	cancelMain()
	git(t, mainRepo.root, "branch", "another-shared-branch")
	if got := waitGeneration(t, linkedUpdates, linkedBefore+1); got != linkedBefore+1 {
		t.Fatalf("linked generation after shared ref = %d, want %d", got, linkedBefore+1)
	}
	time.Sleep(4 * coalesceQuiet)
	if got := m.Generation(mainTarget); got != mainBefore {
		t.Fatalf("main generation changed after its subscription ended: got %d, want %d", got, mainBefore)
	}
}

func TestMonitorExcludesGitMetadata(t *testing.T) {
	repo := newWorktreeFixture(t)
	m := newTestMonitor(t)
	target := repo.target()
	updates, cancel, err := m.Subscribe(target)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer cancel()

	// Loose objects are not part of the worktree view.
	objectDir := filepath.Join(repo.gitDir, "objects", "ab")
	if err := os.MkdirAll(objectDir, 0o755); err != nil {
		t.Fatalf("create object directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(objectDir, "cdef"), []byte("object"), 0o644); err != nil {
		t.Fatalf("write object: %v", err)
	}
	time.Sleep(4 * coalesceQuiet)
	if got := m.Generation(target); got != 0 {
		t.Fatalf("generation after object write = %d, want 0", got)
	}

	// A nested git directory is not traversed either.
	nestedGit := filepath.Join(repo.root, "nested", ".git")
	if err := os.MkdirAll(nestedGit, 0o755); err != nil {
		t.Fatalf("create nested git directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nestedGit, "HEAD"), []byte("ref: refs/heads/other\n"), 0o644); err != nil {
		t.Fatalf("write nested HEAD: %v", err)
	}
	for _, watched := range watchedPaths(m) {
		if within(watched, filepath.Join(repo.gitDir, "objects")) {
			t.Fatalf("git objects are watched: %s", watched)
		}
		if within(watched, nestedGit) {
			t.Fatalf("nested git metadata is watched: %s", watched)
		}
	}

	// The local index is watched.
	before := m.Generation(target)
	if err := os.WriteFile(filepath.Join(repo.root, "staged.txt"), []byte("staged"), 0o644); err != nil {
		t.Fatalf("write staged file: %v", err)
	}
	git(t, repo.root, "add", "staged.txt")
	if got := waitGeneration(t, updates, before+1); got < before+1 {
		t.Fatalf("generation after git add = %d, want at least %d", got, before+1)
	}
}

func TestMonitorBareRepository(t *testing.T) {
	repo := newBareFixture(t)
	m := newTestMonitor(t)
	target := repo.target()
	updates, cancel, err := m.Subscribe(target)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer cancel()

	// Writing a loose object does not change the refs of a bare repository.
	gitInput(t, repo.root, "bare object\n", "hash-object", "-w", "--stdin")
	time.Sleep(4 * coalesceQuiet)
	if got := m.Generation(target); got != 0 {
		t.Fatalf("generation after object write = %d, want 0", got)
	}

	treeID := gitInput(t, repo.root, "", "mktree")
	commitID := gitInput(t, repo.root, "", "commit-tree", treeID, "-m", "bare")
	git(t, repo.root, "update-ref", "refs/heads/main", commitID)
	if got := waitGeneration(t, updates, 1); got != 1 {
		t.Fatalf("generation after ref update = %d, want 1", got)
	}
}

func TestMonitorSkipsSymlinkedDirectories(t *testing.T) {
	repo := newWorktreeFixture(t)
	outside := filepath.Join(repo.base, "outside")
	if err := os.MkdirAll(filepath.Join(outside, "sub"), 0o755); err != nil {
		t.Fatalf("create outside directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(outside, "sub", "file.txt"), []byte("outside"), 0o644); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	link := filepath.Join(repo.root, "link")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatalf("create symlink: %v", err)
	}

	m := newTestMonitor(t)
	if _, cancel, err := m.Subscribe(repo.target()); err != nil {
		t.Fatalf("Subscribe: %v", err)
	} else {
		defer cancel()
	}
	for _, watched := range watchedPaths(m) {
		if watched == link || within(watched, outside) {
			t.Fatalf("symlinked directory is watched: %s", watched)
		}
	}
}

func TestMonitorClose(t *testing.T) {
	repo := newWorktreeFixture(t)
	target := repo.target()
	m, err := NewMonitor()
	if err != nil {
		t.Fatalf("NewMonitor: %v", err)
	}
	updates, _, err := m.Subscribe(target)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	if err := m.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, ok := <-updates; ok {
		t.Fatal("subscription channel is still open after Close")
	}
	if err := m.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
	if _, _, err := m.Subscribe(target); err == nil {
		t.Fatal("Subscribe after Close returned no error")
	}
}

func TestSubscribeValidatesTarget(t *testing.T) {
	m := newTestMonitor(t)
	if _, _, err := m.Subscribe(WatchTarget{}); err == nil {
		t.Fatal("Subscribe with an empty target returned no error")
	}
	repo := newWorktreeFixture(t)
	missing := WatchTarget{Root: repo.root}
	if _, _, err := m.Subscribe(missing); err == nil {
		t.Fatal("Subscribe without git directories returned no error")
	}
	if got := m.Generation(WatchTarget{}); got != 0 {
		t.Fatalf("generation of an invalid target = %d, want 0", got)
	}
}

func newTestMonitor(t *testing.T) *Monitor {
	t.Helper()
	m, err := NewMonitor()
	if err != nil {
		t.Fatalf("NewMonitor: %v", err)
	}
	t.Cleanup(func() {
		if err := m.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	})
	return m
}

func newWorktreeFixture(t *testing.T) fixture {
	t.Helper()
	base := tempBase(t)
	root := filepath.Join(base, "worktree")
	if err := os.Mkdir(root, 0o755); err != nil {
		t.Fatalf("create worktree root: %v", err)
	}
	git(t, root, "init", "-q", "-b", "main")
	git(t, root, "commit", "-q", "--allow-empty", "-m", "init")
	return loadFixture(t, base, root, false)
}

func newBareFixture(t *testing.T) fixture {
	t.Helper()
	base := tempBase(t)
	root := filepath.Join(base, "bare.git")
	git(t, base, "init", "-q", "--bare", root)
	return loadFixture(t, base, root, true)
}

func newLinkedWorktreeFixture(t *testing.T) (fixture, fixture) {
	t.Helper()
	mainRepo := newWorktreeFixture(t)
	linkedRoot := filepath.Join(mainRepo.base, "linked")
	git(t, mainRepo.root, "worktree", "add", "-q", linkedRoot, "-b", "linked-branch")
	return mainRepo, loadFixture(t, mainRepo.base, linkedRoot, false)
}

func loadFixture(t *testing.T, base, root string, bare bool) fixture {
	t.Helper()
	f := fixture{base: base, root: root, bare: bare}
	if bare {
		f.gitDir, f.commonDir = root, root
		return f
	}
	f.gitDir = git(t, root, "rev-parse", "--absolute-git-dir")
	commonDir := git(t, root, "rev-parse", "--git-common-dir")
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(root, commonDir)
	}
	f.commonDir = filepath.Clean(commonDir)
	return f
}

// tempBase returns a physical temporary directory: fsnotify reports the paths it
// was given, and comparing them with paths that still contain symlinks such as
// macOS /var would not work.
func tempBase(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatalf("resolve temporary directory: %v", err)
	}
	return dir
}

func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := gitCommand(t, dir, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s in %s: %v\n%s", strings.Join(args, " "), dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

func gitInput(t *testing.T, dir, stdin string, args ...string) string {
	t.Helper()
	cmd := gitCommand(t, dir, args...)
	cmd.Stdin = strings.NewReader(stdin)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s in %s: %v\n%s", strings.Join(args, " "), dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

func gitCommand(t *testing.T, dir string, args ...string) *exec.Cmd {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Fatalf("system git is required: %v", err)
	}
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_CONFIG_SYSTEM=/dev/null",
		"GIT_AUTHOR_NAME=gitto",
		"GIT_AUTHOR_EMAIL=gitto@example.invalid",
		"GIT_COMMITTER_NAME=gitto",
		"GIT_COMMITTER_EMAIL=gitto@example.invalid",
	)
	return cmd
}

// atomicWrite replaces path the way editors and Git do: a temporary file in the
// same directory is renamed over the target.
func atomicWrite(t *testing.T, path, content string) {
	t.Helper()
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		t.Fatalf("create temporary file: %v", err)
	}
	if _, err := tmp.WriteString(content); err != nil {
		t.Fatalf("write temporary file: %v", err)
	}
	if err := tmp.Close(); err != nil {
		t.Fatalf("close temporary file: %v", err)
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		t.Fatalf("rename temporary file: %v", err)
	}
}

// waitGeneration reads updates until one reaches want.
func waitGeneration(t *testing.T, updates <-chan Update, want uint64) uint64 {
	t.Helper()
	update := waitUpdate(t, updates, want)
	if update.Err != nil {
		t.Fatalf("watch error: %v", update.Err)
	}
	return update.Generation
}

// waitUpdate reads updates until one reaches want.
func waitUpdate(t *testing.T, updates <-chan Update, want uint64) Update {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			t.Fatalf("timed out waiting for generation %d", want)
		}
		select {
		case update, ok := <-updates:
			if !ok {
				t.Fatalf("subscription ended before generation %d", want)
			}
			if update.Generation >= want {
				return update
			}
		case <-time.After(remaining):
			t.Fatalf("timed out waiting for generation %d", want)
		}
	}
}

// watchedPaths reports the current watch paths; it is only used to check the
// registration rules.
func watchedPaths(m *Monitor) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	paths := make([]string, 0, len(m.watched))
	for path := range m.watched {
		paths = append(paths, path)
	}
	return paths
}
