use axum::{
    Json, Router,
    extract::{Path, Request, State, rejection::JsonRejection},
    http::{HeaderMap, HeaderValue, StatusCode, Uri, header},
    middleware::{self, Next},
    response::{
        IntoResponse, Redirect, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::{get, post},
};
use futures_core::Stream;
use std::{
    collections::HashMap,
    fs,
    hash::Hasher,
    path::{Path as FsPath, PathBuf},
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::{Duration, Instant},
};
use tokio::{
    net::TcpListener,
    sync::{Notify, broadcast, mpsc, watch},
};

use crate::{
    api::{self, AppState},
    assets,
    cli::Cli,
    daemon, git,
    protocol::{self, Register},
    registry::{self, Registration, Registry},
};

/// How often a repository's shared watcher re-stats its Git metadata.
const CHANGE_POLL_INTERVAL: Duration = Duration::from_secs(1);
/// How often an open event stream refreshes its session deadline in the registry.
const SESSION_REFRESH_INTERVAL: Duration = Duration::from_secs(30);
/// How often the shutdown loop re-reads the runtime metadata it republishes for later CLIs.
const METADATA_CHECK_INTERVAL: Duration = Duration::from_secs(10);

struct Sessions {
    registry: Registry,
    stopping: bool,
}

#[derive(Clone)]
struct ServerState {
    // Mutations perform fsync-backed persistence, so they run on blocking threads under
    // this async-aware lock instead of stalling Tokio workers.
    sessions: Arc<tokio::sync::Mutex<Sessions>>,
    /// IDs of repositories removed via the close endpoint, broadcast to open event streams.
    closed: broadcast::Sender<String>,
    /// One shared fingerprint watcher per open registration, however many tabs subscribe.
    watchers: Watchers,
    /// The exact `Authorization` header value, assembled once so no request pays a format.
    authorization: Arc<str>,
    token: Arc<str>,
    changed: Arc<Notify>,
    /// Fires once the server stops, so open event streams end their bodies instead of
    /// holding the graceful shutdown open until it times out.
    stopping: broadcast::Sender<()>,
}

impl ServerState {
    fn new(registry: Registry, token: String) -> Self {
        let (closed, _) = broadcast::channel(64);
        let (stopping, _) = broadcast::channel(1);
        Self {
            sessions: Arc::new(tokio::sync::Mutex::new(Sessions {
                registry,
                stopping: false,
            })),
            closed,
            watchers: Watchers::default(),
            authorization: format!("Bearer {token}").into(),
            token: token.into(),
            changed: Arc::new(Notify::new()),
            stopping,
        }
    }

    /// Wake every open event stream after `Sessions::stopping` was set, so the graceful
    /// shutdown has no long-lived response left to drain.
    fn notify_stopping(&self) {
        // Only fails when nothing subscribes; the flag under the sessions lock still applies.
        let _ = self.stopping.send(());
    }

    async fn lock(&self) -> Result<tokio::sync::MutexGuard<'_, Sessions>, Failure> {
        let sessions = self.sessions.lock().await;
        if sessions.stopping {
            return Err(Failure(
                StatusCode::SERVICE_UNAVAILABLE,
                "The gitto server is stopping; try again".into(),
            ));
        }
        Ok(sessions)
    }

    /// Run a state mutation on the blocking thread pool so registry persistence (fsync)
    /// never stalls a Tokio worker thread. Mutations stay serialized under the lock.
    async fn mutate<T, F>(&self, operation: F) -> Result<T, Failure>
    where
        T: Send + 'static,
        F: FnOnce(&mut Sessions) -> Result<T, Failure> + Send + 'static,
    {
        let sessions = Arc::clone(&self.sessions);
        match tokio::task::spawn_blocking(move || {
            let mut sessions = sessions.blocking_lock();
            if sessions.stopping {
                return Err(Failure(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "The gitto server is stopping; try again".into(),
                ));
            }
            operation(&mut sessions)
        })
        .await
        {
            Ok(result) => result,
            Err(error) => Err(Failure::internal(format!("Registry task failed: {error}"))),
        }
    }
}

/// The latest fingerprint of each repository that currently has a subscriber.
///
/// Every tab on the same registration shares one polling task instead of running its own
/// `git status` loop, and the task stops when its last subscriber disconnects.
#[derive(Clone, Default)]
struct Watchers {
    active: Arc<tokio::sync::Mutex<HashMap<String, Watcher>>>,
}

/// One repository's shared polling task and the channel it feeds.
struct Watcher {
    sender: watch::Sender<Option<String>>,
    task: tokio::task::JoinHandle<()>,
}

impl Watchers {
    /// Subscribe to a repository's changes, starting its shared watcher for the first
    /// subscriber. The returned receiver starts at the version observed right now.
    async fn subscribe(&self, id: &str, path: &FsPath) -> watch::Receiver<Option<String>> {
        if let Some(receiver) = served_version(&mut *self.active.lock().await, id) {
            return receiver;
        }
        // Re-stat outside the map lock: the fingerprint reads the repository and other
        // registrations must stay subscribable meanwhile.
        let baseline = repository_fingerprint(path).await;
        let mut active = self.active.lock().await;
        if let Some(receiver) = served_version(&mut active, id) {
            // Another tab started the watcher while this one measured a baseline.
            return receiver;
        }
        let (sender, receiver) = watch::channel(baseline);
        let task = tokio::spawn(watch_repository_changes(
            self.active.clone(),
            id.to_owned(),
            path.to_path_buf(),
            sender.clone(),
        ));
        active.insert(id.to_owned(), Watcher { sender, task });
        receiver
    }

    #[cfg(test)]
    async fn len(&self) -> usize {
        self.active.lock().await.len()
    }
}

/// The channel a live watcher for `id` serves. A task that already ended can never publish
/// again, so its entry is dropped and the caller starts a fresh watcher instead of handing
/// out a channel nobody feeds.
fn served_version(
    active: &mut HashMap<String, Watcher>,
    id: &str,
) -> Option<watch::Receiver<Option<String>>> {
    let watcher = active.get(id)?;
    if !watcher.task.is_finished() {
        return Some(watcher.sender.subscribe());
    }
    active.remove(id);
    None
}

/// Poll one repository's fingerprint and publish every new version to its subscribers.
/// The task ends, dropping its map entry, once the last subscriber is gone.
async fn watch_repository_changes(
    active: Arc<tokio::sync::Mutex<HashMap<String, Watcher>>>,
    id: String,
    path: PathBuf,
    sender: watch::Sender<Option<String>>,
) {
    let mut poll = tokio::time::interval_at(
        tokio::time::Instant::now() + CHANGE_POLL_INTERVAL,
        CHANGE_POLL_INTERVAL,
    );
    // Poll once per interval instead of replaying the ticks missed while `git status` ran,
    // so a slow large repository never fires a burst of back-to-back polls.
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = sender.closed() => {
                if stop_watcher_if_idle(&active, &id, &sender).await {
                    break;
                }
            }
            _ = poll.tick() => {
                let current = repository_fingerprint(&path).await;
                if *sender.borrow() != current {
                    // Only fails when the last subscriber left; `closed` handles that.
                    let _ = sender.send(current);
                }
            }
        }
    }
}

/// Drop the shared entry for `id` when nobody listens any more. Returns false when a
/// subscriber arrived in the meantime, so the watcher keeps polling.
async fn stop_watcher_if_idle(
    active: &tokio::sync::Mutex<HashMap<String, Watcher>>,
    id: &str,
    sender: &watch::Sender<Option<String>>,
) -> bool {
    let mut active = active.lock().await;
    if !active
        .get(id)
        .is_some_and(|entry| entry.sender.same_channel(sender))
    {
        // Superseded by a newer watcher: nothing left to publish.
        return true;
    }
    if sender.receiver_count() > 0 {
        return false;
    }
    active.remove(id);
    true
}

#[derive(Debug)]
struct Failure(StatusCode, String);

