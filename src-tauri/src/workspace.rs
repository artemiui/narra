//! A workspace is a folder of Markdown notes. Rust owns the index of its notes, their
//! text and their links, keeps it current through a recursive watcher, and answers fuzzy,
//! full-text and backlink queries, so the webview only ever receives finished results.

use crate::links::{self, Link, Names};
use ignore::{WalkBuilder, WalkState};
use notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};
use nucleo_matcher::{
    pattern::{CaseMatching, Normalization, Pattern},
    Config, Matcher, Utf32Str,
};
use rayon::prelude::*;
use regex::{Regex, RegexBuilder};
use serde::Serialize;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    time::{Duration, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, String>;

const FIND_LIMIT: usize = 80;
const SEARCH_LIMIT: usize = 300;
const SEARCH_PER_NOTE: usize = 20;
/// Larger files are listed but not indexed for search or links.
const MAX_INDEXED_BYTES: u64 = 8 << 20;
const SKIPPED_DIRS: [&str; 1] = ["node_modules"];

pub fn is_note(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"))
}

/// A Later board: a `.later` JSON file of saved links and images (see later.rs).
pub fn is_board(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("later"))
}

/// Notes and boards are what the sidebar lists.
fn is_listed(p: &Path) -> bool {
    is_note(p) || is_board(p)
}

/// Adds `.later` or `.md` unless `path` already has the extension of its kind.
fn with_extension(mut path: PathBuf, board: bool) -> PathBuf {
    let ok = if board { is_board(&path) } else { is_note(&path) };
    if !ok {
        let mut name = path.file_name().unwrap_or_default().to_os_string();
        name.push(if board { ".later" } else { ".md" });
        path.set_file_name(name);
    }
    path
}

/// A note or board path without its extension, as names are shown.
fn stem_path(rel: &str) -> &str {
    let len = rel.len();
    if len > 6 && rel.is_char_boundary(len - 6) && rel[len - 6..].eq_ignore_ascii_case(".later") {
        return &rel[..len - 6];
    }
    links::without_extension(rel)
}

/// Writes through a temporary file in the same folder, keeping existing permissions.
pub fn atomic(path: &Path, text: &str) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or("Missing parent")?)
        .map_err(|e| e.to_string())?;
    tmp.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    if let Ok(m) = fs::metadata(path) {
        fs::set_permissions(tmp.path(), m.permissions()).map_err(|e| e.to_string())?
    }
    tmp.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

/// Folder, note and board paths relative to the root, using forward slashes.
#[derive(Clone, Serialize, PartialEq, Eq, Default)]
pub struct Tree {
    pub dirs: Vec<String>,
    pub notes: Vec<String>,
    pub boards: Vec<String>,
}

#[derive(Serialize)]
pub struct Hit {
    pub path: String,
    /// UTF-16 offsets into `path` without its extension, for highlighting in the webview.
    pub indices: Vec<u32>,
    /// Milliseconds since the Unix epoch.
    pub mtime: u64,
}

#[derive(Serialize)]
pub struct Found {
    pub path: String,
    pub line: u32,
    /// The matching line, shortened around the first match.
    pub text: String,
    /// UTF-16 [start, end) ranges of matches within `text`.
    pub ranges: Vec<[u32; 2]>,
}

#[derive(Serialize)]
pub struct Backlink {
    pub path: String,
    pub line: u32,
    pub context: String,
    pub ranges: Vec<[u32; 2]>,
    pub count: u32,
}

#[derive(Clone)]
struct Note {
    /// Nanoseconds since the Unix epoch, with the size, detects changes cheaply.
    mtime: u64,
    size: u64,
    text: Arc<str>,
    links: Arc<[Link]>,
}

#[derive(Default)]
struct Index {
    notes: BTreeMap<String, Note>,
    /// Boards are listed and found by name, never indexed for search or links; the value
    /// is their modification time in nanoseconds.
    boards: BTreeMap<String, u64>,
    dirs: BTreeSet<String>,
    names: Names,
}

