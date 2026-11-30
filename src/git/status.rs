use super::{Error, Git, types::*};
use std::collections::HashSet;

impl Git {
    /// Staged, unstaged, untracked, and conflicted changes of the worktree,
    /// each carrying the statistics of the same pass that listed it.
    pub async fn status(&self) -> Result<WorkingStatus, Error> {
        if self.is_bare().await? {
            return Ok(WorkingStatus::default());
        }
        let head = self.head_commit_id().await?;
        let intent = self.intent_to_add_paths().await?;
        let conflicts = self.conflict_changes(&head).await?;
        let (conflict_paths, submodule_dirs) = conflict_scope(&conflicts);
        let hidden = |path: &str| is_hidden(path, &conflict_paths, &submodule_dirs);

        let staged = self
            .tracked_changes(DiffSource::Staged, &head, &conflict_paths, &[])
            .await?
            .into_iter()
            .filter(|change| !hidden(&change.path))
            .collect();
        let unstaged = self
            .tracked_changes(DiffSource::Unstaged, &head, &conflict_paths, &intent)
            .await?
            .into_iter()
            .filter(|change| !hidden(&change.path))
            .collect();
        let untracked = self
            .untracked_changes(&intent)
            .await?
            .into_iter()
            .filter(|change| !hidden(&change.path))
            .collect();
        Ok(WorkingStatus {
            staged,
            unstaged,
            untracked,
            conflicts,
        })
    }

    /// HEAD commit id, or the empty tree so staged diffs work before the first commit.
    pub(crate) async fn head_commit_id(&self) -> Result<String, Error> {
        match self.commit_at("HEAD").await? {
            Some(revision) => Ok(revision),
            None => Ok(super::types::EMPTY_TREE.to_owned()),
        }
    }
}

/// Conflicted paths and the conflicted submodule directories whose contents
/// other status sections must not repeat.
fn conflict_scope(conflicts: &[Change]) -> (HashSet<String>, HashSet<String>) {
    let paths = conflicts.iter().map(|change| change.path.clone()).collect();
    let submodules = conflicts
        .iter()
        .filter(|change| change.status == "submodule-conflicted")
        .map(|change| change.path.clone())
        .collect();
    (paths, submodules)
}

fn is_hidden(
    path: &str,
    conflict_paths: &HashSet<String>,
    submodule_dirs: &HashSet<String>,
) -> bool {
    conflict_paths.contains(path)
        || submodule_dirs
            .iter()
            .any(|dir| path.starts_with(&format!("{dir}/")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn change(path: &str, status: &'static str) -> Change {
        Change::new(DiffFile {
            path: path.to_owned(),
            old_path: None,
            status,
            additions: 4,
            deletions: 2,
            binary: false,
            too_large: false,
        })
    }

    #[test]
    fn conflict_scope_hides_conflicts_and_their_submodule_children() {
        let conflicts = [
            change("conflict.txt", "conflicted"),
            change("sub", "submodule-conflicted"),
        ];
        let (paths, submodules) = conflict_scope(&conflicts);
        assert!(is_hidden("conflict.txt", &paths, &submodules));
        assert!(is_hidden("sub", &paths, &submodules));
        assert!(is_hidden("sub/file.txt", &paths, &submodules));
        assert!(!is_hidden("submarine/file.txt", &paths, &submodules));
        assert!(!is_hidden("other.txt", &paths, &submodules));
    }

    #[test]
    fn changes_serialize_stats_with_camel_case_fields() {
        let json = serde_json::to_value(change("src/main.ts", "modified")).unwrap();
        assert_eq!(json["path"], "src/main.ts");
        assert_eq!(json["status"], "modified");
        assert_eq!(json["stats"]["path"], "src/main.ts");
        assert_eq!(json["stats"]["status"], "modified");
        assert_eq!(json["stats"]["additions"], 4);
        assert_eq!(json["stats"]["deletions"], 2);
        assert_eq!(json["stats"]["binary"], false);
        assert_eq!(json["stats"]["tooLarge"], false);
    }
}
