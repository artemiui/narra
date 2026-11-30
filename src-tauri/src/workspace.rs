//! A workspace is a folder of Markdown notes. Rust owns the index of its notes and
//! folders, keeps it current through a recursive watcher, and answers fuzzy queries,
//! so the webview only ever receives finished results.

use ignore::{WalkBuilder, WalkState};
use notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};
use nucleo_matcher::{
    pattern::{CaseMatching, Normalization, Pattern},
    Config, Matcher, Utf32Str,
};
use serde::Serialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    time::{Duration, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, String>;

const FIND_LIMIT: usize = 80;
const SKIPPED_DIRS: [&str; 1] = ["node_modules"];

pub fn is_note(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"))
}

/// Folder and note paths relative to the root, using forward slashes.
#[derive(Clone, Serialize, PartialEq, Eq, Default)]
pub struct Tree {
    pub dirs: Vec<String>,
    pub notes: Vec<String>,
}

#[derive(Serialize)]
pub struct Hit {
    pub path: String,
    /// UTF-16 offsets into `path` without its extension, for highlighting in the webview.
    pub indices: Vec<u32>,
    pub mtime: u64,
}

#[derive(Default)]
struct Index {
    notes: BTreeMap<String, u64>,
    dirs: BTreeSet<String>,
}

pub struct Workspace {
    pub root: PathBuf,
    index: RwLock<Index>,
}

fn mtime(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64)
}

fn scan(root: &Path) -> Index {
    let found = Mutex::new(Index::default());
    WalkBuilder::new(root)
        .hidden(true)
        .filter_entry(|e| {
            !(e.file_type().is_some_and(|t| t.is_dir())
                && SKIPPED_DIRS.iter().any(|s| e.file_name() == *s))
        })
        .build_parallel()
        .run(|| {
            Box::new(|entry| {
                let Ok(entry) = entry else {
                    return WalkState::Continue;
                };
                if entry.depth() == 0 {
                    return WalkState::Continue;
                }
                let Some(rel) = relative(root, entry.path()) else {
                    return WalkState::Continue;
                };
                let Some(kind) = entry.file_type() else {
                    return WalkState::Continue;
                };
                if kind.is_dir() {
                    found.lock().unwrap().dirs.insert(rel);
                } else if kind.is_file() && is_note(entry.path()) {
                    let time = entry.metadata().map_or(0, |m| mtime(&m));
                    found.lock().unwrap().notes.insert(rel, time);
                }
                WalkState::Continue
            })
        });
    found.into_inner().unwrap()
}

