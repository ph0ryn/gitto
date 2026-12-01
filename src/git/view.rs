use super::{DiffQuery, Error, Git, types::*};

/// Which snapshot supplies the content of a worktree-view file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ViewSource {
    Worktree,
    Index,
    Commit,
    Missing,
}

/// Resolve one path from the evidence the worktree view needs: whether the
/// path exists in HEAD, the index, and the worktree, and whether it is
/// untracked. A staged addition or rename that was then removed from the
/// worktree falls back to the index; a tracked file removed from the worktree
/// or the index falls back to HEAD.
fn resolve_source(
    head: bool,
    indexed: bool,
    conflicted: bool,
    untracked: bool,
    worktree: bool,
) -> ViewSource {
    if head {
        // Conflicts keep showing the worktree even though the index has no
        // stage-0 entry; a missing worktree file then fails like it did before.
        if conflicted {
            return ViewSource::Worktree;
        }
        if !indexed || !worktree {
            return ViewSource::Commit;
        }
        return ViewSource::Worktree;
    }
    // Without a HEAD entry only local additions, renames, and untracked files
    // are openable; a path known only to a conflict has no local tree entry.
    if conflicted || (!indexed && !untracked) {
        return ViewSource::Missing;
    }
    if worktree {
        ViewSource::Worktree
    } else if indexed {
        ViewSource::Index
    } else {
        ViewSource::Missing
    }
}

impl Git {
    /// Open one path in a worktree or commit view: its tree entry, contents,
    /// whether it was removed, and the line marks against the comparison base.
    pub async fn file_view(&self, query: FileViewQuery) -> Result<FileView, Error> {
        super::validate_path(&query.path, false)?;
        if !self.is_bare().await? && self.is_worktree_revision(&query.revision).await? {
            self.worktree_file_view(query).await
        } else {
            self.commit_file_view(&query.revision, query.path).await
        }
    }

    /// HEAD and the checked-out branch resolve to the worktree; every other
    /// revision is a commit view even when it points at the same commit.
    async fn is_worktree_revision(&self, revision: &str) -> Result<bool, Error> {
        if revision == "HEAD" {
            return Ok(true);
        }
        let output = self.output(&["symbolic-ref", "-q", "HEAD"]).await?;
        if !output.ok() {
            return Ok(false);
        }
        Ok(super::utf8(output.stdout.trim_ascii())? == revision)
    }

    async fn worktree_file_view(&self, query: FileViewQuery) -> Result<FileView, Error> {
        let path = query.path;
        let entries = self.index_entries(&path).await?;
        let indexed = entries.iter().any(|entry| entry.stage == 0);
        let conflicted = entries.iter().any(|entry| entry.stage > 0);
        let head_record = match self.commit_at("HEAD").await? {
            Some(commit) => self.path_entry(&commit, &path).await?,
            None => None,
        };
        // A directory at the path is not a file tree entry; local additions can
        // still replace it, mirroring how the browser merges local paths.
        let head = head_record.as_ref().filter(|record| record.kind != "tree");
        let worktree = self.path_exists(&path).await?;
        let untracked =
            head.is_none() && !indexed && !conflicted && self.untracked_file(&path).await?;
        let source = resolve_source(head.is_some(), indexed, conflicted, untracked, worktree);
        if source == ViewSource::Missing {
            return Err(Error::NotFound(format!("File not found: {path}")));
        }
        let entry = match head {
            Some(record) => tree_entry(&path, record.kind, record.size),
            None => tree_entry(&path, "blob", None),
        };
        let file = match source {
            ViewSource::Worktree => self.worktree_file_with(&path, &entries).await?,
            ViewSource::Index => self.index_file_with(&path, &entries).await?,
            ViewSource::Commit => {
                let record = head.expect("commit content requires a HEAD entry");
                commit_content(self, &path, record).await?
            }
            ViewSource::Missing => unreachable!("missing files return before loading content"),
        };
        let removed = matches!(source, ViewSource::Index | ViewSource::Commit);
        let (changes, changes_truncated) = if removed {
            removal_marks(&file)
        } else {
            self.change_marks(&file, DiffSource::Worktree, &query.revision, &path)
                .await?
        };
        Ok(FileView {
            entry,
            file,
            removed,
            changes,
            changes_truncated,
        })
    }