pub struct Workspace {
    pub root: PathBuf,
    index: RwLock<Index>,
}

pub struct Renamed {
    pub source: PathBuf,
    pub target: PathBuf,
    pub rel: String,
    /// Notes whose links were rewritten to follow the move.
    pub updated: usize,
}

fn stamp(meta: &fs::Metadata) -> (u64, u64) {
    let time = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos() as u64);
    (time, meta.len())
}

fn load(path: &Path, (mtime, size): (u64, u64)) -> Note {
    let text: Arc<str> = if size <= MAX_INDEXED_BYTES {
        fs::read_to_string(path).unwrap_or_default().into()
    } else {
        "".into()
    };
    let links = links::parse(&text).into();
    Note {
        mtime,
        size,
        text,
        links,
    }
}

/// Walks the folder in parallel. Notes unchanged since `previous` reuse its text and links.
fn scan(root: &Path, previous: Option<&Index>) -> Index {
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
                let (Some(rel), Some(kind)) = (relative(root, entry.path()), entry.file_type())
                else {
                    return WalkState::Continue;
                };
                if kind.is_dir() {
                    found.lock().unwrap().dirs.insert(rel);
                } else if kind.is_file() && is_note(entry.path()) {
                    let stamp = entry.metadata().map_or((0, 0), |m| stamp(&m));
                    let note = match previous.and_then(|p| p.notes.get(&rel)) {
                        Some(old) if (old.mtime, old.size) == stamp => old.clone(),
                        _ => load(entry.path(), stamp),
                    };
                    found.lock().unwrap().notes.insert(rel, note);
                } else if kind.is_file() && is_board(entry.path()) {
                    let mtime = entry.metadata().map_or(0, |m| stamp(&m).0);
                    found.lock().unwrap().boards.insert(rel, mtime);
                }
                WalkState::Continue
            })
        });
    let mut index = found.into_inner().unwrap();
    index.names = Names::new(index.notes.keys().map(String::as_str));
    index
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

/// Converts char indices into UTF-16 offsets for JavaScript strings.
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

fn utf16_len(s: &str) -> u32 {
    s.encode_utf16().count() as u32
}

/// Shortens `line` to a window around the first byte range and maps the ranges into it.
fn snippet(line: &str, ranges: &[(usize, usize)]) -> (String, Vec<[u32; 2]>) {
    const BEFORE: usize = 48;
    const WIDTH: usize = 200;
    let line_trimmed = line.trim_end();
    let first = ranges.first().map_or(0, |r| r.0).min(line_trimmed.len());
    let mut start = first.saturating_sub(BEFORE);
    // Start at a word boundary when one is near, and always on a char boundary.
    if start > 0 {
        if let Some(space) = line_trimmed[..first].get(start..).and_then(|s| s.find(' ')) {
            start += space + 1;
        }
    }
    while !line_trimmed.is_char_boundary(start) {
        start += 1;
    }
    let lead = line_trimmed[start..].len() - line_trimmed[start..].trim_start().len();
    start += lead;
    let mut end = (start + WIDTH).min(line_trimmed.len());
    while !line_trimmed.is_char_boundary(end) {
        end -= 1;
    }
    let prefix = if start > 0 { "…" } else { "" };
    let suffix = if end < line_trimmed.len() { "…" } else { "" };
    let body = &line_trimmed[start..end];
    let shift = utf16_len(prefix);
    let mapped = ranges
        .iter()
        .filter(|(s, e)| *s >= start && *e <= end)
        .map(|(s, e)| {
            let a = shift + utf16_len(&line_trimmed[start..*s]);
            [a, a + utf16_len(&line_trimmed[*s..*e])]
        })
        .collect();
    (format!("{prefix}{body}{suffix}"), mapped)
}

/// Splits a query into terms, keeping "quoted phrases" together.
fn terms(query: &str) -> Vec<String> {
    let mut out = Vec::new();
    for (i, part) in query.split('"').enumerate() {
        if i % 2 == 1 {
            if !part.trim().is_empty() {
                out.push(part.to_owned());
            }
        } else {
            out.extend(part.split_whitespace().map(str::to_owned));
        }
    }
    out
}