/// The workspace-relative path of `path`, or None when it is outside the root or hidden.
fn relative(root: &Path, path: &Path) -> Option<String> {
    let mut parts = Vec::new();
    for c in path.strip_prefix(root).ok()?.components() {
        let Component::Normal(s) = c else { return None };
        let s = s.to_str()?;
        if s.starts_with('.') {
            return None;
        }
        parts.push(s);
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

fn without_extension(rel: &str) -> &str {
    match rel.rfind('.') {
        Some(i) if i > rel.rfind('/').map_or(0, |s| s + 1) => &rel[..i],
        _ => rel,
    }
}

/// Converts nucleo's char indices into UTF-16 offsets for JavaScript strings.
fn utf16_indices(text: &str, chars: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(chars.len());
    let (mut want, mut offset) = (chars.iter().peekable(), 0u32);
    for (i, ch) in text.chars().enumerate() {
        while want.peek().is_some_and(|&&w| w as usize == i) {
            out.push(offset);
            want.next();
        }
        offset += ch.len_utf16() as u32;
    }
    out
}

fn check_segment(s: &str) -> Result<()> {
    if s.trim().is_empty() {
        return Err("Names can't be empty".into());
    }
    if s == "." || s == ".." || s.starts_with('.') {
        return Err("Names can't start with a dot".into());
    }
    if let Some(c) = s
        .chars()
        .find(|c| c.is_control() || r#"<>:"\|?*"#.contains(*c))
    {
        return Err(format!("Names can't contain “{c}”"));
    }
    if s.ends_with(' ') || s.ends_with('.') {
        return Err("Names can't end with a space or a dot".into());
    }
    let stem = s.split('.').next().unwrap_or(s).to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.ends_with(|c: char| c.is_ascii_digit()));
    if reserved {
        return Err(format!("“{s}” is reserved by Windows"));
    }
    Ok(())
}

impl Workspace {
    pub fn open(root: PathBuf) -> Self {
        let index = scan(&root);
        Self {
            root,
            index: RwLock::new(index),
        }
    }

    pub fn rel(&self, path: &Path) -> Option<String> {
        relative(&self.root, path)
    }

    /// Resolves a user-supplied relative path, rejecting anything that escapes the root.
    pub fn abs(&self, rel: &str) -> Result<PathBuf> {
        let mut path = self.root.clone();
        for part in rel.trim_matches('/').split('/') {
            check_segment(part)?;
            path.push(part);
        }
        Ok(path)
    }

    pub fn tree(&self) -> Tree {
        let index = self.index.read().unwrap();
        Tree {
            dirs: index.dirs.iter().cloned().collect(),
            notes: index.notes.keys().cloned().collect(),
        }
    }

    #[cfg(test)]
    pub fn contains_note(&self, rel: &str) -> bool {
        self.index.read().unwrap().notes.contains_key(rel)
    }

    /// Rescans the folder; returns true when the set of notes or folders changed.
    pub fn rescan(&self) -> bool {
        let fresh = scan(&self.root);
        let mut index = self.index.write().unwrap();
        let changed = fresh.dirs != index.dirs || !fresh.notes.keys().eq(index.notes.keys());
        *index = fresh;
        changed
    }

    /// Records a content change to a known note. False means the change needs a rescan.
    fn touch(&self, rel: &str, path: &Path) -> bool {
        let mut index = self.index.write().unwrap();
        match (index.notes.get_mut(rel), fs::metadata(path)) {
            (Some(time), Ok(meta)) if meta.is_file() => {
                *time = mtime(&meta);
                true
            }
            _ => false,
        }
    }

    /// Fuzzy-matches note paths. An empty query lists notes by most recent edit.
    pub fn find(&self, query: &str) -> Vec<Hit> {
        let index = self.index.read().unwrap();
        if query.trim().is_empty() {
            let mut recent: Vec<_> = index.notes.iter().collect();
            recent.sort_unstable_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
            return recent
                .into_iter()
                .take(FIND_LIMIT)
                .map(|(path, &mtime)| Hit {
                    path: path.clone(),
                    indices: Vec::new(),
                    mtime,
                })
                .collect();
        }
        let pattern = Pattern::parse(query, CaseMatching::Smart, Normalization::Smart);
        let mut matcher = Matcher::new(Config::DEFAULT.match_paths());
        let mut buf = Vec::new();
        let mut scored: Vec<_> = index
            .notes
            .iter()
            .filter_map(|(path, &mtime)| {
                let hay = Utf32Str::new(without_extension(path), &mut buf);
                pattern
                    .score(hay, &mut matcher)
                    .map(|score| (score, mtime, path))
            })
            .collect();
        scored.sort_unstable_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)).then(a.2.cmp(b.2)));
        scored.truncate(FIND_LIMIT);
        scored
            .into_iter()
            .map(|(_, mtime, path)| {
                let text = without_extension(path);
                let mut chars = Vec::new();
                pattern.indices(Utf32Str::new(text, &mut buf), &mut matcher, &mut chars);
                chars.sort_unstable();
                chars.dedup();
                Hit {
                    path: path.clone(),
                    indices: utf16_indices(text, &chars),
                    mtime,
                }
            })
            .collect()
    }

    /// Creates an empty note, adding `.md` when the name has no Markdown extension.
    pub fn create_note(&self, rel: &str) -> Result<String> {
        let mut path = self.abs(rel)?;
        if !is_note(&path) {
            let mut name = path.file_name().unwrap_or_default().to_os_string();
            name.push(".md");
            path.set_file_name(name);
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::AlreadyExists => "A note with that name already exists".into(),
                _ => e.to_string(),
            })?;
        self.rescan();
        self.rel(&path)
            .ok_or_else(|| "The note was created outside the workspace".into())
    }

    pub fn create_folder(&self, rel: &str) -> Result<()> {
        let path = self.abs(rel)?;
        if path.exists() {
            return Err("A folder with that name already exists".into());
        }
        fs::create_dir_all(&path).map_err(|e| e.to_string())?;
        self.rescan();
        Ok(())
    }

    /// Renames or moves a note or folder. Returns the old and new absolute paths.
    pub fn rename(&self, from: &str, to: &str) -> Result<(PathBuf, PathBuf, String)> {
        let source = self.abs(from)?;
        let mut target = self.abs(to)?;
        if source.is_file() && is_note(&source) && !is_note(&target) {
            let mut name = target.file_name().unwrap_or_default().to_os_string();
            name.push(".md");
            target.set_file_name(name);
        }
        if source == target {
            return Ok((source, target, from.to_owned()));
        }
        if target.starts_with(&source) {
            return Err("A folder can't be moved inside itself".into());
        }
        // Case-only renames see the source itself on case-insensitive file systems.
        let same_entry =
            source.to_string_lossy().to_lowercase() == target.to_string_lossy().to_lowercase();
        if target.exists() && !same_entry {
            return Err(format!(
                "“{}” already exists there",
                target.file_name().unwrap_or_default().to_string_lossy()
            ));
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::rename(&source, &target).map_err(|e| e.to_string())?;
        self.rescan();
        let rel = self
            .rel(&target)
            .ok_or("The item moved outside the workspace")?;
        Ok((source, target, rel))
    }

    pub fn trash(&self, rel: &str) -> Result<PathBuf> {
        let path = self.abs(rel)?;
        trash::delete(&path).map_err(|e| e.to_string())?;
        self.rescan();
        Ok(path)
    }
}

