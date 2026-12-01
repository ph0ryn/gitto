use super::{Error, Git, command, types::*};
use tokio::io::AsyncReadExt;

/// One `ls-files --stage` / `ls-files -u` record.
#[derive(Debug, PartialEq)]
pub(crate) struct IndexEntry {
    pub mode: String,
    pub oid: String,
    pub stage: u32,
    pub path: String,
}

impl IndexEntry {
    pub fn is_submodule(&self) -> bool {
        self.mode == "160000"
    }
}

/// Parse `ls-tree -z` records (`<mode> <type> <oid>\t<path>`, no size column).
fn parse_ls_tree_entries(output: &[u8]) -> Result<Vec<IndexEntry>, Error> {
    let mut entries = Vec::new();
    for record in output.split(|&byte| byte == 0) {
        if record.is_empty() {
            continue;
        }
        let (left, path) = split_once_tab(record)
            .ok_or_else(|| Error::Unsupported("Git tree output is malformed".into()))?;
        let mut fields = left.splitn(3, |&byte| byte == b' ');
        let mode = super::utf8(fields.next().unwrap_or_default())?;
        let object_type = super::utf8(fields.next().unwrap_or_default())?;
        let oid = super::utf8(fields.next().unwrap_or_default())?;
        if object_type != "blob" && object_type != "commit" {
            return Err(Error::Unsupported("Unsupported Git tree entry".into()));
        }
        entries.push(IndexEntry {
            mode: mode.to_owned(),
            oid: oid.to_owned(),
            stage: 0,
            path: super::utf8(path)?.to_owned(),
        });
    }
    Ok(entries)
}

fn split_once_tab(record: &[u8]) -> Option<(&[u8], &[u8])> {
    let index = record.iter().position(|&byte| byte == b'\t')?;
    Some((&record[..index], &record[index + 1..]))
}

/// Unmerged index entries grouped by path, in first-seen order.
#[derive(Debug)]
pub(crate) struct ConflictGroup {
    pub path: String,
    pub submodule: bool,
    pub stages: Vec<IndexEntry>,
}

/// Group `ls-files -u` entries by path.
pub(crate) fn group_conflicts(entries: Vec<IndexEntry>) -> Vec<ConflictGroup> {
    let mut order: Vec<String> = Vec::new();
    let mut grouped: std::collections::HashMap<String, Vec<IndexEntry>> =
        std::collections::HashMap::new();
    for entry in entries {
        if !grouped.contains_key(&entry.path) {
            order.push(entry.path.clone());
        }
        grouped.entry(entry.path.clone()).or_default().push(entry);
    }
    order
        .into_iter()
        .map(|path| {
            let stages = grouped.remove(&path).unwrap_or_default();
            let submodule = stages.iter().any(|entry| entry.is_submodule());
            ConflictGroup {
                path,
                submodule,
                stages,
            }
        })
        .collect()
}

/// Keep only the entries whose path equals the request, since a pathspec that
/// names a directory also matches the files below it.
fn exact_path_entries(entries: Vec<IndexEntry>, path: &str) -> Vec<IndexEntry> {
    entries
        .into_iter()
        .filter(|entry| entry.path == path)
        .collect()
}

/// Parse NUL-terminated `<mode> <oid> <stage>\t<path>` records.
pub(crate) fn parse_index_entries(output: &[u8]) -> Result<Vec<IndexEntry>, Error> {
    let mut entries = Vec::new();
    for record in output.split(|&byte| byte == 0) {
        if record.is_empty() {
            continue;
        }
        let (left, path) = split_once_tab(record)
            .ok_or_else(|| Error::Unsupported("Git index output is malformed".into()))?;
        let mut fields = left.rsplitn(3, |&byte| byte == b' ');
        let stage = fields.next().unwrap_or_default();
        let oid = fields.next().unwrap_or_default();
        let mode = fields.next().unwrap_or_default();
        entries.push(IndexEntry {
            mode: super::utf8(mode)?.to_owned(),
            oid: super::utf8(oid)?.to_owned(),
            stage: super::utf8(stage)?
                .parse()
                .map_err(|_| Error::Unsupported("Git index stage is malformed".into()))?,
            path: super::utf8(path)?.to_owned(),
        });
    }
    Ok(entries)
}

impl Git {
    /// One file's content from the worktree, the index, or a commit tree.
    pub async fn file(&self, query: FileQuery) -> Result<FileContent, Error> {
        super::validate_path(&query.path, false)?;
        match query.source {
            FileSource::Worktree => {
                if self.is_bare().await? {
                    return Err(Error::NoWorktree);
                }
                self.worktree_file(&query.path, true).await
            }
            FileSource::Index => self.index_file(&query.path).await,
            FileSource::Commit => {
                let Some(revision) = self.commit_at(&query.revision).await? else {
                    return Err(Error::NotFound("Repository has no commits".into()));
                };
                let spec = format!("{revision}:{}", query.path);
                let entry = self.tree_entry(&spec).await?;
                if entry.is_submodule() {
                    return Ok(FileContent {
                        path: query.path,
                        kind: "submodule",
                        content: Some(entry.oid),
                        size: 0,
                    });
                }
                self.blob_content(query.path, &entry.oid).await
            }
        }
    }

