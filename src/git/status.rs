use super::{Error, Git, types::*};
use std::collections::HashSet;

impl Git {
    /// Staged, unstaged, untracked, and conflicted changes of the worktree.
    pub async fn status(&self) -> Result<WorkingStatus, Error> {
        if self.is_bare().await? {
            return Ok(WorkingStatus::default());
        }
        let conflicts = self.conflicts().await?;
        let conflict_paths: HashSet<String> =
            conflicts.iter().map(|change| change.path.clone()).collect();
        let submodule_dirs: HashSet<String> = conflicts
            .iter()
            .filter(|change| change.status == "submodule-conflicted")
            .map(|change| change.path.clone())
            .collect();
        let intent = self.intent_to_add_paths().await?;
        let excluded = |path: &str| {
            conflict_paths.contains(path)
                || submodule_dirs
                    .iter()
                    .any(|dir| path.starts_with(&format!("{dir}/")))
        };

        let mut result = WorkingStatus {
            conflicts,
            ..Default::default()
        };
        let head = self.head_commit_id().await?;
        let staged = self
            .name_status(&[
                "diff",
                "--cached",
                "--find-renames",
                "--name-status",
                "-z",
                "--end-of-options",
                &head,
            ])
            .await?;
        for change in staged {
            if !excluded(&change.path) {
                result.staged.push(change);
            }
        }
        let unstaged = self
            .name_status(&["diff", "--find-renames", "--name-status", "-z"])
            .await?;
        for change in unstaged {
            // Intent-to-add files are treated like untracked files, matching the
            // libgit2-based behavior (its index reader dropped those entries).
            if !excluded(&change.path) && !intent.iter().any(|path| path == &change.path) {
                result.unstaged.push(change);
            }
        }
        let output = self
            .output(&["ls-files", "-z", "--others", "--exclude-standard"])
            .await?;
        if !output.ok() {
            return Err(super::command::failure(&output.stderr));
        }
        let mut untracked: Vec<String> = output
            .stdout
            .split(|&byte| byte == 0)
            .filter(|record| !record.is_empty())
            .map(|path| super::utf8(path).map(str::to_owned))
            .collect::<Result<_, _>>()?;
        untracked.extend(intent);
        untracked.sort();
        untracked.dedup();
        for path in untracked {
            if !excluded(&path) {
                result.untracked.push(Change {
                    path,
                    old_path: None,
                    status: "untracked",
                });
            }
        }
        Ok(result)
    }

    /// HEAD commit id, or the empty tree so staged diffs work before the first commit.
    pub(crate) async fn head_commit_id(&self) -> Result<String, Error> {
        match self.commit_at("HEAD").await? {
            Some(revision) => Ok(revision),
            None => Ok(super::types::EMPTY_TREE.to_owned()),
        }
    }

    /// `git diff --name-status -z` records mapped to API changes.
    async fn name_status(&self, args: &[&str]) -> Result<Vec<Change>, Error> {
        let output = self.output(args).await?;
        if !output.ok() {
            return Err(super::command::failure(&output.stderr));
        }
        parse_name_status(&output.stdout)
    }

    /// Unmerged index entries grouped by path.
    async fn conflicts(&self) -> Result<Vec<Change>, Error> {
        let output = self.output(&["ls-files", "-z", "-u"]).await?;
        if !output.ok() {
            return Err(super::command::failure(&output.stderr));
        }
        let entries = super::file::parse_index_entries(&output.stdout)?;
        Ok(super::file::group_conflicts(entries)
            .into_iter()
            .map(|group| Change {
                path: group.path,
                old_path: None,
                status: if group.submodule {
                    "submodule-conflicted"
                } else {
                    "conflicted"
                },
            })
            .collect())
    }
}

/// Map `name-status -z` letters: each record is the letter (with an optional
/// similarity score), the new path, and for renames the original path.
fn parse_name_status(output: &[u8]) -> Result<Vec<Change>, Error> {
    let mut tokens = output
        .split(|&byte| byte == 0)
        .filter(|token| !token.is_empty());
    let mut changes = Vec::new();
    while let Some(letter) = tokens.next() {
        // Renames carry a similarity score, so only the first byte identifies
        // the change kind. Rename records list the original path first, then
        // the new path.
        let old_side = tokens
            .next()
            .ok_or_else(|| Error::Unsupported("Git diff name-status output is malformed".into()))?;
        let (status, renamed) = match letter.first() {
            Some(b'A') => ("added", false),
            Some(b'D') => ("deleted", false),
            Some(b'M') => ("modified", false),
            Some(b'T') => ("typechange", false),
            Some(b'C') => ("copied", true),
            Some(b'R') => ("renamed", true),
            Some(b'U') => continue,
            _ => return Err(Error::Unsupported("Unsupported Git diff status".into())),
        };
        let (old_path, path) = if renamed {
            let new_side = tokens.next().ok_or_else(|| {
                Error::Unsupported("Git diff name-status output is malformed".into())
            })?;
            (Some(super::utf8(old_side)?.to_owned()), new_side)
        } else {
            (None, old_side)
        };
        let path = super::utf8(path)?.to_owned();
        changes.push(Change {
            path,
            old_path,
            status,
        });
    }
    Ok(changes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn records(items: &[&str]) -> Vec<u8> {
        items.join("\0").into_bytes()
    }

    #[test]
    fn name_status_maps_letters_and_rename_pairs() {
        let output = records(&["A", "new.txt", "M", "mod.txt", "R100", "old.txt", "new.txt"]);
        let changes = parse_name_status(&output).unwrap();
        assert_eq!(changes[0].status, "added");
        assert_eq!(changes[1].status, "modified");
        assert_eq!(changes[2].status, "renamed");
        assert_eq!(changes[2].path, "new.txt");
        assert_eq!(changes[2].old_path.as_deref(), Some("old.txt"));
    }

    #[test]
    fn name_status_skips_unmerged_records() {
        let output = records(&["U", "conflict.txt", "M", "other.txt"]);
        let changes = parse_name_status(&output).unwrap();
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].path, "other.txt");
    }

    #[test]
    fn malformed_name_status_is_rejected() {
        assert!(parse_name_status(b"A\0").is_err());
        assert!(parse_name_status(b"R\0a.txt\0").is_err());
        assert!(parse_name_status(b"X\0a.txt\0").is_err());
    }

    #[test]
    fn paths_with_tabs_and_spaces_survive_name_status_parsing() {
        let output = records(&["M", "a\tb c.txt"]);
        let changes = parse_name_status(&output).unwrap();
        assert_eq!(changes[0].path, "a\tb c.txt");
    }
}
