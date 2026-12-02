// Package browse resolves what a tab shows: the revision a viewer selected and,
// in later files, the two versions a change is read between.
package browse

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/ph0ryn/gitto/internal/gitread"
)

// The selector kinds a URL can carry.
const (
	kindHead       = "head"
	kindBranch     = "branch"
	kindTag        = "tag"
	kindCommit     = "commit"
	kindExpression = "expression"
)

// Selector is a revision chosen in the viewer.
//
// Kind is one of "head", "branch", "tag", "commit" or "expression", and an
// empty Kind means "head". Name is the short branch name for "branch", the tag
// name for "tag", a full object ID for "commit", and revision text for
// "expression".
type Selector struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
}

// Target is the revision a selector resolved to.
//
// Working reports that the target is the worktree itself, uncommitted changes
// included. It is false for every fixed commit, even when that commit is the one
// HEAD names. OID is the commit to read: for a worktree target it is the HEAD
// commit, which is empty while HEAD is unborn. Head is the repository's HEAD, so
// a tab can offer a way back to it.
type Target struct {
	Working bool         `json:"working"`
	OID     string       `json:"oid"`
	Head    gitread.Head `json:"head"`
}

// Resolve turns a selector into the revision to read.
//
// HEAD, and a branch checked out in this worktree, are the worktree itself, so
// they keep reading the worktree: after the worktree switches branches, the same
// selector reads the worktree as it is then. Every other selection is fixed to
// a commit, so a tag, a history commit, an expression, and a branch that is not
// checked out here keep showing the same tree even when it is HEAD's commit. A
// bare repository has no worktree, so all of its targets are fixed.
//
// The ref kind decides the namespace, so a branch and a tag with the same short
// name are read as the fully qualified ref they name. A commit is selected by
// its full object ID only; typed revision text belongs to the expression kind,
// and the commit must exist in the repository.
func Resolve(ctx context.Context, repo gitread.Repository, selector Selector) (Target, error) {
	head, err := repo.Head(ctx)
	if err != nil {
		return Target{}, fmt.Errorf("browse: resolve HEAD: %w", err)
	}

	kind := selector.Kind
	if kind == "" {
		kind = kindHead
	}
	switch kind {
	case kindHead:
		return Target{Working: !repo.Bare, OID: head.OID, Head: head}, nil

	case kindBranch:
		if selector.Name == "" {
			return Target{}, errors.New("browse: branch selection needs a branch name")
		}
		if selector.Name == head.Branch {
			// HEAD names this branch, so its target is the worktree it owns.
			return Target{Working: !repo.Bare, OID: head.OID, Head: head}, nil
		}
		return fixedTarget(ctx, repo, head, kind, "refs/heads/"+selector.Name)

	case kindTag:
		if selector.Name == "" {
			return Target{}, errors.New("browse: tag selection needs a tag name")
		}
		return fixedTarget(ctx, repo, head, kind, "refs/tags/"+selector.Name)

	case kindCommit:
		if selector.Name == "" {
			return Target{}, errors.New("browse: commit selection needs an object ID")
		}
		oid, err := repo.ResolveCommit(ctx, selector.Name)
		if err != nil {
			return Target{}, fmt.Errorf("browse: resolve commit %q: %w", selector.Name, err)
		}
		// Git also accepts abbreviated IDs and ref names here, so what it
		// resolved is compared with what was asked for.
		if !strings.EqualFold(oid, selector.Name) {
			return Target{}, fmt.Errorf("browse: commit selection %q is not a full object ID; use an expression for revision text", selector.Name)
		}
		return Target{OID: oid, Head: head}, nil

	case kindExpression:
		if selector.Name == "" {
			return Target{}, errors.New("browse: expression selection needs a revision")
		}
		return fixedTarget(ctx, repo, head, kind, selector.Name)
	}
	return Target{}, fmt.Errorf("browse: unknown selector kind %q", kind)
}

// fixedTarget resolves a fully qualified ref or an expression to the commit it
// names and builds a target that does not follow the worktree.
func fixedTarget(ctx context.Context, repo gitread.Repository, head gitread.Head, kind, revision string) (Target, error) {
	oid, err := repo.ResolveCommit(ctx, revision)
	if err != nil {
		return Target{}, fmt.Errorf("browse: resolve %s %q: %w", kind, revision, err)
	}
	return Target{OID: oid, Head: head}, nil
}