    /// The single `ls-tree` record for one path in a commit; absent paths have
    /// no record.
    async fn tree_entry(&self, spec: &str) -> Result<IndexEntry, Error> {
        let (commit, path) = spec
            .split_once(':')
            .ok_or_else(|| Error::Unsupported("Git revision spec is malformed".into()))?;
        let output = self.output(&["ls-tree", "-z", commit, "--", path]).await?;
        if !output.ok() {
            return Err(command::classify_revision(&output.stderr));
        }
        parse_ls_tree_entries(&output.stdout)?
            .into_iter()
            .next()
            .ok_or_else(|| Error::NotFound("Path does not exist in the revision".into()))
    }

    async fn index_file(&self, path: &str) -> Result<FileContent, Error> {
        let entries = self.index_entries(path).await?;
        if let Some(entry) = entries.iter().find(|entry| entry.is_submodule()) {
            return Ok(FileContent {
                path: path.to_owned(),
                kind: "submodule",
                content: Some(entry.oid.clone()),
                size: 0,
            });
        }
        let entry = entries
            .iter()
            .find(|entry| entry.stage == 0)
            .ok_or_else(|| Error::NotFound("File is not in the index (or is conflicted)".into()))?;
        self.blob_content(path.to_owned(), &entry.oid).await
    }

    /// `ls-files --stage` records for exactly one path (all conflict stages).
    /// The pathspec also matches everything under a directory, so records for
    /// other paths are dropped rather than shown as this file's content.
    pub(crate) async fn index_entries(&self, path: &str) -> Result<Vec<IndexEntry>, Error> {
        let output = self
            .output(&["ls-files", "-z", "--stage", "--", path])
            .await?;
        if !output.ok() {
            return Err(command::failure(&output.stderr));
        }
        Ok(exact_path_entries(
            parse_index_entries(&output.stdout)?,
            path,
        ))
    }

    /// Blob content classified as text, binary, or too large.
    pub(crate) async fn blob_content(&self, path: String, oid: &str) -> Result<FileContent, Error> {
        let Some((size, blob)) = self.cat_blob(oid, MAX_CONTENT).await? else {
            return Err(Error::NotFound("File is not in the index".into()));
        };
        Ok(match blob {
            Some(bytes) => content(path.clone(), &bytes, size),
            None => FileContent {
                path,
                kind: "tooLarge",
                content: None,
                size,
            },
        })
    }

    /// Worktree file content; symlinks show their target instead of being followed.
    pub(crate) async fn worktree_file(
        &self,
        path: &str,
        limited: bool,
    ) -> Result<FileContent, Error> {
        let root = self.root();
        let entries = self.index_entries(path).await?;
        if let Some(entry) = entries.iter().find(|entry| entry.is_submodule()) {
            return Ok(FileContent {
                path: path.to_owned(),
                kind: "submodule",
                content: Some(entry.oid.clone()),
                size: 0,
            });
        }
        let full = root.join(path);
        // Resolve the parent, but display a symlink's target instead of following it.
        let parent = full
            .parent()
            .ok_or_else(|| Error::Invalid("Invalid path".into()))?;
        let parent = tokio::fs::canonicalize(parent).await?;
        let relative = parent
            .strip_prefix(root)
            .map_err(|_| Error::Invalid("Path leaves the repository".into()))?;
        super::validate_path(super::path_text(relative)?, true)?;
        let metadata = tokio::fs::symlink_metadata(&full).await?;
        if metadata.file_type().is_symlink() {
            let target = tokio::fs::read_link(&full).await?;
            let bytes = super::path_text(&target)?.as_bytes();
            return Ok(content_with_limit(
                path.to_owned(),
                bytes,
                bytes.len() as u64,
                limited,
            ));
        }
        if !metadata.is_file() {
            return Err(Error::Invalid("Expected a regular file or symlink".into()));
        }
        if limited && metadata.len() > MAX_CONTENT as u64 {
            return Ok(content(path.to_owned(), &[], metadata.len()));
        }
        let mut bytes = Vec::new();
        let take: u64 = if limited {
            MAX_CONTENT as u64 + 1
        } else {
            u64::MAX
        };
        tokio::fs::File::open(&full)
            .await?
            .take(take)
            .read_to_end(&mut bytes)
            .await?;
        Ok(content_with_limit(
            path.to_owned(),
            &bytes,
            bytes.len() as u64,
            limited,
        ))
    }
}

/// Classify content as binary from its leading 8000 bytes, which are ignored
/// when a UTF-8 BOM starts the sample: a NUL byte, or more nonprintable than
/// printable bytes (allowed one nonprintable per 128 printable), means binary.
pub(crate) fn binary_content(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(8000)];
    let sample = sample.strip_prefix(b"\xef\xbb\xbf").unwrap_or(sample);
    let mut printable = 0;
    let mut nonprintable = 0;
    for &byte in sample {
        if byte == 0 {
            return true;
        }
        if (byte > 31 && byte != 127) || matches!(byte, 8 | 27 | 12) {
            printable += 1;
        } else if !matches!(byte, b'\t'..=b'\r' | b' ') {
            nonprintable += 1;
        }
    }
    nonprintable > printable >> 7
}