impl Failure {
    fn internal(message: impl Into<String>) -> Self {
        Self(StatusCode::INTERNAL_SERVER_ERROR, message.into())
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        (self.0, Json(serde_json::json!({ "error": self.1 }))).into_response()
    }
}

impl From<registry::Error> for Failure {
    fn from(error: registry::Error) -> Self {
        let status = match error {
            registry::Error::NotFound => StatusCode::NOT_FOUND,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        Self(status, error.to_string())
    }
}

pub async fn run(cli: Cli) -> Result<(), Box<dyn std::error::Error>> {
    let files = daemon::server_files(cli.port)?;
    let _guard = daemon::cache_lock(&files)?.ok_or("A gitto server already owns this cache")?;
    let registry = Registry::load(files.registry.clone(), Instant::now())?;
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, cli.port)).await.map_err(|error| {
        if error.kind() == std::io::ErrorKind::AddrInUse {
            std::io::Error::new(error.kind(), format!("Port {} is already in use. Use --port <port> to choose another fixed port.", cli.port))
        } else {
            error
        }
    })?;
    let host = listener.local_addr()?.to_string();
    let token = daemon::server_token(&files, cli.port)?;
    let state = ServerState::new(registry, token);
    let app = application(state.clone(), host);
    let (stopped, signal) = tokio::sync::oneshot::channel();
    let serving = axum::serve(listener, app).with_graceful_shutdown(async move {
        shutdown(state, files, cli.port).await;
        let _ = stopped.send(());
    });
    finish_server(
        std::future::IntoFuture::into_future(serving),
        async {
            let _ = signal.await;
        },
        Duration::from_secs(5),
    )
    .await?;
    Ok(())
}

async fn finish_server(
    serving: impl std::future::Future<Output = std::io::Result<()>>,
    stopped: impl std::future::Future<Output = ()>,
    timeout: Duration,
) -> std::io::Result<()> {
    tokio::pin!(serving);
    tokio::select! {
        result = &mut serving => result,
        _ = stopped => match tokio::time::timeout(timeout, serving).await {
            Ok(result) => result,
            Err(_) => {
                eprintln!("gitto: stopped waiting for unfinished HTTP requests during shutdown");
                Ok(())
            }
        }
    }
}

fn application(state: ServerState, host: String) -> Router {
    let control = Router::new()
        .route("/health", get(health))
        .route("/repos", get(registrations).post(register))
        .route("/shutdown", post(shutdown_server))
        .fallback(|| async { Failure(StatusCode::NOT_FOUND, "Unknown control route".into()) })
        .route_layer(middleware::from_fn_with_state(state.clone(), authorize));
    // The API router is built once; each request resolves its repository from the `{id}`
    // path segment into the `AppState` extension the handlers read.
    let api = api::routes().layer(middleware::from_fn_with_state(
        state.clone(),
        resolve_repository,
    ));
    let repository_api = Router::new()
        .route("/close", post(close))
        .route("/events", get(events))
        .merge(api);
    Router::new()
        .nest("/_gitto", control)
        .nest("/r/{id}/api", repository_api)
        .route("/r/{id}", get(repository_redirect))
        .route("/r/{id}/", get(repository_page))
        .route(
            "/",
            get(|| async { "Open a repository with gitto <path>." }),
        )
        .fallback(assets::serve)
        .with_state(state)
        .layer(middleware::from_fn_with_state(host, protect))
}

async fn authorize(State(state): State<ServerState>, request: Request, next: Next) -> Response {
    let presented = request
        .headers()
        .get(header::AUTHORIZATION)
        .map(HeaderValue::as_bytes)
        .unwrap_or_default();
    if !credentials_match(presented, state.authorization.as_bytes()) {
        return Failure(
            StatusCode::UNAUTHORIZED,
            "Local CLI authorization required".into(),
        )
        .into_response();
    }
    next.run(request).await
}

/// Compare credentials without an early return, so response timing cannot reveal how much
/// of the private token a caller guessed. Only the length stays observable.
fn credentials_match(presented: &[u8], expected: &[u8]) -> bool {
    let mut difference = presented.len() ^ expected.len();
    for (index, byte) in expected.iter().enumerate() {
        difference |= usize::from(presented.get(index).copied().unwrap_or(0) ^ byte);
    }
    difference == 0
}

async fn health(State(state): State<ServerState>) -> Result<Json<protocol::Health>, Failure> {
    drop(state.lock().await?);
    Ok(Json(protocol::Health {
        protocol: protocol::PROTOCOL,
        version: env!("CARGO_PKG_VERSION").into(),
    }))
}

async fn registrations(
    State(state): State<ServerState>,
) -> Result<Json<Vec<Registration>>, Failure> {
    Ok(Json(state.lock().await?.registry.list(Instant::now())))
}

/// Commit an explicit stop. The response is sent before the graceful shutdown drains it,
/// and repeated requests are harmless because the flag is already set.
async fn shutdown_server(
    State(state): State<ServerState>,
) -> Result<Json<serde_json::Value>, Failure> {
    state.sessions.lock().await.stopping = true;
    state.notify_stopping();
    state.changed.notify_one();
    Ok(Json(serde_json::json!({})))
}

async fn register(
    State(state): State<ServerState>,
    input: Result<Json<Register>, JsonRejection>,
) -> Response {
    let Json(input) = match input {
        Ok(input) => input,
        Err(error) => return Failure(error.status(), error.body_text()).into_response(),
    };
    if !input.path.is_absolute() {
        return Failure(
            StatusCode::BAD_REQUEST,
            "Repository path must be absolute".into(),
        )
        .into_response();
    }
    let path = match git::discover_repository_root(&input.path).await {
        Ok(path) => path,
        Err(error) => return error.into_response(),
    };
    let result = state
        .mutate(move |sessions| {
            sessions
                .registry
                .register(path, Instant::now())
                .map_err(Failure::from)
        })
        .await;
    match result {
        Ok(registration) => {
            state.changed.notify_one();
            Json(registration).into_response()
        }
        Err(error) => error.into_response(),
    }
}

fn browser_request(headers: &HeaderMap) -> Result<(), Failure> {
    if headers
        .get("X-Gitto-Request")
        .and_then(|value| value.to_str().ok())
        != Some("1")
        || headers
            .get("Sec-Fetch-Site")
            .is_some_and(|value| value != "same-origin")
    {
        return Err(Failure(
            StatusCode::FORBIDDEN,
            "A same-origin gitto request is required".into(),
        ));
    }
    Ok(())
}

/// Resolve the `{id}` captured by `/r/{id}/api` into the repository state the API
/// handlers read, so the API router itself is built only once at startup.
async fn resolve_repository(
    State(state): State<ServerState>,
    Path(id): Path<String>,
    mut request: Request,
    next: Next,
) -> Response {
    let path = match state.lock().await {
        Ok(sessions) => match sessions.registry.repository(&id) {
            Ok(path) => path,
            Err(error) => return Failure::from(error).into_response(),
        },
        Err(error) => return error.into_response(),
    };
    request.extensions_mut().insert(AppState {
        repository: Arc::new(path),
    });
    next.run(request).await
}