    async fn commit_file_view(&self, revision: &str, path: String) -> Result<FileView, Error> {
        let Some(commit) = self.commit_at(revision).await? else {
            return Err(Error::NotFound(format!("File not found: {path}")));
        };
        let Some(record) = self.path_entry(&commit, &path).await? else {
            return Err(Error::NotFound(format!("File not found: {path}")));
        };
        if record.kind == "tree" {
            return Err(Error::NotFound(format!("File not found: {path}")));
        }
        let entry = tree_entry(&path, record.kind, record.size);
        let file = commit_content(self, &path, &record).await?;
        let (changes, changes_truncated) = self
            .change_marks(&file, DiffSource::Commit, revision, &path)
            .await?;
        Ok(FileView {
            entry,
            file,
            removed: false,
            changes,
            changes_truncated,
        })
    }

    /// Line marks against the comparison base, or none for content that is not
    /// shown as text.
    async fn change_marks(
        &self,
        file: &FileContent,
        source: DiffSource,
        revision: &str,
        path: &str,
    ) -> Result<(Vec<LineChange>, bool), Error> {
        let Some(text) = file.content.as_deref().filter(|_| file.kind == "text") else {
            return Ok((Vec::new(), false));
        };
        let diff = self
            .diff(DiffQuery {
                source,
                revision: revision.to_owned(),
                path: Some(path.to_owned()),
                stats_only: false,
            })
            .await?;
        let truncated = diff.truncated || diff.files.iter().any(|file| file.file.too_large);
        Ok((
            line_changes(
                diff.files.iter().flat_map(|file| &file.hunks),
                line_count(text),
            ),
            truncated,
        ))
    }

    /// Whether a worktree-relative path exists, without following a symlink.
    async fn path_exists(&self, path: &str) -> Result<bool, Error> {
        match tokio::fs::symlink_metadata(self.root().join(path)).await {
            Ok(_) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error.into()),
        }
    }

    /// Whether exactly this path is untracked (ignored files do not count).
    async fn untracked_file(&self, path: &str) -> Result<bool, Error> {
        let output = self
            .output(&[
                "ls-files",
                "-z",
                "--others",
                "--exclude-standard",
                "--",
                path,
            ])
            .await?;
        if !output.ok() {
            return Err(super::command::failure(&output.stderr));
        }
        Ok(output
            .stdout
            .split(|&byte| byte == 0)
            .any(|record| record == path.as_bytes()))
    }
}

/// Content of one commit-tree record without resolving the revision again.
async fn commit_content(
    git: &Git,
    path: &str,
    record: &super::tree::TreeRecord,
) -> Result<FileContent, Error> {
    match record.kind {
        "submodule" => Ok(FileContent {
            path: path.to_owned(),
            kind: "submodule",
            content: Some(record.oid.clone()),
            size: 0,
        }),
        _ => git.blob_content(path.to_owned(), &record.oid).await,
    }
}

fn tree_entry(path: &str, kind: &'static str, size: Option<usize>) -> TreeEntry {
    TreeEntry {
        name: path.rsplit('/').next().unwrap_or(path).to_owned(),
        path: path.to_owned(),
        kind,
        size,
    }
}

/// Marks for a file removed from the working tree: every line is deleted.
fn removal_marks(file: &FileContent) -> (Vec<LineChange>, bool) {
    match file.content.as_deref().filter(|_| file.kind == "text") {
        Some(text) => (
            vec![LineChange {
                line: 1,
                end_line: Some(line_count(text)),
                kind: LineChangeKind::Deleted,
                boundary: None,
            }],
            false,
        ),
        None => (Vec::new(), false),
    }
}

fn line_count(text: &str) -> usize {
    let count = text.split('\n').count();
    count
        .saturating_sub(usize::from(text.ends_with('\n')))
        .max(1)
}

