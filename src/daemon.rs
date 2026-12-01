//! The CLI side of the shared daemon: the stable per-user runtime namespace, the private
//! Unix-socket control client, daemon startup, and bounded shutdown.
//!
//! One daemon serves every repository of the current user. Its control surface is a private
//! Unix socket inside a `0700` directory, so no token or HTTP authorization is needed: only
//! processes of the same user can reach the socket.

use std::{
    error::Error,
    fs::{self, File, OpenOptions, TryLockError},
    io::{self, Write},
    os::unix::fs::{FileTypeExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Child, Command as Process, Stdio},
    time::{Duration, Instant},
};

use tokio::{
    io::BufReader,
    net::{UnixListener, UnixStream},
    time,
};

use crate::{
    cli::{Cli, DEFAULT_PORT},
    protocol::{self, Command, Health, PROTOCOL, Reply},
    registry::{Registration, RegistrationStatus},
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a control request waits for a daemon that is still starting to publish its socket.
const STARTUP_WAIT: Duration = Duration::from_secs(2);
const STOP_TIMEOUT: Duration = Duration::from_secs(5);
const CHILD_STOP_TIMEOUT: Duration = Duration::from_secs(5);
/// The longest private socket path accepted: Linux allows 107 bytes and macOS 103, so stay
/// below both instead of failing at `bind` with an opaque error.
const MAX_SOCKET_PATH: usize = 100;
/// The per-user directory name inside a runtime root. The numeric user keeps two effective
/// users apart when they share a world-writable root such as `/tmp`.
const NAMESPACE_PREFIX: &str = "gitto-";

/// The files of the current user's private daemon runtime.
#[derive(Clone, Debug)]
pub struct DaemonFiles {
    pub directory: PathBuf,
    pub registry: PathBuf,
    pub socket: PathBuf,
    pub log: PathBuf,
}

impl DaemonFiles {
    pub(crate) fn in_directory(directory: PathBuf) -> Self {
        Self {
            registry: directory.join("registry.json"),
            socket: directory.join("daemon.sock"),
            log: directory.join("server.log"),
            directory,
        }
    }
}

/// Held for the daemon's whole lifetime. Releasing it is the proof that the daemon exited.
pub struct CacheLock {
    _file: File,
}

fn effective_user() -> u32 {
    #[cfg(unix)]
    // SAFETY: geteuid has no preconditions or memory effects.
    let user = unsafe { libc::geteuid() };
    #[cfg(not(unix))]
    let user = 0;
    user
}

fn namespace_name() -> String {
    format!("{NAMESPACE_PREFIX}{}", effective_user())
}

/// The per-user temporary directory the system chose, independently of `TMPDIR`.
#[cfg(target_os = "macos")]
fn darwin_user_temp_directory() -> Option<PathBuf> {
    // `_CS_DARWIN_USER_TEMP_DIR` names the per-user temporary directory from confstr(3); it is
    // stable for the login session and is not derived from the caller's environment.
    let length = unsafe { libc::confstr(libc::_CS_DARWIN_USER_TEMP_DIR, std::ptr::null_mut(), 0) };
    if length == 0 {
        return None;
    }
    let mut buffer = vec![0_u8; length];
    let written = unsafe {
        libc::confstr(
            libc::_CS_DARWIN_USER_TEMP_DIR,
            buffer.as_mut_ptr().cast(),
            buffer.len(),
        )
    };
    if written == 0 || written > length {
        return None;
    }
    // confstr returns the size including the trailing NUL.
    let path = std::str::from_utf8(buffer.get(..written.checked_sub(1)?)?).ok()?;
    let path = PathBuf::from(path);
    path.is_absolute().then_some(path)
}

/// Runtime roots in preference order. Every candidate is stable for the effective user and
/// none of them derives from `TMPDIR`, so two invocations with different temporary
/// directories (or different `--port` values) always meet in the same namespace.
fn runtime_root_candidates() -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let mut roots = Vec::new();
        if let Some(directory) = darwin_user_temp_directory() {
            roots.push(directory);
        }
        roots.push(PathBuf::from("/tmp"));
        roots
    }
    #[cfg(not(target_os = "macos"))]
    {
        // A single fixed root prevents login sessions, services, and shells from
        // choosing different namespaces for the same effective user.
        vec![PathBuf::from("/tmp")]
    }
}

fn usable_runtime_root(root: &Path) -> bool {
    root.is_absolute() && fs::metadata(root).is_ok_and(|metadata| metadata.is_dir())
}

