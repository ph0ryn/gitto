package gitread

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// Ref kinds reported by [Repository.Refs].
const (
	refKindBranch = "branch"
	refKindTag    = "tag"
)

// Head is the commit HEAD names and the local branch it is attached to.
//
// Branch is the short name of the local branch, such as "main", and is empty
// when HEAD is detached. OID is the full object ID of the HEAD commit; it is
// empty only for a confirmed unborn HEAD, where HEAD names a branch whose first
// commit does not exist yet.
type Head struct {
	OID    string `json:"oid"`
	Branch string `json:"branch"`
}

// Ref is one local branch or tag. Name is the short name that the viewer shows,
// and Kind is either "branch" or "tag".
type Ref struct {
	Name string `json:"name"`
	Kind string `json:"kind"`
}

// Commit is one entry of a revision history. OID is the full object ID and
// Subject is the commit message's subject. Author is the author's name and Date
// is the author date as strict ISO 8601 with the author's time zone.
type Commit struct {
	OID     string `json:"oid"`
	Subject string `json:"subject"`
	Author  string `json:"author"`
	Date    string `json:"date"`
}

// Head reports the commit HEAD names and the local branch it is attached to.
//
// A detached HEAD has no branch. An unborn HEAD names a branch with no commit
// yet: the branch name is reported and the object ID is empty. Any other HEAD
// that resolves to no commit is an error, so a broken ref is not mistaken for
// an unborn branch. A bare repository reports its HEAD like any other.
func (r Repository) Head(ctx context.Context) (Head, error) {
	out, err := r.Run(ctx, "symbolic-ref", "-q", "HEAD")
	if err != nil {
		// A HEAD that is not a symbolic ref holds the commit ID itself, which
		// Git reports by exiting 1 without a message.
		var cmdErr *CommandError
		if !errors.As(err, &cmdErr) || cmdErr.ExitCode != 1 {
			return Head{}, fmt.Errorf("gitread: read HEAD: %w", err)
		}
		oid, err := r.ResolveCommit(ctx, "HEAD")
		if err != nil {
			return Head{}, fmt.Errorf("gitread: read detached HEAD: %w", err)
		}
		return Head{OID: oid}, nil
	}

	ref := strings.TrimSuffix(string(out), "\n")
	branch, ok := strings.CutPrefix(ref, "refs/heads/")
	if !ok {
		return Head{}, fmt.Errorf("gitread: HEAD points at %q, which is not a local branch", ref)
	}

	oid, err := r.ResolveCommit(ctx, "HEAD")
	if err == nil {
		return Head{OID: oid, Branch: branch}, nil
	}
	if _, refErr := r.Run(ctx, "rev-parse", "--verify", "--quiet", "--end-of-options", ref); refErr != nil {
		var refCmdErr *CommandError
		if !errors.As(refErr, &refCmdErr) || refCmdErr.ExitCode != 1 {
			return Head{}, fmt.Errorf("gitread: read HEAD: %w", err)
		}
		// HEAD names a branch that does not exist yet, so it is unborn.
		return Head{Branch: branch}, nil
	}
	return Head{}, fmt.Errorf("gitread: read HEAD: %w", err)
}