async fn close(
    State(state): State<ServerState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, Failure> {
    browser_request(&headers)?;
    state
        .mutate({
            let id = id.clone();
            move |sessions| {
                sessions.registry.close(&id).map_err(Failure::from)?;
                Ok::<(), Failure>(())
            }
        })
        .await?;
    state.changed.notify_one();
    // Open event streams for this repository learn about the removal here; the
    // broadcast also reaches streams subscribed after the event.
    let _ = state.closed.send(id);
    Ok(Json(serde_json::json!({})))
}

/// A long-lived stream of repository changes: `event: change` when the repository's
/// Git metadata changes, and `event: closed` right before the registration is removed.
async fn events(
    State(state): State<ServerState>,
    Path(id): Path<String>,
) -> Result<Response, Failure> {
    // Subscribe before mutating so a concurrent close cannot be missed.
    let closed = state.closed.subscribe();
    // Subscribed here too: a stop that commits before the task starts still ends the stream.
    let stopping = state.stopping.subscribe();
    let path = state.lock().await?.registry.repository(&id)?;
    // Subscribe to the repository's shared watcher before answering so a repository edited
    // right after the stream opens still produces a change event.
    let versions = state.watchers.subscribe(&id, &path).await;
    let (sender, receiver) = mpsc::channel(16);
    // Take the connection slot last: nothing awaits between the increment and the spawn, so
    // a request dropped before this point cannot leave a slot that keeps the server alive.
    // `open_session` only touches in-memory state, so it needs no blocking-pool mutation.
    {
        let mut sessions = state.lock().await?;
        sessions
            .registry
            .open_session(&id, Instant::now())
            .map_err(Failure::from)?;
    }
    tokio::spawn(stream_repository_events(
        state, id, versions, closed, stopping, sender,
    ));
    Ok(Sse::new(EventStream(receiver))
        .keep_alive(KeepAlive::default())
        .into_response())
}

struct EventStream(mpsc::Receiver<Result<Event, std::convert::Infallible>>);

impl Stream for EventStream {
    type Item = Result<Event, std::convert::Infallible>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.0.poll_recv(cx)
    }
}

async fn stream_repository_events(
    state: ServerState,
    id: String,
    mut versions: watch::Receiver<Option<String>>,
    mut closed: broadcast::Receiver<String>,
    mut stopping: broadcast::Receiver<()>,
    sender: mpsc::Sender<Result<Event, std::convert::Infallible>>,
) {
    let mut refresh = tokio::time::interval_at(
        tokio::time::Instant::now() + SESSION_REFRESH_INTERVAL,
        SESSION_REFRESH_INTERVAL,
    );
    // A stream that missed refreshes while the runtime was busy re-arms from now instead of
    // replaying every missed tick.
    refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // The version is sent on connect too, so a client that reconnects learns about the
    // changes it missed. `snapshot` marks it as the starting state, not a change event.
    let mut version = versions.borrow_and_update().clone();
    if send_version(&sender, &version, true).await {
        loop {
            tokio::select! {
                // The server is stopping: ending the body lets the graceful shutdown drain
                // instead of waiting for this never-idle response to time out. A buffered
                // notification still arrives when the stop lands before the task starts.
                _ = stopping.recv() => break,
                // The stream body was dropped (client disconnected); release its slot.
                _ = sender.closed() => break,
                changed = versions.changed() => match changed {
                    Ok(()) => {
                        let current = versions.borrow_and_update().clone();
                        if current != version {
                            version = current;
                            if !send_version(&sender, &version, false).await {
                                break;
                            }
                        }
                    }
                    // The shared watcher handed out a channel it then stopped serving.
                    Err(_) => {
                        eprintln!("gitto: the repository change watcher stopped");
                        break;
                    }
                },
                _ = refresh.tick() => {
                    // The open stream keeps the session alive; once it ends, the ordinary
                    // heartbeat timeout starts from this refreshed deadline.
                    let _ = state
                        .mutate({
                            let id = id.clone();
                            move |sessions| {
                                let _ = sessions.registry.heartbeat(&id, Instant::now());
                                Ok::<(), Failure>(())
                            }
                        })
                        .await;
                }
                removal = closed.recv() => match removal {
                    Ok(removed) if removed == id => {
                        let event = Event::default()
                            .event(protocol::event_stream::CLOSED)
                            .data("{}");
                        let _ = sender.send(Ok(event)).await;
                        break;
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(missed)) => {
                        // Missed events may hide this repository's removal; re-check.
                        let alive = state
                            .lock()
                            .await
                            .map(|sessions| sessions.registry.repository(&id).is_ok())
                            .unwrap_or(false);
                        if !alive {
                            let event = Event::default()
                                .event(protocol::event_stream::CLOSED)
                                .data("{}");
                            let _ = sender.send(Ok(event)).await;
                            break;
                        }
                        eprintln!("gitto: the event stream missed {missed} notifications");
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                },
            }
        }
    }
    // Paired with open_session; the stream ends when the client disconnects. Dropping the
    // watcher subscription here lets the shared task stop once its last tab is gone.
    drop(versions);
    let _ = state
        .mutate(move |sessions| {
            sessions.registry.close_session(&id);
            Ok::<(), Failure>(())
        })
        .await;
}

/// Queue one `event: change` frame; false when the client is already gone.
async fn send_version(
    sender: &mpsc::Sender<Result<Event, std::convert::Infallible>>,
    version: &Option<String>,
    snapshot: bool,
) -> bool {
    let version = version.as_deref().unwrap_or("unknown");
    let data = if snapshot {
        serde_json::json!({ "version": version, "snapshot": true })
    } else {
        serde_json::json!({ "version": version })
    };
    let event = Event::default()
        .event(protocol::event_stream::CHANGE)
        .data(data.to_string());
    sender.send(Ok(event)).await.is_ok()
}

/// A cheap identity of the repository state, recomputed without any Git object walks:
/// the modification times and sizes of the Git metadata (HEAD, index, reflog, and ref
/// tree), the worktree root, and every path `git status` reports.
async fn repository_fingerprint(path: &FsPath) -> Option<String> {
    let status = worktree_status(path).await;
    let root = path.to_path_buf();
    tokio::task::spawn_blocking(move || fingerprint(&root, &status))
        .await
        .ok()
}

/// How many changed paths one fingerprint stat-s before it relies on the status records
/// alone. A huge dirty tree would otherwise cost thousands of stats on every poll.
const MAX_STATUS_PATHS: usize = 1024;

/// Hash the Git metadata and the working-tree entries named by `status`. A clean file
/// edit changes the status records; saving an already-modified file again changes its
/// size or modification time.
fn fingerprint(root: &FsPath, status: &[u8]) -> String {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    let directories = git_directories(root);
    let mut observed = vec![directories.git, directories.common];
    observed.dedup();
    for directory in &observed {
        for relative in ["HEAD", "index", "packed-refs", "logs/HEAD"] {
            hash_file(&directory.join(relative), &mut hasher);
        }
        hash_tree(&directory.join("refs"), &mut hasher);
    }
    hash_file(root, &mut hasher);
    hasher.write(status);
    // Beyond the limit the status records alone decide, which still reports every edit Git
    // names and only misses an in-place re-save of an already-changed file while the dirty
    // tree stays that large.
    if let Some(paths) = status_paths(status) {
        for relative in paths {
            hasher.write(relative.as_os_str().as_encoded_bytes());
            hash_file(&root.join(&relative), &mut hasher);
        }
    }
    format!("{:016x}", hasher.finish())
}

/// The Git directories that define one worktree: the per-worktree gitdir that holds
/// HEAD and the index, and the shared common directory that holds refs.
#[derive(Debug, PartialEq, Eq)]
struct GitDirectories {
    git: PathBuf,
    common: PathBuf,
}

/// Resolve a checkout's Git directories. A linked worktree has a `.git` file pointing
/// at `<main>/.git/worktrees/<name>`, and that gitdir's `commondir` file points back at
/// the shared repository metadata.
fn git_directories(root: &FsPath) -> GitDirectories {
    let dot_git = root.join(".git");
    let git = if dot_git.is_dir() {
        dot_git
    } else {
        worktree_git_target(&dot_git)
            .map(|target| resolve_git_path(root, &target))
            // A bare repository is its own git directory.
            .unwrap_or_else(|| root.to_path_buf())
    };
    let common = fs::read_to_string(git.join("commondir"))
        .ok()
        .map(|target| target.trim().to_owned())
        .filter(|target| !target.is_empty())
        .map(|target| resolve_git_path(&git, FsPath::new(&target)))
        .unwrap_or_else(|| git.clone());
    GitDirectories { git, common }
}

/// The `gitdir:` target of a linked worktree's `.git` file.
fn worktree_git_target(dot_git: &FsPath) -> Option<PathBuf> {
    let contents = fs::read_to_string(dot_git).ok()?;
    contents
        .lines()
        .find_map(|line| line.strip_prefix("gitdir:"))
        .map(str::trim)
        .filter(|target| !target.is_empty())
        .map(PathBuf::from)
}

/// Resolve a path Git wrote into a pointer file relative to that file's directory.
fn resolve_git_path(base: &FsPath, target: &FsPath) -> PathBuf {
    let path = if target.is_absolute() {
        target.to_path_buf()
    } else {
        base.join(target)
    };
    fs::canonicalize(&path).unwrap_or(path)
}

/// `git status --porcelain=v1 -z` output, naming every changed and untracked path.
/// A bare repository has no working tree and a damaged one cannot be described; both
/// leave the metadata part of the fingerprint to detect changes.
async fn worktree_status(path: &FsPath) -> Vec<u8> {
    match git::Git::open(path)
        .output(&["status", "--porcelain=v1", "-z", "--untracked-files=all"])
        .await
    {
        Ok(output) if output.ok() => output.stdout,
        _ => Vec::new(),
    }
}

/// The changed paths in `git status --porcelain=v1 -z` output. Rename and copy records
/// carry the original path in the next NUL-separated record. `None` means the output names
/// more than [`MAX_STATUS_PATHS`] paths, so the caller falls back to hashing the records.
fn status_paths(output: &[u8]) -> Option<Vec<PathBuf>> {
    let mut records = output.split(|&byte| byte == 0);
    let mut paths = Vec::new();
    while let Some(record) = records.next() {
        if record.len() < 4 || record[2] != b' ' {
            continue;
        }
        paths.push(status_path(&record[3..]));
        if record[..2]
            .iter()
            .any(|letter| matches!(letter, b'R' | b'C'))
            && let Some(original) = records.next().filter(|record| !record.is_empty())
        {
            paths.push(status_path(original));
        }
        if paths.len() > MAX_STATUS_PATHS {
            return None;
        }
    }
    Some(paths)
}

/// One path from a status record. Git reports raw filesystem bytes on Unix, so keep them
/// verbatim and let `stat` find the file even when its name is not UTF-8; other platforms
/// only ever see the lossy UTF-8 Git writes there.
fn status_path(record: &[u8]) -> PathBuf {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        PathBuf::from(std::ffi::OsStr::from_bytes(record))
    }
    #[cfg(not(unix))]
    {
        PathBuf::from(String::from_utf8_lossy(record).into_owned())
    }
}