/// Watches the whole workspace and calls `changed` with the new tree whenever notes or
/// folders appear, disappear or move. Edits to existing notes only refresh their mtime.
pub fn watch(
    ws: Arc<Workspace>,
    changed: impl Fn(Tree) + Send + 'static,
) -> Result<Debouncer<RecommendedWatcher>> {
    let root = ws.root.clone();
    let mut debouncer = new_debouncer(
        Duration::from_millis(120),
        move |res: DebounceEventResult| {
            let Ok(events) = res else { return };
            let mut structural = false;
            for event in &events {
                let Some(rel) = ws.rel(&event.path) else {
                    continue;
                };
                let is_dir = event.path.is_dir();
                if !is_dir && event.path.exists() && !is_note(&event.path) {
                    continue; // images and other files do not appear in the tree
                }
                if !is_dir && is_note(&event.path) && ws.touch(&rel, &event.path) {
                    continue;
                }
                structural = true;
            }
            if structural && ws.rescan() {
                changed(ws.tree());
            }
        },
    )
    .map_err(|e| e.to_string())?;
    debouncer
        .watcher()
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    Ok(debouncer)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        for (path, text) in [
            ("inbox.md", "x"),
            ("physics/lecture-03.md", "x"),
            ("physics/lecture-04.md", "x"),
            ("physics/notes.txt", "not a note"),
            ("journal/2026/day.markdown", "x"),
            (".obsidian/workspace.md", "hidden"),
            ("node_modules/pkg/readme.md", "skipped"),
        ] {
            let p = root.join(path);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        }
        fs::create_dir_all(root.join("empty")).unwrap();
        (dir, Workspace::open(root))
    }

    #[test]
    fn scans_notes_and_folders_skipping_hidden_and_vendor_dirs() {
        let (_d, ws) = fixture();
        let tree = ws.tree();
        assert_eq!(
            tree.notes,
            [
                "inbox.md",
                "journal/2026/day.markdown",
                "physics/lecture-03.md",
                "physics/lecture-04.md"
            ]
        );
        assert_eq!(tree.dirs, ["empty", "journal", "journal/2026", "physics"]);
    }

    #[test]
    fn fuzzy_find_ranks_and_highlights() {
        let (_d, ws) = fixture();
        let hits = ws.find("lec04");
        assert_eq!(hits[0].path, "physics/lecture-04.md");
        assert!(!hits[0].indices.is_empty());
        assert_eq!(ws.find("").len(), 4);
        assert!(ws.find("zzzz").is_empty());
    }

    #[test]
    fn rejects_escaping_and_invalid_names() {
        let (_d, ws) = fixture();
        assert!(ws.abs("../outside").is_err());
        assert!(ws.abs("a/./b").is_err());
        assert!(ws.abs("what?").is_err());
        assert!(ws.abs("CON").is_err());
        assert!(ws.abs(".secret").is_err());
        assert!(ws.abs("physics/new note").is_ok());
    }

    #[test]
    fn creates_renames_and_moves() {
        let (_d, ws) = fixture();
        assert_eq!(ws.create_note("ideas/first").unwrap(), "ideas/first.md");
        assert!(ws.create_note("ideas/first.md").is_err());
        let (_, _, rel) = ws.rename("ideas/first.md", "physics/first").unwrap();
        assert_eq!(rel, "physics/first.md");
        assert!(ws.contains_note("physics/first.md"));
        assert!(ws.rename("physics", "physics/inner").is_err());
        let (_, _, rel) = ws.rename("inbox.md", "Inbox.md").unwrap();
        assert_eq!(rel, "Inbox.md");
        ws.create_folder("projects").unwrap();
        assert!(ws.tree().dirs.contains(&"projects".to_owned()));
    }

    #[test]
    fn utf16_offsets_account_for_astral_characters() {
        assert_eq!(utf16_indices("a😀b", &[0, 2]), [0, 3]);
    }
}