/// The stable runtime root for the effective user. Choosing it creates nothing, so read-only
/// commands never leave a runtime directory behind.
fn runtime_root() -> io::Result<PathBuf> {
    let mut rejected = Vec::new();
    for root in runtime_root_candidates() {
        if !usable_runtime_root(&root) {
            rejected.push(format!("{} is not a directory", root.display()));
            continue;
        }
        let socket = root.join(namespace_name()).join("daemon.sock");
        if let Err(error) = check_socket_path(&socket) {
            rejected.push(error.to_string());
            continue;
        }
        return Ok(root);
    }
    Err(io::Error::other(format!(
        "No usable per-user runtime directory for the gitto daemon: {}",
        rejected.join("; ")
    )))
}

/// Create the private runtime namespace of the current user.
pub fn daemon_files() -> io::Result<DaemonFiles> {
    daemon_files_in(runtime_root()?)
}

fn daemon_files_in(runtime_root: PathBuf) -> io::Result<DaemonFiles> {
    if !runtime_root.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "The gitto runtime directory must be an absolute path",
        ));
    }
    let files = DaemonFiles::in_directory(runtime_root.join(namespace_name()));
    // Fail before a daemon is spawned or a directory is created: an unusable socket path
    // cannot be fixed by retrying.
    check_socket_path(&files.socket)?;
    let mut directory = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    match directory.create(&files.directory) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    private_directory(&files.directory)?;
    Ok(files)
}

/// Open the runtime namespace without creating anything. `--list` and `--kill` must not leave
/// a runtime directory behind for a user who never ran a daemon.
fn existing_daemon_files() -> io::Result<Option<DaemonFiles>> {
    existing_daemon_files_in(&runtime_root()?)
}

fn existing_daemon_files_in(runtime_root: &Path) -> io::Result<Option<DaemonFiles>> {
    let directory = runtime_root.join(namespace_name());
    match fs::symlink_metadata(&directory) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "The gitto runtime namespace must be a directory, not a symbolic link",
            ));
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    }
    private_directory(&directory)?;
    Ok(Some(DaemonFiles::in_directory(directory)))
}

fn private_directory(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "The gitto runtime namespace must be a directory, not a symbolic link",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid has no preconditions or memory effects.
        if metadata.uid() != unsafe { libc::geteuid() } {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "The gitto runtime namespace must be owned by the current user",
            ));
        }
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn private_file(path: &Path, append: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).append(append);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid has no preconditions or memory effects.
        if file.metadata()?.uid() != unsafe { libc::geteuid() } {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Gitto runtime files must be owned by the current user",
            ));
        }
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    Ok(file)
}

/// Try to become the one daemon of this user. `None` means another process owns the runtime.
pub fn daemon_lock(files: &DaemonFiles) -> io::Result<Option<CacheLock>> {
    let file = private_file(&files.directory.join("daemon.lock"), false)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(CacheLock { _file: file })),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error),
    }
}

/// Whether a live process currently holds the private runtime.
fn lock_is_held(files: &DaemonFiles) -> io::Result<bool> {
    Ok(daemon_lock(files)?.is_none())
}

async fn startup_lock(files: &DaemonFiles) -> io::Result<CacheLock> {
    startup_lock_with(files, STARTUP_TIMEOUT).await
}

/// Serialize the CLI processes that start the daemon, so one spawn wins and the others wait.
async fn startup_lock_with(files: &DaemonFiles, timeout: Duration) -> io::Result<CacheLock> {
    let path = files.directory.join("startup.lock");
    tokio::task::spawn_blocking(move || {
        let file = private_file(&path, false)?;
        lock_startup(file, timeout)
    })
    .await?
}

fn lock_startup(file: File, timeout: Duration) -> io::Result<CacheLock> {
    let deadline = Instant::now() + timeout;
    let mut announced = false;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(CacheLock { _file: file }),
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                if !announced {
                    // One line is enough: the wait is bounded and the caller is a terminal.
                    eprintln!("gitto: waiting for another gitto process to start the daemon");
                    announced = true;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(TryLockError::WouldBlock) => {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "Timed out waiting for another gitto process to release the daemon startup lock",
                ));
            }
            Err(TryLockError::Error(error)) => return Err(error),
        }
    }
}

/// Remove the live control socket. Only the lock owner may unlink it, so a CLI can never
/// remove an endpoint that a newer daemon just bound.
pub fn remove_control_socket(files: &DaemonFiles, _owner: &CacheLock) {
    let _ = fs::remove_file(&files.socket);
}

/// A bound Unix socket that can be repaired after the runtime directory was cleaned.
pub struct ControlSocket {
    listener: UnixListener,
    path: PathBuf,
}

impl ControlSocket {
    /// Bind the private control socket. The lock owner is the only process allowed to replace
    /// a leftover socket path, so a starting daemon cannot displace a live one.
    pub fn bind(files: &DaemonFiles, _owner: &CacheLock) -> io::Result<Self> {
        check_socket_path(&files.socket)?;
        remove_stale_socket(&files.socket)?;
        Self::listen(files.socket.clone())
    }

