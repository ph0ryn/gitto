use axum::{
    Json, Router,
    extract::{Extension, Query, rejection::QueryRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Serialize;
use std::{path::PathBuf, sync::Arc};

use crate::git::{
    self, CommitsQuery, DiffQuery, FileQuery, FileViewQuery, RevisionQuery, SearchQuery,
};

/// Repository-specific state inserted as a request extension by the server for each
/// `/r/{id}/api` request.
#[derive(Clone)]
pub struct AppState {
    pub repository: Arc<PathBuf>,
}

/// Non-Git API errors for route fallbacks.
#[derive(Debug)]
struct ApiError(StatusCode, &'static str);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        #[derive(Serialize)]
        struct ErrorBody {
            error: &'static str,
        }
        (self.0, Json(ErrorBody { error: self.1 })).into_response()
    }
}

impl IntoResponse for git::Error {
    fn into_response(self) -> Response {
        let status = match &self {
            Self::Invalid(_) => StatusCode::BAD_REQUEST,
            Self::NotFound(_) => StatusCode::NOT_FOUND,
            Self::Unsupported(_) => StatusCode::UNPROCESSABLE_ENTITY,
            Self::NoWorktree => StatusCode::CONFLICT,
            Self::Git(_) => StatusCode::INTERNAL_SERVER_ERROR,
            Self::Io(error) if error.kind() == std::io::ErrorKind::NotFound => {
                StatusCode::NOT_FOUND
            }
            Self::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        #[derive(Serialize)]
        struct ErrorBody {
            error: String,
        }
        (
            status,
            Json(ErrorBody {
                error: self.to_string(),
            }),
        )
            .into_response()
    }
}

/// The API router is built once at startup; the repository itself arrives per request in
/// `AppState`.
pub fn routes<S>() -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    Router::new()
        .route("/repo", get(repo))
        .route("/commits", get(commits))
        .route("/tree", get(tree))
        .route("/file", get(file))
        .route("/file-view", get(file_view))
        .route("/search", get(search))
        .route("/status", get(status))
        .route("/diff", get(diff))
        .method_not_allowed_fallback(|| async {
            ApiError(
                StatusCode::METHOD_NOT_ALLOWED,
                "Only GET requests are supported",
            )
        })
        .fallback(|| async { ApiError(StatusCode::NOT_FOUND, "Unknown API route") })
}

async fn repo(Extension(state): Extension<AppState>) -> Result<Json<git::RepoInfo>, git::Error> {
    Ok(Json(git::Git::open(git_root(&state)).info().await?))
}

async fn commits(
    Extension(state): Extension<AppState>,
    query: Result<Query<CommitsQuery>, QueryRejection>,
) -> Result<Json<git::History>, git::Error> {
    let Query(query) = query.map_err(|error| git::Error::Invalid(error.body_text()))?;
    Ok(Json(git::Git::open(git_root(&state)).commits(query).await?))
}

async fn tree(
    Extension(state): Extension<AppState>,
    query: Result<Query<RevisionQuery>, QueryRejection>,
) -> Result<Json<git::TreeListing>, git::Error> {
    let Query(query) = query.map_err(|error| git::Error::Invalid(error.body_text()))?;
    Ok(Json(git::Git::open(git_root(&state)).tree(query).await?))
}

async fn file(
    Extension(state): Extension<AppState>,
    query: Result<Query<FileQuery>, QueryRejection>,
) -> Result<Json<git::FileContent>, git::Error> {
    let Query(query) = query.map_err(|error| git::Error::Invalid(error.body_text()))?;
    Ok(Json(git::Git::open(git_root(&state)).file(query).await?))
}

async fn file_view(
    Extension(state): Extension<AppState>,
    query: Result<Query<FileViewQuery>, QueryRejection>,
) -> Result<Json<git::FileView>, git::Error> {
    let Query(query) = query.map_err(|error| git::Error::Invalid(error.body_text()))?;
    Ok(Json(
        git::Git::open(git_root(&state)).file_view(query).await?,
    ))
}

async fn status(
    Extension(state): Extension<AppState>,
) -> Result<Json<git::WorkingStatus>, git::Error> {
    Ok(Json(git::Git::open(git_root(&state)).status().await?))
}

async fn search(
    Extension(state): Extension<AppState>,
    query: Result<Query<SearchQuery>, QueryRejection>,
) -> Result<Json<git::SearchResult>, git::Error> {
    let Query(query) = query.map_err(|error| git::Error::Invalid(error.body_text()))?;
    if query.query.is_empty()
        || query.query.len() > 1024
        || query.query.contains(['\0', '\n', '\r'])
    {
        return Err(git::Error::Invalid(
            "Search text must be a single nonempty line of at most 1024 bytes".into(),
        ));
    }
    Ok(Json(git::Git::open(git_root(&state)).search(query).await?))
}

async fn diff(
    Extension(state): Extension<AppState>,
    query: Result<Query<DiffQuery>, QueryRejection>,
) -> Result<Json<git::DiffResult>, git::Error> {
    let Query(query) = query.map_err(|error| git::Error::Invalid(error.body_text()))?;
    Ok(Json(git::Git::open(git_root(&state)).diff(query).await?))
}

fn git_root(state: &AppState) -> PathBuf {
    state.repository.to_path_buf()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worktree_diff_query_accepts_the_read_only_comparison_source() {
        let query = Query::<DiffQuery>::try_from_uri(
            &"/api/diff?source=worktree&path=src%2Fmain.rs"
                .parse()
                .unwrap(),
        )
        .unwrap()
        .0;
        assert_eq!(
            serde_json::to_value(query.source).unwrap(),
            serde_json::json!("worktree")
        );
        assert_eq!(query.revision, "HEAD");
        assert_eq!(query.path.as_deref(), Some("src/main.rs"));
        assert!(!query.stats_only);
    }
    use axum::{
        body::Body,
        http::{Request, header},
    };
    use tower::ServiceExt;

    #[tokio::test]
    async fn malformed_query_is_rejected_as_json_before_opening_a_repository() {
        let state = AppState {
            repository: Arc::new(PathBuf::from("/no-repository")),
        };
        let app: Router = routes();
        for uri in [
            "/file?source=invalid&path=a",
            "/file",
            "/file-view",
            "/file-view?revision=",
            "/commits?limit=invalid",
            "/diff?source=invalid",
            "/diff?source=staged&statsOnly=invalid",
            "/search?source=invalid&query=hello",
            "/search?source=worktree",
            "/search?source=worktree&query=",
            "/search?source=worktree&query=one%0Atwo",
        ] {
            let mut request = Request::builder().uri(uri).body(Body::empty()).unwrap();
            request.extensions_mut().insert(state.clone());
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        }
    }

    #[test]
    fn errors_have_explicit_http_status() {
        assert_eq!(
            git::Error::Invalid("path".into()).into_response().status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            git::Error::NotFound("file".into()).into_response().status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            git::Error::NoWorktree.into_response().status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            git::Error::Unsupported("encoding".into())
                .into_response()
                .status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
}