fn hash_file(path: &FsPath, hasher: &mut impl Hasher) {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            hasher.write_u8(1);
            hasher.write_u64(metadata.len());
            // A chmod alone changes neither size nor mtime, so keep the mode as well.
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                hasher.write_u32(metadata.permissions().mode());
            }
            match metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            {
                Some(time) => hasher.write_u128(time.as_nanos()),
                None => hasher.write_u8(0),
            }
        }
        Err(_) => hasher.write_u8(0),
    }
}

fn hash_tree(directory: &FsPath, hasher: &mut impl Hasher) {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(_) => return hasher.write_u8(0),
    };
    let mut names: Vec<_> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name())
        .collect();
    names.sort();
    for name in names {
        hasher.write(name.as_encoded_bytes());
        let child = directory.join(&name);
        match fs::symlink_metadata(&child) {
            Ok(metadata) if metadata.is_dir() => hash_tree(&child, hasher),
            Ok(_) => hash_file(&child, hasher),
            Err(_) => hasher.write_u8(0),
        }
    }
}

async fn repository_page(
    State(state): State<ServerState>,
    Path(id): Path<String>,
) -> Result<Response, Failure> {
    state.lock().await?.registry.repository(&id)?;
    Ok(assets::serve(Uri::from_static("/")).await)
}

async fn repository_redirect(
    State(state): State<ServerState>,
    Path(id): Path<String>,
    uri: Uri,
) -> Result<Redirect, Failure> {
    state.lock().await?.registry.repository(&id)?;
    let query = uri
        .query()
        .map(|query| format!("?{query}"))
        .unwrap_or_default();
    Ok(Redirect::permanent(&format!("/r/{id}/{query}")))
}

async fn shutdown(state: ServerState, files: daemon::ServerFiles, port: u16) {
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    let interrupt = tokio::signal::ctrl_c();
    tokio::pin!(interrupt);
    // SIGINT (Ctrl+C) and SIGTERM (--kill's PID fallback, service managers) both mean stop.
    let stop_signal = async {
        #[cfg(unix)]
        {
            let terminate =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("SIGTERM handler registration");
            tokio::pin!(terminate);
            tokio::select! {
                result = interrupt.as_mut() => {
                    if let Err(error) = result {
                        eprintln!("gitto: could not receive Ctrl+C: {error}");
                    }
                }
                _ = terminate.recv() => {}
            }
        }
        #[cfg(not(unix))]
        if let Err(error) = interrupt.await {
            eprintln!("gitto: could not receive Ctrl+C: {error}");
        }
    };
    tokio::pin!(stop_signal);
    let mut metadata_error: Option<String> = None;
    let mut next_metadata_check = Instant::now();
    loop {
        tokio::select! {
            _ = tick.tick() => {},
            _ = state.changed.notified() => {},
            _ = &mut stop_signal => {
                state.sessions.lock().await.stopping = true;
                state.notify_stopping();
                return;
            }
        }
        // Temporary-directory cleanup can remove the token while this server keeps serving.
        // Keep it published so a CLI started afterwards can still authenticate, without
        // re-reading and parsing the metadata file on every tick.
        if Instant::now() >= next_metadata_check {
            next_metadata_check = Instant::now() + METADATA_CHECK_INTERVAL;
            match daemon::ensure_metadata(&files, port, &state.token) {
                Ok(()) => metadata_error = None,
                Err(error) => {
                    let message = error.to_string();
                    if metadata_error.as_deref() != Some(&message) {
                        eprintln!("gitto: could not republish the runtime metadata: {message}");
                        metadata_error = Some(message);
                    }
                }
            }
        }
        // Commit shutdown under the same lock used by registrations and heartbeats.
        let mut sessions = state.sessions.lock().await;
        if sessions.stopping || sessions.registry.should_shutdown(Instant::now()) {
            sessions.stopping = true;
            drop(sessions);
            state.notify_stopping();
            return;
        }
    }
}

fn valid_host(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        == Some(expected)
}

