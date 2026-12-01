use super::{Error, Git, types::*};

/// Commit listing bounds `--skip` to a signed 32-bit integer; both `rev-list
/// --count` and `log --skip` walk the whole history, so a page costs the same
/// as a full walk.
const MAX_OFFSET: usize = i32::MAX as usize;

impl Git {
    /// One page of the topological history under `query.revision`; the total
    /// count and the page are two separate `git` walks over that history.
    pub async fn commits(&self, query: CommitsQuery) -> Result<History, Error> {
        if !(1..=100).contains(&query.limit) {
            return Err(Error::Invalid("limit must be between 1 and 100".into()));
        }
        // `git log --skip` parses a signed 32-bit integer and fails with exit
        // 128 above it, so reject the offset instead of turning it into a 500.
        if query.offset > MAX_OFFSET {
            return Err(Error::Invalid(format!(
                "offset must be between 0 and {MAX_OFFSET}"
            )));
        }
        let Some(revision) = self.commit_at(&query.revision).await? else {
            return Ok(History {
                commits: Vec::new(),
                has_more: false,
                total: 0,
            });
        };
        let skip = query.offset.to_string();
        let max_count = (query.limit + 1).to_string();
        let count_args = ["rev-list", "--count", "--end-of-options", &revision];
        let log_args = [
            "log",
            "--date-order",
            "--skip",
            &skip,
            "--max-count",
            &max_count,
            "--format=%x00%H%x00%an%x00%ct%x00%P%x00%B",
            "--end-of-options",
            &revision,
        ];
        let (count, output) = tokio::try_join!(self.capture(&count_args), self.capture(&log_args))?;
        let total = std::str::from_utf8(count.trim_ascii())
            .map_err(|_| Error::Unsupported("Git commit count is not UTF-8".into()))?
            .parse()
            .map_err(|_| Error::Unsupported("Git commit count is malformed".into()))?;
        let mut commits = parse_commit_details(&output)?;
        let has_more = commits.len() > query.limit;
        commits.truncate(query.limit);
        Ok(History {
            commits,
            has_more,
            total,
        })
    }
}

/// Parse `log --date-order --format` records: NUL-prefixed records of id,
/// author, committer time, parents, and the raw message (terminated by Git's
/// record newline).
fn parse_commit_details(output: &[u8]) -> Result<Vec<CommitInfo>, Error> {
    let mut fields = output.split(|&byte| byte == 0);
    if fields.next().is_none_or(|field| !field.is_empty()) {
        return Err(malformed());
    }
    let mut commits = Vec::new();
    while let Some(id) = fields.next() {
        let author = fields.next().ok_or_else(malformed)?;
        let time = fields.next().ok_or_else(malformed)?;
        let parents = fields.next().ok_or_else(malformed)?;
        let message = fields.next().ok_or_else(malformed)?;
        let id = id.trim_ascii();
        if id.len() < 7 || !id.iter().all(u8::is_ascii_hexdigit) {
            return Err(malformed());
        }
        let id = String::from_utf8_lossy(id).into_owned();
        let short_id = id[..7].to_owned();
        let time: i64 = std::str::from_utf8(time)
            .map_err(|_| Error::Unsupported("Git commit time is not UTF-8".into()))?
            .parse()
            .map_err(|_| Error::Unsupported("Git commit time is malformed".into()))?;
        let message = strip_record_newline(message);
        let summary = message.lines().next().unwrap_or("").to_owned();
        commits.push(CommitInfo {
            id,
            short_id,
            summary,
            message,
            author: String::from_utf8_lossy(author).into_owned(),
            time,
            parents: std::str::from_utf8(parents)
                .map_err(|_| Error::Unsupported("Git commit parents are not UTF-8".into()))?
                .split(' ')
                .filter(|parent| !parent.is_empty())
                .map(str::to_owned)
                .collect(),
        });
    }
    Ok(commits)
}

fn malformed() -> Error {
    Error::Unsupported("Git commit output is malformed".into())
}

