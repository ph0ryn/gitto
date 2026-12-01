// Package gitread reads Git repositories through the system Git CLI.
//
// Every read is a Git command with an explicit argument vector, so the meaning
// of a revision, a status entry or a diff is the one the user's own Git gives.
// Reads must not modify the repository: optional locks, lazy fetches and replace
// refs are switched off for every command, and diff callers pass the flags that
// switch off external diff drivers and textconv filters.
package gitread

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// gitExecutable is the system Git binary. Repository semantics are defined by
// the installed Git, so no vendored implementation or bundled binary is used.
const gitExecutable = "git"

// Repository is a Git repository resolved from a filesystem path.
//
// Root is the canonical directory Git commands run in: the worktree root for a
// non-bare repository, or the Git directory for a bare one. A symlinked path
// and a subdirectory of the same worktree therefore resolve to the same Root.
// GitDir is the directory holding this worktree's own HEAD and index, which for
// a linked worktree is CommonDir/worktrees/<name>. CommonDir holds the shared
// refs and objects. Bare reports a repository without a worktree.
type Repository struct {
	Root      string
	GitDir    string
	CommonDir string
	Bare      bool
	objects   *objectCache
}

// Discover resolves the repository that contains path.
//
// path names a directory. It is made absolute and resolved through symlinks, so
// an alias of a worktree and a subdirectory of it both yield the worktree root.
// A bare repository is rooted at its Git directory.
//
// A directory outside any repository is an error. The underlying Git failure is
// a [*CommandError], so callers can tell that case apart from an unusable path.
func Discover(ctx context.Context, path string) (Repository, error) {
	dir, err := filepath.Abs(path)
	if err != nil {
		return Repository{}, fmt.Errorf("gitread: resolve %q: %w", path, err)
	}
	dir, err = filepath.EvalSymlinks(dir)
	if err != nil {
		return Repository{}, fmt.Errorf("gitread: resolve %q: %w", path, err)
	}
	info, err := os.Stat(dir)
	if err != nil {
		return Repository{}, fmt.Errorf("gitread: resolve %q: %w", path, err)
	}
	if !info.IsDir() {
		return Repository{}, fmt.Errorf("gitread: %q is not a directory", path)
	}

	out, err := runGitCommand(ctx, dir, "rev-parse", "--path-format=absolute", "--is-bare-repository", "--git-dir")
	if err != nil {
		return Repository{}, fmt.Errorf("gitread: discover %q: %w", path, err)
	}
	bare, gitDir, ok := strings.Cut(string(out), "\n")
	if !ok {
		return Repository{}, fmt.Errorf("gitread: discover %q: unexpected rev-parse output %q", path, out)
	}
	repo := Repository{}
	switch bare {
	case "true":
		repo.Bare = true
	case "false":
		repo.Bare = false
	default:
		return Repository{}, fmt.Errorf("gitread: discover %q: unexpected bare flag %q", path, bare)
	}
	repo.GitDir, err = canonicalGitPath(gitDir)
	if err != nil {
		return Repository{}, fmt.Errorf("gitread: resolve git directory for %q: %w", path, err)
	}

	repo.CommonDir, err = discoverGitPath(ctx, dir, "--git-common-dir")
	if err != nil {
		return Repository{}, fmt.Errorf("gitread: resolve common directory for %q: %w", path, err)
	}
	repo.Root = repo.GitDir
	if !repo.Bare {
		repo.Root, err = discoverGitPath(ctx, dir, "--show-toplevel")
		if err != nil {
			return Repository{}, fmt.Errorf("gitread: resolve repository root for %q: %w", path, err)
		}
	}
	return repo, nil
}

func discoverGitPath(ctx context.Context, dir, flag string) (string, error) {
	out, err := runGitCommand(ctx, dir, "rev-parse", "--path-format=absolute", flag)
	if err != nil {
		return "", err
	}
	return canonicalGitPath(string(out))
}

func canonicalGitPath(out string) (string, error) {
	// The command prints the path verbatim, followed by exactly one newline.
	path, terminated := strings.CutSuffix(out, "\n")
	if !terminated || !filepath.IsAbs(path) {
		return "", fmt.Errorf("unexpected rev-parse path output %q", out)
	}
	return filepath.EvalSymlinks(path)
}