// Refs lists the repository's local branches and tags in Git's ref order, which
// is sorted by full ref name, so branches come before tags.
//
// The fully qualified name decides which ref is meant: a branch and a tag may
// share a short name and both are reported. A ref of another kind is an error
// because it cannot be selected in the viewer.
func (r Repository) Refs(ctx context.Context) ([]Ref, error) {
	out, err := r.Run(ctx, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags")
	if err != nil {
		return nil, fmt.Errorf("gitread: list refs: %w", err)
	}

	var refs []Ref
	// A ref name cannot hold a control character, so newline-separated names
	// are unambiguous.
	for _, ref := range strings.Split(string(out), "\n") {
		if ref == "" {
			continue
		}
		if name, ok := strings.CutPrefix(ref, "refs/heads/"); ok {
			refs = append(refs, Ref{Name: name, Kind: refKindBranch})
			continue
		}
		if name, ok := strings.CutPrefix(ref, "refs/tags/"); ok {
			refs = append(refs, Ref{Name: name, Kind: refKindTag})
			continue
		}
		return nil, fmt.Errorf("gitread: list refs: unexpected ref %q", ref)
	}
	return refs, nil
}

// ResolveCommit resolves revision to the full object ID of the commit it names.
//
// revision is any revision Git accepts: a ref name, an object ID or an
// expression such as "main~2". It is passed after --end-of-options, so text
// that begins with a dash is a revision and never an option, and it is suffixed
// with ^{commit}, so a tree, a blob or a tag of one fails instead of resolving
// to a different object. A failed resolution keeps Git's exit status.
func (r Repository) ResolveCommit(ctx context.Context, revision string) (string, error) {
	if revision == "" {
		return "", errors.New("gitread: resolve commit: revision is empty")
	}
	out, err := r.Run(ctx, "rev-parse", "--verify", "--end-of-options", revision+"^{commit}")
	if err != nil {
		return "", fmt.Errorf("gitread: resolve %q: %w", revision, err)
	}
	return strings.TrimSuffix(string(out), "\n"), nil
}

// History lists commits reachable from oid, newest first, skipping offset
// commits and returning at most limit of them.
//
// oid must be the full object ID of a commit the caller resolved, so history
// never reinterprets a ref name or an expression. An empty oid is an unborn
// HEAD: it has no history, so no commits are returned and there is no error.
// Fields and records are NUL-delimited, so a subject, author or date that
// contains spaces or other printable bytes is read verbatim.
func (r Repository) History(ctx context.Context, oid string, offset, limit int) ([]Commit, error) {
	switch {
	case offset < 0:
		return nil, fmt.Errorf("gitread: history: offset %d is negative", offset)
	case limit <= 0:
		return nil, fmt.Errorf("gitread: history: limit %d is not positive", limit)
	case oid == "":
		return nil, nil
	case !fullOID(oid):
		return nil, fmt.Errorf("gitread: history: %q is not a full object ID", oid)
	}

	out, err := r.Run(ctx, "log", "-z",
		"--format=%H%x00%s%x00%an%x00%aI",
		fmt.Sprintf("--max-count=%d", limit),
		fmt.Sprintf("--skip=%d", offset),
		oid,
	)
	if err != nil {
		return nil, fmt.Errorf("gitread: history of %s: %w", oid, err)
	}
	return parseHistory(out)
}

// HistoryCount counts commits reachable from a full commit OID, or zero for an unborn HEAD.
func (r Repository) HistoryCount(ctx context.Context, oid string) (int, error) {
	if oid == "" {
		return 0, nil
	}
	if !fullOID(oid) {
		return 0, fmt.Errorf("gitread: history count: %q is not a full object ID", oid)
	}
	out, err := r.Run(ctx, "rev-list", "--count", oid)
	if err != nil {
		return 0, fmt.Errorf("gitread: history count of %s: %w", oid, err)
	}
	total, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil || total < 0 {
		return 0, fmt.Errorf("gitread: invalid history count %q for %s", out, oid)
	}
	return total, nil
}

// historyFields is the number of NUL-delimited fields each commit contributes:
// object ID, subject, author and date.
const historyFields = 4

// parseHistory reads the NUL-delimited commits written by History. Git ends
// every record, including the last, with a NUL.
func parseHistory(out []byte) ([]Commit, error) {
	fields := strings.Split(string(out), "\x00")
	last := len(fields) - 1
	if fields[last] != "" {
		return nil, errors.New("gitread: history: output does not end with a NUL")
	}
	fields = fields[:last]
	if len(fields)%historyFields != 0 {
		return nil, fmt.Errorf("gitread: history: %d fields is not a multiple of %d", len(fields), historyFields)
	}

	var commits []Commit
	for i := 0; i < len(fields); i += historyFields {
		commits = append(commits, Commit{
			OID:     fields[i],
			Subject: fields[i+1],
			Author:  fields[i+2],
			Date:    fields[i+3],
		})
	}
	return commits, nil
}

// fullOID reports whether oid is a complete object ID, in either of the hash
// formats Git can be built with.
func fullOID(oid string) bool {
	if len(oid) != 40 && len(oid) != 64 {
		return false
	}
	for i := 0; i < len(oid); i++ {
		c := oid[i]
		if ('0' > c || c > '9') && ('a' > c || c > 'f') && ('A' > c || c > 'F') {
			return false
		}
	}
	return true
}