/// Git appends a record newline after `%B`; strip exactly that one. The
/// message is display text, so non-UTF-8 bytes become replacement characters
/// instead of failing the whole history page.
fn strip_record_newline(message: &[u8]) -> String {
    let message = message.strip_suffix(b"\n").unwrap_or(message);
    String::from_utf8_lossy(message).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const ID_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn record(id: &str, author: &str, time: &str, parents: &str, message: &str) -> Vec<u8> {
        // Git terminates every record with a newline after the format output.
        format!("\0{id}\0{author}\0{time}\0{parents}\0{message}\n").into_bytes()
    }

    #[test]
    fn commit_records_keep_message_and_split_parents() {
        let output = record(
            ID_A,
            "A U Thor",
            "1700000000",
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb cccccccccccccccccccccccccccccccccccccccc",
            "subject line\n\nbody\n",
        );
        let commit = &parse_commit_details(&output).unwrap()[0];
        assert_eq!(commit.id, ID_A);
        assert_eq!(commit.short_id, "aaaaaaa");
        assert_eq!(commit.summary, "subject line");
        assert_eq!(commit.message, "subject line\n\nbody\n");
        assert_eq!(commit.author, "A U Thor");
        assert_eq!(commit.time, 1700000000);
        assert_eq!(commit.parents.len(), 2);
    }

    #[test]
    fn records_keep_git_order_across_a_page() {
        let mut output = record(ID_A, "t", "1", "", "first");
        output.extend(record(ID_B, "t", "2", ID_A, "second"));
        let commits = parse_commit_details(&output).unwrap();
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0].id, ID_A);
        assert_eq!(commits[0].message, "first");
        assert!(commits[0].parents.is_empty());
        assert_eq!(commits[1].id, ID_B);
        assert_eq!(commits[1].parents, vec![ID_A.to_owned()]);
    }

    #[test]
    fn empty_output_has_no_commits() {
        assert!(parse_commit_details(b"").unwrap().is_empty());
    }

    #[tokio::test]
    async fn offsets_beyond_the_git_skip_limit_are_rejected_before_git_runs() {
        let git = Git::open("/no-repository");
        let result = git
            .commits(CommitsQuery {
                revision: "HEAD".into(),
                offset: MAX_OFFSET + 1,
                limit: 50,
            })
            .await;
        assert!(matches!(result, Err(Error::Invalid(_))));
    }

    #[test]
    fn root_commits_have_no_parents_and_bare_messages_keep_their_newline() {
        let output = record(
            "1111111111111111111111111111111111111111",
            "t",
            "1",
            "",
            "root",
        );
        let commit = &parse_commit_details(&output).unwrap()[0];
        assert!(commit.parents.is_empty());
        assert_eq!(commit.message, "root");
        assert_eq!(commit.summary, "root");
    }

    #[test]
    fn malformed_records_fail_loudly() {
        let no_leading_nul = record(ID_A, "t", "1", "", "m")[1..].to_vec();
        let truncated = format!("\0{ID_A}\0t\0").into_bytes();
        let dangling_field = format!("\0{ID_A}\0t\0\0\0m\n\0").into_bytes();
        for output in [
            no_leading_nul,
            truncated,
            dangling_field,
            record(
                "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
                "t",
                "1",
                "",
                "m",
            ),
            record("abc", "t", "1", "", "m"),
            record(ID_A, "t", "not-a-time", "", "m"),
        ] {
            assert!(parse_commit_details(&output).is_err());
        }
    }

    #[test]
    fn non_utf8_metadata_becomes_replacement_characters() {
        let mut output = record(ID_A, "t", "1", "", "m");
        output[42] = 0xff; // corrupt the first author byte
        let commit = &parse_commit_details(&output).unwrap()[0];
        assert_eq!(commit.author, "\u{fffd}");
    }

    #[test]
    fn non_utf8_messages_become_replacement_characters() {
        let mut output = record(ID_A, "t", "1", "", "m");
        output[47] = 0xff; // corrupt the first message byte
        let commit = &parse_commit_details(&output).unwrap()[0];
        assert_eq!(commit.message, "\u{fffd}");
        assert_eq!(commit.summary, "\u{fffd}");
    }
}
