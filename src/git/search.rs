use super::{Error, Git, types::*};

impl Git {
    /// Search commit trees or the worktree through `git grep`, which scans the
    /// object database once instead of reading every file.
    pub async fn search(&self, query: SearchQuery) -> Result<SearchResult, Error> {
        let mut result = SearchResult::default();
        let mut bytes = 0;
        match query.source {
            SearchSource::Commit => {
                let Some(revision) = self.commit_at(&query.revision).await? else {
                    return Ok(result);
                };
                let output = self
                    .output(&[
                        "grep",
                        "-l",
                        "-z",
                        "-F",
                        "-e",
                        &query.query,
                        "--end-of-options",
                        &revision,
                    ])
                    .await?;
                if output.status == 1 {
                    return Ok(result);
                }
                if !output.ok() {
                    return Err(super::command::failure(&output.stderr));
                }
                let (candidates, unreadable) = grep_paths(&output.stdout, &format!("{revision}:"))?;
                result.skipped_files += unreadable;
                for path in candidates {
                    if super::validate_path(&path, false).is_err() {
                        result.skipped_files += 1;
                        continue;
                    }
                    let file = self.commit_file_content(&revision, &path).await?;
                    append_search_file(&mut result, file, &query.query, &mut bytes);
                    if result.truncated {
                        break;
                    }
                }
            }
            SearchSource::Worktree => {
                if self.is_bare().await? {
                    return Err(Error::NoWorktree);
                }
                let output = self
                    .output(&["grep", "-l", "-z", "-F", "--untracked", "-e", &query.query])
                    .await?;
                if output.status == 1 {
                    return Ok(result);
                }
                if !output.ok() {
                    return Err(super::command::failure(&output.stderr));
                }
                let (mut candidates, unreadable) = grep_paths(&output.stdout, "")?;
                result.skipped_files += unreadable;
                candidates.sort();
                candidates.dedup();
                for path in candidates {
                    if super::validate_path(&path, false).is_err() {
                        result.skipped_files += 1;
                        continue;
                    }
                    let file = self.worktree_file(&path).await?;
                    append_search_file(&mut result, file, &query.query, &mut bytes);
                    if result.truncated {
                        break;
                    }
                }
            }
        }
        Ok(result)
    }

    /// Read one blob of a commit tree, classified like any other file view;
    /// submodules can never be grep candidates, so only blobs are expected.
    async fn commit_file_content(&self, revision: &str, path: &str) -> Result<FileContent, Error> {
        let Some((size, blob)) = self
            .cat_blob(&format!("{revision}:{path}"), MAX_CONTENT)
            .await?
        else {
            return Err(Error::NotFound(
                "Search result is no longer available".into(),
            ));
        };
        Ok(match blob {
            Some(bytes) => super::file::content(path.to_owned(), &bytes, size),
            None => FileContent {
                path: path.to_owned(),
                kind: "tooLarge",
                content: None,
                size,
            },
        })
    }
}

/// Paths from `grep -l -z`: `<prefix><path>\0` records; the tree-ish prefix is
/// literal and can simply be cut off. Git adds nothing after the NUL, so the
/// record is the path verbatim, including a trailing newline in the name.
///
/// Names the API cannot read are counted instead of returned: a non-UTF-8 name
/// has no usable display path, and a newline would split the spec sent to
/// `cat-file --batch` into two requests.
fn grep_paths(output: &[u8], prefix: &str) -> Result<(Vec<String>, usize), Error> {
    let prefix = prefix.as_bytes();
    let mut paths = Vec::new();
    let mut unreadable = 0;
    for record in output.split(|&byte| byte == 0) {
        if record.is_empty() {
            continue;
        }
        let Some(path) = record.strip_prefix(prefix) else {
            return Err(Error::Unsupported("Git grep output is malformed".into()));
        };
        match std::str::from_utf8(path) {
            Ok(path) if !path.contains('\n') => paths.push(path.to_owned()),
            _ => unreadable += 1,
        }
    }
    Ok((paths, unreadable))
}

