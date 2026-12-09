//! "Later" boards: links saved to read or watch later, grouped into boards and kept in
//! `~/.narra/later.json` for every workspace. Each change rewrites the whole file atomically.
//! The first format was a flat list of items; reading it moves them into an "Inbox" board.

use crate::{preview::host_of, workspace::atomic};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::Path,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, String>;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Item {
    pub url: String,
    /// Seconds since the Unix epoch.
    pub added: u64,
    #[serde(default)]
    pub done: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Board {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub items: Vec<Item>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Boards {
    pub boards: Vec<Board>,
}

/// Windows share one file; serialize read-modify-write cycles.
static LOCK: Mutex<()> = Mutex::new(());

const INBOX: &str = "Inbox";

fn inbox(items: Vec<Item>) -> Board {
    Board {
        id: "inbox".into(),
        name: INBOX.into(),
        items,
    }
}

/// Parses either format. `None` when the file is missing or unreadable; the flag says
/// whether it was the old flat list and needs rewriting.
fn parse(file: &Path) -> Option<(Boards, bool)> {
    let bytes = fs::read(file).ok()?;
    if let Ok(state) = serde_json::from_slice::<Boards>(&bytes) {
        return Some((state, false));
    }
    let items = serde_json::from_slice::<Vec<Item>>(&bytes).ok()?;
    Some((
        Boards {
            boards: vec![inbox(items)],
        },
        true,
    ))
}

fn load(file: &Path) -> Boards {
    parse(file).map(|(s, _)| s).unwrap_or_else(|| Boards {
        boards: vec![inbox(Vec::new())],
    })
}

fn write(file: &Path, state: &Boards) -> Result<()> {
    fs::create_dir_all(file.parent().ok_or("Missing parent")?).map_err(|e| e.to_string())?;
    atomic(
        file,
        &serde_json::to_string_pretty(state).map_err(|e| e.to_string())?,
    )
}

/// Every board. A file in the old format is migrated in place the first time it is read.
pub fn list(file: &Path) -> Result<Boards> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    match parse(file) {
        Some((state, true)) => {
            write(file, &state)?;
            Ok(state)
        }
        Some((state, false)) => Ok(state),
        None => Ok(load(file)),
    }
}

fn change(file: &Path, edit: impl FnOnce(&mut Boards) -> Result<()>) -> Result<Boards> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut state = load(file);
    edit(&mut state)?;
    write(file, &state)?;
    Ok(state)
}

fn board<'a>(state: &'a mut Boards, id: &str) -> Result<&'a mut Board> {
    state
        .boards
        .iter_mut()
        .find(|b| b.id == id)
        .ok_or_else(|| "That board no longer exists".to_owned())
}

fn clean(name: &str) -> String {
    let name = name.trim();
    if name.is_empty() {
        "Untitled board".into()
    } else {
        name.chars().take(80).collect()
    }
}

/// Takes the item for `url` out of whichever board holds it.
fn take(state: &mut Boards, url: &str) -> Option<Item> {
    state.boards.iter_mut().find_map(|b| {
        let i = b.items.iter().position(|i| i.url == url)?;
        Some(b.items.remove(i))
    })
}

/// Adds a board at the end; the new board is the last one returned.
pub fn create(file: &Path, name: &str) -> Result<Boards> {
    change(file, |s| {
        s.boards.push(Board {
            id: uuid::Uuid::new_v4().simple().to_string(),
            name: clean(name),
            items: Vec::new(),
        });
        Ok(())
    })
}

pub fn rename(file: &Path, id: &str, name: &str) -> Result<Boards> {
    change(file, |s| {
        board(s, id)?.name = clean(name);
        Ok(())
    })
}

/// Deletes a board and the links on it.
pub fn delete(file: &Path, id: &str) -> Result<Boards> {
    change(file, |s| {
        s.boards.retain(|b| b.id != id);
        Ok(())
    })
}

/// Saves `url` on a board. A link that is already saved moves there and is queued again.
pub fn add(file: &Path, id: &str, url: &str) -> Result<Boards> {
    let url = url.trim();
    host_of(url).ok_or("Only web links can be saved for later")?;
    change(file, |s| {
        board(s, id)?;
        let item = match take(s, url) {
            Some(i) => Item { done: false, ..i },
            None => Item {
                url: url.to_owned(),
                added: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_or(0, |d| d.as_secs()),
                done: false,
            },
        };
        board(s, id)?.items.push(item);
        Ok(())
    })
}

