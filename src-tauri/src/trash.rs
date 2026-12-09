//! The workspace's own trash. Deleted notes, boards, folders and cells wait in
//! `<root>/.narra/trash/` until they are restored or deleted for good; nothing goes through
//! the system Recycle Bin, and deleting for good removes the files outright.
//!
//! ```text
//! .narra/trash/index.json        every item, oldest first
//! .narra/trash/<id>/item.json    the item's own entry, to rebuild a lost index
//! .narra/trash/<id>/<file name>  a note, board or folder as it was
//! .narra/trash/<id>/cell.json    a cell, with its marker fields
//! ```
//!
//! The index and each item.json are written atomically, and a payload moves in before
//! the index names it, so a crash at any point leaves every item either listed or
//! recoverable from its item.json.

use crate::cells::{self, Cell};
use crate::workspace::atomic;
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, String>;

/// Serializes changes to any trash, so two commands never interleave index writes.
static LOCK: Mutex<()> = Mutex::new(());

pub const DIR: &str = ".narra/trash";
const INDEX: &str = "index.json";
const ITEM: &str = "item.json";
const CELL: &str = "cell.json";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Note,
    Board,
    Folder,
    Cell,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: String,
    pub kind: Kind,
    /// The note, board or folder name, or a cell's first line.
    pub name: String,
    /// Where it was, relative to the workspace root with forward slashes; for a cell, its note.
    pub origin: String,
    /// The ids of the cells above and below a deleted cell, to put it back between them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prev: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
    /// Unix milliseconds.
    pub deleted_at: u64,
    /// Bytes: the file, everything in the folder, or the cell's text.
    pub size: u64,
}

/// Where a restored item went.
#[derive(Debug, PartialEq, Serialize)]
pub struct Restored {
    pub kind: Kind,
    /// The note, board or folder, or the note the cell went back into.
    pub rel: String,
    /// The restored cell's id.
    pub cell: Option<String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

fn leaf(rel: &str) -> &str {
    rel.rsplit('/').next().unwrap_or(rel)
}

fn size_of(path: &Path) -> u64 {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return 0;
    };
    if !meta.is_dir() {
        return meta.len();
    }
    fs::read_dir(path)
        .map(|rd| rd.flatten().map(|e| size_of(&e.path())).sum())
        .unwrap_or(0)
}

/// A cell's first line of text, without Markdown markers, for listing it.
pub fn first_line(body: &str) -> String {
    let line = body
        .lines()
        .map(|l| {
            let l = l.trim().trim_start_matches(|c: char| "#>-*+ \t".contains(c));
            ["[ ]", "[x]", "[X]"]
                .iter()
                .find_map(|b| l.strip_prefix(b))
                .unwrap_or(l)
                .trim()
        })
        .find(|l| !l.is_empty() && !l.starts_with("```") && !l.starts_with("~~~") && *l != "$$")
        .unwrap_or("");
    let mut out: String = line.chars().take(80).collect();
    if line.chars().nth(80).is_some() {
        out.push('…');
    }
    out
}

fn remove(path: &Path) -> io::Result<()> {
    let result = if fs::symlink_metadata(path)?.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };
    match result {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        r => r,
    }
}

/// `path`, or the first free "name (restored)", "name (restored 2)", … beside it.
fn free_path(path: &Path, folder: bool) -> PathBuf {
    if fs::symlink_metadata(path).is_err() {
        return path.to_path_buf();
    }
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let (stem, ext) = match (folder, name.rfind('.')) {
        (false, Some(dot)) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (&name[..], ""),
    };
    (1..)
        .map(|n| {
            let tag = if n == 1 {
                " (restored)".to_owned()
            } else {
                format!(" (restored {n})")
            };
            path.with_file_name(format!("{stem}{tag}{ext}"))
        })
        .find(|p| fs::symlink_metadata(p).is_err())
        .unwrap()
}

pub struct Trash {
    root: PathBuf,
    dir: PathBuf,
}