pub fn check_segment(s: &str) -> Result<()> {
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
        let index = scan(&root, None);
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
            boards: index.boards.keys().cloned().collect(),
        }
    }

    #[cfg(test)]
    pub fn contains_note(&self, rel: &str) -> bool {
        self.index.read().unwrap().notes.contains_key(rel)
    }

    /// Rescans the folder; returns true when the set of notes or folders changed.
    pub fn rescan(&self) -> bool {
        let fresh = {
            let index = self.index.read().unwrap();
            scan(&self.root, Some(&index))
        };
        let mut index = self.index.write().unwrap();
        let changed = fresh.dirs != index.dirs
            || !fresh.notes.keys().eq(index.notes.keys())
            || !fresh.boards.keys().eq(index.boards.keys());
        *index = fresh;
        changed
    }

    /// Re-reads a known note after a change. False means the change needs a rescan.
    fn touch(&self, rel: &str, path: &Path) -> bool {
        let Ok(meta) = fs::metadata(path) else {
            return false;
        };
        let stamp = stamp(&meta);
        if is_board(path) {
            let mut index = self.index.write().unwrap();
            return match index.boards.get_mut(rel) {
                Some(t) if meta.is_file() => {
                    *t = stamp.0;
                    true
                }
                _ => false,
            };
        }
        {
            let index = self.index.read().unwrap();
            match index.notes.get(rel) {
                Some(n) if meta.is_file() && (n.mtime, n.size) == stamp => return true,
                Some(_) if meta.is_file() => {}
                _ => return false,
            }
        }
        let note = load(path, stamp);
        self.index
            .write()
            .unwrap()
            .notes
            .insert(rel.to_owned(), note);
        true
    }

    /// Fuzzy-matches note and board paths. An empty query lists them by most recent edit.
    pub fn find(&self, query: &str) -> Vec<Hit> {
        let index = self.index.read().unwrap();
        let all = index
            .notes
            .iter()
            .map(|(p, n)| (p, n.mtime))
            .chain(index.boards.iter().map(|(p, t)| (p, *t)));
        let hit = |path: &String, mtime: u64, indices| Hit {
            path: path.clone(),
            indices,
            mtime: mtime / 1_000_000,
        };
        if query.trim().is_empty() {
            let mut recent: Vec<_> = all.collect();
            recent.sort_unstable_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
            return recent
                .into_iter()
                .take(FIND_LIMIT)
                .map(|(path, mtime)| hit(path, mtime, Vec::new()))
                .collect();
        }
        let pattern = Pattern::parse(query, CaseMatching::Smart, Normalization::Smart);
        let mut matcher = Matcher::new(Config::DEFAULT.match_paths());
        let mut buf = Vec::new();
        let mut scored: Vec<_> = all
            .filter_map(|(path, mtime)| {
                let hay = Utf32Str::new(stem_path(path), &mut buf);
                pattern
                    .score(hay, &mut matcher)
                    .map(|score| (score, path, mtime))
            })
            .collect();
        scored.sort_unstable_by(|a, b| b.0.cmp(&a.0).then(b.2.cmp(&a.2)).then(a.1.cmp(b.1)));
        scored.truncate(FIND_LIMIT);
        scored
            .into_iter()
            .map(|(_, path, mtime)| {
                let text = stem_path(path);
                let mut chars = Vec::new();
                pattern.indices(Utf32Str::new(text, &mut buf), &mut matcher, &mut chars);
                chars.sort_unstable();
                chars.dedup();
                hit(path, mtime, utf16_indices(text, &chars))
            })
            .collect()
    }

    /// Searches every note's text in parallel. A note matches when it contains every term;
    /// each line containing any term is returned. Case is ignored unless the query has
    /// capitals, and "quoted phrases" match exactly.
    pub fn search(&self, query: &str) -> Vec<Found> {
        let terms = terms(query);
        if terms.is_empty() {
            return Vec::new();
        }
        let ignore_case = !query.chars().any(char::is_uppercase);
        let patterns: Vec<Regex> = terms
            .iter()
            .filter_map(|t| {
                RegexBuilder::new(&regex::escape(t))
                    .case_insensitive(ignore_case)
                    .build()
                    .ok()
            })
            .collect();
        // One pass per note finds every term's occurrences; lines are only counted, not split.
        let Ok(any) = RegexBuilder::new(
            &terms
                .iter()
                .map(|t| regex::escape(t))
                .collect::<Vec<_>>()
                .join("|"),
        )
        .case_insensitive(ignore_case)
        .build() else {
            return Vec::new();
        };
        // A matching line: its byte offset, number and match ranges within it.
        type Line = (usize, u32, Vec<(usize, usize)>);
        let index = self.index.read().unwrap();
        // Phase one, in parallel: locate matching lines without building any strings.
        let mut notes: Vec<(&String, &Note, Vec<Line>)> = index
            .notes
            .par_iter()
            .filter(|(_, note)| patterns.iter().all(|p| p.is_match(&note.text)))
            .map(|(path, note)| {
                let text = &note.text;
                let mut lines: Vec<Line> = Vec::new();
                let (mut pos, mut number, mut start) = (0, 0u32, 0);
                for m in any.find_iter(text) {
                    let gap = &text[pos..m.start()];
                    if let Some(last) = gap.rfind('\n') {
                        number += gap.bytes().filter(|&b| b == b'\n').count() as u32;
                        start = pos + last + 1;
                    }
                    pos = m.start();
                    // Cell markers are bookkeeping, not text to find.
                    if text[start..].starts_with(crate::cells::MARK) {
                        continue;
                    }
                    let range = (m.start() - start, m.end() - start);
                    let full = lines.len() == SEARCH_PER_NOTE;
                    match lines.last_mut() {
                        Some((s, _, ranges)) if *s == start => ranges.push(range),
                        _ if full => break,
                        _ => lines.push((start, number, vec![range])),
                    }
                }
                (path, note, lines)
            })
            .filter(|(_, _, lines)| !lines.is_empty())
            .collect();
        notes.sort_unstable_by(|a, b| b.2.len().cmp(&a.2.len()).then(b.1.mtime.cmp(&a.1.mtime)));
        // Phase two: build snippets only for the lines that will be shown.
        notes
            .into_iter()
            .flat_map(|(path, note, lines)| {
                lines.into_iter().map(move |(start, number, ranges)| {
                    let text = &note.text;
                    let end = text[start..].find('\n').map_or(text.len(), |i| start + i);
                    let (snip, ranges) = snippet(&text[start..end], &ranges);
                    Found {
                        path: path.clone(),
                        line: number,
                        text: snip,
                        ranges,
                    }
                })
            })
            .take(SEARCH_LIMIT)
            .collect()
    }

    /// Notes that link to `rel`, most recently edited first, each with its first mention.
    pub fn backlinks(&self, rel: &str) -> Vec<Backlink> {
        let index = self.index.read().unwrap();
        let mut found: Vec<(u64, Backlink)> = index
            .notes
            .iter()
            .filter(|(path, _)| path.as_str() != rel)
            .filter_map(|(path, note)| {
                let hits: Vec<&Link> = note
                    .links
                    .iter()
                    .filter(|l| index.names.resolve(&note.text[l.start..l.end], path) == Some(rel))
                    .collect();
                let first = hits.first()?;
                let line_start = note.text[..first.start].rfind('\n').map_or(0, |i| i + 1);
                let line_end = note.text[first.start..]
                    .find('\n')
                    .map_or(note.text.len(), |i| first.start + i);
                let line = &note.text[line_start..line_end];
                // Highlight the whole [[...]] link within its line.
                let open = first.start - line_start - 2;
                let close = line[open..].find("]]").map_or(line.len(), |i| open + i + 2);
                let (context, ranges) = snippet(line, &[(open, close)]);
                Some((
                    note.mtime,
                    Backlink {
                        path: path.clone(),
                        line: first.line,
                        context,
                        ranges,
                        count: hits.len() as u32,
                    },
                ))
            })
            .collect();
        found.sort_by(|a, b| b.0.cmp(&a.0));
        found.into_iter().map(|(_, b)| b).collect()
    }

    /// The ATX headings of a note, for `[[note#heading]]` completion.
    pub fn headings(&self, rel: &str) -> Vec<String> {
        let index = self.index.read().unwrap();
        let Some(note) = index.notes.get(rel) else {
            return Vec::new();
        };
        let mut fence = false;
        note.text
            .lines()
            .filter_map(|line| {
                let t = line.trim_start();
                if t.starts_with("```") || t.starts_with("~~~") {
                    fence = !fence;
                    return None;
                }
                let hashes = t.len() - t.trim_start_matches('#').len();
                let rest = &t[hashes..];
                (!fence && (1..=6).contains(&hashes) && rest.starts_with(' '))
                    .then(|| rest.trim().trim_end_matches('#').trim().to_owned())
                    .filter(|h| !h.is_empty())
            })
            .collect()
    }

    /// Creates an empty note, adding `.md` when the name has no Markdown extension.
    pub fn create_note(&self, rel: &str) -> Result<String> {
        self.create_file(rel, false, "")
    }

    /// Creates a board holding `text`, adding `.later` when the name lacks it.
    pub fn create_board(&self, rel: &str, text: &str) -> Result<String> {
        self.create_file(rel, true, text)
    }

    fn create_file(&self, rel: &str, board: bool, text: &str) -> Result<String> {
        let path = with_extension(self.abs(rel)?, board);
        let what = if board { "board" } else { "note" };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::AlreadyExists => {
                    format!("A {what} with that name already exists")
                }
                _ => e.to_string(),
            })?;
        file.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        drop(file);
        self.rescan();
        self.rel(&path)
            .ok_or_else(|| format!("The {what} was created outside the workspace"))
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

    /// Renames or moves a note or folder and rewrites every wiki link that pointed into it.
    pub fn rename(&self, from: &str, to: &str) -> Result<Renamed> {
        let source = self.abs(from)?;
        let mut target = self.abs(to)?;
        if source.is_file() && is_listed(&source) {
            target = with_extension(target, is_board(&source));
        }
        let unchanged = |rel: String| Renamed {
            source: source.clone(),
            target: target.clone(),
            rel,
            updated: 0,
        };
        if source == target {
            return Ok(unchanged(from.to_owned()));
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
        let (Some(old), Some(new)) = (self.rel(&source), self.rel(&target)) else {
            return Err("That item is outside the workspace".into());
        };
        // Plan link rewrites against the index as it is before the move.
        let rewrites: Vec<(String, String)> = {
            let index = self.index.read().unwrap();
            let moved = |rel: &str| -> Option<String> {
                if rel == old {
                    Some(new.clone())
                } else {
                    rel.strip_prefix(&format!("{old}/"))
                        .map(|rest| format!("{new}/{rest}"))
                }
            };
            let moves: HashMap<String, String> = index
                .notes
                .keys()
                .filter_map(|k| moved(k).map(|m| (k.clone(), m)))
                .collect();
            let after_keys: Vec<String> = index
                .notes
                .keys()
                .map(|k| moves.get(k).cloned().unwrap_or_else(|| k.clone()))
                .collect();
            let mut sorted = after_keys.clone();
            sorted.sort();
            let after = Names::new(sorted.iter().map(String::as_str));
            index
                .notes
                .par_iter()
                .filter_map(|(rel, note)| {
                    let now = moves.get(rel).map_or(rel.as_str(), String::as_str);
                    links::rewrite(
                        &note.text,
                        &note.links,
                        rel,
                        now,
                        &index.names,
                        &after,
                        &moves,
                    )
                    .map(|text| (now.to_owned(), text))
                })
                .collect()
        };
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::rename(&source, &target).map_err(|e| e.to_string())?;
        let mut updated = 0;
        for (rel, text) in &rewrites {
            if self.abs(rel).and_then(|p| atomic(&p, text)).is_ok() {
                updated += 1;
            }
        }
        self.rescan();
        Ok(Renamed {
            updated,
            ..unchanged(new)
        })
    }

    /// Moves a note, board or folder into the workspace's own trash (see trash.rs).
    pub fn trash(&self, rel: &str) -> Result<crate::trash::Item> {
        self.abs(rel)?;
        let item = crate::trash::Trash::new(&self.root).put(rel)?;
        self.rescan();
        Ok(item)
    }
}

