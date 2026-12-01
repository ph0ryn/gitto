use serde::{Deserialize, Serialize};

pub const MAX_CONTENT: usize = 2 * 1024 * 1024;
pub const MAX_SEARCH_MATCHES: usize = 200;

/// Git tree object for the empty tree; `git diff` accepts it without the object existing.
pub const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoInfo {
    pub app_version: &'static str,
    pub name: String,
    pub path: String,
    pub head: Option<String>,
    pub bare: bool,
    pub branches: Vec<Branch>,
}

#[derive(Serialize)]
pub struct Branch {
    pub name: String,
    pub revision: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitInfo {
    pub id: String,
    pub short_id: String,
    pub summary: String,
    pub message: String,
    pub author: String,
    pub time: i64,
    pub parents: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub commits: Vec<CommitInfo>,
    pub has_more: bool,
    pub total: usize,
}

#[derive(Serialize)]
pub struct TreeListing {
    pub entries: Vec<TreeEntry>,
    pub revision: String,
}

#[derive(Debug, Serialize)]
pub struct TreeEntry {
    pub name: String,
    pub path: String,
    pub kind: &'static str,
    pub size: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct FileContent {
    pub path: String,
    pub kind: &'static str,
    pub content: Option<String>,
    pub size: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LineChangeKind {
    Added,
    Modified,
    Deleted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LineChange {
    pub line: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<usize>,
    pub kind: LineChangeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub boundary: Option<bool>,
}

/// A tree entry together with the file contents opened for it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileView {
    pub entry: TreeEntry,
    #[serde(flatten)]
    pub file: FileContent,
    pub removed: bool,
    pub changes: Vec<LineChange>,
    pub changes_truncated: bool,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub files: Vec<SearchFile>,
    pub truncated: bool,
    pub skipped_files: usize,
}

#[derive(Serialize)]
pub struct SearchFile {
    pub path: String,
    pub matches: Vec<usize>,
    pub snippets: Vec<SearchSnippet>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSnippet {
    pub start_line: usize,
    pub content: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub path: String,
    pub old_path: Option<String>,
    pub status: &'static str,
    pub stats: DiffFile,
}

impl Change {
    /// A change carrying the diff statistics of the same pass that listed it.
    pub fn new(stats: DiffFile) -> Self {
        Self {
            path: stats.path.clone(),
            old_path: stats.old_path.clone(),
            status: stats.status,
            stats,
        }
    }
}

#[derive(Default, Serialize)]
pub struct WorkingStatus {
    pub staged: Vec<Change>,
    pub unstaged: Vec<Change>,
    pub untracked: Vec<Change>,
    pub conflicts: Vec<Change>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: &'static str,
    pub additions: usize,
    pub deletions: usize,
    pub binary: bool,
    pub too_large: bool,
}

#[derive(Serialize)]
pub struct DiffResult {
    pub patch: String,
    pub files: Vec<DiffFile>,
    pub truncated: bool,
}

#[derive(Deserialize)]
pub struct RevisionQuery {
    #[serde(default = "head")]
    pub revision: String,
    #[serde(default)]
    pub path: String,
}

#[derive(Deserialize)]
pub struct CommitsQuery {
    #[serde(default = "head")]
    pub revision: String,
    #[serde(default)]
    pub offset: usize,
    #[serde(default = "page_size")]
    pub limit: usize,
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum FileSource {
    Commit,
    Index,
    Worktree,
}

#[derive(Deserialize)]
pub struct FileQuery {
    #[serde(default = "commit_source")]
    pub source: FileSource,
    #[serde(default = "head")]
    pub revision: String,
    pub path: String,
}

#[derive(Deserialize)]
pub struct FileViewQuery {
    #[serde(default = "head")]
    pub revision: String,
    pub path: String,
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum SearchSource {
    Commit,
    Worktree,
}

#[derive(Deserialize)]
pub struct SearchQuery {
    pub source: SearchSource,
    #[serde(default = "head")]
    pub revision: String,
    pub query: String,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum DiffSource {
    Staged,
    Unstaged,
    Untracked,
    Worktree,
    Commit,
}

#[derive(Deserialize)]
pub struct DiffQuery {
    pub source: DiffSource,
    #[serde(default = "head")]
    pub revision: String,
    pub path: Option<String>,
    #[serde(default, rename = "statsOnly")]
    pub stats_only: bool,
}

fn head() -> String {
    "HEAD".into()
}

fn page_size() -> usize {
    50
}

fn commit_source() -> FileSource {
    FileSource::Commit
}