pub(crate) fn content(path: String, bytes: &[u8], size: u64) -> FileContent {
    content_with_limit(path, bytes, size, true)
}

fn content_with_limit(path: String, bytes: &[u8], size: u64, limited: bool) -> FileContent {
    if limited && size > MAX_CONTENT as u64 {
        return FileContent {
            path,
            kind: "tooLarge",
            content: None,
            size,
        };
    }
    match std::str::from_utf8(bytes) {
        Ok(text) if !binary_content(bytes) => FileContent {
            path,
            kind: "text",
            content: Some(text.to_owned()),
            size,
        },
        _ => FileContent {
            path,
            kind: "binary",
            content: None,
            size,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn index_records_parse_modes_oids_and_stages() {
        let output = concat!(
            "100644 d85166490bde1a3aebd06c792801d1b83421458c 2\tc.txt\0",
            "100644 831a224c0645b32dc157c374424e95ef41d5151c 3\tc.txt\0",
            "160000 1234567890123456789012345678901234567890 0\tsub\0",
        )
        .as_bytes();
        let entries = parse_index_entries(output).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].stage, 2);
        assert_eq!(entries[0].oid, "d85166490bde1a3aebd06c792801d1b83421458c");
        assert_eq!(entries[2].path, "sub");
        assert_eq!(entries[2].mode, "160000");
        assert!(entries[2].is_submodule());
        assert!(!entries[0].is_submodule());
    }

    #[test]
    fn malformed_index_records_are_rejected() {
        assert!(parse_index_entries(b"garbage\0").is_err());
        assert!(parse_index_entries(b"100644 oid\0").is_err());
    }

    #[test]
    fn index_entries_keep_only_the_requested_path() {
        let output = concat!(
            "100644 d85166490bde1a3aebd06c792801d1b83421458c 0\tsrc/api.rs\0",
            "100644 831a224c0645b32dc157c374424e95ef41d5151c 0\tsrc\0",
        )
        .as_bytes();
        let entries = parse_index_entries(output).unwrap();
        let exact = exact_path_entries(entries, "src");
        assert_eq!(exact.len(), 1);
        assert_eq!(exact[0].path, "src");
        assert!(exact_path_entries(parse_index_entries(output).unwrap(), "absent").is_empty());
    }

    #[test]
    fn ls_tree_records_parse_modes_and_object_ids() {
        let output = concat!(
            "100644 blob 3f9b3128787e7f84f5041a6037b4754831b3e80c\tnote.txt\0",
            "160000 commit 1234567890123456789012345678901234567890\tsub\0",
        )
        .as_bytes();
        let entries = parse_ls_tree_entries(output).unwrap();
        assert_eq!(entries[0].oid, "3f9b3128787e7f84f5041a6037b4754831b3e80c");
        assert!(!entries[0].is_submodule());
        assert!(entries[1].is_submodule());
        assert!(parse_ls_tree_entries(b"040000 tree abc\tsub\0").is_err());
    }

    #[test]
    fn file_view_distinguishes_utf8_binary_and_oversized_content() {
        let text = content("note.txt".into(), "日本語\n".as_bytes(), 10);
        assert_eq!(text.kind, "text");
        assert_eq!(text.content.as_deref(), Some("日本語\n"));
        assert_eq!(content("binary".into(), b"a\0b", 3).kind, "binary");
        assert_eq!(content("binary".into(), &[0xff], 1).kind, "binary");
        assert_eq!(content("binary".into(), &[1, 2, 3, 127], 4).kind, "binary");
        assert_eq!(content("text".into(), b"a\t\r\n", 4).kind, "text");
        assert_eq!(content("text".into(), b"\xef\xbb\xbfhello", 8).kind, "text");
        assert_eq!(content("empty".into(), &[], 0).content.as_deref(), Some(""));
        let large = content("large".into(), &[], MAX_CONTENT as u64 + 1);
        assert_eq!(large.kind, "tooLarge");
        assert!(large.content.is_none());
    }

    #[test]
    fn statistics_content_keeps_large_text_while_preview_remains_limited() {
        let bytes = vec![b'x'; MAX_CONTENT + 1];
        let size = bytes.len() as u64;
        assert_eq!(content("large".into(), &bytes, size).kind, "tooLarge");
        let text = content_with_limit("large".into(), &bytes, size, false);
        assert_eq!(text.kind, "text");
        assert_eq!(text.content.unwrap().len(), bytes.len());
        assert_eq!(
            content_with_limit("binary".into(), b"a\0b", 3, false).kind,
            "binary"
        );
    }

    #[test]
    fn path_text_rejects_non_utf8_paths() {
        use std::path::Path;
        let path = Path::new("a");
        assert!(super::super::path_text(path).is_ok());
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let raw = std::ffi::OsStr::from_bytes(&[0xff]);
            assert!(super::super::path_text(Path::new(raw)).is_err());
        }
    }
}