// Run executes a Git command that prints machine-readable output and returns
// its standard output. The working directory is Root, so a repository found
// from a subdirectory still reads the whole worktree.
//
// Run always disables optional locks, lazy fetching of missing objects and
// replace refs, and it ignores the Git environment variables that would
// redirect the command to another checkout. It cannot disable the diff filters
// itself: a caller that runs a diff command must pass --no-ext-diff and
// --no-textconv so that a configured external diff driver or textconv filter
// cannot change the bytes Git prints.
//
// A cancelled context terminates the Git process and the returned error wraps
// the context error. Any non-zero exit is reported as a [*CommandError], which
// keeps the exit status and stderr so callers can recognise expected failures
// such as an unborn HEAD, an unknown revision, or git grep finding no match.
// Run holds no per-call state and is safe for concurrent use.
func (r Repository) Run(ctx context.Context, args ...string) ([]byte, error) {
	if r.Root == "" {
		return nil, errors.New("gitread: repository has no root")
	}
	if len(args) == 0 {
		return nil, errors.New("gitread: no Git subcommand")
	}
	return runGitCommand(ctx, r.Root, args...)
}

// CommandError is a Git command that exited unsuccessfully.
type CommandError struct {
	// Args are the arguments after the executable, as passed by the caller.
	Args []string
	// ExitCode is the process exit status, or -1 when Git was terminated by
	// a signal instead of exiting on its own.
	ExitCode int
	// Stderr is the captured standard error.
	Stderr string
}

// Error describes the failed command, its exit status and Git's own message.
func (e *CommandError) Error() string {
	msg := fmt.Sprintf("git %s: exit status %d", strings.Join(e.Args, " "), e.ExitCode)
	if stderr := strings.TrimSpace(e.Stderr); stderr != "" {
		msg += ": " + stderr
	}
	return msg
}

// runGitCommand executes Git in dir with the read-only options and the scrubbed
// environment that every read shares.
func runGitCommand(ctx context.Context, dir string, args ...string) ([]byte, error) {
	return runGitInput(ctx, dir, nil, args...)
}

func runGitInput(ctx context.Context, dir string, input io.Reader, args ...string) ([]byte, error) {
	argv := make([]string, 0, len(args)+3)
	argv = append(argv, "--no-pager", "--no-optional-locks", "--no-replace-objects")
	argv = append(argv, args...)

	cmd := exec.CommandContext(ctx, gitExecutable, argv...)
	cmd.Dir = dir
	cmd.Stdin = input
	cmd.Env = append(scrubbedEnv(), "GIT_NO_LAZY_FETCH=1")

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, fmt.Errorf("gitread: git %s: %w", strings.Join(args, " "), ctxErr)
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return nil, &CommandError{Args: args, ExitCode: exitErr.ExitCode(), Stderr: stderr.String()}
		}
		return nil, fmt.Errorf("gitread: git %s: %w", strings.Join(args, " "), err)
	}
	return stdout.Bytes(), nil
}

// redirectedEnvVars are the Git environment variables that point Git at a
// different repository, index or object store. They describe the checkout the
// caller's shell was working on, not the repository Discover resolved, so a
// read must not inherit them.
var redirectedEnvVars = map[string]bool{
	"GIT_DIR":                          true,
	"GIT_WORK_TREE":                    true,
	"GIT_COMMON_DIR":                   true,
	"GIT_INDEX_FILE":                   true,
	"GIT_OBJECT_DIRECTORY":             true,
	"GIT_ALTERNATE_OBJECT_DIRECTORIES": true,
	"GIT_SHALLOW_FILE":                 true,
	"GIT_QUARANTINE_PATH":              true,
	"GIT_NAMESPACE":                    true,
	"GIT_PREFIX":                       true,
	"GIT_CONFIG_PARAMETERS":            true,
	"GIT_CONFIG_COUNT":                 true,
}

// scrubbedEnv is the current environment without the variables that redirect
// Git to another repository.
func scrubbedEnv() []string {
	env := os.Environ()
	out := env[:0]
	for _, entry := range env {
		name, _, _ := strings.Cut(entry, "=")
		if redirectedEnvVars[strings.ToUpper(name)] {
			continue
		}
		out = append(out, entry)
	}
	return out
}
