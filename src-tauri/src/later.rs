//! "Later" boards: links and images saved to read or watch later, grouped into boards and
//! kept in `~/.narra/later.json` for every workspace. Each change rewrites the whole file
//! atomically. Pasted images are stored by content in `~/.narra/later/images/`, so pasting
//! the same image twice keeps one file; removing the last item that shows it deletes it.
//! Older files (a flat list of links, then boards of untagged links) are migrated on read.

use crate::{preview::host_of, workspace::atomic};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, String>;

/// Pasted images larger than this are refused.
pub const MAX_IMAGE: usize = 20 << 20;

/// What a saved item is. Links are keyed by their URL, images by their stored file name.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum What {
    Link {
        url: String,
    },
    Image {
        /// File name in the images folder: `<hash>.<ext>`.
        file: String,
        /// Pixel size, so cards take their shape before the image loads; 0 when unknown.
        #[serde(default)]
        w: u32,
        #[serde(default)]
        h: u32,
    },
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Item {
    #[serde(flatten)]
    pub what: What,
    /// Seconds since the Unix epoch.
    pub added: u64,
    #[serde(default)]
    pub done: bool,
}

impl What {
    /// The URL of a link or the file name of an image; never the same for two kinds,
    /// since stored file names have no `://`.
    pub fn key(&self) -> &str {
        match self {
            What::Link { url } => url,
            What::Image { file, .. } => file,
        }
    }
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

/// A link as the earlier formats stored it, without a `kind`.
#[derive(Deserialize)]
struct OldItem {
    url: String,
    added: u64,
    #[serde(default)]
    done: bool,
}

impl From<OldItem> for Item {
    fn from(o: OldItem) -> Self {
        Item {
            what: What::Link { url: o.url },
            added: o.added,
            done: o.done,
        }
    }
}

#[derive(Deserialize)]
struct OldBoard {
    id: String,
    name: String,
    #[serde(default)]
    items: Vec<OldItem>,
}

#[derive(Deserialize)]
struct OldBoards {
    boards: Vec<OldBoard>,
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

/// Where pasted images are kept, beside `later.json`.
pub fn images_dir(file: &Path) -> PathBuf {
    file.with_file_name("later").join("images")
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Parses any format. `None` when the file is missing or unreadable; the flag says
/// whether it was an older format and needs rewriting.
fn parse(file: &Path) -> Option<(Boards, bool)> {
    let bytes = fs::read(file).ok()?;
    if let Ok(state) = serde_json::from_slice::<Boards>(&bytes) {
        return Some((state, false));
    }
    if let Ok(old) = serde_json::from_slice::<OldBoards>(&bytes) {
        let boards = old
            .boards
            .into_iter()
            .map(|b| Board {
                id: b.id,
                name: b.name,
                items: b.items.into_iter().map(Item::from).collect(),
            })
            .collect();
        return Some((Boards { boards }, true));
    }
    let items = serde_json::from_slice::<Vec<OldItem>>(&bytes).ok()?;
    Some((
        Boards {
            boards: vec![inbox(items.into_iter().map(Item::from).collect())],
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

/// Every board. A file in an older format is migrated in place the first time it is read.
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

/// Applies `edit`, saves, then deletes stored images that no item shows any more.
fn change(file: &Path, edit: impl FnOnce(&mut Boards) -> Result<()>) -> Result<Boards> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    change_locked(file, edit)
}

fn change_locked(file: &Path, edit: impl FnOnce(&mut Boards) -> Result<()>) -> Result<Boards> {
    let mut state = load(file);
    let before = image_files(&state);
    edit(&mut state)?;
    write(file, &state)?;
    let after = image_files(&state);
    let dir = images_dir(file);
    for gone in before.iter().filter(|f| !after.contains(f)) {
        let _ = fs::remove_file(dir.join(gone));
    }
    Ok(state)
}

fn image_files(state: &Boards) -> Vec<String> {
    state
        .boards
        .iter()
        .flat_map(|b| &b.items)
        .filter_map(|i| match &i.what {
            What::Image { file, .. } => Some(file.clone()),
            What::Link { .. } => None,
        })
        .collect()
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

/// Takes the item for `key` out of whichever board holds it.
fn take(state: &mut Boards, key: &str) -> Option<Item> {
    state.boards.iter_mut().find_map(|b| {
        let i = b.items.iter().position(|i| i.what.key() == key)?;
        Some(b.items.remove(i))
    })
}

/// Puts `what` on a board. An item that is already saved moves there and is queued again.
fn put(state: &mut Boards, id: &str, what: What) -> Result<()> {
    board(state, id)?;
    let item = match take(state, what.key()) {
        Some(i) => Item { done: false, ..i },
        None => Item {
            what,
            added: now(),
            done: false,
        },
    };
    board(state, id)?.items.push(item);
    Ok(())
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

/// Deletes a board and what is on it.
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
        put(
            s,
            id,
            What::Link {
                url: url.to_owned(),
            },
        )
    })
}

/// The extension for a PNG, JPEG, WebP or GIF, judged by its bytes; `None` for anything else.
pub fn image_type(bytes: &[u8]) -> Option<&'static str> {
    Some(match () {
        _ if bytes.starts_with(b"\x89PNG\r\n\x1a\n") => "png",
        _ if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) => "jpg",
        _ if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") => "gif",
        _ if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" => "webp",
        _ => return None,
    })
}

/// Width and height from the image header, without decoding it.
fn image_size(bytes: &[u8], ext: &str) -> Option<(u32, u32)> {
    let be16 = |i: usize| Some(u16::from_be_bytes(bytes.get(i..i + 2)?.try_into().ok()?) as u32);
    let le16 = |i: usize| Some(u16::from_le_bytes(bytes.get(i..i + 2)?.try_into().ok()?) as u32);
    let le24 = |i: usize| {
        let b = bytes.get(i..i + 3)?;
        Some(b[0] as u32 | (b[1] as u32) << 8 | (b[2] as u32) << 16)
    };
    let size = match ext {
        "png" => {
            let be32 = |i: usize| Some(u32::from_be_bytes(bytes.get(i..i + 4)?.try_into().ok()?));
            (be32(16)?, be32(20)?)
        }
        "gif" => (le16(6)?, le16(8)?),
        "webp" => match bytes.get(12..16)? {
            b"VP8 " => (le16(26)? & 0x3fff, le16(28)? & 0x3fff),
            b"VP8L" => {
                let b = u32::from_le_bytes(bytes.get(21..25)?.try_into().ok()?);
                ((b & 0x3fff) + 1, ((b >> 14) & 0x3fff) + 1)
            }
            b"VP8X" => (le24(24)? + 1, le24(27)? + 1),
            _ => return None,
        },
        "jpg" => {
            // Walk the segments to the first start-of-frame marker.
            let mut i = 2;
            loop {
                if *bytes.get(i)? != 0xFF {
                    return None;
                }
                let m = *bytes.get(i + 1)?;
                if m == 0xFF {
                    i += 1;
                    continue;
                }
                if (0xC0..=0xCF).contains(&m) && !matches!(m, 0xC4 | 0xC8 | 0xCC) {
                    break (be16(i + 7)?, be16(i + 5)?);
                }
                i += 2 + be16(i + 2)? as usize;
            }
        }
        _ => return None,
    };
    (size.0 > 0 && size.1 > 0).then_some(size)
}

/// FNV-1a over the bytes, plus their length: a stable name for identical images.
fn content_name(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}{:x}", bytes.len())
}

/// Stores `bytes` under its content name, reusing an identical file. A different image
/// that happens to share the name gets a numbered one. Returns the file name.
fn store(dir: &Path, bytes: &[u8], ext: &str) -> Result<String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let stem = content_name(bytes);
    for n in 1.. {
        let name = if n == 1 {
            format!("{stem}.{ext}")
        } else {
            format!("{stem}-{n}.{ext}")
        };
        let path = dir.join(&name);
        match fs::read(&path) {
            Ok(existing) if existing == bytes => return Ok(name),
            Ok(_) => continue,
            Err(_) => {
                let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
                tmp.write_all(bytes).map_err(|e| e.to_string())?;
                tmp.persist(&path).map_err(|e| e.to_string())?;
                return Ok(name);
            }
        }
    }
    unreachable!()
}

/// Saves a pasted or dropped image on a board. Only PNG, JPEG, WebP and GIF up to
/// [`MAX_IMAGE`] are accepted. Pasting an image that is already saved moves it here.
pub fn add_image(file: &Path, id: &str, bytes: &[u8]) -> Result<Boards> {
    if bytes.len() > MAX_IMAGE {
        return Err(format!("Images over {} MB can't be saved", MAX_IMAGE >> 20));
    }
    let ext = image_type(bytes).ok_or("Only PNG, JPEG, WebP and GIF images can be saved")?;
    let (w, h) = image_size(bytes, ext).unwrap_or((0, 0));
    let dir = images_dir(file);
    // One lock for storing and saving, so a removal in another window can't delete the
    // file in between.
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    board(&mut load(file), id)?;
    let name = store(&dir, bytes, ext)?;
    let result = change_locked(file, |s| {
        put(
            s,
            id,
            What::Image {
                file: name.clone(),
                w,
                h,
            },
        )
    });
    if result.is_err() && !image_files(&load(file)).contains(&name) {
        let _ = fs::remove_file(dir.join(&name));
    }
    result
}

/// The stored path of a saved image, checked to be one of ours.
pub fn image_path(file: &Path, name: &str) -> Result<PathBuf> {
    let state = list(file)?;
    if !image_files(&state).iter().any(|f| f == name) {
        return Err("That image is no longer saved".into());
    }
    Ok(images_dir(file).join(name))
}

/// Moves a saved item to another board, keeping when it was added and whether it is done.
pub fn move_to(file: &Path, key: &str, id: &str) -> Result<Boards> {
    change(file, |s| {
        board(s, id)?;
        let item = take(s, key).ok_or("That item is no longer saved")?;
        board(s, id)?.items.push(item);
        Ok(())
    })
}

pub fn set_done(file: &Path, key: &str, done: bool) -> Result<Boards> {
    change(file, |s| {
        for i in s
            .boards
            .iter_mut()
            .flat_map(|b| b.items.iter_mut())
            .filter(|i| i.what.key() == key)
        {
            i.done = done;
        }
        Ok(())
    })
}

/// Removes an item; an image's stored file goes with its last item.
pub fn remove(file: &Path, key: &str) -> Result<Boards> {
    change(file, |s| {
        take(s, key);
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn urls(b: &Board) -> Vec<&str> {
        b.items.iter().map(|i| i.what.key()).collect()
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
        assert_eq!(
            urls(&s.boards[0]),
            ["https://example.com/a"],
            "adding twice keeps one"
        );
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
        assert_eq!(
            urls(&s.boards[0]),
            ["https://example.com/b", "https://example.com/a"]
        );
        assert!(s.boards[1].items.is_empty());
        assert!(!s.boards[0].items[1].done);

        let s = remove(&file, "https://example.com/b").unwrap();
        assert_eq!(urls(&s.boards[0]), ["https://example.com/a"]);
        let s = delete(&file, &watch).unwrap();
        assert_eq!(s.boards.len(), 2);
        assert_eq!(list(&file).unwrap(), s);
    }

    fn png(w: u32, h: u32, tag: u8) -> Vec<u8> {
        let mut b = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        b.extend(w.to_be_bytes());
        b.extend(h.to_be_bytes());
        b.extend([8, 6, 0, 0, 0, tag]);
        b
    }

    #[test]
    fn boards_of_untagged_links_migrate_once() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("later.json");
        fs::write(
            &file,
            r#"{"boards":[{"id":"inbox","name":"Inbox","items":[{"url":"https://a.com","added":3,"done":true}]},{"id":"w","name":"Watch","items":[]}]}"#,
        )
        .unwrap();
        let s = list(&file).unwrap();
        assert_eq!(s.boards.len(), 2);
        assert_eq!(
            s.boards[0].items[0],
            Item {
                what: What::Link {
                    url: "https://a.com".into()
                },
                added: 3,
                done: true
            }
        );
        let text = fs::read_to_string(&file).unwrap();
        assert!(text.contains(r#""kind": "link""#), "{text}");
        let before = fs::read(&file).unwrap();
        assert_eq!(list(&file).unwrap(), s);
        assert_eq!(
            fs::read(&file).unwrap(),
            before,
            "a migrated file is left alone"
        );
    }

    #[test]
    fn image_types_are_judged_by_their_bytes() {
        assert_eq!(image_type(&png(1, 1, 0)), Some("png"));
        assert_eq!(image_type(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("jpg"));
        assert_eq!(image_type(b"GIF89a\x02\0\x03\0"), Some("gif"));
        assert_eq!(image_type(b"RIFF\0\0\0\0WEBPVP8 "), Some("webp"));
        assert_eq!(
            image_type(b"<svg xmlns='http://www.w3.org/2000/svg'/>"),
            None
        );
        assert_eq!(image_type(b"BM\0\0"), None);
        assert_eq!(image_type(b""), None);

        assert_eq!(image_size(&png(640, 480, 0), "png"), Some((640, 480)));
        assert_eq!(image_size(b"GIF89a\x02\0\x03\0", "gif"), Some((2, 3)));
        let mut vp8x = b"RIFF\0\0\0\0WEBPVP8X\0\0\0\0\0\0\0\0".to_vec();
        vp8x.extend([99, 0, 0, 49, 0, 0]);
        assert_eq!(image_size(&vp8x, "webp"), Some((100, 50)));
        // SOI, an APP0 segment, then a baseline frame of 30 high by 20 wide.
        let jpg = [
            0xFF, 0xD8, 0xFF, 0xE0, 0, 4, 0, 0, 0xFF, 0xC0, 0, 11, 8, 0, 30, 0, 20, 3,
        ];
        assert_eq!(image_size(&jpg, "jpg"), Some((20, 30)));
        assert_eq!(image_size(&[0xFF, 0xD8, 0xFF], "jpg"), None);

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("later.json");
        assert!(add_image(&file, "inbox", b"<svg/>").is_err());
        let mut big = png(1, 1, 0);
        big.resize(MAX_IMAGE + 1, 0);
        assert!(add_image(&file, "inbox", &big).is_err());
        assert!(add_image(&file, "nope", &png(1, 1, 0)).is_err());
        assert!(
            !images_dir(&file).exists(),
            "nothing is stored for a refused image"
        );
    }

    #[test]
    fn identical_images_are_stored_once() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("later.json");
        let watch = create(&file, "Watch").unwrap().boards[1].id.clone();
        let s = add_image(&file, "inbox", &png(4, 2, 1)).unwrap();
        let What::Image { file: name, w, h } = s.boards[0].items[0].what.clone() else {
            panic!("an image item")
        };
        assert_eq!((w, h), (4, 2));
        assert!(name.ends_with(".png"));
        assert_eq!(
            fs::read(images_dir(&file).join(&name)).unwrap(),
            png(4, 2, 1)
        );

        // The same bytes again, on another board: one file, and the item moves.
        let s = add_image(&file, &watch, &png(4, 2, 1)).unwrap();
        assert!(s.boards[0].items.is_empty());
        assert_eq!(urls(&s.boards[1]), [name.as_str()]);
        let other = add_image(&file, "inbox", &png(4, 2, 2)).unwrap();
        assert_eq!(fs::read_dir(images_dir(&file)).unwrap().count(), 2);
        assert_ne!(other.boards[0].items[0].what.key(), name);

        // A different image that collides with a stored name keeps its own file.
        let dir2 = images_dir(&file);
        let fake = store(&dir2, b"not the same", "png").unwrap();
        fs::write(dir2.join(&fake), b"something else").unwrap();
        let second = store(&dir2, b"not the same", "png").unwrap();
        assert_ne!(fake, second);
        assert_eq!(fs::read(dir2.join(&second)).unwrap(), b"not the same");
        assert_eq!(image_path(&file, &name).unwrap(), dir2.join(&name));
        assert!(image_path(&file, "../later.json").is_err());
    }

    #[test]
    fn removing_the_last_image_item_deletes_its_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("later.json");
        let s = add_image(&file, "inbox", &png(3, 3, 0)).unwrap();
        let name = s.boards[0].items[0].what.key().to_owned();
        let stored = images_dir(&file).join(&name);
        add(&file, "inbox", "https://example.com").unwrap();
        set_done(&file, &name, true).unwrap();
        let watch = create(&file, "Watch").unwrap().boards[1].id.clone();
        move_to(&file, &name, &watch).unwrap();
        assert!(stored.exists(), "moving and finishing keep the file");
        let s = remove(&file, &name).unwrap();
        assert!(!stored.exists());
        assert_eq!(urls(&s.boards[0]), ["https://example.com"]);

        // Deleting a board deletes the images on it.
        add_image(&file, &watch, &png(3, 3, 0)).unwrap();
        assert!(stored.exists());
        delete(&file, &watch).unwrap();
        assert!(!stored.exists());
    }
}
