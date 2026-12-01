//! The CLI side of the shared daemon: the private per-user cache, the Unix-socket control
//! client, daemon startup, and bounded shutdown.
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

use serde::{Deserialize, Serialize};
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

/// The files of the current user's private daemon cache.
#[derive(Clone, Debug)]
pub struct DaemonFiles {
    pub directory: PathBuf,
    pub registry: PathBuf,
    pub metadata: PathBuf,
    pub socket: PathBuf,
    pub log: PathBuf,
}

impl DaemonFiles {
    pub(crate) fn in_directory(directory: PathBuf) -> Self {
        Self {
            registry: directory.join("registry.json"),
            metadata: directory.join("daemon.json"),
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

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RuntimeMetadata {
    protocol: u32,
    version: String,
    port: u16,
    pid: u32,
}

fn cache_namespace(temporary: &Path) -> io::Result<PathBuf> {
    if !temporary.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "The temporary directory must be an absolute path; set TMPDIR to an absolute path",
        ));
    }
    // A shared temporary root such as /tmp needs a separate private namespace per user.
    #[cfg(unix)]
    // SAFETY: geteuid has no preconditions or memory effects.
    let namespace = format!("gitto-{}", unsafe { libc::geteuid() });
    #[cfg(not(unix))]
    let namespace = "gitto".to_owned();
    Ok(temporary.join(namespace))
}

/// Create the private cache directory for the shared daemon.
pub fn daemon_files() -> io::Result<DaemonFiles> {
    daemon_files_in(std::env::temp_dir())
}

fn daemon_files_in(temporary: PathBuf) -> io::Result<DaemonFiles> {
    let directory = cache_namespace(&temporary)?;
    let files = DaemonFiles::in_directory(directory);
    // Fail before a daemon is spawned or a cache is created: an unusable socket path cannot
    // be fixed by retrying.
    check_socket_path(&files.socket)?;
    fs::create_dir_all(&files.directory)?;
    private_directory(&files.directory)?;
    Ok(files)
}

/// Open the cache directory without creating anything. `--list` and `--kill` must not leave a
/// private cache behind for a user who never ran a daemon.
fn existing_daemon_files() -> io::Result<Option<DaemonFiles>> {
    let temporary = std::env::temp_dir();
    existing_daemon_files_in(&temporary)
}

fn existing_daemon_files_in(temporary: &Path) -> io::Result<Option<DaemonFiles>> {
    let directory = cache_namespace(temporary)?;
    match fs::symlink_metadata(&directory) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "The gitto cache must be a directory, not a symbolic link",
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
            "The gitto cache must be a directory, not a symbolic link",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid has no preconditions or memory effects.
        if metadata.uid() != unsafe { libc::geteuid() } {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "The gitto cache must be owned by the current user",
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
                "Gitto cache files must be owned by the current user",
            ));
        }
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    Ok(file)
}

/// Try to become the one daemon of this user. `None` means another process owns the cache.
pub fn daemon_lock(files: &DaemonFiles) -> io::Result<Option<CacheLock>> {
    let file = private_file(&files.directory.join("daemon.lock"), false)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(CacheLock { _file: file })),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error),
    }
}

/// Whether a live process currently holds the private cache.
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

fn write_metadata(files: &DaemonFiles, port: u16) -> Result<()> {
    let metadata = RuntimeMetadata {
        protocol: PROTOCOL,
        version: env!("CARGO_PKG_VERSION").to_owned(),
        port,
        pid: std::process::id(),
    };
    let temporary = files.directory.join("daemon.json.tmp");
    let mut file = private_file(&temporary, false)?;
    file.set_len(0)?;
    serde_json::to_writer(&mut file, &metadata)?;
    file.sync_all()?;
    fs::rename(temporary, &files.metadata)?;
    Ok(())
}

/// Publish the runtime metadata of this daemon. The caller holds the daemon lock, so the
/// published PID is the process that owns the cache.
pub fn publish_metadata(files: &DaemonFiles, port: u16) -> Result<()> {
    write_metadata(files, port)
}

