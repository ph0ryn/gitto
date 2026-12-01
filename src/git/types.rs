use serde::{Deserialize, Serialize, Serializer, ser::SerializeStruct};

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

/// Statistics of one changed file; the same shape the status and history
/// listings carry.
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

/// One changed file in a diff, with its statistics and structured hunks.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    #[serde(flatten)]
    pub file: DiffFile,
    pub hunks: Vec<DiffHunk>,
}

impl FileDiff {
    pub fn new(file: DiffFile) -> Self {
        Self {
            file,
            hunks: Vec::new(),
        }
    }
}

/// One `@@ -old_start,old_lines +new_start,new_lines @@` range and its lines.
///
/// The wire form keeps the range metadata and encodes the lines as one tagged
/// body string (`" kept\n-old\n+new\n\\"`) instead of a JSON object per line;
/// the typed lines stay available in Rust for daemon-side file views.
#[derive(Clone)]
pub struct DiffHunk {
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub lines: Vec<DiffLine>,
}

impl Serialize for DiffHunk {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut hunk = serializer.serialize_struct("DiffHunk", 5)?;
        hunk.serialize_field("oldStart", &self.old_start)?;
        hunk.serialize_field("oldLines", &self.old_lines)?;
        hunk.serialize_field("newStart", &self.new_start)?;
        hunk.serialize_field("newLines", &self.new_lines)?;
        hunk.serialize_field("body", &HunkBody(&self.lines))?;
        hunk.end()
    }
}

/// Tagged hunk body: every line starts with its kind tag and lines are joined
/// by a newline. Text keeps its own prefix characters and any trailing `\r`.
struct HunkBody<'a>(&'a [DiffLine]);

impl Serialize for HunkBody<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut body = String::new();
        for (index, line) in self.0.iter().enumerate() {
            if index > 0 {
                body.push('\n');
            }
            body.push(line.kind.tag());
            if line.kind != DiffLineKind::NoNewline {
                body.push_str(&line.text);
            }
        }
        serializer.serialize_str(&body)
    }
}

/// One hunk line without its patch prefix or trailing newline.
#[derive(Clone)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub text: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum DiffLineKind {
    Context,
    Added,
    Deleted,
    /// `\ No newline at end of file` after the previous line.
    NoNewline,
}

impl DiffLineKind {
    fn tag(self) -> char {
        match self {
            Self::Context => ' ',
            Self::Added => '+',
            Self::Deleted => '-',
            Self::NoNewline => '\\',
        }
    }
}

#[derive(Serialize)]
pub struct DiffResult {
    pub files: Vec<FileDiff>,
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

#[cfg(test)]
mod tests {
    use super::*;

    fn line(kind: DiffLineKind, text: &str) -> DiffLine {
        DiffLine {
            kind,
            text: text.to_owned(),
        }
    }

    fn hunk(lines: Vec<DiffLine>) -> DiffHunk {
        let old_lines = lines
            .iter()
            .filter(|line| matches!(line.kind, DiffLineKind::Context | DiffLineKind::Deleted))
            .count();
        let new_lines = lines
            .iter()
            .filter(|line| matches!(line.kind, DiffLineKind::Context | DiffLineKind::Added))
            .count();
        DiffHunk {
            old_start: 1,
            old_lines,
            new_start: 1,
            new_lines,
            lines,
        }
    }

    #[test]
    fn hunk_wire_form_keeps_metadata_and_encodes_a_tagged_body() {
        let value = serde_json::to_value(hunk(vec![
            line(DiffLineKind::Context, " kept"),
            line(DiffLineKind::Deleted, ""),
            line(DiffLineKind::Added, "+plus"),
            line(DiffLineKind::Added, "tab\r"),
            line(DiffLineKind::NoNewline, ""),
        ]))
        .expect("hunk json");
        assert_eq!(value["oldStart"], 1);
        assert_eq!(value["oldLines"], 2);
        assert_eq!(value["newStart"], 1);
        assert_eq!(value["newLines"], 3);
        assert_eq!(value["body"], "  kept\n-\n++plus\n+tab\r\n\\");
        assert!(value.get("lines").is_none());
    }

    #[test]
    fn empty_hunks_serialize_an_empty_body() {
        assert_eq!(serde_json::to_value(hunk(Vec::new())).unwrap()["body"], "");
    }

    #[test]
    fn hunk_bodies_stay_close_to_the_legacy_patch_size() {
        let added = |text: &str| hunk(vec![line(DiffLineKind::Added, text); 20_000]);
        let short = serde_json::to_string(&added("x")).expect("short");
        // Legacy JSON patch: `+x\n` per line inside the patch string (~80 KiB).
        assert!(short.len() < 81_000, "{}", short.len());
        let medium = serde_json::to_string(&added(&"a".repeat(80))).expect("medium");
        // Legacy JSON patch: `+` + 80 chars + escaped newline per line.
        assert!(medium.len() < 1_670_000, "{}", medium.len());
    }
}
