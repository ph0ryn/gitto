use super::{Error, Git};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

/// One completed `git` invocation.
pub(crate) struct Output {
    pub status: i32,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

impl Output {
    pub fn ok(&self) -> bool {
        self.status == 0
    }
}

fn plain_message(stderr: &str) -> String {
    stderr
        .trim()
        .lines()
        .last()
        .unwrap_or_default()
        .trim()
        .to_owned()
}

/// Map an unexpected `git` failure to an error; unexpected failures are 500s.
pub(crate) fn failure(stderr: &str) -> Error {
    Error::Git(plain_message(stderr))
}

/// Revision resolution failures: ambiguous input is a request error, missing
/// revisions act like missing resources.
pub(crate) fn classify_revision(stderr: &str) -> Error {
    let message = plain_message(stderr);
    if stderr.contains("ambiguous argument") {
        Error::Invalid(message)
    } else {
        Error::NotFound(message)
    }
}

/// Pipelines shared by the capture helpers: read stdout and stderr concurrently
/// so a large child output cannot deadlock on full pipes.
struct Pipes {
    stdout: BufReader<tokio::process::ChildStdout>,
    stderr: tokio::task::JoinHandle<String>,
}

async fn pipes(child: &mut tokio::process::Child) -> Pipes {
    let stdout = BufReader::new(child.stdout.take().expect("stdout is piped"));
    let stderr = child.stderr.take().expect("stderr is piped");
    Pipes {
        stdout,
        stderr: tokio::spawn(async move {
            let mut bytes = Vec::new();
            let mut pipe = stderr;
            let _ = pipe.read_to_end(&mut bytes).await;
            String::from_utf8_lossy(&bytes).into_owned()
        }),
    }
}

/// Environment variables that would point `git` at another repository, object
/// store, or index than the worktree this handle was opened for.
const REMOVED_ENV: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_GRAFT_FILE",
    "GIT_SHALLOW_FILE",
    "GIT_REPLACE_REF_BASE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_CEILING_DIRECTORIES",
    "GIT_CONFIG",
];

/// `GIT_CONFIG_*` names present in the daemon's own environment: the family is
/// generated per invocation, so it is collected once instead of on every
/// command.
fn config_env_names() -> &'static [std::ffi::OsString] {
    static NAMES: std::sync::OnceLock<Vec<std::ffi::OsString>> = std::sync::OnceLock::new();
    NAMES.get_or_init(|| {
        std::env::vars_os()
            .map(|(name, _)| name)
            .filter(|name| name.to_string_lossy().starts_with("GIT_CONFIG_"))
            .collect()
    })
}

