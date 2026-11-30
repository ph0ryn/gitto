//! Read-only Git access through the `git` CLI.
//!
//! Every invocation runs with `GIT_OPTIONAL_LOCKS=0` so Git never writes the
//! index or takes locks, and revisions and paths are always passed as
//! positional arguments separated by `--end-of-options` / `--`.

mod command;
mod diff;
mod file;
mod history;
mod search;
mod status;
mod tree;
mod types;

pub use types::{
    Branch, CommitsQuery, DiffQuery, DiffResult, FileContent, FileQuery, History, RepoInfo,
    RevisionQuery, SearchQuery, SearchResult, TreeListing, WorkingStatus,
};

use std::path::{Path, PathBuf};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Unsupported(String),
    #[error("This repository has no working tree")]
    NoWorktree,
    #[error("{0}")]
    Git(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

/// Handle on one repository; every method spawns short-lived read-only `git` processes.
#[derive(Clone, Debug)]
pub struct Git {
    root: PathBuf,
}

impl Git {
    pub fn open(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    pub async fn info(&self) -> Result<RepoInfo, Error> {
        let path = self.root.clone();
        let bare = self.is_bare().await?;
        let head = self.head_name().await?;
        let name = path
            .file_name()
            .ok_or_else(|| Error::Unsupported("Repository has no directory name".into()))?
            .to_str()
            .ok_or_else(|| Error::Unsupported("Repository name is not UTF-8".into()))?
            .to_owned();
        let mut branches = Vec::new();
        let output = self
            .capture(&[
                "for-each-ref",
                "--format=%(refname)%00%(refname:short)",
                "refs/heads",
                "refs/remotes",
                "refs/tags",
            ])
            .await?;
        for record in output.split(|&byte| byte == b'\n') {
            if record.is_empty() {
                continue;
            }
            let Some((refname, short)) = split_once_delim(record, 0) else {
                return Err(Error::Unsupported(
                    "Git reference output is malformed".into(),
                ));
            };
            let refname = utf8(refname)?.to_owned();
            let short = utf8(short)?.to_owned();
            branches.push(Branch {
                name: if refname.starts_with("refs/tags/") {
                    format!("tag: {short}")
                } else {
                    short
                },
                revision: refname,
            });
        }
        branches.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(RepoInfo {
            app_version: env!("CARGO_PKG_VERSION"),
            name,
            path: path
                .to_str()
                .ok_or_else(|| Error::Unsupported("Repository path is not UTF-8".into()))?
                .to_owned(),
            head,
            bare,
            branches,
        })
    }

    /// Resolve a revision to a commit object id; `None` for an unborn `HEAD`.
    pub(crate) async fn commit_at(&self, revision: &str) -> Result<Option<String>, Error> {
        if revision.is_empty() || revision.contains('\0') {
            return Err(Error::Invalid("Expected a commit revision".into()));
        }
        let output = self
            .output(&[
                "rev-parse",
                "--verify",
                "--end-of-options",
                &format!("{revision}^{{commit}}"),
            ])
            .await?;
        if output.status == 0 {
            let id = utf8(output.stdout.trim_ascii())?;
            return Ok(Some(id.to_owned()));
        }
        if revision == "HEAD" {
            let head = self
                .output(&["symbolic-ref", "-q", "--short", "HEAD"])
                .await?;
            if head.status == 0 {
                return Ok(None);
            }
        }
        Err(command::classify_revision(&output.stderr))
    }

    pub(crate) async fn is_bare(&self) -> Result<bool, Error> {
        let output = self.capture(&["rev-parse", "--is-bare-repository"]).await?;
        Ok(utf8(output.trim_ascii())? == "true")
    }

    /// Branch shorthand, abbreviated commit for detached state, or `None` when unborn.
    async fn head_name(&self) -> Result<Option<String>, Error> {
        let resolved = self
            .output(&["rev-parse", "--verify", "-q", "HEAD"])
            .await?;
        if resolved.status != 0 {
            return Ok(None);
        }
        let symbolic = self
            .output(&["symbolic-ref", "-q", "--short", "HEAD"])
            .await?;
        if symbolic.status == 0 {
            Ok(Some(utf8(symbolic.stdout.trim_ascii())?.to_owned()))
        } else {
            Ok(Some(utf8(resolved.stdout.trim_ascii())?[..7].to_owned()))
        }
    }

    /// Paths recorded in the index with intent-to-add. The libgit2-based
    /// implementation effectively treated these like plain untracked files
    /// (its index reader dropped the entries), and this implementation keeps
    /// that behavior.
    pub(crate) async fn intent_to_add_paths(&self) -> Result<Vec<String>, Error> {
        let output = self
            .capture(&[
                "status",
                "--porcelain=v2",
                "-z",
                "--untracked-files=no",
                "--no-renames",
            ])
            .await?;
        parse_intent_records(&output)
    }
}

/// Status v2 records with the `.A` worktree status and an all-zero index hash
/// are intent-to-add entries (deleted entries also carry a zero hash).
fn parse_intent_records(output: &[u8]) -> Result<Vec<String>, Error> {
    let mut paths = Vec::new();
    for record in output.split(|&byte| byte == 0) {
        if !record.starts_with(b"1 .A ") {
            continue;
        }
        let mut fields = record.splitn(9, |&byte| byte == b' ');
        for _ in 0..7 {
            fields.next();
        }
        let hash = fields.next().unwrap_or_default();
        if !hash.is_empty() && hash.iter().all(|&byte| byte == b'0') {
            paths.push(utf8(fields.next().unwrap_or_default())?.to_owned());
        }
    }
    Ok(paths)
}

/// Split one NUL- or TAB-delimited record at its first occurrence of `byte`.
pub(crate) fn split_once_delim(record: &[u8], byte: u8) -> Option<(&[u8], &[u8])> {
    let index = record.iter().position(|&found| found == byte)?;
    Some((&record[..index], &record[index + 1..]))
}

pub fn validate_path(path: &str, allow_empty: bool) -> Result<&Path, Error> {
    if path.is_empty() && allow_empty {
        return Ok(Path::new(path));
    }
    if path.contains(['\0', '\\'])
        || path.split('/').any(|part| {
            part.is_empty() || part == "." || part == ".." || part.eq_ignore_ascii_case(".git")
        })
    {
        return Err(Error::Invalid(
            "Expected a repository-relative path outside .git".into(),
        ));
    }
    Ok(Path::new(path))
}

pub(crate) fn utf8(bytes: &[u8]) -> Result<&str, Error> {
    std::str::from_utf8(bytes)
        .map_err(|_| Error::Unsupported("Git path or metadata is not UTF-8".into()))
}

pub(crate) fn path_text(path: &Path) -> Result<&str, Error> {
    path.to_str()
        .ok_or_else(|| Error::Unsupported("Git path is not UTF-8".into()))
}

/// Canonical repository root for a path: the worktree root, or the directory
/// itself for bare repositories. Used by `server.rs` after the git2 removal;
/// unused until that integration lands.
#[allow(dead_code)]
pub async fn discover_repository_root(path: &Path) -> Result<PathBuf, Error> {
    let git = Git::open(path);
    let toplevel = git.output(&["rev-parse", "--show-toplevel"]).await?;
    if toplevel.status == 0 {
        let root = utf8(toplevel.stdout.trim_ascii())?;
        return Ok(PathBuf::from(root));
    }
    if !toplevel.stderr.contains("not a git repository") {
        // A worktree report should always be available; surface the real failure.
        return Err(command::failure(&toplevel.stderr));
    }
    let git_dir = git
        .output(&["rev-parse", "--absolute-git-dir"])
        .await
        .map_err(|error| match error {
            Error::Git(_) => command::failure(&toplevel.stderr),
            error => error,
        })?;
    if git_dir.status != 0 {
        return Err(command::failure(&git_dir.stderr));
    }
    Ok(PathBuf::from(utf8(git_dir.stdout.trim_ascii())?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repository_paths_allow_unicode_and_reject_traversal_and_metadata() {
        assert_eq!(
            validate_path("src/日本語.rs", false).unwrap(),
            Path::new("src/日本語.rs")
        );
        for path in [
            "../secret",
            "/etc/passwd",
            "src/../secret",
            ".git/config",
            "src/.git/config",
            "src\\secret",
            "a\0b",
            "",
        ] {
            assert!(validate_path(path, false).is_err(), "{path:?}");
        }
        assert!(validate_path("", true).is_ok());
    }

    #[test]
    fn intent_to_add_records_are_detected_by_their_null_index_hash() {
        let output = concat!(
            "1 .A N... 000000 000000 100644 0000000000000000000000000000000000000000 ",
            "0000000000000000000000000000000000000000 ita.txt\0",
            "1 AM N... 100644 100644 100644 0000000000000000000000000000000000000000 ",
            "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 real.txt\0renamed.txt\0",
            "? unt.txt\0",
            "2 R. N... 100644 100644 100644 abc def R100 renamed.txt\0new.txt\0old.txt\0",
            "1 D. N... 100644 000000 000000 abc 0000000000000000000000000000000000000000 deleted.txt\0",
        );
        assert_eq!(
            parse_intent_records(output.as_bytes()).unwrap(),
            ["ita.txt"]
        );
    }
}