    fn listen(path: PathBuf) -> io::Result<Self> {
        let listener = UnixListener::bind(&path)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        Ok(Self { listener, path })
    }

    pub async fn accept(&self) -> io::Result<UnixStream> {
        self.listener.accept().await.map(|(stream, _)| stream)
    }

    /// Re-bind when the socket file disappeared while this daemon kept serving, so the daemon
    /// stays reachable without a restart. Returns whether it rebound.
    pub fn refresh(&mut self) -> io::Result<bool> {
        match fs::symlink_metadata(&self.path) {
            Ok(metadata) if metadata.file_type().is_socket() => Ok(false),
            Ok(_) => {
                remove_stale_socket(&self.path)?;
                *self = Self::listen(self.path.clone())?;
                Ok(true)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                *self = Self::listen(self.path.clone())?;
                Ok(true)
            }
            Err(error) => Err(error),
        }
    }
}

fn check_socket_path(path: &Path) -> io::Result<()> {
    let length = path.as_os_str().as_encoded_bytes().len();
    if length >= MAX_SOCKET_PATH {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "The gitto control socket path is {length} bytes, but gitto keeps it under {MAX_SOCKET_PATH} bytes because Unix sockets limit the path length: {}",
                path.display()
            ),
        ));
    }
    Ok(())
}

fn remove_stale_socket(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "The gitto control socket path is a directory: {}",
                path.display()
            ),
        )),
        Ok(_) => fs::remove_file(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

#[derive(Debug, thiserror::Error)]
enum ControlError {
    #[error("No gitto daemon is running")]
    Offline,
    #[error("{0}")]
    Failed(String),
}

impl ControlError {
    fn connect(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::NotFound
            | io::ErrorKind::ConnectionRefused
            | io::ErrorKind::ConnectionReset => Self::Offline,
            _ => Self::Failed(error.to_string()),
        }
    }

    fn transport(error: protocol::MessageError) -> Self {
        match error {
            protocol::MessageError::Closed => Self::Offline,
            other => Self::Failed(other.to_string()),
        }
    }
}

/// Send one command over the private socket and read the daemon's reply.
async fn request(
    files: &DaemonFiles,
    command: &Command,
) -> std::result::Result<Reply, ControlError> {
    let path = files.socket.clone();
    let exchange = async {
        let stream = UnixStream::connect(&path)
            .await
            .map_err(ControlError::connect)?;
        let (read, mut write) = stream.into_split();
        protocol::write_message(&mut write, command)
            .await
            .map_err(|error| ControlError::Failed(error.to_string()))?;
        let mut reader = BufReader::new(read);
        protocol::read_message::<_, Reply>(&mut reader)
            .await
            .map_err(ControlError::transport)
    };
    time::timeout(REQUEST_TIMEOUT, exchange)
        .await
        .map_err(|_| ControlError::Failed("The gitto control request timed out".to_owned()))?
}

async fn probe(files: &DaemonFiles) -> std::result::Result<Option<Health>, ControlError> {
    let reply = match request(files, &Command::Health).await {
        Ok(reply) => reply,
        Err(ControlError::Offline) => return Ok(None),
        Err(error) => return Err(error),
    };
    match reply {
        Reply::Health { health } => Ok(Some(health)),
        Reply::Error { error } => Err(ControlError::Failed(error)),
        other => Err(ControlError::Failed(format!(
            "The gitto daemon sent an unexpected reply: {other:?}"
        ))),
    }
}

/// The listener port the live daemon reports, when it answers.
pub async fn running_port(files: &DaemonFiles) -> Option<u16> {
    probe(files).await.ok().flatten().map(|health| health.port)
}

fn validate_health(health: &Health) -> Result<()> {
    if health.protocol != PROTOCOL || health.version != env!("CARGO_PKG_VERSION") {
        return Err(format!(
            "Incompatible gitto daemon: protocol {}, version {} (expected protocol {PROTOCOL}, version {}). Stop it with `gitto --kill` and run gitto again.",
            health.protocol,
            health.version,
            env!("CARGO_PKG_VERSION")
        )
        .into());
    }
    Ok(())
}

/// A daemon serves every repository of the user, so an explicit port can only take effect by
/// starting the daemon. Requesting a different port from a running daemon is a clear error
/// rather than a silent second listener.
fn check_requested_port(requested: Option<u16>, running: u16) -> Result<()> {
    match requested {
        Some(port) if port != running => Err(format!(
            "The gitto daemon is already running on port {running}, so --port {port} cannot be applied. Stop it with `gitto --kill`, then start gitto with --port {port}."
        )
        .into()),
        _ => Ok(()),
    }
}