/// Watches the whole workspace and calls `changed` with the new tree whenever notes,
/// boards or folders appear, disappear or move. Edits to existing notes only refresh their
/// index; edits to an existing board also call `board` with its path.
pub fn watch(
    ws: Arc<Workspace>,
    changed: impl Fn(Tree) + Send + 'static,
    board: impl Fn(String) + Send + 'static,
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
                if !is_dir && event.path.exists() && !is_listed(&event.path) {
                    continue; // images and other files do not appear in the tree
                }
                if !is_dir && is_listed(&event.path) && ws.touch(&rel, &event.path) {
                    if is_board(&event.path) {
                        board(rel);
                    }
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

    /// Timings on a generated 5,000-note workspace. Run with:
    /// cargo test --release bench_large_workspace -- --ignored --nocapture
    #[test]
    #[ignore]
    fn bench_large_workspace() {
        use std::time::Instant;
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let words =
            "lagrangian action principle stationary momentum energy field wave quantum orbit";
        let words: Vec<&str> = words.split(' ').collect();
        for i in 0..5000 {
            let folder = root.join(format!("area-{}/topic-{}", i % 20, i % 7));
            fs::create_dir_all(&folder).unwrap();
            let mut text = format!(
                "# Note {i}\n\nLinks to [[note-{}]] and [[note-{}]].\n\n",
                (i * 7) % 5000,
                (i + 1) % 5000
            );
            for line in 0..40 {
                let w = |k: usize| words[(i * 31 + line * 7 + k) % words.len()];
                text.push_str(&format!(
                    "Line {line} about the {} of {} and {}.\n",
                    w(0),
                    w(1),
                    w(2)
                ));
            }
            fs::write(folder.join(format!("note-{i}.md")), text).unwrap();
        }
        let size: u64 = ignore::Walk::new(&root)
            .flatten()
            .filter_map(|e| e.metadata().ok())
            .map(|m| m.len())
            .sum();
        let time = |label: &str, f: &mut dyn FnMut() -> usize| {
            let start = Instant::now();
            let n = f();
            println!(
                "{label:<34} {:>8.2} ms  ({n} results)",
                start.elapsed().as_secs_f64() * 1e3
            );
        };
        println!("\n5,000 notes, {:.1} MB", size as f64 / 1e6);
        let mut ws = None;
        time("open (walk + read + parse links)", &mut || {
            ws = Some(Workspace::open(root.clone()));
            ws.as_ref().unwrap().tree().notes.len()
        });
        let ws = ws.unwrap();
        time("rescan, nothing changed", &mut || usize::from(ws.rescan()));
        time("fuzzy find \"top3 n42\"", &mut || ws.find("top3 n42").len());
        time("fuzzy find, empty (recent)", &mut || ws.find("").len());
        time("full-text search \"quantum orbit\"", &mut || {
            ws.search("quantum orbit").len()
        });
        time("full-text search \"\\\"wave of\\\"\"", &mut || {
            ws.search("\"wave of\"").len()
        });
        time("backlinks of one note", &mut || {
            ws.backlinks("area-0/topic-0/note-0.md").len()
        });
        time("rename + rewrite all links to it", &mut || {
            ws.rename("area-0/topic-0/note-0.md", "area-0/topic-0/first note")
                .unwrap()
                .updated
        });
    }

    fn fixture() -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        for (path, text) in [
            ("inbox.md", "Read [[lecture-04]] and [[Lecture-04#Euler|EL]].\nAlso [[missing]]."),
            ("physics/lecture-03.md", "# Newton\nSee [[physics/lecture-04]] next.\n"),
            ("physics/lecture-04.md", "# Lagrangian\n\n## Euler–Lagrange\n\nThe action is stationary.\n```\n# not a heading\n```\n"),
            ("physics/notes.txt", "not a note"),
            ("journal/2026/day.markdown", "Thinking about the ACTION principle. [[inbox]]"),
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

    fn read(ws: &Workspace, rel: &str) -> String {
        fs::read_to_string(ws.root.join(rel)).unwrap()
    }

    #[test]
    fn search_skips_cell_markers() {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        fs::write(
            root.join("log.md"),
            "<!-- narra:cell id=a created=2026-12-09T10:00:00Z -->\nfirst cell\n\n<!-- narra:cell id=b created=2026-12-09T11:00:00Z -->\nsecond cell\n",
        )
        .unwrap();
        let ws = Workspace::open(root);
        let hits = ws.search("cell");
        assert_eq!(hits.iter().map(|h| h.line).collect::<Vec<_>>(), [1, 4]);
        assert!(ws.search("narra").is_empty());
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
    fn full_text_search_is_smart_case_and_requires_every_term() {
        let (_d, ws) = fixture();
        let hits = ws.search("action");
        let paths: Vec<_> = hits.iter().map(|h| h.path.as_str()).collect();
        assert!(
            paths.contains(&"physics/lecture-04.md")
                && paths.contains(&"journal/2026/day.markdown")
        );
        assert_eq!(
            ws.search("ACTION").len(),
            1,
            "capitals make the search case-sensitive"
        );
        assert!(
            ws.search("action newton").is_empty(),
            "every term must appear in the note"
        );
        let phrase = ws.search("\"is stationary\"");
        assert_eq!(phrase.len(), 1);
        assert_eq!(phrase[0].line, 4);
        let [a, b] = phrase[0].ranges[0];
        assert_eq!(&phrase[0].text[a as usize..b as usize], "is stationary");
    }

    #[test]
    fn backlinks_follow_names_paths_and_case() {
        let (_d, ws) = fixture();
        let back = ws.backlinks("physics/lecture-04.md");
        let mut paths: Vec<_> = back.iter().map(|b| b.path.as_str()).collect();
        paths.sort();
        assert_eq!(paths, ["inbox.md", "physics/lecture-03.md"]);
        let inbox = back.iter().find(|b| b.path == "inbox.md").unwrap();
        assert_eq!(inbox.count, 2);
        let [a, b] = inbox.ranges[0];
        assert_eq!(&inbox.context[a as usize..b as usize], "[[lecture-04]]");
        assert_eq!(
            ws.backlinks("inbox.md")[0].path,
            "journal/2026/day.markdown"
        );
    }

    #[test]
    fn headings_skip_code_blocks() {
        let (_d, ws) = fixture();
        assert_eq!(
            ws.headings("physics/lecture-04.md"),
            ["Lagrangian", "Euler–Lagrange"]
        );
    }

    #[test]
    fn renaming_rewrites_links_everywhere() {
        let (_d, ws) = fixture();
        let r = ws
            .rename("physics/lecture-04.md", "physics/lagrangian")
            .unwrap();
        assert_eq!(r.rel, "physics/lagrangian.md");
        assert_eq!(r.updated, 2);
        assert_eq!(
            read(&ws, "inbox.md"),
            "Read [[lagrangian]] and [[lagrangian#Euler|EL]].\nAlso [[missing]]."
        );
        assert_eq!(
            read(&ws, "physics/lecture-03.md"),
            "# Newton\nSee [[physics/lagrangian]] next.\n"
        );
        assert_eq!(ws.backlinks("physics/lagrangian.md").len(), 2);
    }

    #[test]
    fn moving_a_folder_keeps_path_links_working() {
        let (_d, ws) = fixture();
        let r = ws.rename("physics", "science/physics").unwrap();
        assert_eq!(r.rel, "science/physics");
        assert!(
            read(&ws, "science/physics/lecture-03.md").contains("[[science/physics/lecture-04]]")
        );
        assert!(
            read(&ws, "inbox.md").starts_with("Read [[lecture-04]]"),
            "bare names still resolve"
        );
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
        let r = ws.rename("ideas/first.md", "physics/first").unwrap();
        assert_eq!(r.rel, "physics/first.md");
        assert!(ws.contains_note("physics/first.md"));
        assert!(ws.rename("physics", "physics/inner").is_err());
        assert_eq!(ws.rename("inbox.md", "Inbox.md").unwrap().rel, "Inbox.md");
        ws.create_folder("projects").unwrap();
        assert!(ws.tree().dirs.contains(&"projects".to_owned()));
    }

    #[test]
    fn boards_are_listed_found_and_renamed_like_notes() {
        let (_d, ws) = fixture();
        assert_eq!(ws.create_board("Reading", "{}").unwrap(), "Reading.later");
        assert!(ws.create_board("Reading.later", "{}").is_err());
        assert_eq!(read(&ws, "Reading.later"), "{}");
        assert_eq!(ws.tree().boards, ["Reading.later"]);
        assert!(!ws.tree().notes.iter().any(|n| n.ends_with(".later")));
        let hits = ws.find("readng");
        assert_eq!(hits[0].path, "Reading.later");
        assert_eq!(hits[0].indices.len(), 6, "matched within the name, not the extension");
        assert_eq!(ws.find("").len(), 5);
        assert!(ws.search("{}").is_empty(), "boards are not searched as text");
        // A new name without the extension keeps the board a board, also when moved.
        let r = ws.rename("Reading.later", "physics/Videos").unwrap();
        assert_eq!(r.rel, "physics/Videos.later");
        assert_eq!(ws.tree().boards, ["physics/Videos.later"]);
        ws.trash_free("physics/Videos.later");
        assert!(ws.rescan());
        assert!(ws.tree().boards.is_empty());
    }

    #[test]
    fn trashed_items_leave_the_tree_search_and_links() {
        let (_d, ws) = fixture();
        let item = ws.trash("physics/lecture-04.md").unwrap();
        assert_eq!(item.origin, "physics/lecture-04.md");
        assert!(ws.root.join(".narra/trash").join(&item.id).join("lecture-04.md").is_file());
        // The trash is hidden: not listed, found, searched or linked to.
        assert!(!ws.tree().notes.iter().any(|n| n.contains("lecture-04")));
        assert!(!ws.tree().dirs.iter().any(|d| d.contains("narra")));
        assert!(ws.find("lecture-04").is_empty());
        assert!(ws.search("stationary").is_empty());
        assert!(ws.backlinks("physics/lecture-04.md").iter().all(|b| !b.path.contains(".narra")));
        ws.trash("journal").unwrap();
        assert!(!ws.tree().dirs.iter().any(|d| d.starts_with("journal")));
        assert!(ws.trash("../outside").is_err());
    }

    impl Workspace {
        /// Deletes for good; tests must not fill the real Recycle Bin.
        fn trash_free(&self, rel: &str) {
            fs::remove_file(self.abs(rel).unwrap()).unwrap();
        }
    }

    #[test]
    fn snippets_window_long_lines_and_map_utf16() {
        let line = format!("{}needle — ✓ done", "word ".repeat(30));
        let start = line.find("needle").unwrap();
        let (text, ranges) = snippet(&line, &[(start, start + 6)]);
        assert!(text.starts_with('…'));
        let utf16: Vec<u16> = text.encode_utf16().collect();
        let [a, b] = ranges[0];
        assert_eq!(
            String::from_utf16(&utf16[a as usize..b as usize]).unwrap(),
            "needle"
        );
    }

    #[test]
    fn utf16_offsets_account_for_astral_characters() {
        assert_eq!(utf16_indices("a😀b", &[0, 2]), [0, 3]);
    }
}