/// Changed-line marks for one file, anchored to the new side of each hunk.
fn line_changes<'a>(
    hunks: impl IntoIterator<Item = &'a DiffHunk>,
    line_count: usize,
) -> Vec<LineChange> {
    let mut changes = Vec::new();
    let mut deleted = 0usize;
    let mut anchor = 0usize;
    let mut added: Vec<usize> = Vec::new();

    fn flush(
        changes: &mut Vec<LineChange>,
        deleted: &mut usize,
        anchor: usize,
        added: &mut Vec<usize>,
        line_count: usize,
    ) {
        for (index, line) in added.iter().enumerate() {
            let kind = if index < *deleted {
                LineChangeKind::Modified
            } else {
                LineChangeKind::Added
            };
            let previous = changes.last_mut();
            match previous {
                Some(previous)
                    if !previous.boundary.unwrap_or(false)
                        && previous.kind == kind
                        && previous.end_line.unwrap_or(previous.line) == line - 1 =>
                {
                    previous.end_line = Some(*line);
                }
                _ => changes.push(LineChange {
                    line: *line,
                    end_line: None,
                    kind,
                    boundary: None,
                }),
            }
        }
        if *deleted > added.len() {
            let boundary = added.last().map_or(anchor, |line| line + 1);
            changes.push(LineChange {
                line: boundary.clamp(1, line_count + 1),
                end_line: None,
                kind: LineChangeKind::Deleted,
                boundary: Some(true),
            });
        }
        *deleted = 0;
        added.clear();
    }

    for hunk in hunks {
        let mut new_line = hunk.new_start + usize::from(hunk.new_lines == 0);
        for line in &hunk.lines {
            match line.kind {
                DiffLineKind::Deleted => {
                    if deleted == 0 {
                        anchor = new_line;
                    }
                    deleted += 1;
                }
                DiffLineKind::Added => {
                    added.push(new_line);
                    new_line += 1;
                }
                DiffLineKind::Context => {
                    flush(&mut changes, &mut deleted, anchor, &mut added, line_count);
                    new_line += 1;
                }
                DiffLineKind::NoNewline => {}
            }
        }
        flush(&mut changes, &mut deleted, anchor, &mut added, line_count);
    }
    changes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worktree_resolution_prefers_the_worktree_then_falls_back_to_index_or_head() {
        // Tracked file present, removed from the worktree, or staged for deletion.
        assert_eq!(
            resolve_source(true, true, false, false, true),
            ViewSource::Worktree
        );
        assert_eq!(
            resolve_source(true, true, false, false, false),
            ViewSource::Commit
        );
        assert_eq!(
            resolve_source(true, false, false, false, true),
            ViewSource::Commit
        );
        // Staged addition or rename that was then removed from the worktree.
        assert_eq!(
            resolve_source(false, true, false, false, false),
            ViewSource::Index
        );
        assert_eq!(
            resolve_source(false, true, false, false, true),
            ViewSource::Worktree
        );
        // Untracked files open the worktree; ignored and conflicted-only paths do not.
        assert_eq!(
            resolve_source(false, false, false, true, true),
            ViewSource::Worktree
        );
        assert_eq!(
            resolve_source(false, false, false, false, true),
            ViewSource::Missing
        );
        assert_eq!(
            resolve_source(false, false, true, false, true),
            ViewSource::Missing
        );
        // A conflict keeps the worktree content when HEAD has the path.
        assert_eq!(
            resolve_source(true, false, true, false, true),
            ViewSource::Worktree
        );
    }

    fn hunk(new_start: usize, kinds: &[DiffLineKind]) -> DiffHunk {
        DiffHunk {
            old_start: 1,
            old_lines: kinds
                .iter()
                .filter(|&&kind| matches!(kind, DiffLineKind::Context | DiffLineKind::Deleted))
                .count(),
            new_start,
            new_lines: kinds
                .iter()
                .filter(|&&kind| matches!(kind, DiffLineKind::Context | DiffLineKind::Added))
                .count(),
            lines: kinds
                .iter()
                .map(|&kind| DiffLine {
                    kind,
                    text: String::new(),
                })
                .collect(),
        }
    }

    #[test]
    fn line_marks_follow_hunk_ranges() {
        use DiffLineKind::{Added, Context, Deleted, NoNewline};

        assert_eq!(
            line_changes(
                &[
                    hunk(
                        1,
                        &[Context, Deleted, Added, NoNewline, Added, Context, Deleted]
                    ),
                    hunk(10, &[Deleted])
                ],
                9
            ),
            vec![
                LineChange {
                    line: 2,
                    end_line: None,
                    kind: LineChangeKind::Modified,
                    boundary: None,
                },
                LineChange {
                    line: 3,
                    end_line: None,
                    kind: LineChangeKind::Added,
                    boundary: None,
                },
                LineChange {
                    line: 5,
                    end_line: None,
                    kind: LineChangeKind::Deleted,
                    boundary: Some(true),
                },
                LineChange {
                    line: 10,
                    end_line: None,
                    kind: LineChangeKind::Deleted,
                    boundary: Some(true),
                },
            ]
        );
        assert_eq!(
            line_changes(&[hunk(0, &[Deleted, Deleted])], 1),
            vec![LineChange {
                line: 1,
                end_line: None,
                kind: LineChangeKind::Deleted,
                boundary: Some(true),
            }]
        );
        assert_eq!(
            line_changes(&[hunk(4, &[Deleted])], 8),
            vec![LineChange {
                line: 5,
                end_line: None,
                kind: LineChangeKind::Deleted,
                boundary: Some(true),
            }]
        );
        assert_eq!(
            line_changes(&[hunk(1, &[Added, Added, Added])], 3),
            vec![LineChange {
                line: 1,
                end_line: Some(3),
                kind: LineChangeKind::Added,
                boundary: None,
            }]
        );
    }
}