fn spawn_daemon(files: &DaemonFiles, port: u16) -> io::Result<Child> {
    let mut command = Process::new(std::env::current_exe()?);
    command
        .args(["--server", "--port", &port.to_string()])
        .current_dir("/")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(private_file(&files.log, true)?));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: setsid is async-signal-safe and this closure touches no shared state.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    command.spawn()
}

fn daemon_error(files: &DaemonFiles, message: impl std::fmt::Display) -> Box<dyn Error> {
    format!("{message}. See {}", files.log.display()).into()
}

/// Connect to the running daemon, or start one and wait for it to accept control.
async fn ensure_daemon(files: &DaemonFiles, requested: Option<u16>) -> Result<Health> {
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    loop {
        match probe(files).await {
            Ok(Some(health)) => {
                validate_health(&health)?;
                check_requested_port(requested, health.port)?;
                return Ok(health);
            }
            Ok(None) => {}
            // A daemon that owns the socket but cannot answer is not a reason to start a
            // second one; report what happened instead of hiding it.
            Err(error) => return Err(daemon_error(files, error)),
        }
        // Another daemon may be starting or draining its last requests. Wait for it under the
        // same bounded deadline instead of spawning a process that cannot take the lock.
        if !lock_is_held(files)? {
            break;
        }
        if Instant::now() >= deadline {
            return Err(daemon_error(
                files,
                "Timed out waiting for the running gitto daemon to accept control; stop it with `gitto --kill` and retry",
            ));
        }
        time::sleep(Duration::from_millis(50)).await;
    }
    let port = requested.unwrap_or(DEFAULT_PORT);
    let mut child = spawn_daemon(files, port)
        .map_err(|error| daemon_error(files, format!("Could not start gitto: {error}")))?;
    let outcome = wait_until_ready(files, requested, &mut child, deadline).await;
    if outcome.is_err() {
        // Do not leave an unready child behind.
        stop_child(&mut child).await?;
    }
    outcome
}

async fn wait_until_ready(
    files: &DaemonFiles,
    requested: Option<u16>,
    child: &mut Child,
    deadline: Instant,
) -> Result<Health> {
    loop {
        match probe(files).await {
            Ok(Some(health)) => {
                validate_health(&health)?;
                check_requested_port(requested, health.port)?;
                return Ok(health);
            }
            Ok(None) => {}
            Err(error) => return Err(daemon_error(files, error)),
        }
        if let Some(status) = child.try_wait()? {
            // Another process may have started the daemon between our probe and the spawn.
            if let Ok(Some(health)) = probe(files).await {
                validate_health(&health)?;
                check_requested_port(requested, health.port)?;
                return Ok(health);
            }
            return Err(daemon_error(
                files,
                format!("The gitto daemon exited with {status}"),
            ));
        }
        if Instant::now() >= deadline {
            return Err(daemon_error(
                files,
                "Timed out waiting for the gitto daemon to become ready",
            ));
        }
        time::sleep(Duration::from_millis(50)).await;
    }
}

/// Ask the daemon this process spawned to exit before forcing it. Only the child handle we own
/// is signalled: an unreaped child keeps its PID, so the signal cannot reach a reused number.
async fn stop_child(child: &mut Child) -> io::Result<()> {
    if child.try_wait()?.is_some() {
        return Ok(());
    }
    // SAFETY: the PID comes from a child handle owned by this process and not yet reaped.
    if unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let deadline = Instant::now() + CHILD_STOP_TIMEOUT;
    while child.try_wait()?.is_none() {
        if Instant::now() >= deadline {
            break;
        }
        time::sleep(Duration::from_millis(20)).await;
    }
    if child.try_wait()?.is_none() {
        child.kill()?;
        child.wait()?;
    }
    Ok(())
}

/// Connect to a daemon and register `path` without starting one.
async fn register(files: &DaemonFiles, path: PathBuf) -> Result<Registration> {
    match request(files, &Command::Register { path }).await {
        Ok(Reply::Registered { registration }) => Ok(registration),
        Ok(Reply::Error { error }) => Err(daemon_error(files, error)),
        Ok(other) => Err(daemon_error(
            files,
            format!("The gitto daemon sent an unexpected reply: {other:?}"),
        )),
        Err(error) => Err(daemon_error(files, error)),
    }
}

async fn registrations(files: &DaemonFiles) -> Result<Vec<Registration>> {
    match request(files, &Command::List).await {
        Ok(Reply::Registrations { registrations }) => Ok(registrations),
        Ok(Reply::Error { error }) => Err(daemon_error(files, error)),
        Ok(other) => Err(daemon_error(
            files,
            format!("The gitto daemon sent an unexpected reply: {other:?}"),
        )),
        Err(error) => Err(daemon_error(files, error)),
    }
}