/// Collect matches with merged two-line context into the search result,
/// preserving line numbers, match limits, and the combined snippet budget.
pub(crate) fn append_search_file(
    result: &mut SearchResult,
    file: FileContent,
    query: &str,
    bytes: &mut usize,
) {
    if file.kind != "text" {
        result.skipped_files += 1;
        return;
    }
    let text = file.content.expect("Text files have content");
    let lines: Vec<_> = text.split_inclusive('\n').collect();
    let remaining = MAX_SEARCH_MATCHES
        - result
            .files
            .iter()
            .map(|file| file.matches.len())
            .sum::<usize>();
    let mut matches: Vec<_> = lines
        .iter()
        .enumerate()
        .filter(|(_, line)| line.contains(query))
        .map(|(index, _)| index + 1)
        .take(remaining + 1)
        .collect();
    if matches.len() > remaining {
        matches.truncate(remaining);
        result.truncated = true;
    }
    if matches.is_empty() {
        return;
    }
    let mut ranges: Vec<std::ops::Range<usize>> = Vec::new();
    for &line in &matches {
        let range = line.saturating_sub(3)..(line + 2).min(lines.len());
        if let Some(previous) = ranges.last_mut()
            && range.start <= previous.end
        {
            previous.end = range.end;
        } else {
            ranges.push(range);
        }
    }
    let size: usize = ranges
        .iter()
        .flat_map(|range| &lines[range.clone()])
        .map(|line| line.len())
        .sum();
    if *bytes + size > MAX_CONTENT {
        result.truncated = true;
        return;
    }
    *bytes += size;
    result.files.push(SearchFile {
        path: file.path,
        matches,
        snippets: ranges
            .into_iter()
            .map(|range| SearchSnippet {
                start_line: range.start + 1,
                content: lines[range].concat(),
            })
            .collect(),
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text_file(path: &str, text: &str) -> FileContent {
        FileContent {
            path: path.to_owned(),
            kind: "text",
            content: Some(text.to_owned()),
            size: text.len() as u64,
        }
    }

    #[test]
    fn grep_paths_strip_the_treeish_prefix_and_count_unreadable_names() {
        assert_eq!(
            grep_paths(b"HEAD:c.txt\0HEAD:renamed.txt\0", "HEAD:").unwrap(),
            (vec!["c.txt".to_owned(), "renamed.txt".to_owned()], 0)
        );
        assert_eq!(
            grep_paths(b"a.txt\0b.txt\0", "").unwrap(),
            (vec!["a.txt".to_owned(), "b.txt".to_owned()], 0)
        );
        assert_eq!(
            grep_paths(b"trailing\n\0plain\0", "").unwrap(),
            (vec!["plain".to_owned()], 1)
        );
        assert_eq!(
            grep_paths(b"HEAD:trailing\n\0", "HEAD:").unwrap(),
            (Vec::new(), 1)
        );
        assert_eq!(
            grep_paths(b"bad\xff.txt\0plain\0", "").unwrap(),
            (vec!["plain".to_owned()], 1)
        );
        assert!(grep_paths(b"other:x\0", "HEAD:").is_err());
    }

    #[test]
    fn search_groups_literal_matches_with_merged_context_and_original_line_numbers() {
        let text = "needle.\r\none\r\ntwo\r\nneedle. needle.\r\nfour\r\nfive\r\nsix\r\nseven\r\neight\r\n日本語 needle.\r\n";
        let mut result = SearchResult::default();
        let mut bytes = 0;
        append_search_file(
            &mut result,
            text_file("note.txt", text),
            "needle.",
            &mut bytes,
        );
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].matches, [1, 4, 10]);
        assert_eq!(result.files[0].snippets.len(), 2);
        assert_eq!(result.files[0].snippets[0].start_line, 1);
        assert_eq!(
            result.files[0].snippets[0].content,
            "needle.\r\none\r\ntwo\r\nneedle. needle.\r\nfour\r\nfive\r\n"
        );
        assert_eq!(result.files[0].snippets[1].start_line, 8);
        assert!(
            result.files[0].snippets[1]
                .content
                .ends_with("日本語 needle.\r\n")
        );
        assert!(!result.truncated);
    }

    #[test]
    fn search_reports_excluded_files_and_only_truncates_when_another_match_exists() {
        let mut result = SearchResult::default();
        let mut bytes = 0;
        append_search_file(
            &mut result,
            FileContent {
                path: "binary".into(),
                kind: "binary",
                content: None,
                size: 7,
            },
            "needle",
            &mut bytes,
        );
        append_search_file(
            &mut result,
            FileContent {
                path: "large".into(),
                kind: "tooLarge",
                content: None,
                size: MAX_CONTENT as u64 + 1,
            },
            "needle",
            &mut bytes,
        );
        assert_eq!(result.skipped_files, 2);
        let text = "needle\n".repeat(MAX_SEARCH_MATCHES);
        append_search_file(
            &mut result,
            text_file("note.txt", &text),
            "needle",
            &mut bytes,
        );
        assert_eq!(result.files[0].matches.len(), MAX_SEARCH_MATCHES);
        assert!(!result.truncated);
        append_search_file(
            &mut result,
            text_file("other.txt", "Needle\n"),
            "needle",
            &mut bytes,
        );
        assert!(!result.truncated);
        append_search_file(
            &mut result,
            text_file("last.txt", "needle\n"),
            "needle",
            &mut bytes,
        );
        assert!(result.truncated);
        assert_eq!(result.files.len(), 1);
    }

    #[test]
    fn search_limits_the_combined_snippet_bytes() {
        let text = "needle".to_owned() + &"x".repeat(MAX_CONTENT - 6);
        let mut result = SearchResult::default();
        let mut bytes = 0;
        append_search_file(
            &mut result,
            text_file("full.txt", &text),
            "needle",
            &mut bytes,
        );
        assert_eq!(bytes, MAX_CONTENT);
        assert!(!result.truncated);
        append_search_file(
            &mut result,
            text_file("extra.txt", "needle"),
            "needle",
            &mut bytes,
        );
        assert!(result.truncated);
        assert_eq!(result.files.len(), 1);
    }
}
