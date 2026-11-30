use super::{Error, Git, types::*};

impl Git {
    /// One page of the topological history under `query.revision`, counted with
    /// `rev-list --count` so a page does not walk the whole history.
    pub async fn commits(&self, query: CommitsQuery) -> Result<History, Error> {
        if !(1..=100).contains(&query.limit) {
            return Err(Error::Invalid("limit must be between 1 and 100".into()));
        }
        let Some(revision) = self.commit_at(&query.revision).await? else {
            return Ok(History {
                commits: Vec::new(),
                has_more: false,
                total: 0,
            });
        };
        let count = self
            .capture(&["rev-list", "--count", "--end-of-options", &revision])
            .await?;
        let total = std::str::from_utf8(count.trim_ascii())
            .map_err(|_| Error::Unsupported("Git commit count is not UTF-8".into()))?
            .parse()
            .map_err(|_| Error::Unsupported("Git commit count is malformed".into()))?;
        let skip = query.offset.to_string();
        let max_count = (query.limit + 1).to_string();
        let ids = self
            .capture(&[
                "rev-list",
                "--date-order",
                "--skip",
                &skip,
                "--max-count",
                &max_count,
                "--end-of-options",
                &revision,
            ])
            .await?;
        let mut ids: Vec<String> = std::str::from_utf8(&ids)
            .map_err(|_| Error::Unsupported("Git commit list is not UTF-8".into()))?
            .lines()
            .map(str::to_owned)
            .collect();
        let has_more = ids.len() > query.limit;
        ids.truncate(query.limit);
        let commits = if ids.is_empty() {
            Vec::new()
        } else {
            self.commit_details(&ids).await?
        };
        Ok(History {
            commits,
            has_more,
            total,
        })
    }

    /// Load commit metadata for explicit ids, preserving their order.
    async fn commit_details(&self, ids: &[String]) -> Result<Vec<CommitInfo>, Error> {
        let mut args: Vec<&str> = vec![
            "log",
            "--no-walk=unsorted",
            "--format=%x00%H%x00%an%x00%ct%x00%P%x00%B",
            "--end-of-options",
        ];
        args.extend(ids.iter().map(String::as_str));
        let output = self.capture(&args).await?;
        parse_commit_details(&output, ids)
    }
}

/// Parse `log --format` records: NUL-prefixed records of id, author, committer
/// time, parents, and the raw message (terminated by Git's record newline).
fn parse_commit_details(output: &[u8], ids: &[String]) -> Result<Vec<CommitInfo>, Error> {
    let mut fields = output.split(|&byte| byte == 0);
    if !fields.next().is_none_or(|field| field.is_empty()) {
        return Err(Error::Unsupported("Git commit output is malformed".into()));
    }
    let mut commits = Vec::new();
    for expected in ids {
        let id_field = fields.next().unwrap_or_default();
        let author = fields.next().unwrap_or_default();
        let time = fields.next().unwrap_or_default();
        let parents = fields.next().unwrap_or_default();
        let message = fields.next().unwrap_or_default();
        if id_field.trim_ascii() != expected.as_bytes() {
            return Err(Error::Unsupported("Git commit output is malformed".into()));
        }
        let id = String::from_utf8_lossy(id_field.trim_ascii()).into_owned();
        let time: i64 = std::str::from_utf8(time)
            .map_err(|_| Error::Unsupported("Git commit time is not UTF-8".into()))?
            .parse()
            .map_err(|_| Error::Unsupported("Git commit time is malformed".into()))?;
        let message = strip_record_newline(message)?;
        let summary = message.lines().next().unwrap_or("").to_owned();
        commits.push(CommitInfo {
            id: id.clone(),
            short_id: id[..7].to_owned(),
            summary,
            message,
            author: super::utf8(author)?.to_owned(),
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

/// Git appends a record newline after `%B`; strip exactly that one.
fn strip_record_newline(message: &[u8]) -> Result<String, Error> {
    let message = message.strip_suffix(b"\n").unwrap_or(message);
    super::utf8(message).map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(id: &str, author: &str, time: &str, parents: &str, message: &str) -> Vec<u8> {
        format!("\0{id}\0{author}\0{time}\0{parents}\0{message}").into_bytes()
    }

    #[test]
    fn commit_records_keep_message_and_split_parents() {
        let mut output = record(
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "A U Thor",
            "1700000000",
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb cccccccccccccccccccccccccccccccccccccccc",
            "subject line\n\nbody\n",
        );
        // Git terminates every record with a newline after the format output.
        output.push(b'\n');
        let ids = ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned()];
        let commit = &parse_commit_details(&output, &ids).unwrap()[0];
        assert_eq!(commit.id, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        assert_eq!(commit.short_id, "aaaaaaa");
        assert_eq!(commit.summary, "subject line");
        assert_eq!(commit.message, "subject line\n\nbody\n");
        assert_eq!(commit.author, "A U Thor");
        assert_eq!(commit.time, 1700000000);
        assert_eq!(commit.parents.len(), 2);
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
        let ids = ["1111111111111111111111111111111111111111".to_owned()];
        let commit = &parse_commit_details(&output, &ids).unwrap()[0];
        assert!(commit.parents.is_empty());
        assert_eq!(commit.message, "root");
        assert_eq!(commit.summary, "root");
    }

    #[test]
    fn mismatched_ids_fail_loudly() {
        let output = record(
            "2222222222222222222222222222222222222222",
            "t",
            "1",
            "",
            "m",
        );
        let ids = ["3333333333333333333333333333333333333333".to_owned()];
        assert!(parse_commit_details(&output, &ids).is_err());
    }

    #[test]
    fn non_utf8_metadata_is_rejected() {
        let ids = ["4444444444444444444444444444444444444444".to_owned()];
        let mut output = record(&ids[0], "t", "1", "", "m");
        output[42] = 0xff; // corrupt the first author byte
        assert!(parse_commit_details(&output, &ids).is_err());
    }
}