impl Git {
    /// Build one read-only `git` invocation in the repository. The environment
    /// is isolated so a shared daemon never reads another repository's objects
    /// or configuration, and paths from the API are always literal names.
    fn command(&self, args: &[&str]) -> tokio::process::Command {
        let mut command = tokio::process::Command::new("git");
        command
            .arg("-c")
            .arg("core.quotepath=false")
            .args(args)
            .current_dir(self.root())
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_LITERAL_PATHSPECS", "1")
            // Never fetch missing objects from a partial clone's promisor.
            .env("GIT_NO_LAZY_FETCH", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for name in REMOVED_ENV {
            command.env_remove(name);
        }
        // `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_*`, and the
        // config file overrides form a family of generated names.
        for name in config_env_names() {
            command.env_remove(name);
        }
        command
    }

    /// Run `git` and collect its output; nonzero exits are the caller's problem.
    pub(crate) async fn output(&self, args: &[&str]) -> Result<Output, Error> {
        let mut child = self.command(args).spawn()?;
        let mut pipes = pipes(&mut child).await;
        let mut stdout = Vec::new();
        pipes.stdout.read_to_end(&mut stdout).await?;
        let status = child.wait().await?;
        Ok(Output {
            status: status.code().unwrap_or(-1),
            stdout,
            stderr: pipes.stderr.await.unwrap_or_default(),
        })
    }

    /// Run `git` expecting success; failures become `Error::Git`.
    pub(crate) async fn capture(&self, args: &[&str]) -> Result<Vec<u8>, Error> {
        let output = self.output(args).await?;
        if output.ok() {
            Ok(output.stdout)
        } else {
            Err(failure(&output.stderr))
        }
    }

    /// Run `git`, feed `stdin`, and collect its output; `ok` statuses count as
    /// success (batch commands report missing objects on stdout instead).
    pub(crate) async fn output_with_stdin(
        &self,
        args: &[&str],
        stdin: Vec<u8>,
        ok: &[i32],
    ) -> Result<Output, Error> {
        let mut command = self.command(args);
        command.stdin(Stdio::piped());
        let mut child = command.spawn()?;
        let mut pipes = pipes(&mut child).await;
        let mut stdin_pipe = child.stdin.take().expect("stdin is piped");
        let write_task = tokio::spawn(async move {
            let _ = stdin_pipe.write_all(&stdin).await;
            let _ = stdin_pipe.flush().await;
        });
        let mut stdout = Vec::new();
        pipes.stdout.read_to_end(&mut stdout).await?;
        write_task.await.unwrap_or_default();
        let status = child.wait().await?;
        let output = Output {
            status: status.code().unwrap_or(-1),
            stdout,
            stderr: pipes.stderr.await.unwrap_or_default(),
        };
        if ok.contains(&output.status) {
            Ok(output)
        } else {
            Err(failure(&output.stderr))
        }
    }

    /// Spawn `git` for incremental line-by-line consumption of stdout. Dropping
    /// the stream cancels the process (`kill_on_drop`).
    pub(crate) async fn stream(&self, args: &[&str]) -> Result<LineStream, Error> {
        let mut child = self.command(args).spawn()?;
        let reader = BufReader::new(child.stdout.take().expect("stdout is piped"));
        let stderr = child.stderr.take().expect("stderr is piped");
        let stderr = tokio::spawn(async move {
            let mut bytes = Vec::new();
            let mut pipe = stderr;
            let _ = pipe.read_to_end(&mut bytes).await;
            String::from_utf8_lossy(&bytes).into_owned()
        });
        Ok(LineStream {
            child,
            reader,
            stderr,
            pending: None,
        })
    }

    /// `git cat-file --batch` for one object spec: the size is always reported,
    /// and content is only read when it fits `max`; larger objects cancel the
    /// process instead of allocating. `None` for specs that do not resolve to a
    /// blob.
    pub(crate) async fn cat_blob(
        &self,
        spec: &str,
        max: usize,
    ) -> Result<Option<(u64, Option<Vec<u8>>)>, Error> {
        let mut command = self.command(&["cat-file", "--batch"]);
        command.stdin(Stdio::piped());
        let mut child = command.spawn()?;
        let mut pipes = pipes(&mut child).await;
        {
            let mut stdin_pipe = child.stdin.take().expect("stdin is piped");
            stdin_pipe.write_all(spec.as_bytes()).await?;
            stdin_pipe.write_all(b"\n").await?;
            stdin_pipe.flush().await?;
        }
        let mut header = String::new();
        pipes.stdout.read_line(&mut header).await?;
        // `cat-file --batch` echoes the resolved object id, not the spec, and
        // reports missing objects as `<spec> missing`.
        let mut fields = header.trim_end().split(' ');
        let resolves = fields.next().is_some() && fields.next() == Some("blob");
        let size: Option<u64> = fields.next().and_then(|size| size.parse().ok());
        let Some(size) = size.filter(|_| resolves) else {
            let _ = child.kill().await;
            child.wait().await?;
            return Ok(None);
        };
        if size > max as u64 {
            let _ = child.kill().await;
            child.wait().await?;
            return Ok(Some((size, None)));
        }
        let mut content = vec![0; size as usize];
        pipes.stdout.read_exact(&mut content).await?;
        let status = child.wait().await?;
        if status.code() != Some(0) {
            return Err(Error::Unsupported("Git object could not be read".into()));
        }
        Ok(Some((size, Some(content))))
    }
}

/// Incremental stdout reader for one spawned `git` process.
pub(crate) struct LineStream {
    child: tokio::process::Child,
    reader: BufReader<tokio::process::ChildStdout>,
    stderr: tokio::task::JoinHandle<String>,
    pending: Option<Vec<u8>>,
}

/// One stdout line read by `LineStream::next_line`.
pub(crate) enum Line {
    /// A complete line, including its trailing newline.
    Content(Vec<u8>),
    /// A line longer than the caller's cap; the rest was drained so the stream
    /// stays line-aligned.
    Overlong,
}

impl LineStream {
    /// Next stdout line (bytes include the newline), buffering at most `max`
    /// bytes; `None` at end of stream. A longer line is drained without being
    /// kept, so one huge minified file cannot allocate its full width.
    pub(crate) async fn next_line(&mut self, max: usize) -> Result<Option<Line>, Error> {
        if let Some(line) = self.pending.take() {
            return Ok(Some(Line::Content(line)));
        }
        let mut line = Vec::new();
        let mut overlong = false;
        loop {
            let buffer = self.reader.fill_buf().await?;
            if buffer.is_empty() {
                break;
            }
            let end = buffer
                .iter()
                .position(|&byte| byte == b'\n')
                .map_or(buffer.len(), |index| index + 1);
            if !overlong {
                if line.len() + end > max {
                    overlong = true;
                    line = Vec::new();
                } else {
                    line.extend_from_slice(&buffer[..end]);
                }
            }
            let complete = buffer.get(end - 1) == Some(&b'\n');
            self.reader.consume(end);
            if complete {
                break;
            }
        }
        if line.is_empty() && !overlong {
            return Ok(None);
        }
        Ok(Some(if overlong {
            Line::Overlong
        } else {
            Line::Content(line)
        }))
    }