/// Ask the daemon to stop, giving a starting daemon a short grace period to publish its
/// socket. `false` means nothing answered the request.
async fn stop_request(files: &DaemonFiles) -> Result<bool> {
    let deadline = Instant::now() + STARTUP_WAIT;
    loop {
        match request(files, &Command::Shutdown).await {
            Ok(Reply::Stopped) => return Ok(true),
            Ok(Reply::Error { error }) => {
                return Err(format!("Could not stop the gitto daemon: {error}").into());
            }
            Ok(other) => {
                return Err(format!("The gitto daemon sent an unexpected reply: {other:?}").into());
            }
            // Offline, or a daemon that never acknowledged; the caller reports either case.
            Err(_) => {}
        }
        if !lock_is_held(files)? || Instant::now() >= deadline {
            return Ok(false);
        }
        time::sleep(Duration::from_millis(50)).await;
    }
}

/// A daemon holds the private runtime lock for its whole lifetime and releases it only after it
/// drained, removed its endpoints, and exited, so a released lock is the proof that a stop
/// request finished.
async fn wait_for_lock_release(files: &DaemonFiles, timeout: Duration) -> io::Result<bool> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(guard) = daemon_lock(files)? {
            drop(guard);
            return Ok(true);
        }
        if Instant::now() >= deadline {
            return Ok(false);
        }
        time::sleep(Duration::from_millis(50)).await;
    }
}

/// Stop the single shared daemon. The daemon owns its endpoints: the CLI only asks, then waits
/// for the owner to release the lock after cleaning up. A daemon that cannot acknowledge the
/// request is reported instead of being signalled by a numeric PID, which the kernel may have
/// reused by the time the signal is sent.
async fn stop_daemon(files: &DaemonFiles) -> Result<()> {
    if !stop_request(files).await? {
        return Err(if lock_is_held(files)? {
            "The gitto daemon is running but did not acknowledge the shutdown request, so it was not stopped and no signal was sent. Retry when it has finished starting, or stop the process manually."
        } else {
            "No gitto daemon is running."
        }
        .into());
    }
    if !wait_for_lock_release(files, STOP_TIMEOUT * 2).await? {
        return Err("The gitto daemon acknowledged the shutdown request but did not exit.".into());
    }
    Ok(())
}

fn registration_url(port: u16, id: &str) -> String {
    format!("http://127.0.0.1:{port}/r/{id}/")
}

fn write_registrations(
    output: &mut impl Write,
    registrations: &[Registration],
    port: u16,
) -> io::Result<()> {
    if registrations.is_empty() {
        writeln!(output, "No registered repositories.")?;
    } else {
        writeln!(output, "URL\tSTATUS\tPATH")?;
        for registration in registrations {
            let status = match registration.status {
                RegistrationStatus::Active => "active",
                RegistrationStatus::Inactive => "inactive",
            };
            writeln!(
                output,
                "{}\t{status}\t{}",
                registration_url(port, &registration.id),
                registration.path.display()
            )?;
        }
    }
    Ok(())
}