/// Moves a saved link to another board, keeping when it was added and whether it is done.
pub fn move_to(file: &Path, url: &str, id: &str) -> Result<Boards> {
    change(file, |s| {
        board(s, id)?;
        let item = take(s, url).ok_or("That link is no longer saved")?;
        board(s, id)?.items.push(item);
        Ok(())
    })
}

pub fn set_done(file: &Path, url: &str, done: bool) -> Result<Boards> {
    change(file, |s| {
        for i in s
            .boards
            .iter_mut()
            .flat_map(|b| b.items.iter_mut())
            .filter(|i| i.url == url)
        {
            i.done = done;
        }
        Ok(())
    })
}

pub fn remove(file: &Path, url: &str) -> Result<Boards> {
    change(file, |s| {
        take(s, url);
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn urls(b: &Board) -> Vec<&str> {
        b.items.iter().map(|i| i.url.as_str()).collect()
    }

    #[test]
    fn missing_file_starts_with_an_empty_inbox() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("nested").join("later.json");
        let s = list(&file).unwrap();
        assert_eq!(s.boards.len(), 1);
        assert_eq!(s.boards[0].name, "Inbox");
        assert!(s.boards[0].items.is_empty());
        assert!(!file.exists(), "listing alone writes nothing");
    }

    #[test]
    fn old_flat_list_migrates_into_inbox_once() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("later.json");
        fs::write(
            &file,
            r#"[{"url":"https://a.com/x","added":5,"done":true},{"url":"https://b.com","added":7}]"#,
        )
        .unwrap();
        let s = list(&file).unwrap();
        assert_eq!(s.boards.len(), 1);
        assert_eq!(s.boards[0].id, "inbox");
        assert_eq!(s.boards[0].name, "Inbox");
        assert_eq!(urls(&s.boards[0]), ["https://a.com/x", "https://b.com"]);
        assert!(s.boards[0].items[0].done && !s.boards[0].items[1].done);
        assert_eq!(s.boards[0].items[1].added, 7);
        // The file now holds the new format, and reading again changes nothing.
        let on_disk: Boards = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(on_disk, s);
        let before = fs::read(&file).unwrap();
        assert_eq!(list(&file).unwrap(), s);
        assert_eq!(fs::read(&file).unwrap(), before);
    }

    #[test]
    fn board_operations() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("later.json");
        let s = create(&file, "  Watch  ").unwrap();
        assert_eq!(s.boards.len(), 2, "the implicit inbox is kept");
        let watch = s.boards[1].id.clone();
        assert_eq!(s.boards[1].name, "Watch");
        assert_eq!(create(&file, " ").unwrap().boards[2].name, "Untitled board");
        let s = rename(&file, &watch, "Videos").unwrap();
        assert_eq!(s.boards[1].name, "Videos");
        assert!(rename(&file, "nope", "x").is_err());

        add(&file, "inbox", " https://example.com/a ").unwrap();
        let s = add(&file, "inbox", "https://example.com/a").unwrap();
        assert_eq!(urls(&s.boards[0]), ["https://example.com/a"], "adding twice keeps one");
        assert!(add(&file, "inbox", "notes.md").is_err());
        assert!(add(&file, "nope", "https://example.com/z").is_err());
        add(&file, "inbox", "https://example.com/b").unwrap();

        let s = set_done(&file, "https://example.com/a", true).unwrap();
        assert!(s.boards[0].items[0].done);
        let added = s.boards[0].items[0].added;
        let s = move_to(&file, "https://example.com/a", &watch).unwrap();
        assert_eq!(urls(&s.boards[0]), ["https://example.com/b"]);
        assert_eq!(urls(&s.boards[1]), ["https://example.com/a"]);
        assert!(s.boards[1].items[0].done, "moving keeps done");
        assert_eq!(s.boards[1].items[0].added, added);
        assert!(move_to(&file, "https://example.com/missing", &watch).is_err());

        // Saving a link that lives on another board moves it and queues it again.
        let s = add(&file, "inbox", "https://example.com/a").unwrap();
        assert_eq!(urls(&s.boards[0]), ["https://example.com/b", "https://example.com/a"]);
        assert!(s.boards[1].items.is_empty());
        assert!(!s.boards[0].items[1].done);

        let s = remove(&file, "https://example.com/b").unwrap();
        assert_eq!(urls(&s.boards[0]), ["https://example.com/a"]);
        let s = delete(&file, &watch).unwrap();
        assert_eq!(s.boards.len(), 2);
        assert_eq!(list(&file).unwrap(), s);
    }
}