    /// Put back one line, making it the next one returned.
    pub(crate) fn push_back(&mut self, line: Vec<u8>) {
        self.pending = Some(line);
    }

    /// Wait for the process to finish; statuses outside `ok` are failures
    /// (for example `diff --no-index` reports differences with exit 1).
    pub(crate) async fn wait_ok(mut self, ok: &[i32]) -> Result<(), Error> {
        let status = self.child.wait().await?;
        let stderr = self.stderr.await.unwrap_or_default();
        if !ok.contains(&status.code().unwrap_or(-1)) {
            return Err(failure(&stderr));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revision_failures_split_between_ambiguous_and_missing() {
        assert!(matches!(
            classify_revision("fatal: ambiguous argument 'x': unknown revision"),
            Error::Invalid(_)
        ));
        assert!(matches!(
            classify_revision("fatal: Needed a single revision"),
            Error::NotFound(_)
        ));
        assert!(matches!(failure("fatal: bad object"), Error::Git(_)));
    }

    #[test]
    fn plain_message_keeps_the_last_git_line() {
        assert_eq!(plain_message("warning: hi\nfatal: boom\n"), "fatal: boom");
    }

    #[test]
    fn commands_isolate_the_repository_and_take_literal_paths() {
        let command = Git::open(".").command(&["status"]);
        let envs: Vec<(String, Option<String>)> = command
            .as_std()
            .get_envs()
            .map(|(name, value)| {
                (
                    name.to_string_lossy().into_owned(),
                    value.map(|value| value.to_string_lossy().into_owned()),
                )
            })
            .collect();
        let value = |name: &str| {
            envs.iter()
                .find(|(key, _)| key == name)
                .and_then(|(_, value)| value.clone())
        };
        assert_eq!(value("GIT_OPTIONAL_LOCKS").as_deref(), Some("0"));
        assert_eq!(value("GIT_LITERAL_PATHSPECS").as_deref(), Some("1"));
        assert_eq!(value("GIT_NO_LAZY_FETCH").as_deref(), Some("1"));
        for name in REMOVED_ENV {
            assert!(
                envs.iter()
                    .any(|(key, value)| key == name && value.is_none()),
                "{name} is not removed"
            );
        }
    }
}