async fn protect(State(host): State<String>, request: Request, next: Next) -> Response {
    // Reject DNS rebinding: only the loopback URL we printed may access this server.
    let asset = request.uri().path().starts_with("/assets/");
    let mut response = if !valid_host(request.headers(), &host) {
        Failure(StatusCode::FORBIDDEN, "Invalid Host".into()).into_response()
    } else if request
        .headers()
        .get(header::ORIGIN)
        .is_some_and(|origin| origin.to_str().ok() != Some(format!("http://{host}").as_str()))
    {
        Failure(StatusCode::FORBIDDEN, "Invalid Origin".into()).into_response()
    } else {
        next.run(request).await
    };
    // Vite emits content-hashed filenames under /assets/, so a successful response is
    // cacheable forever. Everything else (HTML, API, SSE) reflects mutable repository
    // state and may never be reused from a cache.
    let cache_control = if asset && response.status() == StatusCode::OK {
        "public, max-age=31536000, immutable"
    } else {
        "no-store"
    };
    let headers = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::RegistrationStatus;
    use axum::{body::Body, routing::get};
    use tower::ServiceExt;

    #[tokio::test]
    async fn shutdown_bounds_unfinished_requests_but_not_normal_server_lifetime() {
        let drained = tokio::time::timeout(
            Duration::from_millis(100),
            finish_server(std::future::pending(), async {}, Duration::ZERO),
        )
        .await;
        assert!(
            drained.is_ok(),
            "unfinished HTTP requests must not hold the process lock forever"
        );
        assert!(drained.unwrap().is_ok());
        let still_running = tokio::time::timeout(
            Duration::from_millis(10),
            finish_server(
                std::future::pending(),
                std::future::pending(),
                Duration::ZERO,
            ),
        )
        .await;
        assert!(
            still_running.is_err(),
            "drain timeout must not limit a live server"
        );
    }

    #[tokio::test]
    async fn server_errors_are_not_hidden_by_shutdown_handling() {
        let result = finish_server(
            async { Err(std::io::Error::other("serve failed")) },
            std::future::pending(),
            Duration::ZERO,
        )
        .await;
        assert_eq!(result.unwrap_err().to_string(), "serve failed");
    }

    struct TestApp {
        directory: PathBuf,
        state: ServerState,
        app: Router,
        ids: [String; 2],
    }

    impl TestApp {
        fn new() -> Self {
            use std::sync::atomic::{AtomicU64, Ordering};
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let directory = std::env::temp_dir().join(format!(
                "gitto-server-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir(&directory).unwrap();
            let now = Instant::now();
            let mut registry = Registry::load(directory.join("registry.json"), now).unwrap();
            let first = registry.register(directory.join("one"), now).unwrap();
            let second = registry.register(directory.join("two"), now).unwrap();
            let state = ServerState::new(registry, "test-secret".into());
            let app = application(state.clone(), "127.0.0.1:47319".into());
            Self {
                directory,
                state,
                app,
                ids: [first.id, second.id],
            }
        }

        async fn request(
            &self,
            method: &str,
            uri: &str,
            headers: &[(&str, &str)],
            body: &str,
        ) -> Response {
            let mut request = Request::builder()
                .method(method)
                .uri(uri)
                .header(header::HOST, "127.0.0.1:47319");
            for (key, value) in headers {
                request = request.header(*key, *value);
            }
            self.app
                .clone()
                .oneshot(request.body(Body::from(body.to_owned())).unwrap())
                .await
                .unwrap()
        }
    }

    impl Drop for TestApp {
        fn drop(&mut self) {
            assert_eq!(
                self.directory.parent(),
                Some(std::env::temp_dir().as_path())
            );
            assert!(
                self.directory
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .starts_with("gitto-server-")
            );
            std::fs::remove_dir_all(&self.directory).unwrap();
        }
    }

    struct TempDirectory(PathBuf);

    impl TempDirectory {
        fn new() -> Self {
            use std::sync::atomic::{AtomicU64, Ordering};
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let directory = std::env::temp_dir().join(format!(
                "gitto-fingerprint-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&directory).unwrap();
            Self(directory)
        }

        fn path(&self, relative: &str) -> PathBuf {
            self.0.join(relative)
        }
    }

    impl Drop for TempDirectory {
        fn drop(&mut self) {
            assert_eq!(self.0.parent(), Some(std::env::temp_dir().as_path()));
            assert!(
                self.0
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .starts_with("gitto-fingerprint-")
            );
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn linked_worktree_git_files_resolve_to_the_shared_git_directory() {
        let tree = TempDirectory::new();
        let worktree_git = tree.path("main/.git/worktrees/topic");
        fs::create_dir_all(worktree_git.join("logs")).unwrap();
        fs::create_dir_all(tree.path("main/.git/refs")).unwrap();
        fs::write(worktree_git.join("commondir"), "../..\n").unwrap();
        fs::write(worktree_git.join("HEAD"), "ref: refs/heads/topic\n").unwrap();
        let checkout = tree.path("checkout");
        fs::create_dir(&checkout).unwrap();
        fs::write(
            checkout.join(".git"),
            format!("gitdir: {}\n", worktree_git.display()),
        )
        .unwrap();

        let directories = git_directories(&checkout);
        assert_eq!(directories.git, fs::canonicalize(&worktree_git).unwrap());
        assert_eq!(
            directories.common,
            fs::canonicalize(tree.path("main/.git")).unwrap()
        );

        // Git may write the pointer relative to the checkout.
        fs::write(
            checkout.join(".git"),
            "gitdir: ../main/.git/worktrees/topic\n",
        )
        .unwrap();
        assert_eq!(git_directories(&checkout), directories);
    }

    #[test]
    fn fingerprint_follows_a_linked_worktree_and_its_shared_refs() {
        let tree = TempDirectory::new();
        let worktree_git = tree.path("main/.git/worktrees/topic");
        fs::create_dir_all(worktree_git.join("logs")).unwrap();
        fs::create_dir_all(tree.path("main/.git/refs/heads")).unwrap();
        fs::write(worktree_git.join("commondir"), "../..\n").unwrap();
        fs::write(worktree_git.join("HEAD"), "ref: refs/heads/topic\n").unwrap();
        fs::write(worktree_git.join("index"), b"1").unwrap();
        let checkout = tree.path("checkout");
        fs::create_dir(&checkout).unwrap();
        fs::write(
            checkout.join(".git"),
            "gitdir: ../main/.git/worktrees/topic\n",
        )
        .unwrap();

        let before = fingerprint(&checkout, b"");
        fs::write(worktree_git.join("HEAD"), "ref: refs/heads/topic-two\n").unwrap();
        let after = fingerprint(&checkout, b"");
        assert_ne!(before, after, "HEAD in the worktree gitdir must count");

        fs::write(tree.path("main/.git/refs/heads/topic-two"), b"0123").unwrap();
        assert_ne!(after, fingerprint(&checkout, b""), "shared refs must count");
    }

    #[test]
    fn fingerprint_changes_when_a_working_tree_file_is_saved() {
        let tree = TempDirectory::new();
        let file = tree.path("src/main.rs");
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, b"one\n").unwrap();
        let status = b" M src/main.rs\0";
        let clean = fingerprint(&tree.0, b"");
        let dirty = fingerprint(&tree.0, status);
        assert_ne!(clean, dirty, "a newly modified file must count");

        fs::write(&file, b"one\ntwo\n").unwrap();
        let edited = fingerprint(&tree.0, status);
        assert_ne!(dirty, edited, "editing a modified file must count");

        // Saving the already-modified file with the same size still moves its mtime.
        fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_times(
                fs::FileTimes::new()
                    .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(2_000_000_000)),
            )
            .unwrap();
        assert_ne!(edited, fingerprint(&tree.0, status));
    }

    #[test]
    fn status_paths_include_nested_and_renamed_paths() {
        let paths = status_paths(b" M src/main.rs\0R  src/new.rs\0src/old.rs\0?? notes.txt\0");
        assert_eq!(
            paths.unwrap(),
            [
                PathBuf::from("src/main.rs"),
                PathBuf::from("src/new.rs"),
                PathBuf::from("src/old.rs"),
                PathBuf::from("notes.txt"),
            ]
        );
    }

    /// `count` porcelain ` M` records, formatted like Git writes them.
    fn dirty_status(count: usize) -> Vec<u8> {
        let mut output = Vec::new();
        for index in 0..count {
            output.extend_from_slice(format!(" M file-{index}\0").as_bytes());
        }
        output
    }

    #[test]
    fn status_paths_stop_at_the_scan_limit() {
        assert_eq!(
            status_paths(&dirty_status(MAX_STATUS_PATHS)).unwrap().len(),
            MAX_STATUS_PATHS
        );
        assert!(
            status_paths(&dirty_status(MAX_STATUS_PATHS + 1)).is_none(),
            "a dirty tree over the limit must fall back to hashing the records"
        );
    }

    #[test]
    fn an_over_limit_status_still_reports_the_changes_git_names() {
        let tree = TempDirectory::new();
        let before = fingerprint(&tree.0, &dirty_status(MAX_STATUS_PATHS + 1));
        let after = fingerprint(&tree.0, &dirty_status(MAX_STATUS_PATHS + 2));
        assert_ne!(before, after);
    }

    #[cfg(unix)]
    #[test]
    fn status_records_keep_raw_path_bytes() {
        use std::os::unix::ffi::OsStrExt;
        // Some filesystems allow any byte but UTF-8, so a lossy conversion would name a
        // different file and the fingerprint would never stat the real one.
        let paths = status_paths(b" M caf\xff.txt\0").unwrap();
        assert_eq!(paths[0].as_os_str().as_bytes(), b"caf\xff.txt");
    }

    #[cfg(unix)]
    #[test]
    fn fingerprint_detects_a_permission_change_on_a_modified_file() {
        use std::os::unix::fs::PermissionsExt;
        let tree = TempDirectory::new();
        let file = tree.path("script.sh");
        fs::write(&file, b"#!/bin/sh\n").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        let status = b" M script.sh\0";
        let before = fingerprint(&tree.0, status);
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        assert_ne!(before, fingerprint(&tree.0, status));
    }

    #[test]
    fn only_the_exact_authorization_header_is_accepted() {
        let expected = b"Bearer secret";
        assert!(credentials_match(expected, expected));
        assert!(!credentials_match(b"Bearer secreT", expected));
        assert!(!credentials_match(b"Bearer secre", expected));
        assert!(!credentials_match(b"Bearer secret ", expected));
        assert!(!credentials_match(b"", expected));
    }

    #[tokio::test]
    async fn a_dead_watcher_task_is_replaced_by_the_next_subscriber() {
        let tree = TempDirectory::new();
        let watchers = Watchers::default();
        let finished = tokio::spawn(async {});
        while !finished.is_finished() {
            tokio::task::yield_now().await;
        }
        let (sender, _) = watch::channel(None);
        watchers.active.lock().await.insert(
            "repo".into(),
            Watcher {
                sender,
                task: finished,
            },
        );
        // A finished task means nobody publishes on the stored channel any more.
        watchers.subscribe("repo", &tree.0).await;
        assert!(
            !watchers.active.lock().await["repo"].task.is_finished(),
            "a dead entry must be replaced by a running watcher"
        );
    }

    async fn json(response: Response) -> serde_json::Value {
        let body = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    #[tokio::test]
    async fn control_routes_require_the_private_cli_token() {
        let fixture = TestApp::new();
        for uri in ["/_gitto/health", "/_gitto/repos"] {
            for headers in [
                vec![],
                vec![("X-Gitto-Request", "1")],
                vec![("Authorization", "Bearer wrong")],
            ] {
                assert_eq!(
                    fixture.request("GET", uri, &headers, "").await.status(),
                    StatusCode::UNAUTHORIZED
                );
            }
        }
        let health = fixture
            .request(
                "GET",
                "/_gitto/health",
                &[("Authorization", "Bearer test-secret")],
                "",
            )
            .await;
        assert_eq!(health.status(), StatusCode::OK);
        assert_eq!(json(health).await["protocol"], 1);
        let response = fixture
            .request(
                "GET",
                "/_gitto/repos",
                &[("Authorization", "Bearer test-secret")],
                "",
            )
            .await;
        let entries = json(response).await;
        assert_eq!(entries.as_array().unwrap().len(), 2);
        assert_eq!(entries[0]["id"], fixture.ids[0]);
        assert_eq!(entries[1]["id"], fixture.ids[1]);
        assert_eq!(
            fixture
                .request(
                    "POST",
                    "/_gitto/repos",
                    &[("Content-Type", "application/json")],
                    r#"{"path":"/tmp"}"#
                )
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn shutdown_is_authenticated_and_idempotent() {
        let fixture = TestApp::new();
        assert_eq!(
            fixture
                .request("POST", "/_gitto/shutdown", &[], "")
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        for _ in 0..2 {
            let response = fixture
                .request(
                    "POST",
                    "/_gitto/shutdown",
                    &[("Authorization", "Bearer test-secret")],
                    "",
                )
                .await;
            assert_eq!(response.status(), StatusCode::OK);
        }
        assert!(fixture.state.sessions.lock().await.stopping);
        assert_eq!(
            fixture
                .request(
                    "GET",
                    "/_gitto/health",
                    &[("Authorization", "Bearer test-secret")],
                    ""
                )
                .await
                .status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
    }

    #[tokio::test]
    async fn explicit_stop_ends_the_server_lifecycle() {
        let fixture = TestApp::new();
        let files = daemon::ServerFiles::in_directory(fixture.directory.join("cache"));
        std::fs::create_dir(&files.directory).unwrap();
        let response = fixture
            .request(
                "POST",
                "/_gitto/shutdown",
                &[("Authorization", "Bearer test-secret")],
                "",
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        let stopped = tokio::time::timeout(
            Duration::from_secs(1),
            shutdown(fixture.state.clone(), files, 47319),
        )
        .await;
        assert!(stopped.is_ok(), "an explicit stop must end the server loop");
    }

    #[tokio::test]
    async fn registration_rejects_malformed_and_relative_paths_as_json() {
        let fixture = TestApp::new();
        for (body, expected) in [
            (r#"{"path":"relative"}"#, StatusCode::BAD_REQUEST),
            // Valid JSON that does not fit the registration shape.
            ("{}", StatusCode::UNPROCESSABLE_ENTITY),
            ("invalid", StatusCode::BAD_REQUEST),
        ] {
            let response = fixture
                .request(
                    "POST",
                    "/_gitto/repos",
                    &[
                        ("Authorization", "Bearer test-secret"),
                        ("Content-Type", "application/json"),
                    ],
                    body,
                )
                .await;
            assert_eq!(response.status(), expected);
            assert!(json(response).await["error"].is_string());
        }
        // The extractor's own status survives, so a missing JSON content type is a 415.
        let response = fixture
            .request(
                "POST",
                "/_gitto/repos",
                &[("Authorization", "Bearer test-secret")],
                r#"{"path":"/tmp"}"#,
            )
            .await;
        assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
        assert!(json(response).await["error"].is_string());
    }

    #[tokio::test]
    async fn an_oversized_registration_body_is_rejected_before_parsing() {
        let fixture = TestApp::new();
        // Larger than the extractor's default 2 MiB body limit.
        let body = format!(
            "{{\"path\":\"/tmp\",\"pad\":\"{}\"}}",
            "x".repeat(3 * 1024 * 1024)
        );
        let response = fixture
            .request(
                "POST",
                "/_gitto/repos",
                &[
                    ("Authorization", "Bearer test-secret"),
                    ("Content-Type", "application/json"),
                ],
                &body,
            )
            .await;
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert!(json(response).await["error"].is_string());
    }

    #[tokio::test]
    async fn git_apis_are_scoped_to_a_registered_repository() {
        let fixture = TestApp::new();
        for id in &fixture.ids {
            let uri = format!("/r/{id}/api/file?source=invalid&path=a");
            let response = fixture.request("GET", &uri, &[], "").await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            assert!(json(response).await["error"].is_string());
        }
        for uri in [
            "/r/unknown/api/file?source=invalid&path=a",
            "/api/repo",
            "/r/unknown/",
        ] {
            assert_eq!(
                fixture.request("GET", uri, &[], "").await.status(),
                StatusCode::NOT_FOUND
            );
        }
        let missing = fixture
            .request("GET", &format!("/r/{}/api/repo", fixture.ids[0]), &[], "")
            .await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        assert!(json(missing).await["error"].is_string());
    }

    #[tokio::test]
    async fn browser_mutations_require_non_simple_same_origin_requests() {
        let fixture = TestApp::new();
        let uri = format!("/r/{}/api/close", fixture.ids[0]);
        for headers in [
            vec![],
            vec![("X-Gitto-Request", "0")],
            vec![("X-Gitto-Request", "1"), ("Sec-Fetch-Site", "cross-site")],
            vec![("X-Gitto-Request", "1"), ("Origin", "http://evil.example")],
        ] {
            assert_eq!(
                fixture.request("POST", &uri, &headers, "").await.status(),
                StatusCode::FORBIDDEN
            );
        }
        assert_eq!(
            fixture
                .request(
                    "POST",
                    &uri,
                    &[
                        ("X-Gitto-Request", "1"),
                        ("Origin", "http://127.0.0.1:47319"),
                        ("Sec-Fetch-Site", "same-origin")
                    ],
                    ""
                )
                .await
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            fixture.request("GET", &uri, &[], "").await.status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
    }

    #[tokio::test]
    async fn explicit_close_removes_one_repository_for_every_tab() {
        let fixture = TestApp::new();
        let [first, second] = &fixture.ids;
        let close_uri = format!("/r/{first}/api/close");
        assert_eq!(
            fixture.request("POST", &close_uri, &[], "").await.status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            fixture
                .request("POST", &close_uri, &[("X-Gitto-Request", "1")], "")
                .await
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            fixture
                .request("POST", &close_uri, &[("X-Gitto-Request", "1")], "")
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fixture
                .request("GET", &format!("/r/{first}/api/repo"), &[], "")
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        // The other registration still resolves, so its API reaches the query validation.
        assert_eq!(
            fixture
                .request(
                    "GET",
                    &format!("/r/{second}/api/file?source=invalid&path=a"),
                    &[],
                    ""
                )
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        {
            let sessions = fixture.state.lock().await.unwrap();
            assert_eq!(sessions.registry.list(Instant::now()).len(), 1);
            assert_eq!(sessions.registry.list(Instant::now())[0].id, *second);
            assert!(!sessions.registry.should_shutdown(Instant::now()));
        }
        assert_eq!(
            fixture
                .request(
                    "POST",
                    &format!("/r/{second}/api/close"),
                    &[("X-Gitto-Request", "1")],
                    ""
                )
                .await
                .status(),
            StatusCode::OK
        );
        assert!(
            fixture
                .state
                .lock()
                .await
                .unwrap()
                .registry
                .should_shutdown(Instant::now())
        );
        let reloaded =
            Registry::load(fixture.directory.join("registry.json"), Instant::now()).unwrap();
        assert!(reloaded.list(Instant::now()).is_empty());
    }

    #[tokio::test]
    async fn retained_pages_have_a_canonical_url_and_preserve_view_query() {
        let fixture = TestApp::new();
        let id = &fixture.ids[0];
        let response = fixture
            .request("GET", &format!("/r/{id}?rev=topic%2Fone"), &[], "")
            .await;
        assert_eq!(response.status(), StatusCode::PERMANENT_REDIRECT);
        assert_eq!(
            response.headers()[header::LOCATION],
            format!("/r/{id}/?rev=topic%2Fone")
        );
        let page = fixture.request("GET", &format!("/r/{id}/"), &[], "").await;
        assert_eq!(page.status(), StatusCode::OK);
        assert_eq!(page.headers()[header::CONTENT_TYPE], "text/html");
    }

    #[tokio::test]
    async fn requests_cannot_resurrect_a_server_after_shutdown_is_committed() {
        let fixture = TestApp::new();
        fixture.state.sessions.lock().await.stopping = true;
        for uri in ["/_gitto/health", "/_gitto/repos"] {
            assert_eq!(
                fixture
                    .request("GET", uri, &[("Authorization", "Bearer test-secret")], "")
                    .await
                    .status(),
                StatusCode::SERVICE_UNAVAILABLE
            );
        }
        assert_eq!(
            fixture
                .request(
                    "POST",
                    &format!("/r/{}/api/close", fixture.ids[0]),
                    &[("X-Gitto-Request", "1")],
                    ""
                )
                .await
                .status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
    }

    #[tokio::test]
    async fn cross_origin_requests_cannot_mutate_local_sessions() {
        let app = Router::new()
            .route("/mutate", axum::routing::post(|| async { "active" }))
            .layer(middleware::from_fn_with_state(
                "127.0.0.1:47319".to_owned(),
                protect,
            ));
        for (origin, status) in [
            ("https://evil.example", StatusCode::FORBIDDEN),
            ("null", StatusCode::FORBIDDEN),
            ("http://localhost:47319", StatusCode::FORBIDDEN),
            ("http://127.0.0.1:47319", StatusCode::OK),
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/mutate")
                        .header(header::HOST, "127.0.0.1:47319")
                        .header(header::ORIGIN, origin)
                        .header("X-Gitto-Request", "1")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), status, "origin: {origin}");
        }
    }

    #[tokio::test]
    async fn only_the_bound_loopback_host_can_access_content() {
        let app = Router::new().route("/", get(|| async { "repo" })).layer(
            middleware::from_fn_with_state("127.0.0.1:3000".to_owned(), protect),
        );
        for (host, status) in [
            ("evil.example:3000", StatusCode::FORBIDDEN),
            ("localhost:3000", StatusCode::FORBIDDEN),
            ("127.0.0.1:3000", StatusCode::OK),
        ] {
            let request = Request::builder()
                .uri("/")
                .header(header::HOST, host)
                .body(Body::empty())
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), status);
            if status == StatusCode::OK {
                assert_eq!(
                    response.headers()[header::X_CONTENT_TYPE_OPTIONS],
                    "nosniff"
                );
                assert!(
                    !response
                        .headers()
                        .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                );
            }
        }
        let response = app
            .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    /// Read one body frame into `text`; returns false when the stream ended.
    async fn next_chunk(body: &mut Body, text: &mut String) -> bool {
        use http_body_util::BodyExt;
        match body.frame().await {
            Some(Ok(frame)) => {
                if let Ok(data) = frame.into_data() {
                    text.push_str(&String::from_utf8_lossy(&data));
                }
                true
            }
            _ => false,
        }
    }

    async fn data_line(text: &str) -> serde_json::Value {
        data_lines(text).into_iter().next().expect("a data line")
    }

    /// Every `data:` payload the stream has delivered so far, in order.
    fn data_lines(text: &str) -> Vec<serde_json::Value> {
        text.lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .map(|data| serde_json::from_str(data).unwrap())
            .collect()
    }

    /// A repository-shaped directory so the fingerprint has something to observe.
    fn create_repository(fixture: &TestApp, name: &str) -> PathBuf {
        let repository = fixture.directory.join(name).join(".git");
        fs::create_dir_all(&repository).unwrap();
        fs::write(repository.join("HEAD"), b"ref: refs/heads/main\n").unwrap();
        repository
    }

    async fn open_stream(fixture: &TestApp, id: &str) -> (Body, String) {
        let response = fixture
            .request("GET", &format!("/r/{id}/api/events"), &[], "")
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        let mut body = response.into_body();
        let mut text = String::new();
        assert!(
            next_chunk(&mut body, &mut text).await,
            "a stream opens with the repository's current version"
        );
        (body, text)
    }

    fn assert_version(payload: &serde_json::Value) -> String {
        let version = payload["version"]
            .as_str()
            .expect("a version fingerprint")
            .to_owned();
        assert_eq!(version.len(), 16);
        assert!(version.bytes().all(|byte| byte.is_ascii_hexdigit()));
        version
    }

    #[tokio::test]
    async fn event_streams_mark_the_session_active_and_report_real_changes() {
        let fixture = TestApp::new();
        let id = &fixture.ids[0];
        assert_eq!(
            fixture
                .request("GET", "/r/unknown/api/events", &[], "")
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        let repository = create_repository(&fixture, "one");
        tokio::time::pause();
        let response = fixture
            .request("GET", &format!("/r/{id}/api/events"), &[], "")
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/event-stream"
        );
        {
            let sessions = fixture.state.lock().await.unwrap();
            assert_eq!(
                sessions.registry.list(Instant::now())[0].status,
                RegistrationStatus::Active
            );
            assert!(!sessions.registry.should_shutdown(Instant::now()));
        }
        let mut body = response.into_body();
        let mut text = String::new();
        // The first event is the version the stream starts from, not a change.
        assert!(
            next_chunk(&mut body, &mut text).await,
            "a stream opens with the repository's current version"
        );
        assert!(text.contains("event: change"));
        let payloads = data_lines(&text);
        assert_eq!(payloads.len(), 1, "one snapshot on connect");
        assert_eq!(payloads[0]["snapshot"], serde_json::Value::Bool(true));
        let baseline = assert_version(&payloads[0]);
        // Only a real change is pushed afterwards, without the snapshot marker.
        fs::write(repository.join("HEAD"), b"ref: refs/heads/topic\n").unwrap();
        tokio::time::advance(CHANGE_POLL_INTERVAL * 3).await;
        while data_lines(&text).len() < 2 {
            assert!(
                next_chunk(&mut body, &mut text).await,
                "missing change event"
            );
        }
        let payloads = data_lines(&text);
        assert!(
            payloads[1].get("snapshot").is_none(),
            "a change event carries no snapshot marker"
        );
        assert_ne!(assert_version(&payloads[1]), baseline);
    }

    /// Poll the server until the shared watcher map holds `expected` entries. The entry is
    /// removed by the watcher task itself, so the test must let background tasks run.
    async fn wait_for_watchers(fixture: &TestApp, expected: usize) {
        for _ in 0..50 {
            if fixture.state.watchers.len().await == expected {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!(
            "expected {expected} shared watchers, found {}",
            fixture.state.watchers.len().await
        );
    }

    #[tokio::test]
    async fn one_shared_watcher_serves_every_tab_and_each_repository_keeps_its_own() {
        let fixture = TestApp::new();
        let repository = create_repository(&fixture, "one");
        tokio::time::pause();
        let (mut first_body, mut first_text) = open_stream(&fixture, &fixture.ids[0]).await;
        let (mut second_body, mut second_text) = open_stream(&fixture, &fixture.ids[0]).await;
        assert_eq!(
            data_lines(&first_text)[0],
            data_lines(&second_text)[0],
            "both tabs start from the same shared version"
        );
        assert_eq!(
            fixture.state.watchers.len().await,
            1,
            "tabs on one registration share a single polling task"
        );
        let (_other_body, other_text) = open_stream(&fixture, &fixture.ids[1]).await;
        assert_eq!(
            fixture.state.watchers.len().await,
            2,
            "each registration has its own watcher"
        );
        assert_version(&data_lines(&other_text)[0]);

        // One poll of the shared watcher reaches every tab with the same version.
        fs::write(repository.join("HEAD"), b"ref: refs/heads/topic\n").unwrap();
        tokio::time::advance(CHANGE_POLL_INTERVAL * 3).await;
        while data_lines(&first_text).len() < 2 {
            assert!(next_chunk(&mut first_body, &mut first_text).await);
        }
        while data_lines(&second_text).len() < 2 {
            assert!(next_chunk(&mut second_body, &mut second_text).await);
        }
        assert_eq!(data_lines(&second_text)[1], data_lines(&first_text)[1]);
        assert_ne!(
            data_lines(&first_text)[1]["version"],
            data_lines(&first_text)[0]["version"]
        );
    }

    #[tokio::test]
    async fn a_reconnecting_stream_starts_with_the_version_it_missed() {
        let fixture = TestApp::new();
        let id = &fixture.ids[0];
        let repository = create_repository(&fixture, "one");
        tokio::time::pause();
        let (body, text) = open_stream(&fixture, id).await;
        let baseline = assert_version(&data_lines(&text)[0]);
        drop(body);
        wait_for_watchers(&fixture, 0).await;

        // The repository changed while the tab was disconnected.
        fs::write(repository.join("HEAD"), b"ref: refs/heads/topic\n").unwrap();
        let (_body, text) = open_stream(&fixture, id).await;
        let payloads = data_lines(&text);
        assert_eq!(payloads[0]["snapshot"], serde_json::Value::Bool(true));
        assert_ne!(
            assert_version(&payloads[0]),
            baseline,
            "a reconnecting stream must report the version seen now"
        );
    }

    #[tokio::test]
    async fn the_shared_watcher_stops_with_its_last_subscriber() {
        let fixture = TestApp::new();
        create_repository(&fixture, "one");
        let (first_body, _) = open_stream(&fixture, &fixture.ids[0]).await;
        let (second_body, _) = open_stream(&fixture, &fixture.ids[0]).await;
        assert_eq!(fixture.state.watchers.len().await, 1);
        drop(first_body);
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(
            fixture.state.watchers.len().await,
            1,
            "the remaining tab keeps the watcher alive"
        );
        drop(second_body);
        wait_for_watchers(&fixture, 0).await;
    }

    #[tokio::test]
    async fn closing_a_repository_ends_open_event_streams_with_a_closed_event() {
        let fixture = TestApp::new();
        let id = &fixture.ids[0];
        tokio::time::pause();
        let response = fixture
            .request("GET", &format!("/r/{id}/api/events"), &[], "")
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        let mut body = response.into_body();
        assert_eq!(
            fixture
                .request(
                    "POST",
                    &format!("/r/{id}/api/close"),
                    &[("X-Gitto-Request", "1")],
                    ""
                )
                .await
                .status(),
            StatusCode::OK
        );
        let mut text = String::new();
        while !text.contains("event: closed") {
            assert!(
                next_chunk(&mut body, &mut text).await,
                "missing closed event"
            );
        }
        assert!(data_line(&text).await.is_object());
        // The stream ends right after the closed event.
        assert!(!next_chunk(&mut body, &mut text).await);
        // The registration is gone for every route and every tab.
        assert_eq!(
            fixture
                .request("GET", &format!("/r/{id}/api/repo"), &[], "")
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        // The other registration survives the close.
        let reloaded =
            Registry::load(fixture.directory.join("registry.json"), Instant::now()).unwrap();
        assert_eq!(reloaded.list(Instant::now())[0].id, fixture.ids[1]);
    }

    #[tokio::test]
    async fn stopping_ends_open_event_streams_so_the_drain_finishes() {
        let fixture = TestApp::new();
        create_repository(&fixture, "one");
        let (mut body, _text) = open_stream(&fixture, &fixture.ids[0]).await;
        assert_eq!(fixture.state.watchers.len().await, 1);
        // The stream is long-lived: reading it is still pending before the stop.
        let mut idle = String::new();
        let pending =
            tokio::time::timeout(Duration::from_millis(50), next_chunk(&mut body, &mut idle)).await;
        assert!(pending.is_err(), "an idle event stream keeps its body open");

        let response = fixture
            .request(
                "POST",
                "/_gitto/shutdown",
                &[("Authorization", "Bearer test-secret")],
                "",
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK);

        // The body ends without the drain timeout having to cut it off.
        let mut text = String::new();
        let ended = tokio::time::timeout(Duration::from_secs(1), async {
            while next_chunk(&mut body, &mut text).await {}
        })
        .await;
        assert!(ended.is_ok(), "a stop must close open event streams");
        assert!(
            !text.contains("event: closed"),
            "a server stop is not a repository removal"
        );
        wait_for_watchers(&fixture, 0).await;
    }

    #[tokio::test]
    async fn a_disconnected_event_stream_releases_its_connection_slot() {
        let fixture = TestApp::new();
        let id = &fixture.ids[0];
        tokio::time::pause();
        let response = fixture
            .request("GET", &format!("/r/{id}/api/events"), &[], "")
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        drop(response.into_body());
        // Dropping the stream body ends the producer, which releases its connection slot.
        for _ in 0..50 {
            tokio::time::advance(Duration::from_millis(100)).await;
            let released = {
                let sessions = fixture.state.lock().await.unwrap();
                // With no open connections, only the ordinary idle grace keeps the
                // server running.
                sessions.registry.should_shutdown(
                    Instant::now() + registry::HEARTBEAT_TIMEOUT + registry::IDLE_GRACE,
                )
            };
            if released {
                return;
            }
        }
        panic!("dropping the stream body must release the connection slot");
    }
}