pub async fn run(cli: Cli) -> Result<()> {
    if cli.kill {
        let files = existing_daemon_files()?.ok_or("No gitto daemon is running.")?;
        stop_daemon(&files).await?;
        writeln!(io::stdout().lock(), "gitto: stopped the daemon")?;
        return Ok(());
    }
    if cli.list {
        // `--list` reports the live daemon only: with no daemon it says so and starts nothing.
        let Some(files) = existing_daemon_files()? else {
            writeln!(io::stdout().lock(), "No gitto daemon is running.")?;
            return Ok(());
        };
        let Some(health) = probe(&files)
            .await
            .map_err(|error| -> Box<dyn Error> { error.to_string().into() })?
        else {
            writeln!(io::stdout().lock(), "No gitto daemon is running.")?;
            return Ok(());
        };
        validate_health(&health)?;
        let registrations = registrations(&files).await?;
        write_registrations(&mut io::stdout().lock(), &registrations, health.port)?;
        return Ok(());
    }
    // Resolve the path before holding the startup lock: Git discovery can be slow in a large
    // worktree and must not delay another gitto invocation.
    let path = crate::git::discover_repository_root(&cli.path).await?;
    let files = daemon_files()?;
    let startup = startup_lock(&files).await?;
    let health = ensure_daemon(&files, cli.port).await?;
    let registration = register(&files, path).await?;
    drop(startup);
    let url = registration_url(health.port, &registration.id);
    writeln!(io::stdout().lock(), "gitto: {url}")?;
    if !cli.no_open
        && let Err(error) = webbrowser::open(&url)
    {
        eprintln!("gitto: could not open the browser: {error}. Open {url} manually.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    };

    struct TestRoot(PathBuf);

    impl TestRoot {
        fn new() -> Self {
            use std::sync::atomic::{AtomicU64, Ordering};
            static NEXT: AtomicU64 = AtomicU64::new(0);
            // Unix socket paths are limited to 103 bytes on macOS, so these tests use the
            // short shared temporary directory instead of a long per-user one.
            let path = Path::new("/tmp").join(format!(
                "gitto-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        /// The private per-user namespace inside this runtime root.
        fn files(&self) -> DaemonFiles {
            daemon_files_in(self.0.clone()).unwrap()
        }
    }

    impl Drop for TestRoot {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn test_health(port: u16) -> Health {
        Health {
            protocol: PROTOCOL,
            version: env!("CARGO_PKG_VERSION").into(),
            port,
        }
    }

    /// Answer control commands like a running daemon. The fake daemon owns the process lock
    /// and releases it when it is asked to stop, so the caller observes the same "stopped"
    /// condition the real daemon produces.
    async fn spawn_fake_daemon(
        files: &DaemonFiles,
        port: u16,
    ) -> (
        Health,
        Arc<AtomicBool>,
        Arc<Mutex<Option<CacheLock>>>,
        tokio::task::JoinHandle<()>,
    ) {
        let lock = daemon_lock(files).unwrap().unwrap();
        let socket = ControlSocket::bind(files, &lock).unwrap();
        let owner = Arc::new(Mutex::new(Some(lock)));
        let health = test_health(port);
        let stopped = Arc::new(AtomicBool::new(false));
        let observed = stopped.clone();
        let released = owner.clone();
        let served = health.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok(stream) = socket.accept().await else {
                    continue;
                };
                let stopped = observed.clone();
                let released = released.clone();
                let served = served.clone();
                tokio::spawn(async move {
                    let (read, mut write) = stream.into_split();
                    let mut reader = tokio::io::BufReader::new(read);
                    let reply = match protocol::read_message::<_, Command>(&mut reader).await {
                        Ok(Command::Health) => Reply::Health { health: served },
                        Ok(Command::List) => Reply::Registrations {
                            registrations: Vec::new(),
                        },
                        Ok(Command::Shutdown) => {
                            stopped.store(true, Ordering::SeqCst);
                            released.lock().unwrap().take();
                            Reply::Stopped
                        }
                        _ => Reply::Error {
                            error: "unexpected command".into(),
                        },
                    };
                    let _ = protocol::write_message(&mut write, &reply).await;
                });
            }
        });
        (health, stopped, owner, task)
    }

    #[test]
    fn list_output_shows_repository_urls_with_the_daemon_port() {
        let registrations = [
            Registration {
                id: "0123456789abcdef0123456789abcdef".into(),
                path: PathBuf::from("/repositories/active"),
                status: RegistrationStatus::Active,
            },
            Registration {
                id: "abcdef0123456789abcdef0123456789".into(),
                path: PathBuf::from("/repositories/inactive with spaces"),
                status: RegistrationStatus::Inactive,
            },
        ];
        for port in [47319, 5000] {
            let mut output = Vec::new();
            write_registrations(&mut output, &registrations, port).unwrap();
            assert_eq!(
                String::from_utf8(output).unwrap(),
                format!(
                    "URL\tSTATUS\tPATH\n\
                     http://127.0.0.1:{port}/r/0123456789abcdef0123456789abcdef/\tactive\t/repositories/active\n\
                     http://127.0.0.1:{port}/r/abcdef0123456789abcdef0123456789/\tinactive\t/repositories/inactive with spaces\n"
                )
            );
        }
    }

    #[test]
    fn list_output_preserves_the_empty_registry_message() {
        let mut output = Vec::new();
        write_registrations(&mut output, &[], 47319).unwrap();
        assert_eq!(output, b"No registered repositories.\n");
    }

    #[tokio::test]
    async fn the_private_runtime_holds_one_daemon_with_private_files() {
        let root = TestRoot::new();
        let files = root.files();
        let guard = daemon_lock(&files).unwrap().unwrap();
        assert!(daemon_lock(&files).unwrap().is_none());
        assert!(lock_is_held(&files).unwrap());
        let startup = startup_lock_with(&files, Duration::from_millis(100))
            .await
            .unwrap();
        let socket = ControlSocket::bind(&files, &guard).unwrap();
        assert_eq!(
            fs::metadata(&files.directory).unwrap().permissions().mode() & 0o777,
            0o700
        );
        for path in [
            &files.socket,
            &files.directory.join("daemon.lock"),
            &files.directory.join("startup.lock"),
        ] {
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        drop(socket);
        drop(startup);
        remove_control_socket(&files, &guard);
        assert!(!files.socket.exists());
        drop(guard);
        // A concurrent subprocess can briefly inherit the descriptor before exec.
        assert!(
            wait_for_lock_release(&files, Duration::from_secs(1))
                .await
                .unwrap()
        );
    }

    #[test]
    fn the_runtime_namespace_is_stable_and_does_not_include_the_port() {
        let root = runtime_root().unwrap();
        let files = daemon_files().unwrap();
        assert_eq!(files.directory, root.join(namespace_name()));
        assert_eq!(daemon_files().unwrap().directory, files.directory);
        assert!(files.directory.is_absolute());
        assert_eq!(
            files.directory.file_name().unwrap().to_str().unwrap(),
            format!("gitto-{}", effective_user())
        );
        assert!(
            !files
                .directory
                .to_string_lossy()
                .contains(&DEFAULT_PORT.to_string()),
            "the runtime namespace must not depend on the listener port"
        );
        assert!(check_socket_path(&files.socket).is_ok());
        assert_eq!(
            fs::metadata(&files.directory).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }

    #[test]
    fn runtime_roots_must_be_existing_directories() {
        let root = TestRoot::new();
        assert!(usable_runtime_root(&root.0));
        let file = root.0.join("file");
        fs::write(&file, b"").unwrap();
        assert!(!usable_runtime_root(&file));
        assert!(!usable_runtime_root(Path::new("relative")));
    }

    /// Print the selected runtime root in a child process, so the parent can prove that a
    /// different `TMPDIR` does not move the namespace. Only the parent's environment variable
    /// turns this test into a probe.
    #[test]
    fn print_runtime_root() {
        if std::env::var_os("GITTO_PRINT_RUNTIME_ROOT").is_none() {
            return;
        }
        println!("gitto-runtime-root={}", runtime_root().unwrap().display());
    }

    #[test]
    fn the_runtime_namespace_ignores_caller_directory_variables() {
        let executable = std::env::current_exe().unwrap();
        let root_for = |temporary: &str| -> String {
            let xdg = TestRoot::new();
            let output = Process::new(&executable)
                .args([
                    "--exact",
                    "daemon::tests::print_runtime_root",
                    "--nocapture",
                    "--test-threads=1",
                ])
                .env("TMPDIR", temporary)
                .env("XDG_RUNTIME_DIR", &xdg.0)
                .env("GITTO_PRINT_RUNTIME_ROOT", "1")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "probe failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8(output.stdout)
                .unwrap()
                .lines()
                .find_map(|line| {
                    line.split_once("gitto-runtime-root=")
                        .map(|(_, root)| root.trim().to_owned())
                })
                .expect("the probe prints the runtime root")
        };
        // Two callers with different temporary directories must meet in one namespace; using
        // TMPDIR here would have produced two daemons and two registration lists.
        assert_eq!(
            root_for("/tmp/gitto-missing-temporary-a"),
            root_for("/tmp/gitto-missing-temporary-b")
        );
    }

    #[test]
    fn read_only_paths_never_create_the_runtime_namespace() {
        let root = TestRoot::new();
        assert!(existing_daemon_files_in(&root.0).unwrap().is_none());
        assert!(!root.0.join(namespace_name()).exists());
    }

    #[test]
    fn runtime_roots_must_be_absolute() {
        let error = daemon_files_in(PathBuf::from("relative")).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
    }

    #[test]
    fn socket_paths_that_unix_sockets_cannot_hold_are_rejected() {
        let path = std::env::temp_dir()
            .join("x".repeat(MAX_SOCKET_PATH))
            .join("daemon.sock");
        let error = check_socket_path(&path).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(error.to_string().contains("Unix sockets"), "{error}");
        assert!(check_socket_path(Path::new("/tmp/gitto/daemon.sock")).is_ok());
    }

    #[tokio::test]
    async fn a_stale_socket_is_replaced_and_a_removed_one_is_republished() {
        let root = TestRoot::new();
        let files = root.files();
        let lock = daemon_lock(&files).unwrap().unwrap();
        // A crashed daemon left its socket path behind; the new owner replaces it.
        drop(ControlSocket::bind(&files, &lock).unwrap());
        assert!(files.socket.exists());
        let mut socket = ControlSocket::bind(&files, &lock).unwrap();
        // Runtime-directory cleanup while the daemon serves: the control surface is rebuilt in
        // place instead of leaving the daemon unreachable.
        fs::remove_file(&files.socket).unwrap();
        assert!(socket.refresh().unwrap());
        assert!(files.socket.exists());
        assert!(
            !socket.refresh().unwrap(),
            "a live socket path is left alone"
        );
        drop(lock);
    }

    #[tokio::test]
    async fn listing_without_a_daemon_reports_no_daemon_and_starts_nothing() {
        let root = TestRoot::new();
        let files = root.files();
        assert!(probe(&files).await.unwrap().is_none());
        assert!(!files.socket.exists());
        assert!(!files.log.exists());
        assert!(!lock_is_held(&files).unwrap());
    }

    #[tokio::test]
    async fn socket_control_reports_health_and_stops_the_daemon() {
        let root = TestRoot::new();
        let files = root.files();
        let (health, stopped, _owner, server) = spawn_fake_daemon(&files, 5000).await;
        assert_eq!(probe(&files).await.unwrap().unwrap(), health);
        assert_eq!(running_port(&files).await, Some(5000));
        assert!(registrations(&files).await.unwrap().is_empty());
        stop_daemon(&files).await.unwrap();
        assert!(stopped.load(Ordering::SeqCst));
        assert!(
            !lock_is_held(&files).unwrap(),
            "a stopped daemon releases the private runtime"
        );
        // The daemon owns its endpoint: the CLI asks and waits, and never unlinks a socket that
        // a newer daemon could have bound in the meantime.
        assert!(files.socket.exists());
        server.abort();
    }

    #[tokio::test]
    async fn an_unacknowledged_shutdown_is_bounded_and_leaves_the_daemon_alone() {
        let root = TestRoot::new();
        let files = root.files();
        let lock = daemon_lock(&files).unwrap().unwrap();
        let socket = ControlSocket::bind(&files, &lock).unwrap();
        // A daemon that accepts the connection but never replies must not be signalled by a
        // numeric PID, and the CLI must not unlink the endpoint it does not own.
        let server = tokio::spawn(async move {
            if let Ok(stream) = socket.accept().await {
                tokio::time::sleep(Duration::from_secs(30)).await;
                drop(stream);
            }
        });
        let started = Instant::now();
        let error = stop_daemon(&files).await.unwrap_err().to_string();
        assert!(
            error.contains("did not acknowledge the shutdown request"),
            "{error}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(6),
            "the failure must be bounded"
        );
        assert!(lock_is_held(&files).unwrap(), "the daemon is still running");
        assert!(files.socket.exists(), "the CLI must not unlink the socket");
        server.abort();
        drop(lock);
    }

    #[tokio::test]
    async fn stopping_without_a_running_daemon_stops_nothing() {
        let root = TestRoot::new();
        let files = root.files();
        let error = stop_daemon(&files).await.unwrap_err().to_string();
        assert!(error.contains("No gitto daemon is running"), "{error}");
        assert!(!files.socket.exists());
    }

    #[test]
    fn an_explicit_different_port_is_a_clear_mismatch() {
        check_requested_port(None, 47319).unwrap();
        check_requested_port(Some(47319), 47319).unwrap();
        let error = check_requested_port(Some(5000), 47319)
            .unwrap_err()
            .to_string();
        assert!(error.contains("already running on port 47319"), "{error}");
        assert!(error.contains("--port 5000 cannot be applied"), "{error}");
        assert!(error.contains("gitto --kill"), "{error}");
    }

    #[test]
    fn incompatible_health_is_not_accepted_as_gitto() {
        validate_health(&test_health(47319)).unwrap();
        let mut health = test_health(47319);
        health.protocol = PROTOCOL + 1;
        assert!(validate_health(&health).is_err());
        health.protocol = PROTOCOL;
        health.version = "0.0.0".into();
        assert!(validate_health(&health).is_err());
    }

    #[tokio::test]
    async fn startup_lock_times_out_when_another_process_holds_it() {
        let root = TestRoot::new();
        let files = root.files();
        let holder = private_file(&files.directory.join("startup.lock"), false).unwrap();
        holder.try_lock().unwrap();
        let error = startup_lock_with(&files, Duration::from_millis(100))
            .await
            .err()
            .expect("a held startup lock must time out");
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(error.to_string().contains("startup lock"), "{error}");
        drop(holder);
        let guard = startup_lock_with(&files, Duration::from_millis(100))
            .await
            .unwrap();
        drop(guard);
    }

    #[tokio::test]
    async fn a_spawned_daemon_is_asked_to_exit_before_it_is_killed() {
        let mut child = Process::new("/bin/sleep").arg("30").spawn().unwrap();
        stop_child(&mut child).await.unwrap();
        let status = child.try_wait().unwrap().unwrap();
        assert!(status.code().is_none(), "the child must exit from SIGTERM");
    }
}