/// Republish the runtime metadata when temporary-directory cleanup removed or corrupted it.
/// The running daemon is the only publisher, so a later CLI would otherwise wait for metadata
/// that can never appear again.
pub fn ensure_metadata(files: &DaemonFiles, port: u16) -> Result<()> {
    let current = match fs::read(&files.metadata) {
        Ok(bytes) => serde_json::from_slice::<RuntimeMetadata>(&bytes).ok(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    if current.is_some_and(|metadata| {
        metadata.protocol == PROTOCOL
            && metadata.version == env!("CARGO_PKG_VERSION")
            && metadata.port == port
            && metadata.pid == std::process::id()
    }) {
        return Ok(());
    }
    write_metadata(files, port)
}

fn read_metadata(files: &DaemonFiles) -> Result<Option<RuntimeMetadata>> {
    match fs::read(&files.metadata) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// The port an already running daemon published, if it published one.
pub fn running_port(files: &DaemonFiles) -> Option<u16> {
    read_metadata(files)
        .ok()
        .flatten()
        .map(|metadata| metadata.port)
}

/// Remove the control surface. Only the process holding the daemon lock may call this.
pub fn remove_control_files(files: &DaemonFiles) {
    let _ = fs::remove_file(&files.socket);
    let _ = fs::remove_file(&files.metadata);
}

/// A bound Unix socket that can be repaired after temporary-directory cleanup removed it.
pub struct ControlSocket {
    listener: UnixListener,
    path: PathBuf,
}

impl ControlSocket {
    /// Bind the private control socket. The caller must hold the daemon lock: only then is an
    /// existing path at this location a leftover that no live daemon serves.
    pub fn bind(files: &DaemonFiles) -> io::Result<Self> {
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
                "The gitto control socket path is {length} bytes, but gitto keeps it under {MAX_SOCKET_PATH} bytes because Unix sockets limit the path length: {}. Set TMPDIR to a shorter absolute directory.",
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
/// is signalled, so no unrelated process can be reached.
async fn stop_child(child: &mut Child) -> io::Result<()> {
    if child.try_wait()?.is_some() {
        return Ok(());
    }
    // SAFETY: the PID comes from a child handle owned by this process.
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
            // Offline, or a hung daemon that never answered; identity is checked below.
            Err(_) => {}
        }
        if !lock_is_held(files)? || Instant::now() >= deadline {
            return Ok(false);
        }
        time::sleep(Duration::from_millis(50)).await;
    }
}

/// Turn the PID published in the runtime metadata into a signal target, refusing the values
/// that would reach more processes than that one daemon: PID 0 signals the caller's whole
/// process group, and a value above `pid_t::MAX` wraps to a negative PID, where `-1` signals
/// every process the user owns.
#[cfg(unix)]
fn signal_pid(pid: u32) -> Result<libc::pid_t> {
    if pid <= 1 || pid > libc::pid_t::MAX as u32 {
        return Err("Invalid private gitto runtime metadata".into());
    }
    Ok(libc::pid_t::try_from(pid)?)
}

/// Validate the fields of the runtime metadata that a stop signal may trust. Protocol and
/// version are deliberately not compared: `--kill` is the only way to recover from an
/// incompatible daemon that owns the cache.
#[cfg(unix)]
fn stop_target(metadata: &RuntimeMetadata) -> Result<libc::pid_t> {
    if metadata.port == 0 {
        return Err("Invalid private gitto runtime metadata".into());
    }
    if metadata.pid == std::process::id() {
        return Err("The runtime metadata points at this process".into());
    }
    signal_pid(metadata.pid)
}

/// A published PID can outlive its daemon: after a crash the number can be reused by an
/// unrelated process. Only signal a PID that still exists.
#[cfg(unix)]
fn process_exists(pid: libc::pid_t) -> io::Result<bool> {
    // SAFETY: signal 0 checks existence and permission without delivering a signal.
    if unsafe { libc::kill(pid, 0) } == 0 {
        return Ok(true);
    }
    let error = io::Error::last_os_error();
    match error.raw_os_error() {
        Some(libc::ESRCH) => Ok(false),
        Some(libc::EPERM) => Ok(true),
        _ => Err(error),
    }
}

/// Stop a daemon that cannot answer control any more through the PID it published.
///
/// Identity: only the process holding the private cache lock publishes the metadata, and a new
/// daemon clears the previous copy after taking the lock and before publishing its own. A held
/// lock therefore proves that the published PID belongs to the live daemon, while a free lock
/// can only be a crashed daemon whose PID may have been reused by an unrelated process.
#[cfg(unix)]
async fn signal_hung_daemon(files: &DaemonFiles) -> Result<()> {
    signal_hung_daemon_with(files, STOP_TIMEOUT).await
}

#[cfg(unix)]
async fn signal_hung_daemon_with(files: &DaemonFiles, timeout: Duration) -> Result<()> {
    let Some(metadata) = read_metadata(files)? else {
        return Err(
            "The gitto daemon owns its private cache but never published its runtime metadata, so it cannot be signalled"
                .into(),
        );
    };
    let pid = stop_target(&metadata)?;
    if !process_exists(pid)? {
        return Err("The gitto daemon's published process is gone; retry gitto --kill".into());
    }
    if !lock_is_held(files)? {
        return Err(
            "No process holds the gitto cache lock, so the published PID may belong to an unrelated process and was not signalled"
                .into(),
        );
    }
    // SAFETY: the PID is only signalled after the private cache lock proved it is the daemon.
    if unsafe { libc::kill(pid, libc::SIGTERM) } != 0 {
        return Err(io::Error::last_os_error().into());
    }
    if wait_for_lock_release(files, timeout).await? {
        return Ok(());
    }
    // A daemon can keep the cache after SIGTERM (a signal handler that never resumes, or a
    // stopped process). Escalate once: the lock is still held, so the published PID is still
    // the daemon and an unrelated process cannot have reused it.
    if !lock_is_held(files)? || !process_exists(pid)? {
        return Ok(());
    }
    eprintln!("gitto: the daemon did not exit after SIGTERM; killing it");
    // SAFETY: the PID is the daemon proven by the private cache lock above.
    if unsafe { libc::kill(pid, libc::SIGKILL) } != 0 {
        return Err(io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(not(unix))]
async fn signal_hung_daemon(_files: &DaemonFiles) -> Result<()> {
    Err("Stopping an unresponsive gitto daemon requires Unix signals".into())
}

/// A daemon holds the private cache lock for its whole lifetime and releases it only after it
/// drained and exited, so a released lock is the proof that a stop request finished.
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

async fn finish_stop(files: &DaemonFiles) -> Result<()> {
    if !wait_for_lock_release(files, STOP_TIMEOUT * 2).await? {
        return Err("The gitto daemon did not exit after it was asked to stop.".into());
    }
    remove_control_files(files);
    Ok(())
}

async fn stop_daemon(files: &DaemonFiles) -> Result<()> {
    if stop_request(files).await? {
        return finish_stop(files).await;
    }
    if !lock_is_held(files)? {
        return Err("No gitto daemon is running.".into());
    }
    signal_hung_daemon(files).await?;
    finish_stop(files).await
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
            // Unix socket paths are limited to 103 bytes on macOS and a per-user `TMPDIR` can
            // be long, so these tests use the short shared temporary directory instead.
            let path = Path::new("/tmp").join(format!(
                "gitto-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        /// The private per-user cache inside this temporary root.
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
        let socket = ControlSocket::bind(files).unwrap();
        let owner = Arc::new(Mutex::new(daemon_lock(files).unwrap()));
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

    #[test]
    fn the_private_cache_holds_one_daemon_and_publishes_private_metadata() {
        let root = TestRoot::new();
        let files = root.files();
        let guard = daemon_lock(&files).unwrap().unwrap();
        assert!(daemon_lock(&files).unwrap().is_none());
        assert!(lock_is_held(&files).unwrap());

        publish_metadata(&files, 47319).unwrap();
        let metadata: RuntimeMetadata =
            serde_json::from_slice(&fs::read(&files.metadata).unwrap()).unwrap();
        assert_eq!(metadata.protocol, PROTOCOL);
        assert_eq!(metadata.port, 47319);
        assert_eq!(metadata.pid, std::process::id());
        assert_eq!(
            fs::metadata(&files.directory).unwrap().permissions().mode() & 0o777,
            0o700
        );
        for path in [&files.metadata, &files.directory.join("daemon.lock")] {
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        drop(guard);
        assert!(!lock_is_held(&files).unwrap());
    }

    #[test]
    fn runtime_metadata_is_republished_only_when_missing_or_stale() {
        let root = TestRoot::new();
        let files = root.files();
        let read = || -> RuntimeMetadata {
            serde_json::from_slice(&fs::read(&files.metadata).unwrap()).unwrap()
        };
        ensure_metadata(&files, 47319).unwrap();
        assert_eq!(read().port, 47319);
        assert_eq!(read().pid, std::process::id());

        // Matching metadata is left in place instead of being rewritten every tick.
        {
            use std::os::unix::fs::MetadataExt;
            let inode = fs::metadata(&files.metadata).unwrap().ino();
            ensure_metadata(&files, 47319).unwrap();
            assert_eq!(fs::metadata(&files.metadata).unwrap().ino(), inode);
        }

        // Temporary-directory cleanup that removes the metadata is repaired.
        fs::remove_file(&files.metadata).unwrap();
        ensure_metadata(&files, 47319).unwrap();
        assert_eq!(read().pid, std::process::id());

        // A corrupted copy is replaced instead of failing.
        fs::write(&files.metadata, b"not json").unwrap();
        ensure_metadata(&files, 5000).unwrap();
        assert_eq!(read().port, 5000);
    }

    #[test]
    fn read_only_paths_never_create_the_private_cache() {
        let root = TestRoot::new();
        assert!(existing_daemon_files_in(&root.0).unwrap().is_none());
        assert!(!cache_namespace(&root.0).unwrap().exists());
    }

    #[test]
    fn daemon_files_live_in_one_private_namespace_for_the_user() {
        let files = daemon_files().unwrap();
        let temporary = std::env::temp_dir();
        #[cfg(unix)]
        // SAFETY: geteuid has no preconditions or memory effects.
        let namespace = format!("gitto-{}", unsafe { libc::geteuid() });
        #[cfg(not(unix))]
        let namespace = "gitto".to_owned();
        assert_eq!(files.directory, temporary.join(namespace));
        assert_eq!(daemon_files().unwrap().directory, files.directory);
        for path in [&files.registry, &files.metadata, &files.socket, &files.log] {
            assert_eq!(path.parent(), Some(files.directory.as_path()));
        }
    }

    #[test]
    fn temporary_cache_rejects_relative_or_empty_roots() {
        for root in ["relative", ""] {
            assert_eq!(
                cache_namespace(Path::new(root)).unwrap_err().kind(),
                io::ErrorKind::InvalidInput
            );
        }
    }

    #[test]
    fn socket_paths_that_unix_sockets_cannot_hold_are_rejected() {
        let path = std::env::temp_dir()
            .join("x".repeat(MAX_SOCKET_PATH))
            .join("daemon.sock");
        let error = check_socket_path(&path).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(error.to_string().contains("TMPDIR"), "{error}");
        assert!(check_socket_path(Path::new("/tmp/gitto/daemon.sock")).is_ok());
    }

    #[tokio::test]
    async fn a_stale_socket_is_replaced_and_a_removed_one_is_republished() {
        let root = TestRoot::new();
        let files = root.files();
        // A crashed daemon left its socket path behind without an owner.
        drop(ControlSocket::bind(&files).unwrap());
        assert!(files.socket.exists());
        let mut socket = ControlSocket::bind(&files).unwrap();
        assert_eq!(
            fs::metadata(&files.socket).unwrap().permissions().mode() & 0o777,
            0o600
        );

        // Temporary-directory cleanup while the daemon serves: the private control surface is
        // rebuilt in place instead of leaving the daemon unreachable.
        fs::remove_file(&files.socket).unwrap();
        assert!(socket.refresh().unwrap());
        assert!(files.socket.exists());
        assert!(
            !socket.refresh().unwrap(),
            "a live socket path is left alone"
        );
    }

    #[tokio::test]
    async fn listing_without_a_daemon_reports_no_daemon_and_starts_nothing() {
        let root = TestRoot::new();
        let files = root.files();
        assert!(probe(&files).await.unwrap().is_none());
        assert!(!files.metadata.exists());
        assert!(!files.log.exists());
        assert!(!lock_is_held(&files).unwrap());
    }

    #[tokio::test]
    async fn socket_control_reports_health_and_stops_the_daemon() {
        let root = TestRoot::new();
        let files = root.files();
        let (health, stopped, _owner, server) = spawn_fake_daemon(&files, 5000).await;
        assert_eq!(probe(&files).await.unwrap().unwrap(), health);
        assert!(registrations(&files).await.unwrap().is_empty());
        stop_daemon(&files).await.unwrap();
        assert!(stopped.load(Ordering::SeqCst));
        assert!(
            !lock_is_held(&files).unwrap(),
            "a stopped daemon releases the private cache"
        );
        assert!(!files.socket.exists());
        assert!(!files.metadata.exists());
        server.abort();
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

    #[test]
    fn cached_metadata_reports_the_running_port_only_when_readable() {
        let root = TestRoot::new();
        let files = root.files();
        assert_eq!(running_port(&files), None);
        publish_metadata(&files, 5000).unwrap();
        assert_eq!(running_port(&files), Some(5000));
        fs::write(&files.metadata, b"not json").unwrap();
        assert_eq!(running_port(&files), None);
    }

    #[cfg(unix)]
    #[test]
    fn pid_validation_refuses_values_that_signal_more_than_one_process() {
        for pid in [0, 1, libc::pid_t::MAX as u32 + 1, u32::MAX] {
            let error = signal_pid(pid).unwrap_err().to_string();
            assert!(
                error.contains("Invalid private gitto runtime metadata"),
                "{error}"
            );
        }
        assert_eq!(signal_pid(2).unwrap(), 2);
        assert_eq!(
            signal_pid(libc::pid_t::MAX as u32).unwrap(),
            libc::pid_t::MAX
        );
    }

    #[cfg(unix)]
    fn publish_fake_metadata(files: &DaemonFiles, pid: u32) {
        let metadata = RuntimeMetadata {
            protocol: PROTOCOL,
            version: env!("CARGO_PKG_VERSION").into(),
            port: 47319,
            pid,
        };
        fs::write(&files.metadata, serde_json::to_vec(&metadata).unwrap()).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn stop_signal_accepts_an_incompatible_protocol_and_still_checks_identity() {
        // `--kill` is the only recovery from a daemon left by another gitto version, so the
        // stop path must not compare the protocol or version it signals.
        let mut metadata = RuntimeMetadata {
            protocol: PROTOCOL + 1,
            version: "0.0.1".into(),
            port: 47319,
            pid: 4321,
        };
        assert_eq!(stop_target(&metadata).unwrap(), 4321);
        metadata.port = 0;
        assert!(stop_target(&metadata).is_err());
        metadata.port = 47319;
        metadata.pid = std::process::id();
        let error = stop_target(&metadata).unwrap_err().to_string();
        assert!(error.contains("points at this process"), "{error}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_hung_daemon_is_signalled_only_while_it_holds_the_private_cache() {
        let root = TestRoot::new();
        let files = root.files();
        let mut child = Process::new("/bin/sleep").arg("30").spawn().unwrap();
        publish_fake_metadata(&files, child.id());

        // No process owns the cache: the published PID may have been reused, so it must not
        // be signalled.
        let error = signal_hung_daemon(&files).await.unwrap_err().to_string();
        assert!(
            error.contains("No process holds the gitto cache lock"),
            "{error}"
        );
        assert!(
            child.try_wait().unwrap().is_none(),
            "nothing may be signalled"
        );
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_hung_daemon_gets_sigterm_then_one_bounded_sigkill_escalation() {
        use std::os::unix::process::ExitStatusExt;
        let root = TestRoot::new();
        let files = root.files();
        // A live daemon holds the cache lock for its whole lifetime.
        let guard = daemon_lock(&files).unwrap().unwrap();

        let mut child = Process::new("/bin/sleep").arg("30").spawn().unwrap();
        publish_fake_metadata(&files, child.id());
        signal_hung_daemon_with(&files, Duration::ZERO)
            .await
            .unwrap();
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGTERM));

        // A daemon that ignores SIGTERM keeps the cache; one proven SIGKILL recovers it. The
        // ignored disposition survives `exec`, so this is one process to clean up.
        let mut ignoring = Process::new("/bin/sh")
            .args(["-c", "trap '' TERM; exec sleep 30"])
            .spawn()
            .unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        publish_fake_metadata(&files, ignoring.id());
        signal_hung_daemon_with(&files, Duration::from_millis(100))
            .await
            .unwrap();
        assert_eq!(ignoring.wait().unwrap().signal(), Some(libc::SIGKILL));
        drop(guard);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_daemon_that_never_published_metadata_is_reported_instead_of_signalled() {
        let root = TestRoot::new();
        let files = root.files();
        let guard = daemon_lock(&files).unwrap().unwrap();
        let error = signal_hung_daemon(&files).await.unwrap_err().to_string();
        assert!(error.contains("never published"), "{error}");
        drop(guard);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn metadata_pointing_at_this_process_is_never_signalled() {
        let root = TestRoot::new();
        let files = root.files();
        let guard = daemon_lock(&files).unwrap().unwrap();
        publish_fake_metadata(&files, std::process::id());
        let error = signal_hung_daemon(&files).await.unwrap_err().to_string();
        assert!(error.contains("points at this process"), "{error}");
        drop(guard);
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
