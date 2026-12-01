use super::{Error, Git, command, file, types::*};
use std::collections::{HashMap, HashSet};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// `git diff --raw -z --abbrev=40` record: modes, object ids, letter, and paths.
struct RawRecord {
    old_oid: String,
    new_oid: String,
    letter: u8,
    old_path: String,
    new_path: String,
}

/// `git diff --numstat -z` record; `None` counts mark binary files. `old_path`
/// is set only for renames and copies, whose record carries both sides.
struct NumStat {
    added: Option<usize>,
    deleted: Option<usize>,
    old_path: Option<String>,
    path: String,
}

/// Statistics of one `--no-index` buffer diff; `text` is false when the diff
/// bytes are not UTF-8 and the file is reported as binary instead.
struct BufferDiff {
    additions: usize,
    deletions: usize,
    text: bool,
}

/// Whether each side of a buffer diff exists in the repository.
struct BufferSides {
    old: bool,
    new: bool,
}

/// How one patch line was appended to the result.
enum PatchLine {
    Appended,
    Truncated,
    NotText,
}

/// How the body of one `diff --git` section ended.
enum Section {
    Appended,
    Truncated,
    NotText,
}

/// One unmerged path, with the "ours" blob for unstaged comparisons.
struct ConflictEntry {
    path: String,
    submodule: bool,
    ours: Option<String>,
}

/// Per-file diff entry in path order, ready for the API result.
struct DiffEntry {
    path: String,
    old_path: Option<String>,
    status: &'static str,
    additions: usize,
    deletions: usize,
    binary: bool,
    too_large: bool,
    /// `Some` for synthesized entries (untracked files); `None` for entries
    /// whose patch text comes from the streamed `git diff` output.
    patch: Option<String>,
}

impl DiffEntry {
    fn file(&self) -> DiffFile {
        DiffFile {
            path: self.path.clone(),
            old_path: self.old_path.clone(),
            status: self.status,
            additions: self.additions,
            deletions: self.deletions,
            binary: self.binary,
            too_large: self.too_large,
        }
    }

    fn change(self) -> Change {
        let stats = self.file();
        Change {
            path: self.path,
            old_path: self.old_path,
            status: self.status,
            stats,
        }
    }
}

fn zero_oid(oid: &str) -> bool {
    !oid.is_empty() && oid.bytes().all(|byte| byte == b'0')
}

fn is_boundary(line: &[u8]) -> bool {
    line.starts_with(b"diff ")
}