impl Trash {
    pub fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            dir: root.join(DIR),
        }
    }

    fn payload(&self, item: &Item) -> PathBuf {
        let dir = self.dir.join(&item.id);
        match item.kind {
            Kind::Cell => dir.join(CELL),
            _ => dir.join(leaf(&item.origin)),
        }
    }

    /// Every item, oldest first. Items whose payload is gone are dropped; items whose
    /// index entry was lost come back from their item.json.
    fn load(&self) -> Vec<Item> {
        let mut items: Vec<Item> = fs::read_to_string(self.dir.join(INDEX))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        if let Ok(entries) = fs::read_dir(&self.dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if !entry.path().is_dir() || items.iter().any(|i| i.id == name) {
                    continue;
                }
                let found = fs::read_to_string(entry.path().join(ITEM))
                    .ok()
                    .and_then(|t| serde_json::from_str::<Item>(&t).ok())
                    .filter(|i| i.id == name);
                items.extend(found);
            }
        }
        items.retain(|i| fs::symlink_metadata(self.payload(i)).is_ok());
        items.sort_by_key(|i| i.deleted_at);
        items
    }

    fn store(&self, items: &[Item]) -> Result<()> {
        fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        atomic(
            &self.dir.join(INDEX),
            &serde_json::to_string_pretty(items).map_err(|e| e.to_string())?,
        )
    }

    /// Every item, newest first.
    pub fn list(&self) -> Vec<Item> {
        let _guard = LOCK.lock().unwrap();
        let mut items = self.load();
        items.reverse();
        items
    }

    /// Opens a fresh item folder holding its item.json.
    fn begin(&self, item: &Item) -> Result<PathBuf> {
        let dir = self.dir.join(&item.id);
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let json = serde_json::to_string_pretty(item).map_err(|e| e.to_string())?;
        if let Err(e) = atomic(&dir.join(ITEM), &json) {
            let _ = fs::remove_dir_all(&dir);
            return Err(e);
        }
        Ok(dir)
    }

    fn commit(&self, item: Item) -> Result<Item> {
        let mut items = self.load();
        items.retain(|i| i.id != item.id);
        items.push(item.clone());
        self.store(&items)?;
        Ok(item)
    }

    /// Moves a note, board or folder (`rel`, relative to the root) into the trash.
    pub fn put(&self, rel: &str) -> Result<Item> {
        let _guard = LOCK.lock().unwrap();
        let rel = rel.trim_matches('/');
        let source = self.root.join(rel);
        let meta = fs::symlink_metadata(&source).map_err(|e| match e.kind() {
            io::ErrorKind::NotFound => "That item no longer exists".to_owned(),
            _ => e.to_string(),
        })?;
        let kind = if meta.is_dir() {
            Kind::Folder
        } else if crate::workspace::is_board(&source) {
            Kind::Board
        } else {
            Kind::Note
        };
        let name = leaf(rel);
        let shown = match kind {
            Kind::Folder => name,
            _ => name.rfind('.').filter(|d| *d > 0).map_or(name, |d| &name[..d]),
        };
        let item = Item {
            id: uuid::Uuid::new_v4().simple().to_string(),
            kind,
            name: shown.to_owned(),
            origin: rel.to_owned(),
            prev: None,
            next: None,
            deleted_at: now_ms(),
            size: size_of(&source),
        };
        let dir = self.begin(&item)?;
        if let Err(e) = fs::rename(&source, dir.join(name)) {
            let _ = fs::remove_dir_all(&dir);
            return Err(e.to_string());
        }
        self.commit(item)
    }

    /// Keeps a cell deleted from the note `note`; `prev` and `next` are its neighbours' ids.
    pub fn put_cell(
        &self,
        note: &str,
        cell: &Cell,
        prev: Option<String>,
        next: Option<String>,
    ) -> Result<Item> {
        let _guard = LOCK.lock().unwrap();
        let item = Item {
            id: uuid::Uuid::new_v4().simple().to_string(),
            kind: Kind::Cell,
            name: first_line(&cell.body),
            origin: note.trim_matches('/').to_owned(),
            prev,
            next,
            deleted_at: now_ms(),
            size: cell.body.len() as u64,
        };
        let dir = self.begin(&item)?;
        let json = serde_json::to_string_pretty(cell).map_err(|e| e.to_string())?;
        if let Err(e) = atomic(&dir.join(CELL), &json) {
            let _ = fs::remove_dir_all(&dir);
            return Err(e);
        }
        self.commit(item)
    }

    /// Puts an item back where it was. A name that is taken gets " (restored)"; a cell goes
    /// back between its old neighbours, or at the end of its note.
    pub fn restore(&self, id: &str) -> Result<Restored> {
        let _guard = LOCK.lock().unwrap();
        let mut items = self.load();
        let at = items
            .iter()
            .position(|i| i.id == id)
            .ok_or("That item is no longer in the Trash")?;
        let item = items[at].clone();
        let restored = match item.kind {
            Kind::Cell => self.restore_cell(&item)?,
            kind => {
                let wanted = self.root.join(&item.origin);
                let target = free_path(&wanted, kind == Kind::Folder);
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                fs::rename(self.payload(&item), &target).map_err(|e| e.to_string())?;
                let folder = item.origin.rsplit_once('/').map_or("", |(f, _)| f);
                let file = target.file_name().unwrap_or_default().to_string_lossy();
                Restored {
                    kind,
                    rel: if folder.is_empty() {
                        file.into_owned()
                    } else {
                        format!("{folder}/{file}")
                    },
                    cell: None,
                }
            }
        };
        items.remove(at);
        self.store(&items)?;
        let _ = fs::remove_dir_all(self.dir.join(&item.id));
        Ok(restored)
    }

    fn restore_cell(&self, item: &Item) -> Result<Restored> {
        let text = fs::read_to_string(self.payload(item)).map_err(|e| e.to_string())?;
        let mut cell: Cell = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        let path = self.root.join(&item.origin);
        let (current, modified) = match fs::read_to_string(&path) {
            Ok(t) => {
                let ms = fs::metadata(&path)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map_or_else(now_ms, |d| d.as_millis() as u64);
                (t, ms)
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => (String::new(), now_ms()),
            Err(e) => return Err(e.to_string()),
        };
        let mut list = cells::parse(&current, &cells::iso(modified));
        while list.iter().any(|c| c.id == cell.id) {
            cell.id.push('r');
        }
        let find = |id: &Option<String>| id.as_ref().and_then(|id| list.iter().position(|c| &c.id == id));
        let at = find(&item.prev)
            .map(|i| i + 1)
            .or_else(|| find(&item.next))
            .unwrap_or(list.len());
        let id = cell.id.clone();
        list.insert(at, cell);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        atomic(&path, &cells::serialize(&list, cells::style(&current)))?;
        Ok(Restored {
            kind: Kind::Cell,
            rel: item.origin.clone(),
            cell: Some(id),
        })
    }

    /// Deletes an item for good. This cannot be undone.
    pub fn delete(&self, id: &str) -> Result<()> {
        let _guard = LOCK.lock().unwrap();
        let mut items = self.load();
        items.retain(|i| i.id != id);
        // Unlist first: a crash then leaves an orphan folder, never an entry without files.
        self.store(&items)?;
        remove(&self.dir.join(id)).map_err(|e| e.to_string())
    }

    /// Deletes everything in the trash for good. This cannot be undone.
    pub fn empty(&self) -> Result<()> {
        let _guard = LOCK.lock().unwrap();
        if !self.dir.exists() {
            return Ok(());
        }
        self.store(&[])?;
        let entries = fs::read_dir(&self.dir).map_err(|e| e.to_string())?;
        for entry in entries.flatten() {
            if entry.file_name() != INDEX {
                remove(&entry.path()).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        (dir, root)
    }
    fn write(root: &Path, rel: &str, text: &str) {
        let p = root.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }
    fn read(root: &Path, rel: &str) -> String {
        fs::read_to_string(root.join(rel)).unwrap()
    }
    fn cell(id: &str, body: &str) -> Cell {
        Cell {
            id: id.into(),
            created: "2026-12-09T10:00:00+08:00".into(),
            edited: None,
            body: body.into(),
            line: 0,
        }
    }
    fn ids(root: &Path, rel: &str) -> Vec<String> {
        cells::parse(&read(root, rel), "x").into_iter().map(|c| c.id).collect()
    }
    /// Files left in the trash folder, besides the index.
    fn leftovers(root: &Path) -> usize {
        fs::read_dir(root.join(DIR))
            .map(|rd| rd.flatten().filter(|e| e.file_name() != INDEX).count())
            .unwrap_or(0)
    }

    #[test]
    fn notes_boards_and_folders_round_trip() {
        let (_d, root) = root();
        write(&root, "physics/lecture.md", "# Energy\n");
        write(&root, "Reading.later", "{\"version\":1,\"items\":[]}");
        write(&root, "old/a.md", "a");
        write(&root, "old/deep/b.md", "bb");
        let trash = Trash::new(&root);
        let note = trash.put("physics/lecture.md").unwrap();
        let board = trash.put("Reading.later").unwrap();
        let folder = trash.put("old").unwrap();
        assert_eq!(
            (note.kind, note.name.as_str(), note.origin.as_str(), note.size),
            (Kind::Note, "lecture", "physics/lecture.md", 9)
        );
        assert_eq!((board.kind, board.name.as_str()), (Kind::Board, "Reading"));
        assert_eq!((folder.kind, folder.name.as_str(), folder.size), (Kind::Folder, "old", 3));
        assert!(!root.join("physics/lecture.md").exists());
        assert!(!root.join("old").exists());
        // Newest first.
        let listed: Vec<_> = trash.list().into_iter().map(|i| i.id).collect();
        assert_eq!(listed.len(), 3);
        assert_eq!(listed.last(), Some(&note.id));

        let r = trash.restore(&note.id).unwrap();
        assert_eq!((r.kind, r.rel.as_str(), r.cell), (Kind::Note, "physics/lecture.md", None));
        assert_eq!(read(&root, "physics/lecture.md"), "# Energy\n");
        assert_eq!(trash.restore(&board.id).unwrap().rel, "Reading.later");
        assert_eq!(read(&root, "Reading.later"), "{\"version\":1,\"items\":[]}");
        assert_eq!(trash.restore(&folder.id).unwrap().rel, "old");
        assert_eq!(read(&root, "old/deep/b.md"), "bb");
        assert!(trash.list().is_empty());
        assert_eq!(leftovers(&root), 0);
        assert!(trash.restore(&note.id).is_err());
    }

    #[test]
    fn restoring_onto_a_taken_name_renames() {
        let (_d, root) = root();
        let trash = Trash::new(&root);
        write(&root, "inbox.md", "first");
        let a = trash.put("inbox.md").unwrap();
        write(&root, "inbox.md", "second");
        let b = trash.put("inbox.md").unwrap();
        write(&root, "inbox.md", "third");
        assert_eq!(trash.restore(&a.id).unwrap().rel, "inbox (restored).md");
        assert_eq!(trash.restore(&b.id).unwrap().rel, "inbox (restored 2).md");
        assert_eq!(read(&root, "inbox.md"), "third");
        assert_eq!(read(&root, "inbox (restored).md"), "first");
        assert_eq!(read(&root, "inbox (restored 2).md"), "second");
        // Folders keep dots in their names; a missing parent is recreated.
        write(&root, "v1.2/n.md", "n");
        let f = trash.put("v1.2").unwrap();
        fs::create_dir(root.join("v1.2")).unwrap();
        assert_eq!(trash.restore(&f.id).unwrap().rel, "v1.2 (restored)");
        write(&root, "gone/x.later", "{}");
        let x = trash.put("gone/x.later").unwrap();
        fs::remove_dir(root.join("gone")).unwrap();
        assert_eq!(trash.restore(&x.id).unwrap().rel, "gone/x.later");
    }

    #[test]
    fn cells_go_back_between_their_neighbours() {
        let (_d, root) = root();
        let trash = Trash::new(&root);
        let all = [cell("a", "one"), cell("b", "# Two\nmore"), cell("c", "three")];
        let without_b = cells::serialize(&[all[0].clone(), all[2].clone()], cells::Style::default());
        write(&root, "n.md", &without_b);
        let mut b = all[1].clone();
        b.edited = Some("2026-12-09T11:00:00+08:00".into());
        let item = trash
            .put_cell("n.md", &b, Some("a".into()), Some("c".into()))
            .unwrap();
        assert_eq!((item.kind, item.name.as_str(), item.size), (Kind::Cell, "Two", 10));
        let r = trash.restore(&item.id).unwrap();
        assert_eq!((r.kind, r.rel.as_str(), r.cell.as_deref()), (Kind::Cell, "n.md", Some("b")));
        assert_eq!(ids(&root, "n.md"), ["a", "b", "c"]);
        let back = &cells::parse(&read(&root, "n.md"), "x")[1];
        assert_eq!((back.body.as_str(), back.edited.as_deref()), ("# Two\nmore", b.edited.as_deref()));
        assert_eq!(back.created, b.created);

        // The cell above is gone too: it goes before the one below.
        write(&root, "n.md", &cells::serialize(&[all[2].clone()], cells::Style::default()));
        let item = trash.put_cell("n.md", &all[1], Some("a".into()), Some("c".into())).unwrap();
        trash.restore(&item.id).unwrap();
        assert_eq!(ids(&root, "n.md"), ["b", "c"]);
        // Neither neighbour is left: it goes at the end.
        let item = trash.put_cell("n.md", &cell("d", "four"), Some("x".into()), None).unwrap();
        trash.restore(&item.id).unwrap();
        assert_eq!(ids(&root, "n.md"), ["b", "c", "d"]);
        // Its id is taken meanwhile: it gets a new one.
        let item = trash.put_cell("n.md", &cell("d", "again"), None, None).unwrap();
        let r = trash.restore(&item.id).unwrap();
        assert_eq!(r.cell.as_deref(), Some("dr"));
        // The note was deleted: it comes back holding the cell.
        let item = trash.put_cell("gone/m.md", &cell("e", "alone"), None, None).unwrap();
        trash.restore(&item.id).unwrap();
        assert_eq!(cells::parse(&read(&root, "gone/m.md"), "x")[0].body, "alone");
        assert_eq!(leftovers(&root), 0);
    }

    #[test]
    fn deleting_for_good_removes_the_files() {
        let (_d, root) = root();
        let trash = Trash::new(&root);
        write(&root, "a.md", "a");
        write(&root, "f/b.md", "b");
        let a = trash.put("a.md").unwrap();
        let f = trash.put("f").unwrap();
        let c = trash.put_cell("a.md", &cell("c", "cell"), None, None).unwrap();
        let payload = root.join(DIR).join(&a.id).join("a.md");
        assert!(payload.exists());
        trash.delete(&a.id).unwrap();
        assert!(!payload.exists());
        assert!(!root.join(DIR).join(&a.id).exists());
        assert_eq!(trash.list().len(), 2);
        trash.empty().unwrap();
        assert!(trash.list().is_empty());
        assert!(!root.join(DIR).join(&f.id).exists());
        assert!(!root.join(DIR).join(&c.id).exists());
        assert_eq!(leftovers(&root), 0);
        // Nothing came back into the workspace.
        assert!(!root.join("a.md").exists() && !root.join("f").exists());
        // An empty trash that was never used is fine too.
        let (_e, other) = super::tests::root();
        Trash::new(&other).empty().unwrap();
    }

    #[test]
    fn the_index_survives_a_crash() {
        let (_d, root) = root();
        let trash = Trash::new(&root);
        write(&root, "a.md", "a");
        write(&root, "b.md", "b");
        let a = trash.put("a.md").unwrap();
        let b = trash.put("b.md").unwrap();
        let index = root.join(DIR).join(INDEX);
        // A write cut short leaves a temporary file beside an intact index.
        write(&root, &format!("{DIR}/.tmpX1y2"), "[{\"id\":");
        assert_eq!(trash.list().len(), 2);
        // A torn index (as a non-atomic write would leave) is rebuilt from item.json.
        fs::write(&index, "[{\"id\":\"").unwrap();
        let ids: Vec<_> = trash.list().into_iter().map(|i| i.id).collect();
        assert_eq!(ids, [b.id.clone(), a.id.clone()]);
        // A crash after moving the payload but before indexing it: it is still listed.
        fs::write(&index, serde_json::to_string(&[&a]).unwrap()).unwrap();
        assert_eq!(trash.list().len(), 2);
        // A crash before the payload moved: the half-made entry is ignored.
        fs::create_dir_all(root.join(DIR).join("half")).unwrap();
        let mut half = a.clone();
        half.id = "half".into();
        fs::write(root.join(DIR).join("half").join(ITEM), serde_json::to_string(&half).unwrap()).unwrap();
        assert_eq!(trash.list().len(), 2);
        assert_eq!(trash.restore(&b.id).unwrap().rel, "b.md");
        // The index on disk is whole JSON after every change.
        let on_disk: Vec<Item> = serde_json::from_str(&fs::read_to_string(&index).unwrap()).unwrap();
        assert_eq!(on_disk, [a]);
    }

    #[test]
    fn first_lines_skip_markup() {
        assert_eq!(first_line("\n\n## Plan  \nmore"), "Plan");
        assert_eq!(first_line("```\ncode\n```"), "code");
        assert_eq!(first_line("- [ ] task"), "task");
        assert_eq!(first_line("1. [x] done"), "1. [x] done");
        assert_eq!(first_line(&"x".repeat(90)).chars().count(), 81);
    }
}
