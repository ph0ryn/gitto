use super::{Error, Git, command, types::*};

impl Git {
    /// Direct children of a tree, resolved from a revision and repository path.
    pub async fn tree(&self, query: RevisionQuery) -> Result<TreeListing, Error> {
        super::validate_path(&query.path, true)?;
        let Some(revision) = self.commit_at(&query.revision).await? else {
            return Ok(TreeListing {
                entries: Vec::new(),
                revision: query.revision,
            });
        };
        let spec = if query.path.is_empty() {
            revision.clone()
        } else {
            format!("{revision}:{}", query.path)
        };
        // The spec is a resolved object id, so no option injection is possible.
        let output = self.output(&["ls-tree", "-z", "-l", &spec]).await?;
        if !output.ok() {
            // "not a tree object" and "Not a valid object name" both mean the
            // requested path is not a listable tree.
            return Err(command::classify_revision(&output.stderr));
        }
        let entries = parse_tree_entries(&output.stdout, &query.path)?;
        Ok(TreeListing { entries, revision })
    }
}

fn split_once_tab(record: &[u8]) -> Option<(&[u8], &[u8])> {
    let index = record.iter().position(|&byte| byte == b'\t')?;
    Some((&record[..index], &record[index + 1..]))
}

/// One `ls-tree -z -l` entry before it is given a repository path.
pub(crate) struct TreeRecord {
    pub name: String,
    pub kind: &'static str,
    pub oid: String,
    pub size: Option<usize>,
}

/// Parse `ls-tree -z -l` records: `<mode> <type> <oid> <right-aligned size>
/// \t<path>` entries of one tree.
pub(crate) fn parse_tree_records(output: &[u8]) -> Result<Vec<TreeRecord>, Error> {
    let mut records = Vec::new();
    for record in output.split(|&byte| byte == 0) {
        if record.is_empty() {
            continue;
        }
        let (left, name) = split_once_tab(record)
            .ok_or_else(|| Error::Unsupported("Git tree output is malformed".into()))?;
        // Names are display text: a non-UTF-8 name is replaced instead of
        // failing the whole listing. The lossy path cannot be opened again, so
        // the file and diff endpoints answer 404 for it.
        let name = String::from_utf8_lossy(name).into_owned();
        let mut fields = left.splitn(4, |&byte| byte == b' ');
        let mode = fields.next().unwrap_or_default();
        let object_type = fields.next().unwrap_or_default();
        let oid = fields.next().unwrap_or_default();
        let size = fields.next().unwrap_or_default();
        let object_type = super::utf8(object_type)?;
        let mode = super::utf8(mode)?;
        let size = super::utf8(size)?.trim();
        let kind = match (object_type, mode) {
            ("tree", _) => "tree",
            (_, "120000") => "symlink",
            ("commit", _) => "submodule",
            ("blob", _) => "blob",
            _ => return Err(Error::Unsupported("Unsupported Git tree entry".into())),
        };
        let size = match kind {
            "blob" | "symlink" => Some(
                size.parse::<usize>()
                    .map_err(|_| Error::Unsupported("Git tree size is malformed".into()))?,
            ),
            _ => None,
        };
        records.push(TreeRecord {
            name,
            kind,
            oid: super::utf8(oid)?.to_owned(),
            size,
        });
    }
    Ok(records)
}

/// Tree entries for one listing, sorted with directories first.
fn parse_tree_entries(output: &[u8], base_path: &str) -> Result<Vec<TreeEntry>, Error> {
    let mut entries: Vec<TreeEntry> = parse_tree_records(output)?
        .into_iter()
        .map(|record| {
            let path = if base_path.is_empty() {
                record.name.clone()
            } else {
                format!("{base_path}/{}", record.name)
            };
            TreeEntry {
                name: record.name,
                path,
                kind: record.kind,
                size: record.size,
            }
        })
        .collect();
    entries.sort_by(|a, b| (a.kind != "tree", &a.name).cmp(&(b.kind != "tree", &b.name)));
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tree_records_parse_kinds_sizes_and_sort_trees_first() {
        let output = concat!(
            "100644 blob 3f9b3128787e7f84f5041a6037b4754831b3e80c       7\tnote.txt\0",
            "040000 tree 4997ca7a42e3ad9b729fbad3acd44fbabd07b6bd       -\tsub\0",
            "120000 blob a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0       9\tlink\0",
            "160000 commit 1234567890123456789012345678901234567890       -\tvendor\0",
        )
        .as_bytes();
        let entries = parse_tree_entries(output, "").unwrap();
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[0].kind, "tree");
        assert_eq!(entries[0].size, None);
        assert_eq!(entries[1].name, "link");
        assert_eq!(entries[1].kind, "symlink");
        assert_eq!(entries[1].size, Some(9));
        assert_eq!(entries[2].name, "note.txt");
        assert_eq!(entries[2].size, Some(7));
        assert_eq!(entries[3].kind, "submodule");
        assert_eq!(entries[3].size, None);
        assert_eq!(
            parse_tree_entries(output, "dir").unwrap()[2].path,
            "dir/note.txt"
        );
    }

    #[test]
    fn tree_names_may_contain_spaces_and_tabs() {
        let output = b"100644 blob 3f9b3128787e7f84f5041a6037b4754831b3e80c       5\ta\tb c.txt\0";
        let entries = parse_tree_entries(output, "").unwrap();
        assert_eq!(entries[0].name, "a\tb c.txt");
        assert_eq!(entries[0].path, "a\tb c.txt");
    }

    #[test]
    fn non_utf8_tree_names_are_shown_with_replacement_characters() {
        let output = b"100644 blob 3f9b3128787e7f84f5041a6037b4754831b3e80c       5\tbad\xff.txt\0";
        let entries = parse_tree_entries(output, "dir").unwrap();
        assert_eq!(entries[0].name, "bad\u{fffd}.txt");
        assert_eq!(entries[0].path, "dir/bad\u{fffd}.txt");
    }

    #[test]
    fn unknown_tree_entry_types_are_rejected() {
        assert!(
            parse_tree_entries(
                b"040000 weird 3f9b3128787e7f84f5041a6037b4754831b3e80c -\tx\0",
                ""
            )
            .is_err()
        );
    }
}