fn base_diff_args() -> Vec<String> {
    [
        "diff",
        "--find-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--no-indent-heuristic",
        "--no-color",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}

/// Diff options and positional arguments for one worktree diff source.
fn worktree_diff_args(
    source: DiffSource,
    head: &str,
    path: Option<&str>,
) -> (Vec<String>, Vec<String>) {
    let mut opts = base_diff_args();
    let mut positional: Vec<String> = Vec::new();
    match source {
        DiffSource::Staged => {
            opts.push("--cached".into());
            positional.push(head.to_owned());
        }
        DiffSource::Worktree => positional.push(head.to_owned()),
        DiffSource::Unstaged | DiffSource::Untracked => {}
        DiffSource::Commit => unreachable!("commit diffs use commit_diff"),
    }
    if let Some(path) = path {
        positional.push("--".into());
        positional.push(path.to_owned());
    }
    (opts, positional)
}

/// Patch output guards the `a/`/`b/` prefixes against user configuration.
fn strs(args: &[String]) -> Vec<&str> {
    args.iter().map(String::as_str).collect()
}

/// Patch output guards the `a/`/`b/` prefixes against user configuration.
fn patch_args(opts: &[String], positional: &[String]) -> Vec<String> {
    opts.iter()
        .cloned()
        .chain([
            "--patch".to_owned(),
            "--src-prefix=a/".to_owned(),
            "--dst-prefix=b/".to_owned(),
        ])
        .chain(positional.iter().cloned())
        .collect()
}

/// Temporary file for one side of a buffer diff; removed when dropped.
struct TempFile(std::path::PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Write one temporary file for a buffer diff. The name is unpredictable and
/// the file is created exclusively (`O_EXCL`) with owner-only permissions, so a
/// symlink placed in the temporary directory beforehand cannot redirect it.
async fn write_temp_file(bytes: &[u8]) -> Result<TempFile, Error> {
    let (mut file, temp) = loop {
        let path = std::env::temp_dir().join(format!("gitto-diff-{}", temp_file_token()?));
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        match options.open(&path).await {
            Ok(file) => break (file, TempFile(path)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
    };
    // The temporary file is removed even when writing the content fails.
    file.write_all(bytes).await?;
    Ok(temp)
}

/// Random token for a temporary file name; an attacker cannot pre-create it.
fn temp_file_token() -> Result<String, Error> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|error| Error::Io(std::io::Error::other(error)))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

impl Git {
    pub async fn diff(&self, query: DiffQuery) -> Result<DiffResult, Error> {
        if let Some(path) = &query.path {
            super::validate_path(path, false)?;
        }
        if query.source == DiffSource::Commit {
            return self.commit_diff(&query).await;
        }
        if self.is_bare().await? {
            return Err(Error::NoWorktree);
        }
        self.worktree_diff(&query).await
    }

    /// Diff of one commit against its first parent (or the empty tree).
    async fn commit_diff(&self, query: &DiffQuery) -> Result<DiffResult, Error> {
        let Some(commit) = self.commit_at(&query.revision).await? else {
            return Err(Error::NotFound("Repository has no commits".into()));
        };
        let parents = self
            .capture(&["log", "-1", "--format=%P", "--end-of-options", &commit])
            .await?;
        let parents = std::str::from_utf8(parents.trim_ascii())
            .map_err(|_| Error::Unsupported("Git commit parents are not UTF-8".into()))?;
        let base = parents
            .split(' ')
            .find(|parent| !parent.is_empty())
            .unwrap_or(super::types::EMPTY_TREE);
        let opts = base_diff_args();
        let mut positional = vec!["--end-of-options".to_owned(), base.to_owned(), commit];
        if let Some(path) = &query.path {
            positional.push("--".into());
            positional.push(path.clone());
        }
        let tracked = self
            .tracked_entries(&opts, &positional, &HashSet::new())
            .await?;
        let patch_args = patch_args(&opts, &positional);
        self.build_result(
            patch_args,
            tracked,
            Vec::new(),
            query.stats_only,
            HashSet::new(),
        )
        .await
    }

    /// Staged, unstaged, untracked, and worktree diffs, with untracked files
    /// synthesized as added files.
    async fn worktree_diff(&self, query: &DiffQuery) -> Result<DiffResult, Error> {
        let source = query.source;
        let head = self.head_commit_id().await?;
        let conflicts = if source == DiffSource::Untracked {
            Vec::new()
        } else {
            self.conflict_entries().await?
        };
        let conflict_paths: HashSet<String> =
            conflicts.iter().map(|entry| entry.path.clone()).collect();

        let (opts, positional) = worktree_diff_args(source, &head, query.path.as_deref());

        let tracked = if source == DiffSource::Untracked {
            Vec::new()
        } else {
            self.tracked_entries(&opts, &positional, &conflict_paths)
                .await?
        };
        let synthesized = if matches!(source, DiffSource::Worktree | DiffSource::Untracked) {
            self.synthesized_untracked(query.path.as_deref(), !query.stats_only)
                .await?
        } else {
            Vec::new()
        };

        let skippable = conflict_paths.clone();
        let mut result = self
            .build_result(
                if tracked.is_empty() {
                    Vec::new()
                } else {
                    patch_args(&opts, &positional)
                },
                tracked,
                synthesized,
                query.stats_only,
                skippable,
            )
            .await?;
        if !result.truncated && matches!(source, DiffSource::Unstaged | DiffSource::Worktree) {
            self.append_conflicts(
                &conflicts,
                &head,
                query.path.as_deref(),
                source == DiffSource::Worktree,
                query.stats_only,
                &mut result,
            )
            .await?;
        }
        Ok(result)
    }

    /// Tracked changes with statistics for one worktree diff source.
    pub(crate) async fn tracked_changes(
        &self,
        source: DiffSource,
        head: &str,
        conflicts: &HashSet<String>,
    ) -> Result<Vec<Change>, Error> {
        let (opts, positional) = worktree_diff_args(source, head, None);
        let entries = self.tracked_entries(&opts, &positional, conflicts).await?;
        Ok(entries.into_iter().map(DiffEntry::change).collect())
    }

    /// Untracked changes with statistics, matching `diff --source=untracked`.
    pub(crate) async fn untracked_changes(&self) -> Result<Vec<Change>, Error> {
        let entries = self.synthesized_untracked(None, false).await?;
        Ok(entries.into_iter().map(DiffEntry::change).collect())
    }

    /// Conflicted changes with statistics against the index's "ours" side, the
    /// same comparison the unstaged diff of a conflict shows.
    pub(crate) async fn conflict_changes(&self, head: &str) -> Result<Vec<Change>, Error> {
        let conflicts = self.conflict_entries().await?;
        let mut result = DiffResult {
            patch: String::new(),
            files: Vec::new(),
            truncated: false,
        };
        self.append_conflicts(&conflicts, head, None, false, true, &mut result)
            .await?;
        Ok(result.files.into_iter().map(Change::new).collect())
    }

    /// `git diff --raw` and `--numstat` for one diff, zipped positionally, with
    /// sizes resolved from a single batch check and the worktree. `opts` are
    /// the diff options and `positional` the revisions and pathspec.
    async fn tracked_entries(
        &self,
        opts: &[String],
        positional: &[String],
        conflicts: &HashSet<String>,
    ) -> Result<Vec<DiffEntry>, Error> {
        let mut raw_args: Vec<&str> = opts.iter().map(String::as_str).collect();
        raw_args.extend(["--raw", "-z", "--abbrev=40"]);
        raw_args.extend(positional.iter().map(String::as_str));
        let raw = self.capture(&raw_args).await?;
        let mut numstat_args: Vec<&str> = opts.iter().map(String::as_str).collect();
        numstat_args.extend(["--numstat", "-z"]);
        numstat_args.extend(positional.iter().map(String::as_str));
        let numstat = self.capture(&numstat_args).await?;
        let records = parse_raw_records(&raw)?;
        let stats = parse_numstat(&numstat)?;
        // Unmerged paths can be reported by `--raw` as `U` records without a
        // matching `--numstat` record, so they are excluded before the counts
        // are compared; otherwise one conflict would fail the whole diff.
        let records: Vec<RawRecord> = records
            .into_iter()
            .filter(|record| {
                !conflicts.contains(&record.new_path) && !conflicts.contains(&record.old_path)
            })
            .collect();
        let stats: Vec<NumStat> = stats
            .into_iter()
            .filter(|stat| {
                !conflicts.contains(&stat.path)
                    && stat
                        .old_path
                        .as_ref()
                        .is_none_or(|old| !conflicts.contains(old))
            })
            .collect();
        if records.len() != stats.len() {
            return Err(Error::Unsupported("Git diff output is inconsistent".into()));
        }

        struct Pending {
            entry: DiffEntry,
            old_oid: String,
            new_oid: String,
        }
        let mut pending: Vec<Pending> = Vec::new();
        for (record, stat) in records.into_iter().zip(stats) {
            if record.new_path != stat.path {
                return Err(Error::Unsupported("Git diff output is inconsistent".into()));
            }
            if record.letter == b'U' {
                continue;
            }
            let (status, renamed) = match record.letter {
                b'A' => ("added", false),
                b'D' => ("deleted", false),
                b'M' => ("modified", false),
                b'T' => ("typechange", false),
                b'C' => ("copied", true),
                b'R' => ("renamed", true),
                _ => return Err(Error::Unsupported("Unsupported Git diff status".into())),
            };
            pending.push(Pending {
                entry: DiffEntry {
                    old_path: renamed.then_some(record.old_path),
                    path: record.new_path,
                    status,
                    additions: stat.added.unwrap_or(0),
                    deletions: stat.deleted.unwrap_or(0),
                    binary: stat.added.is_none(),
                    too_large: false,
                    patch: None,
                },
                old_oid: record.old_oid,
                new_oid: record.new_oid,
            });
        }

        let oids: HashSet<String> = pending
            .iter()
            .flat_map(|item| [&item.old_oid, &item.new_oid])
            .filter(|oid| !zero_oid(oid))
            .cloned()
            .collect();
        let sizes = self.object_sizes(oids).await?;
        let mut entries = Vec::with_capacity(pending.len());
        for Pending {
            mut entry,
            old_oid,
            new_oid,
        } in pending
        {
            // Objects the repository no longer has count as empty, so only the
            // side that does exist can push the entry over the size limit.
            let old_size = if zero_oid(&old_oid) {
                0
            } else {
                sizes.get(&old_oid).copied().unwrap_or(0)
            };
            let new_size = if zero_oid(&new_oid) {
                self.worktree_size(&entry.path).await?
            } else {
                sizes.get(&new_oid).copied().unwrap_or(0)
            };
            entry.too_large = !entry.binary
                && entry.additions + entry.deletions > 0
                && (old_size > MAX_CONTENT as u64 || new_size > MAX_CONTENT as u64);
            entries.push(entry);
        }
        Ok(entries)
    }

    /// Sizes for explicit object ids from one `cat-file --batch-check`.
    async fn object_sizes(&self, oids: HashSet<String>) -> Result<HashMap<String, u64>, Error> {
        if oids.is_empty() {
            return Ok(HashMap::new());
        }
        let mut stdin = Vec::new();
        for oid in &oids {
            stdin.extend_from_slice(oid.as_bytes());
            stdin.push(0);
        }
        let output = self
            .output_with_stdin(
                &["cat-file", "--batch-check", "-z", "--buffer"],
                stdin,
                &[0],
            )
            .await?;
        parse_batch_check(&output.stdout)
    }

    /// Worktree file size; missing files count as empty.
    async fn worktree_size(&self, path: &str) -> Result<u64, Error> {
        match tokio::fs::symlink_metadata(self.root().join(path)).await {
            Ok(metadata) => Ok(metadata.len()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(0),
            Err(error) => Err(error.into()),
        }
    }

    /// Untracked worktree files as synthesized additions, with new-file patches
    /// only when `build_patch` is set. Statistics are computed either way.
    async fn synthesized_untracked(
        &self,
        path_filter: Option<&str>,
        build_patch: bool,
    ) -> Result<Vec<DiffEntry>, Error> {
        let output = self
            .output(&["ls-files", "-z", "--others", "--exclude-standard"])
            .await?;
        if !output.ok() {
            return Err(command::failure(&output.stderr));
        }
        let mut paths: Vec<String> = output
            .stdout
            .split(|&byte| byte == 0)
            .filter(|record| !record.is_empty())
            .map(display_path)
            .collect();
        paths.sort();
        paths.dedup();

        let mut entries = Vec::new();
        for path in paths {
            if path_filter.is_some_and(|filter| filter != path) {
                continue;
            }
            // Discovered names are not request input: a backslash is a valid
            // file name on Linux, so only traversal and metadata are refused.
            super::validate_discovered_path(&path)?;
            let full = self.root().join(&path);
            // A listed path can be gone or unreadable, and directories can appear
            // between the listing and the stat; neither may fail the whole diff.
            let Ok(metadata) = tokio::fs::symlink_metadata(&full).await else {
                continue;
            };
            let (mode, target): (u32, Option<Vec<u8>>) = if metadata.file_type().is_symlink() {
                let target = tokio::fs::read_link(&full).await?;
                let target = super::path_text(&target)?.as_bytes().to_vec();
                (0o120000, Some(target))
            } else if !metadata.is_file() {
                continue;
            } else {
                #[cfg(unix)]
                let executable = metadata.permissions().mode() & 0o111 != 0;
                #[cfg(not(unix))]
                let executable = false;
                (if executable { 0o100755 } else { 0o100644 }, None)
            };
            let size = target
                .as_ref()
                .map_or(metadata.len(), |bytes| bytes.len() as u64);
            let mut bytes = Vec::new();
            match &target {
                Some(target) => bytes = target.clone(),
                None => {
                    tokio::fs::File::open(&full)
                        .await?
                        .take(MAX_CONTENT as u64 + 1)
                        .read_to_end(&mut bytes)
                        .await?;
                }
            }
            entries.push(untracked_entry(path, mode, &bytes, size, build_patch));
        }
        Ok(entries)
    }

    /// Unmerged index paths, keeping the "ours" blob for unstaged comparisons.
    async fn conflict_entries(&self) -> Result<Vec<ConflictEntry>, Error> {
        let output = self.output(&["ls-files", "-z", "-u"]).await?;
        if !output.ok() {
            return Err(command::failure(&output.stderr));
        }
        let entries = file::parse_index_entries(&output.stdout)?;
        Ok(file::group_conflicts(entries)
            .into_iter()
            .map(|group| ConflictEntry {
                ours: group
                    .stages
                    .iter()
                    .find(|entry| entry.stage == 2)
                    .map(|entry| entry.oid.clone()),
                path: group.path,
                submodule: group.submodule,
            })
            .collect())
    }

    /// Stream `git diff -p` and assemble files and patch text in path order,
    /// enforcing the global patch size limit before buffering content.
    async fn build_result(
        &self,
        patch_args: Vec<String>,
        tracked: Vec<DiffEntry>,
        synthesized: Vec<DiffEntry>,
        stats_only: bool,
        skippable: HashSet<String>,
    ) -> Result<DiffResult, Error> {
        let merged = merge_entries(tracked, synthesized);
        let mut result = DiffResult {
            patch: String::new(),
            files: Vec::new(),
            truncated: false,
        };
        if stats_only {
            result.files = merged.iter().map(DiffEntry::file).collect();
            return Ok(result);
        }
        let mut stream = if patch_args.is_empty() {
            None
        } else {
            Some(self.stream(&strs(&patch_args)).await?)
        };
        let mut truncated = false;
        for entry in &merged {
            if truncated {
                break;
            }
            result.files.push(entry.file());
            match &entry.patch {
                Some(text) => {
                    for line in text.split_inclusive('\n') {
                        if !append_patch_text(&mut result, line) {
                            truncated = true;
                            break;
                        }
                    }
                }
                None => {
                    // stats_only never reads patch sections.
                    let Some(stream) = stream.as_mut() else {
                        continue;
                    };
                    let Some((header, old_path, new_path)) =
                        next_git_section(stream, &skippable).await?
                    else {
                        return Err(Error::Unsupported("Git diff output is inconsistent".into()));
                    };
                    let expected_old = entry.old_path.as_deref().unwrap_or(&entry.path);
                    if new_path != entry.path || old_path != expected_old {
                        return Err(Error::Unsupported("Git diff output is inconsistent".into()));
                    }
                    if entry.too_large {
                        discard_section(stream).await?;
                        continue;
                    }
                    let start = result.patch.len();
                    let header = std::str::from_utf8(&header)
                        .map_err(|_| Error::Unsupported("Git diff output is malformed".into()))?;
                    if !append_patch_text(&mut result, header) {
                        truncated = true;
                        break;
                    }
                    match append_section(stream, &mut result, start).await? {
                        Section::Appended => {}
                        Section::Truncated => {
                            truncated = true;
                            break;
                        }
                        Section::NotText => {
                            // Non-UTF-8 text is a file Git calls text but the
                            // JSON API cannot carry; show it as binary instead
                            // of failing the whole diff.
                            discard_section(stream).await?;
                            if let Some(file) = result.files.last_mut() {
                                file.binary = true;
                            }
                        }
                    }
                }
            }
            if result.truncated {
                truncated = true;
            }
        }
        if let Some(stream) = stream.filter(|_| !truncated) {
            stream.wait_ok(&[0]).await?;
        }
        // A dropped stream cancels the running git process.
        Ok(result)
    }

    /// Conflict files compared through `git diff --no-index` on temporary
    /// copies, capped by `MAX_CONTENT` before any full load.
    async fn append_conflicts(
        &self,
        conflicts: &[ConflictEntry],
        head: &str,
        path_filter: Option<&str>,
        compare_head: bool,
        stats_only: bool,
        result: &mut DiffResult,
    ) -> Result<(), Error> {
        for conflict in conflicts {
            if path_filter.is_some_and(|filter| filter != conflict.path) {
                continue;
            }
            let path = conflict.path.clone();
            if conflict.submodule {
                result.files.push(DiffFile {
                    path,
                    old_path: None,
                    status: "submodule-conflicted",
                    additions: 0,
                    deletions: 0,
                    binary: true,
                    too_large: false,
                });
                continue;
            }
            let mut entry = DiffFile {
                path: path.clone(),
                old_path: None,
                status: "conflicted",
                additions: 0,
                deletions: 0,
                binary: false,
                too_large: false,
            };
            // `cat-file --batch` reads one request per line, so a newline in the
            // path would desync it; the conflict is listed without a patch.
            if path.contains('\n') {
                result.files.push(entry);
                continue;
            }
            let old = if compare_head {
                self.cat_blob(&format!("{head}:{path}"), MAX_CONTENT)
                    .await?
            } else {
                match &conflict.ours {
                    Some(oid) => self.cat_blob(oid, MAX_CONTENT).await?,
                    None => None,
                }
            };
            let old_exists = old.is_some();
            let new = match self.worktree_file(&path).await {
                Ok(new) => Some(new),
                Err(Error::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => return Err(error),
            };
            if old
                .as_ref()
                .is_some_and(|(size, _)| *size > MAX_CONTENT as u64)
                || new.as_ref().is_some_and(|new| new.kind == "tooLarge")
            {
                entry.too_large = true;
                result.files.push(entry);
                continue;
            }
            let old_binary = old
                .as_ref()
                .and_then(|(_, content)| content.as_deref())
                .is_some_and(file::binary_content);
            entry.binary = new.as_ref().is_some_and(|new| new.kind != "text") || old_binary;
            if entry.binary {
                result.files.push(entry);
                continue;
            }
            let old_bytes = old.and_then(|(_, content)| content).unwrap_or_default();
            let new_bytes: Vec<u8> = new
                .as_ref()
                .and_then(|new| new.content.as_deref())
                .unwrap_or_default()
                .as_bytes()
                .to_vec();
            let diff = self
                .buffer_diff(
                    &path,
                    &old_bytes,
                    &new_bytes,
                    BufferSides {
                        old: old_exists,
                        new: new.is_some(),
                    },
                    !stats_only,
                    result,
                )
                .await?;
            entry.additions = diff.additions;
            entry.deletions = diff.deletions;
            entry.binary = !diff.text;
            result.files.push(entry);
            if result.truncated {
                break;
            }
        }
        Ok(())
    }

    /// Unified diff of two in-memory sides through temporary files; returns the
    /// line statistics and appends the patch when `append` is set.
    async fn buffer_diff(
        &self,
        path: &str,
        old_bytes: &[u8],
        new_bytes: &[u8],
        sides: BufferSides,
        append: bool,
        result: &mut DiffResult,
    ) -> Result<BufferDiff, Error> {
        let old = write_temp_file(old_bytes).await?;
        let old_path = old.0.to_string_lossy().into_owned();
        // Use the real worktree file when possible so the patch shows the
        // actual path; otherwise diff a temporary copy.
        let real_new = sides.new
            && tokio::fs::symlink_metadata(self.root().join(path))
                .await
                .map(|metadata| metadata.is_file())
                .unwrap_or(false);
        let (new_path, _new_temp) = if real_new {
            (path.to_owned(), None)
        } else {
            let temp = write_temp_file(new_bytes).await?;
            (temp.0.to_string_lossy().into_owned(), Some(temp))
        };
        let args = [
            "diff",
            "--no-index",
            "--no-ext-diff",
            "--no-textconv",
            "--no-indent-heuristic",
            "--no-color",
            // `diff.mnemonicPrefix` must not change the header sides.
            "--src-prefix=a/",
            "--dst-prefix=b/",
            // Both sides are paths, so a leading `-` must not read as an option.
            "--",
            old_path.as_str(),
            new_path.as_str(),
        ];
        // The patch compares copies, so its headers name the real paths; the
        // temporary directory and its random names must not reach the API.
        let headers = BufferHeaders::new(path, sides.old, sides.new);
        let mut stream = self.stream(&args).await?;
        let start = result.patch.len();
        let mut text = true;
        let mut in_hunk = false;
        let mut additions = 0;
        let mut deletions = 0;
        while let Some(line) = stream.next_line(MAX_CONTENT).await? {
            let command::Line::Content(line) = line else {
                result.truncated = true;
                break;
            };
            if line.starts_with(b"@@") {
                in_hunk = true;
            }
            if let Some((added, deleted)) = parse_hunk_header(&line) {
                additions += added;
                deletions += deleted;
            }
            if !text {
                continue;
            }
            if !append {
                // Statistics only need the encoding, the same check the
                // appended patch applies line by line.
                if std::str::from_utf8(&line).is_err() {
                    text = false;
                }
                continue;
            }
            let line = if in_hunk {
                line
            } else {
                match headers.replacement(&line) {
                    Some(header) => header.as_bytes().to_vec(),
                    None => line,
                }
            };
            match append_patch_line(result, &line) {
                PatchLine::Appended => {}
                PatchLine::Truncated => {
                    result.truncated = true;
                    break;
                }
                PatchLine::NotText => {
                    result.patch.truncate(start);
                    text = false;
                }
            }
        }
        if !result.truncated {
            // `diff --no-index` reports differences with exit status 1.
            stream.wait_ok(&[0, 1]).await?;
        }
        Ok(BufferDiff {
            additions,
            deletions,
            text,
        })
    }
}

/// Interleave two path-sorted entry lists.
fn merge_entries(tracked: Vec<DiffEntry>, synthesized: Vec<DiffEntry>) -> Vec<DiffEntry> {
    let mut tracked = tracked.into_iter().peekable();
    let mut synthesized = synthesized.into_iter().peekable();
    let mut merged = Vec::with_capacity(tracked.size_hint().0 + synthesized.size_hint().0);
    loop {
        match (tracked.peek(), synthesized.peek()) {
            (Some(tracked), Some(synthetic)) if tracked.path > synthetic.path => {
                merged.push(synthesized.next().expect("peeked"));
            }
            (Some(_), _) => merged.push(tracked.next().expect("peeked")),
            (None, Some(_)) => merged.push(synthesized.next().expect("peeked")),
            (None, None) => break,
        }
    }
    merged
}

/// Parse `--raw -z` records: `:<mode> <mode> <oid> <oid> <letter><score>` plus
/// the old path and, for renames and copies, the new path.
fn parse_raw_records(output: &[u8]) -> Result<Vec<RawRecord>, Error> {
    let mut tokens = output
        .split(|&byte| byte == 0)
        .filter(|token| !token.is_empty());
    let mut records = Vec::new();
    while let Some(meta) = tokens.next() {
        let meta = meta.strip_prefix(b":").unwrap_or(meta);
        let mut fields = meta.rsplitn(2, |&byte| byte == b' ');
        let letter = fields
            .next()
            .and_then(|letter| letter.first().copied())
            .ok_or_else(|| Error::Unsupported("Git diff raw output is malformed".into()))?;
        // `:<old mode> <new mode> <old oid> <new oid> <letter><score>`
        let parts: Vec<&[u8]> = fields
            .next()
            .unwrap_or_default()
            .split(|&byte| byte == b' ')
            .collect();
        if parts.len() != 4 {
            return Err(Error::Unsupported(
                "Git diff raw output is malformed".into(),
            ));
        }
        let (old_oid, new_oid) = (parts[2], parts[3]);
        let old_path = tokens
            .next()
            .ok_or_else(|| Error::Unsupported("Git diff raw output is malformed".into()))?;
        let renamed = matches!(letter, b'R' | b'C');
        let new_path = if renamed {
            tokens
                .next()
                .ok_or_else(|| Error::Unsupported("Git diff raw output is malformed".into()))?
        } else {
            old_path
        };
        records.push(RawRecord {
            old_oid: super::utf8(old_oid)?.to_owned(),
            new_oid: super::utf8(new_oid)?.to_owned(),
            letter,
            old_path: display_path(old_path),
            new_path: display_path(new_path),
        });
    }
    Ok(records)
}

/// Parse `cat-file --batch-check` records: `<oid> <type> <size>`, and
/// `<spec> missing` for absent objects.
fn parse_batch_check(output: &[u8]) -> Result<HashMap<String, u64>, Error> {
    let mut sizes = HashMap::new();
    for line in output.split(|&byte| byte == b'\n') {
        if line.is_empty() {
            continue;
        }
        let mut fields = line.rsplitn(3, |&byte| byte == b' ');
        let size = fields.next().unwrap_or_default();
        let object_type = fields.next().unwrap_or_default();
        let oid = fields.next().unwrap_or_default();
        // An absent object has no type or size, only `<spec> missing`; a record
        // without all three fields cannot be attributed. Both are skipped so the
        // diff still shows the path with an empty side.
        if size == b"missing" || object_type.is_empty() || oid.is_empty() {
            continue;
        }
        sizes.insert(
            super::utf8(oid)?.to_owned(),
            std::str::from_utf8(size)
                .map_err(|_| Error::Unsupported("Git object size is not UTF-8".into()))?
                .parse()
                .map_err(|_| Error::Unsupported("Git object size is malformed".into()))?,
        );
    }
    Ok(sizes)
}

/// Parse `--numstat -z` records; renames carry an empty display field between
/// the counts and the original path.
fn parse_numstat(output: &[u8]) -> Result<Vec<NumStat>, Error> {
    let mut tokens = output.split(|&byte| byte == 0);
    let mut stats = Vec::new();
    while let Some(record) = tokens.next() {
        if record.is_empty() {
            break;
        }
        let mut fields = record.splitn(3, |&byte| byte == b'\t');
        let added = count(fields.next().unwrap_or_default())?;
        let deleted = count(fields.next().unwrap_or_default())?;
        let path = fields.next().unwrap_or_default();
        let (old_path, path) = if path.is_empty() {
            let old_path = tokens
                .next()
                .ok_or_else(|| Error::Unsupported("Git diff numstat output is malformed".into()))?;
            let path = tokens
                .next()
                .ok_or_else(|| Error::Unsupported("Git diff numstat output is malformed".into()))?;
            (Some(display_path(old_path)), display_path(path))
        } else {
            (None, display_path(path))
        };
        stats.push(NumStat {
            added,
            deleted,
            old_path,
            path,
        });
    }
    Ok(stats)
}

fn count(field: &[u8]) -> Result<Option<usize>, Error> {
    if field == b"-" {
        return Ok(None);
    }
    Ok(Some(
        std::str::from_utf8(field)
            .map_err(|_| Error::Unsupported("Git diff numstat output is not UTF-8".into()))?
            .parse()
            .map_err(|_| Error::Unsupported("Git diff numstat output is malformed".into()))?,
    ))
}

/// Advance to the next regular `diff --git` section, skipping combined
/// sections of unmerged paths and sections of filtered entries.
async fn next_git_section(
    stream: &mut command::LineStream,
    skippable: &HashSet<String>,
) -> Result<Option<(Vec<u8>, String, String)>, Error> {
    loop {
        let Some(line) = stream.next_line(MAX_CONTENT).await? else {
            return Ok(None);
        };
        let command::Line::Content(line) = line else {
            // No header line can exceed the cap, so a drained line is skipped.
            continue;
        };
        if !is_boundary(&line) {
            continue;
        }
        if !line.starts_with(b"diff --git ") {
            // Combined `diff --cc` sections of unmerged paths.
            discard_section(stream).await?;
            continue;
        }
        let Some((old_path, new_path)) = parse_diff_git_header(&line) else {
            return Err(Error::Unsupported("Git diff output is malformed".into()));
        };
        if skippable.contains(&new_path) || skippable.contains(&old_path) {
            discard_section(stream).await?;
            continue;
        }
        return Ok(Some((line, old_path, new_path)));
    }
}

/// Discard the body of the current section, stopping before the next header.
async fn discard_section(stream: &mut command::LineStream) -> Result<(), Error> {
    while let Some(line) = stream.next_line(MAX_CONTENT).await? {
        let command::Line::Content(line) = line else {
            continue;
        };
        if is_boundary(&line) {
            stream.push_back(line);
            return Ok(());
        }
    }
    Ok(())
}

/// Extract the old and new paths from a `diff --git` header; Git quotes only
/// the sides that need escaping, so raw sides may contain spaces.
fn parse_diff_git_header(line: &[u8]) -> Option<(String, String)> {
    let rest = line
        .strip_prefix(b"diff --git ")?
        .strip_suffix(b"\n")
        .unwrap_or(line.strip_prefix(b"diff --git ")?);
    let (first, second) = split_header_sides(rest)?;
    let old_path = strip_prefix_path(&first, b"a/")?;
    let new_path = strip_prefix_path(&second, b"b/")?;
    Some((old_path, new_path))
}

fn split_header_sides(rest: &[u8]) -> Option<(Vec<u8>, Vec<u8>)> {
    if rest.starts_with(b"\"") {
        let (first, consumed) = unquote(rest)?;
        let second = unquote(rest[consumed..].trim_ascii_start()).map(|(second, _)| second)?;
        return Some((first, second));
    }
    if let Some(quote) = rest.iter().position(|&byte| byte == b'"') {
        // A raw side (which cannot contain quotes) followed by a quoted side.
        let first = rest[..quote].trim_ascii_end();
        let second = unquote(&rest[quote..]).map(|(second, _)| second)?;
        return Some((first.to_vec(), second));
    }
    // Both sides raw; the split point is the last space before a `b/` side.
    for index in (0..rest.len()).rev() {
        if rest[index] != b' ' {
            continue;
        }
        let (first, second) = (&rest[..index], &rest[index + 1..]);
        if first.starts_with(b"a/") && second.starts_with(b"b/") {
            return Some((first.to_vec(), second.to_vec()));
        }
    }
    None
}

/// Parse a C-quoted string, returning the unescaped bytes and consumed length.
fn unquote(input: &[u8]) -> Option<(Vec<u8>, usize)> {
    if input.first() != Some(&b'"') {
        return None;
    }
    let mut out = Vec::new();
    let mut index = 1;
    while index < input.len() {
        let byte = input[index];
        index += 1;
        match byte {
            b'"' => return Some((out, index)),
            b'\\' => {
                let escape = *input.get(index)?;
                index += 1;
                let unescaped = match escape {
                    b'a' => 0x07,
                    b'b' => 0x08,
                    b'f' => 0x0c,
                    b'n' => b'\n',
                    b'r' => b'\r',
                    b't' => b'\t',
                    b'v' => 0x0b,
                    b'0'..=b'7' => {
                        let mut value = escape - b'0';
                        for _ in 0..2 {
                            let digit = *input.get(index)?;
                            if !digit.is_ascii_digit() || digit > b'7' {
                                break;
                            }
                            value = value * 8 + (digit - b'0');
                            index += 1;
                        }
                        value
                    }
                    other => other,
                };
                out.push(unescaped);
            }
            other => out.push(other),
        }
    }
    None
}

fn strip_prefix_path(path: &[u8], prefix: &[u8]) -> Option<String> {
    let path = path.strip_prefix(prefix)?;
    Some(display_path(path))
}

/// Paths from Git output are display names: a non-UTF-8 name becomes
/// replacement characters instead of failing the whole diff. Such a path no
/// longer opens, so file reads for it take the ordinary `NotFound` route.
fn display_path(path: &[u8]) -> String {
    String::from_utf8_lossy(path).into_owned()
}

/// Classify one untracked file as a synthesized addition. Statistics always
/// come from the same reading of `bytes`; the patch text (and its blob hash)
/// is only built when `build_patch` is set.
fn untracked_entry(
    path: String,
    mode: u32,
    bytes: &[u8],
    size: u64,
    build_patch: bool,
) -> DiffEntry {
    let binary = file::binary_content(bytes);
    let too_large = !binary && size > MAX_CONTENT as u64;
    let text = if !binary && size <= MAX_CONTENT as u64 {
        std::str::from_utf8(bytes).ok()
    } else {
        None
    };
    // Git calls a NUL-free file text whatever its encoding, but non-UTF-8 bytes
    // cannot travel through the JSON API; show such a file as binary instead of
    // failing the whole diff.
    let binary = binary || (text.is_none() && size <= MAX_CONTENT as u64);
    let additions = text
        .as_ref()
        .map_or(0, |text| text.split_inclusive('\n').count());
    let patch = build_patch.then(|| {
        if too_large {
            String::new()
        } else if binary {
            binary_untracked_patch(&path, mode, bytes, size)
        } else {
            text_untracked_patch(&path, mode, bytes, text.unwrap_or_default())
        }
    });
    DiffEntry {
        path,
        old_path: None,
        status: "untracked",
        additions,
        deletions: 0,
        binary,
        too_large,
        patch,
    }
}

/// Unified diff body of a new file, in the form `git diff` prints for an
/// addition. An empty file has no hunks, so it carries no `---`/`+++` lines.
fn text_untracked_patch(path: &str, mode: u32, bytes: &[u8], text: &str) -> String {
    let mut patch = format!(
        "diff --git {} {}\nnew file mode {mode:06o}\nindex 0000000..{}\n",
        prefixed_path("a/", path),
        prefixed_path("b/", path),
        blob_hash(bytes)
    );
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    if lines.is_empty() {
        return patch;
    }
    patch.push_str("--- /dev/null\n");
    patch.push_str(&format!("+++ {}\n", prefixed_path("b/", path)));
    let count = lines.len();
    patch.push_str(&format!(
        "@@ -0,0 +1{} @@\n",
        if count == 1 {
            String::new()
        } else {
            format!(",{count}")
        }
    ));
    for line in &lines {
        patch.push('+');
        patch.push_str(line);
    }
    if !lines[count - 1].ends_with('\n') {
        patch.push_str("\n\\ No newline at end of file\n");
    }
    patch
}

fn binary_untracked_patch(path: &str, mode: u32, bytes: &[u8], size: u64) -> String {
    // Content beyond `MAX_CONTENT` was never read, so its blob hash would be
    // wrong; Git's own patch leaves the index line out in that case.
    let index = if size > MAX_CONTENT as u64 {
        String::new()
    } else {
        format!("index 0000000..{}\n", blob_hash(bytes))
    };
    format!(
        "diff --git {} {}\nnew file mode {mode:06o}\n{index}Binary files /dev/null and {} differ\n",
        prefixed_path("a/", path),
        prefixed_path("b/", path),
        prefixed_path("b/", path)
    )
}

/// One side of a patch header: the prefix and path are C-quoted together, the
/// way `git diff` prints them with `core.quotePath=false`.
fn prefixed_path(prefix: &str, path: &str) -> String {
    quote_patch_path(&format!("{prefix}{path}"))
}

/// `--no-index` header lines rewritten to the real repository path.
struct BufferHeaders {
    git: String,
    old: String,
    new: String,
    binary: String,
}

impl BufferHeaders {
    fn new(path: &str, old_exists: bool, new_exists: bool) -> Self {
        let old = prefixed_path("a/", path);
        let new = prefixed_path("b/", path);
        Self {
            git: format!("diff --git {old} {new}\n"),
            old: if old_exists {
                format!("--- {old}\n")
            } else {
                "--- /dev/null\n".to_owned()
            },
            new: if new_exists {
                format!("+++ {new}\n")
            } else {
                "+++ /dev/null\n".to_owned()
            },
            binary: format!(
                "Binary files {} and {} differ\n",
                if old_exists {
                    old
                } else {
                    "/dev/null".to_owned()
                },
                if new_exists {
                    new
                } else {
                    "/dev/null".to_owned()
                }
            ),
        }
    }

    /// Replacement for one of the header lines, if this is one.
    fn replacement(&self, line: &[u8]) -> Option<&str> {
        if line.starts_with(b"diff --git ") {
            Some(&self.git)
        } else if line.starts_with(b"--- ") {
            Some(&self.old)
        } else if line.starts_with(b"+++ ") {
            Some(&self.new)
        } else if line.starts_with(b"Binary files ") {
            Some(&self.binary)
        } else {
            None
        }
    }
}

/// C-quote a path for patch text when it contains bytes Git would escape;
/// ordinary UTF-8 names stay as written.
fn quote_patch_path(path: &str) -> String {
    let needs_quotes = path.chars().any(|character| {
        matches!(character, '"' | '\\') || (character as u32) < 0x20 || character == '\u{7f}'
    });
    if !needs_quotes {
        return path.to_owned();
    }
    let mut quoted = String::with_capacity(path.len() + 2);
    quoted.push('"');
    for character in path.chars() {
        match character {
            '"' => quoted.push_str("\\\""),
            '\\' => quoted.push_str("\\\\"),
            '\u{7}' => quoted.push_str("\\a"),
            '\u{8}' => quoted.push_str("\\b"),
            '\u{c}' => quoted.push_str("\\f"),
            '\n' => quoted.push_str("\\n"),
            '\r' => quoted.push_str("\\r"),
            '\t' => quoted.push_str("\\t"),
            '\u{b}' => quoted.push_str("\\v"),
            control if (control as u32) < 0x20 || control == '\u{7f}' => {
                quoted.push_str(&format!("\\{:03o}", control as u32));
            }
            other => quoted.push(other),
        }
    }
    quoted.push('"');
    quoted
}

/// Abbreviated Git blob hash of the file content.
fn blob_hash(bytes: &[u8]) -> String {
    let mut blob = format!("blob {}\0", bytes.len()).into_bytes();
    blob.extend_from_slice(bytes);
    let digest = sha1(&blob);
    digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>()[..7]
        .to_owned()
}

/// SHA-1 for blob hashes (no external dependency needed for this one use).
fn sha1(data: &[u8]) -> [u8; 20] {
    let mut state = [
        0x67452301u32,
        0xefcdab89,
        0x98badcfe,
        0x10325476,
        0xc3d2e1f0,
    ];
    let mut message = data.to_vec();
    let bit_length = (data.len() as u64) * 8;
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_length.to_be_bytes());
    for chunk in message.chunks(64) {
        let mut words = [0u32; 80];
        for (index, word) in chunk.chunks(4).enumerate() {
            words[index] = u32::from_be_bytes(word.try_into().expect("4 bytes"));
        }
        for index in 16..80 {
            words[index] =
                (words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16])
                    .rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = state;
        for (index, word) in words.iter().enumerate() {
            let (f, k) = match index {
                0..=19 => ((b & c) | (!b & d), 0x5a827999u32),
                20..=39 => (b ^ c ^ d, 0x6ed9eba1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1bbcdc),
                _ => (b ^ c ^ d, 0xca62c1d6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
    }
    let mut digest = [0u8; 20];
    for (index, word) in state.iter().enumerate() {
        digest[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    digest
}

/// Append one patch line, stopping at the global size limit.
fn append_patch_line(result: &mut DiffResult, line: &[u8]) -> PatchLine {
    let Ok(text) = std::str::from_utf8(line) else {
        return PatchLine::NotText;
    };
    if append_patch_text(result, text) {
        PatchLine::Appended
    } else {
        PatchLine::Truncated
    }
}

/// Append already valid UTF-8 patch text; `false` at the global size limit.
fn append_patch_text(result: &mut DiffResult, text: &str) -> bool {
    if result.patch.len() + text.len() > MAX_CONTENT {
        result.truncated = true;
        return false;
    }
    result.patch.push_str(text);
    true
}

/// Append the body of the current section; `NotText` rolls back what was added
/// and leaves the stream inside the section for `discard_section`.
async fn append_section(
    stream: &mut command::LineStream,
    result: &mut DiffResult,
    start: usize,
) -> Result<Section, Error> {
    loop {
        let Some(line) = stream.next_line(MAX_CONTENT).await? else {
            return Ok(Section::Appended);
        };
        let command::Line::Content(line) = line else {
            // One line beyond the patch budget: the rest stays unread.
            result.truncated = true;
            return Ok(Section::Truncated);
        };
        if is_boundary(&line) {
            stream.push_back(line);
            return Ok(Section::Appended);
        }
        match append_patch_line(result, &line) {
            PatchLine::Appended => {}
            PatchLine::Truncated => return Ok(Section::Truncated),
            PatchLine::NotText => {
                result.patch.truncate(start);
                return Ok(Section::NotText);
            }
        }
    }
}

/// Line counts from a hunk header (`@@ -a[,b] +c[,d] @@`).
fn parse_hunk_header(line: &[u8]) -> Option<(usize, usize)> {
    let line = std::str::from_utf8(line).ok()?;
    let rest = line.strip_prefix("@@ -")?;
    let (old_part, rest) = rest.split_once(' ')?;
    let (new_part, _) = rest.split_once(" @")?;
    // The old range's dash was consumed with the `@@ -` prefix.
    let (additions, deletions) = (
        range_count(new_part.strip_prefix('+')?),
        range_count(old_part),
    );
    Some((additions, deletions))
}

fn range_count(range: &str) -> usize {
    match range.split_once(',') {
        Some((_, count)) => count.parse().unwrap_or(0),
        None => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry_stats(
        entry: &DiffEntry,
    ) -> (
        String,
        Option<String>,
        &'static str,
        usize,
        usize,
        bool,
        bool,
    ) {
        (
            entry.path.clone(),
            entry.old_path.clone(),
            entry.status,
            entry.additions,
            entry.deletions,
            entry.binary,
            entry.too_large,
        )
    }

    fn assert_stats_only_matches(
        path: &str,
        bytes: &[u8],
        size: u64,
        additions: usize,
        binary: bool,
        too_large: bool,
    ) {
        let full = untracked_entry(path.to_owned(), 0o100644, bytes, size, true);
        let stats = untracked_entry(path.to_owned(), 0o100644, bytes, size, false);
        assert!(full.patch.is_some(), "{path}");
        assert!(stats.patch.is_none(), "{path}");
        assert_eq!(entry_stats(&stats), entry_stats(&full), "{path}");
        assert_eq!(stats.status, "untracked", "{path}");
        assert_eq!(stats.additions, additions, "{path}");
        assert_eq!(stats.deletions, 0, "{path}");
        assert_eq!(stats.binary, binary, "{path}");
        assert_eq!(stats.too_large, too_large, "{path}");
    }

    #[test]
    fn stats_only_untracked_entries_keep_the_stats_without_a_patch() {
        assert_stats_only_matches("new.txt", b"one\ntwo\n", 8, 2, false, false);
        assert_stats_only_matches("last.txt", b"one", 3, 1, false, false);
        assert_stats_only_matches("image.bin", b"\0\x01\x02", 3, 0, true, false);
        assert_stats_only_matches("large.txt", b"x\n", MAX_CONTENT as u64 + 1, 0, false, true);
        // Shift_JIS "テスト" is text without a NUL byte, but not UTF-8.
        assert_stats_only_matches("legacy.txt", b"\x83e\x83X\x83g\n", 7, 0, true, false);
    }

    #[test]
    fn non_utf8_untracked_files_become_binary_entries() {
        let bytes = b"\x83e\x83X\x83g\n";
        let entry = untracked_entry(
            "legacy.txt".into(),
            0o100644,
            bytes,
            bytes.len() as u64,
            true,
        );
        assert!(entry.binary);
        assert!(!entry.too_large);
        let patch = entry.patch.expect("patch");
        assert!(patch.contains("Binary files /dev/null and b/legacy.txt differ"));
    }

    #[test]
    fn batch_check_records_keep_sizes_and_skip_missing_objects() {
        let sizes = parse_batch_check(
            b"1111111111111111111111111111111111111111 blob 12\n\
              2222222222222222222222222222222222222222 missing\n\
               blob 3\n",
        )
        .expect("sizes");
        assert_eq!(
            sizes.get("1111111111111111111111111111111111111111"),
            Some(&12)
        );
        assert!(!sizes.contains_key("2222222222222222222222222222222222222222"));
        // Records without an object id cannot be attributed and are dropped.
        assert!(!sizes.contains_key(""));
        assert_eq!(sizes.len(), 1);
        assert!(parse_batch_check(b"1111 blob x\n").is_err());
    }

    #[test]
    fn patch_lines_report_non_utf8_text_instead_of_failing() {
        let mut result = DiffResult {
            patch: "kept\n".into(),
            files: Vec::new(),
            truncated: false,
        };
        assert!(matches!(
            append_patch_line(&mut result, b"+ascii\n"),
            PatchLine::Appended
        ));
        assert!(matches!(
            append_patch_line(&mut result, b"-\x83e\n"),
            PatchLine::NotText
        ));
        assert!(matches!(
            append_patch_line(&mut result, b"+ascii\n"),
            PatchLine::Appended
        ));
        assert_eq!(result.patch, "kept\n+ascii\n+ascii\n");
        assert!(!result.truncated);
    }

    #[tokio::test]
    async fn temporary_files_are_private_and_unique() {
        let first = write_temp_file(b"one").await.expect("first");
        let second = write_temp_file(b"two").await.expect("second");
        assert_ne!(first.0, second.0);
        assert_eq!(tokio::fs::read(&first.0).await.expect("read"), b"one");
        assert_eq!(tokio::fs::read(&second.0).await.expect("read"), b"two");
        #[cfg(unix)]
        assert_eq!(
            std::fs::metadata(&first.0)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    #[test]
    fn full_untracked_entries_keep_the_unified_diff_patch() {
        let bytes = b"one\ntwo\n";
        let entry = untracked_entry("new.txt".into(), 0o100755, bytes, bytes.len() as u64, true);
        let patch = entry.patch.expect("patch");
        assert!(
            patch.starts_with(
                "diff --git a/new.txt b/new.txt\nnew file mode 100755\nindex 0000000.."
            )
        );
        assert!(patch.contains("\n--- /dev/null\n+++ b/new.txt\n"));
        assert!(patch.ends_with("\n@@ -0,0 +1,2 @@\n+one\n+two\n"));
    }

    #[test]
    fn untracked_patch_hunk_headers_match_git_format() {
        let single = text_untracked_patch("new.txt", 0o100644, b"one\n", "one\n");
        assert!(single.contains("\n@@ -0,0 +1 @@\n+one\n"));

        let multiple = text_untracked_patch("new.txt", 0o100644, b"one\ntwo\n", "one\ntwo\n");
        assert!(multiple.contains("\n@@ -0,0 +1,2 @@\n+one\n+two\n"));

        let unterminated = text_untracked_patch("new.txt", 0o100644, b"one", "one");
        assert!(unterminated.contains("\n@@ -0,0 +1 @@\n+one\n\\ No newline at end of file\n"));
    }

    #[test]
    fn empty_untracked_patches_have_no_file_body_headers() {
        let patch = text_untracked_patch("empty.txt", 0o100644, b"", "");
        assert_eq!(
            patch,
            "diff --git a/empty.txt b/empty.txt\nnew file mode 100644\nindex 0000000..e69de29\n"
        );
        assert!(!patch.contains("--- "));
        assert!(!patch.contains("+++ "));
        assert!(!patch.contains("@@ "));
    }

    #[test]
    fn oversized_binary_untracked_patches_omit_the_truncated_blob_hash() {
        let bytes = b"\0x";
        let small = binary_untracked_patch("image.png", 0o100644, bytes, bytes.len() as u64);
        assert!(small.contains("\nindex 0000000.."));
        assert!(small.contains("Binary files /dev/null and b/image.png differ"));
        let large = binary_untracked_patch("image.png", 0o100644, bytes, MAX_CONTENT as u64 + 1);
        assert!(!large.contains("\nindex "));
        assert!(large.contains("Binary files /dev/null and b/image.png differ"));
    }

    #[test]
    fn patch_paths_are_quoted_only_when_git_would_quote_them() {
        assert_eq!(quote_patch_path("a/plain.txt"), "a/plain.txt");
        assert_eq!(quote_patch_path("a/we ird.txt"), "a/we ird.txt");
        assert_eq!(quote_patch_path("a/日本語.txt"), "a/日本語.txt");
        assert_eq!(quote_patch_path("a/quo\"te"), "\"a/quo\\\"te\"");
        assert_eq!(quote_patch_path("a/tab\tname"), "\"a/tab\\tname\"");
        assert_eq!(quote_patch_path("a/back\\slash"), "\"a/back\\\\slash\"");
        assert_eq!(quote_patch_path("a/\u{1}"), "\"a/\\001\"");
        assert_eq!(quote_patch_path("a/\u{7f}"), "\"a/\\177\"");
    }

    #[test]
    fn untracked_patches_quote_paths_git_would_escape() {
        let patch = text_untracked_patch("quo\"te", 0o100644, b"one\n", "one\n");
        assert!(patch.starts_with("diff --git \"a/quo\\\"te\" \"b/quo\\\"te\"\n"));
        assert!(patch.contains("\n--- /dev/null\n+++ \"b/quo\\\"te\"\n"));
        let binary = binary_untracked_patch("tab\tname", 0o100644, b"\0", 1);
        assert!(binary.contains("Binary files /dev/null and \"b/tab\\tname\" differ"));
    }

    #[test]
    fn buffer_headers_replace_both_temporary_copies_with_the_repository_path() {
        let headers = BufferHeaders::new("src/note.txt", true, true);
        assert_eq!(
            headers.replacement(b"diff --git a/tmp/x b/tmp/y\n"),
            Some("diff --git a/src/note.txt b/src/note.txt\n")
        );
        assert_eq!(
            headers.replacement(b"--- a/tmp/x\n"),
            Some("--- a/src/note.txt\n")
        );
        assert_eq!(
            headers.replacement(b"+++ b/tmp/y\n"),
            Some("+++ b/src/note.txt\n")
        );
        assert_eq!(
            headers.replacement(b"index 1111111..2222222 100644\n"),
            None
        );

        let removed = BufferHeaders::new("gone.txt", true, false);
        assert_eq!(
            removed.replacement(b"+++ b/tmp/y\n"),
            Some("+++ /dev/null\n")
        );
        let added = BufferHeaders::new("new.txt", false, true);
        assert_eq!(added.replacement(b"--- a/tmp/x\n"), Some("--- /dev/null\n"));
        let quoted = BufferHeaders::new("tab\tname", true, true);
        assert_eq!(
            quoted.replacement(b"diff --git a/tmp/x b/tmp/y\n"),
            Some("diff --git \"a/tab\\tname\" \"b/tab\\tname\"\n")
        );
        assert_eq!(
            quoted.replacement(b"Binary files a/tmp/x and b/tmp/y differ\n"),
            Some("Binary files \"a/tab\\tname\" and \"b/tab\\tname\" differ\n")
        );
        assert_eq!(
            removed.replacement(b"Binary files a/tmp/x and b/tmp/y differ\n"),
            Some("Binary files a/gone.txt and /dev/null differ\n")
        );
    }

    fn diff_entry(path: &str) -> DiffEntry {
        DiffEntry {
            path: path.to_owned(),
            old_path: None,
            status: "modified",
            additions: 0,
            deletions: 0,
            binary: false,
            too_large: false,
            patch: None,
        }
    }

    #[test]
    fn merge_entries_interleaves_by_path_and_keeps_tracked_first() {
        let tracked = vec![diff_entry("a.txt"), diff_entry("c.txt")];
        let synthesized = vec![diff_entry("b.txt"), diff_entry("c.txt")];
        let merged = merge_entries(tracked, synthesized);
        let paths: Vec<&str> = merged.iter().map(|entry| entry.path.as_str()).collect();
        assert_eq!(paths, ["a.txt", "b.txt", "c.txt", "c.txt"]);
        assert_eq!(merged[2].status, "modified");
        assert!(merge_entries(Vec::new(), Vec::new()).is_empty());
        assert_eq!(
            merge_entries(Vec::new(), vec![diff_entry("only.txt")]).len(),
            1
        );
    }

    #[test]
    fn raw_records_parse_oids_statuses_and_rename_sides() {
        let output = concat!(
            ":100644 100755 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 M\0note.txt\0",
            ":100644 100644 1111111111111111111111111111111111111111 0000000000000000000000000000000000000000 D\0gone.txt\0",
            ":000000 100644 0000000000000000000000000000000000000000 3333333333333333333333333333333333333333 A\0new.txt\0",
            ":100644 100644 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 R100\0old.txt\0new.txt\0",
        )
        .as_bytes();
        let records = parse_raw_records(output).unwrap();
        assert_eq!(records.len(), 4);
        assert_eq!(records[0].letter, b'M');
        assert_eq!(records[0].old_path, "note.txt");
        assert_eq!(records[0].new_path, "note.txt");
        assert_eq!(records[1].letter, b'D');
        assert_eq!(records[2].letter, b'A');
        assert_eq!(records[3].letter, b'R');
        assert_eq!(records[3].old_path, "old.txt");
        assert_eq!(records[3].new_path, "new.txt");
        assert_eq!(records[3].old_oid, "1".repeat(40));
        assert!(parse_raw_records(b":100644 M\0x\0").is_err());
    }

    #[test]
    fn raw_record_paths_keep_non_utf8_names_as_display_text() {
        let output = b":100644 100644 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 M\0bad\xff.txt\0";
        let records = parse_raw_records(output).unwrap();
        assert_eq!(records[0].new_path, "bad\u{fffd}.txt");
    }

    #[test]
    fn numstat_records_keep_counts_and_both_rename_sides() {
        let output = concat!(
            "1\t2\tnote.txt\0",
            "-\t-\timage.png\0",
            "3\t4\t\0old.txt\0new.txt\0",
        )
        .as_bytes();
        let stats = parse_numstat(output).unwrap();
        assert_eq!(stats.len(), 3);
        assert_eq!(stats[0].added, Some(1));
        assert_eq!(stats[0].deleted, Some(2));
        assert_eq!(stats[0].old_path, None);
        assert_eq!(stats[0].path, "note.txt");
        assert_eq!(stats[1].added, None);
        assert_eq!(stats[1].deleted, None);
        assert_eq!(stats[1].path, "image.png");
        assert_eq!(stats[2].old_path.as_deref(), Some("old.txt"));
        assert_eq!(stats[2].path, "new.txt");
        assert!(parse_numstat(b"x\t1\tfile\0").is_err());
    }

    #[test]
    fn diff_git_headers_split_raw_quoted_and_renamed_paths() {
        assert_eq!(
            parse_diff_git_header(b"diff --git a/plain.txt b/plain.txt\n"),
            Some(("plain.txt".to_owned(), "plain.txt".to_owned()))
        );
        // A path with a space is raw on both sides and split before the last space.
        assert_eq!(
            parse_diff_git_header(b"diff --git a/src/we ird.txt b/src/we ird.txt\n"),
            Some(("src/we ird.txt".to_owned(), "src/we ird.txt".to_owned()))
        );
        assert_eq!(
            parse_diff_git_header(b"diff --git a/old.txt b/new.txt\n"),
            Some(("old.txt".to_owned(), "new.txt".to_owned()))
        );
        assert_eq!(
            parse_diff_git_header(b"diff --git \"a/we\\\"ird\\t.txt\" \"b/we\\\"ird\\t.txt\"\n"),
            Some(("we\"ird\t.txt".to_owned(), "we\"ird\t.txt".to_owned()))
        );
        // A raw side followed by a quoted side, as Git prints for a UTF-8 name
        // when quoting is enabled.
        assert_eq!(
            parse_diff_git_header(
                b"diff --git a/x.ts \"b/\\346\\227\\245\\346\\234\\254\\350\\252\\236.txt\"\n"
            ),
            Some(("x.ts".to_owned(), "日本語.txt".to_owned()))
        );
        assert_eq!(parse_diff_git_header(b"diff --git a/only.txt\n"), None);
        assert_eq!(parse_diff_git_header(b"index 1111111..2222222\n"), None);
    }

    #[test]
    fn header_sides_split_at_the_last_space_before_the_b_side() {
        assert_eq!(
            split_header_sides(b"a/we ird b/we ird"),
            Some((b"a/we ird".to_vec(), b"b/we ird".to_vec()))
        );
        assert_eq!(
            split_header_sides(b"a/x b/x"),
            Some((b"a/x".to_vec(), b"b/x".to_vec()))
        );
        assert_eq!(split_header_sides(b"a/x"), None);
    }

    #[test]
    fn unquote_decodes_git_c_style_escapes() {
        assert_eq!(unquote(b"\"plain\""), Some((b"plain".to_vec(), 7)));
        assert_eq!(
            unquote(b"\"we\\\"ird\\t.txt\""),
            Some((b"we\"ird\t.txt".to_vec(), 15))
        );
        assert_eq!(
            unquote(b"\"a\\\\b\\n\\r\\a\\b\\f\\v\""),
            Some((b"a\\b\n\r\x07\x08\x0c\x0b".to_vec(), 18))
        );
        // Octal bytes decode UTF-8 sequences, as Git writes them when quoting.
        assert_eq!(
            unquote(b"\"\\346\\227\\245\""),
            Some(("日".as_bytes().to_vec(), 14))
        );
        assert_eq!(unquote(b"\"unterminated"), None);
        assert_eq!(unquote(b"raw"), None);
        assert_eq!(unquote(b"\"bad\\"), None);
    }

    #[test]
    fn hunk_headers_report_added_and_deleted_line_counts() {
        assert_eq!(parse_hunk_header(b"@@ -1,2 +3,4 @@\n"), Some((4, 2)));
        assert_eq!(parse_hunk_header(b"@@ -1 +1 @@\n"), Some((1, 1)));
        assert_eq!(parse_hunk_header(b"@@ -10 +10,0 @@\n"), Some((0, 1)));
        assert_eq!(
            parse_hunk_header(b"@@ -1,2 +3,4 @@ fn name()\n"),
            Some((4, 2))
        );
        assert_eq!(parse_hunk_header(b"-old line\n"), None);
        assert_eq!(parse_hunk_header(b"@@ malformed @@\n"), None);
        assert_eq!(parse_hunk_header(b"@@ -\xff +1 @@\n"), None);
    }
}
