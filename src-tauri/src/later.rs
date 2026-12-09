//! "Later" boards: links and images saved to read or watch later. A board is a file
//! `<Name>.later` anywhere in a workspace, so boards live in folders beside notes:
//! `{"version":1,"items":[...]}`. Each change rewrites the file atomically.
//!
//! Pasted images are stored by content in one global folder (`~/.narra/later/images/`),
//! so pasting the same image twice keeps one file and boards can move between workspaces.
//! An image file is deleted only when the last item showing it is removed *and* no other
//! board anywhere we know of still shows it: every `.later` file under every known
//! workspace, plus boards in `later.json` not yet copied into a workspace. When a known
//! workspace is missing (an unplugged drive), nothing is deleted. Trashing a board file
//! deletes no images, so restoring it from the Recycle Bin restores its images too.
//!
//! Boards used to live in `~/.narra/later.json` for every workspace. [`migrate`] copies each
//! of them into the first workspace opened afterwards and records it there as migrated, so
//! it is never copied twice; the old file stays as it was otherwise.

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
const VERSION: u32 = 1;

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

/// The contents of a `.later` file.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Board {
    #[serde(default = "version")]
    pub version: u32,
    #[serde(default)]
    pub items: Vec<Item>,
}

fn version() -> u32 {
    VERSION
}

impl Default for Board {
    fn default() -> Self {
        Board {
            version: VERSION,
            items: Vec::new(),
        }
    }
}

/// What a new, empty board file holds.
pub fn empty() -> String {
    serde_json::to_string_pretty(&Board::default()).unwrap()
}

/// Where boards are kept around a workspace: the shared images folder, every known
/// workspace (for checking that an image is unused before deleting it) and the old
/// global boards file.
pub struct Store {
    pub images: PathBuf,
    pub roots: Vec<PathBuf>,
    pub legacy: PathBuf,
}

/// Writers in every window share these files; serialize read-modify-write cycles.
static LOCK: Mutex<()> = Mutex::new(());

fn lock() -> std::sync::MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Reads a board file. An empty file is an empty board.
pub fn read(path: &Path) -> Result<Board> {
    let bytes = fs::read(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "That board no longer exists".to_owned(),
        _ => e.to_string(),
    })?;
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(Board::default());
    }
    serde_json::from_slice(&bytes).map_err(|_| {
        format!(
            "“{}” isn't a board Narra can read",
            path.file_name().unwrap_or_default().to_string_lossy()
        )
    })
}

fn write(path: &Path, board: &Board) -> Result<()> {
    atomic(
        path,
        &serde_json::to_string_pretty(board).map_err(|e| e.to_string())?,
    )
}

fn image_files(board: &Board) -> impl Iterator<Item = &str> {
    board.items.iter().filter_map(|i| match &i.what {
        What::Image { file, .. } => Some(file.as_str()),
        What::Link { .. } => None,
    })
}

impl Store {
    /// Whether any board we know of shows the stored image `name`. True whenever that
    /// can't be known for sure, so an image is never deleted while something may use it.
    fn referenced(&self, name: &str) -> bool {
        let shows = |b: &Board| image_files(b).any(|f| f == name);
        match parse_legacy(&self.legacy) {
            Some((global, _)) => {
                if global
                    .boards
                    .iter()
                    .filter(|b| !global.migrated.contains(&b.id))
                    .any(|b| b.items.iter().any(|i| i.what.key() == name))
                {
                    return true;
                }
            }
            None if self.legacy.exists() => return true,
            None => {}
        }
        for root in &self.roots {
            if !root.is_dir() {
                return true;
            }
            let walk = ignore::WalkBuilder::new(root)
                .standard_filters(false)
                .filter_entry(|e| !matches!(e.file_name().to_str(), Some("node_modules" | ".git")))
                .build();
            for entry in walk.flatten() {
                let p = entry.path();
                if !entry.file_type().is_some_and(|t| t.is_file())
                    || !crate::workspace::is_board(p)
                {
                    continue;
                }
                match read(p) {
                    Ok(b) if shows(&b) => return true,
                    Ok(_) => {}
                    // A board we can't read might show it.
                    Err(_) => return true,
                }
            }
        }
        false
    }

    /// Applies `edit` to one board, saves it, then deletes stored images it dropped that
    /// no board shows any more. Returns the board as saved.
    fn change(&self, path: &Path, edit: impl FnOnce(&mut Board) -> Result<()>) -> Result<Board> {
        let _guard = lock();
        self.change_locked(path, edit)
    }

    fn change_locked(
        &self,
        path: &Path,
        edit: impl FnOnce(&mut Board) -> Result<()>,
    ) -> Result<Board> {
        let mut board = read(path)?;
        let before: Vec<String> = image_files(&board).map(str::to_owned).collect();
        edit(&mut board)?;
        write(path, &board)?;
        self.collect(before.iter().filter(|f| !image_files(&board).any(|g| g == *f)));
        Ok(board)
    }

    fn collect<'a>(&self, gone: impl Iterator<Item = &'a String>) {
        for name in gone {
            if !self.referenced(name) {
                let _ = fs::remove_file(self.images.join(name));
            }
        }
    }

    /// Saves `url` on a board. A link that is already there is queued again at the end.
    pub fn add(&self, path: &Path, url: &str) -> Result<Board> {
        let url = url.trim();
        host_of(url).ok_or("Only web links can be saved for later")?;
        self.change(path, |b| {
            put(
                b,
                What::Link {
                    url: url.to_owned(),
                },
            );
            Ok(())
        })
    }

    /// Saves a pasted or dropped image on a board. Only PNG, JPEG, WebP and GIF up to
    /// [`MAX_IMAGE`] are accepted. Pasting an image that is already there queues it again.
    pub fn add_image(&self, path: &Path, bytes: &[u8]) -> Result<Board> {
        if bytes.len() > MAX_IMAGE {
            return Err(format!("Images over {} MB can't be saved", MAX_IMAGE >> 20));
        }
        let ext = image_type(bytes).ok_or("Only PNG, JPEG, WebP and GIF images can be saved")?;
        let (w, h) = image_size(bytes, ext).unwrap_or((0, 0));
        // One lock for storing and saving, so a removal elsewhere can't delete the file
        // in between.
        let _guard = lock();
        read(path)?;
        let (name, created) = store(&self.images, bytes, ext)?;
        let result = self.change_locked(path, |b| {
            put(
                b,
                What::Image {
                    file: name.clone(),
                    w,
                    h,
                },
            );
            Ok(())
        });
        if result.is_err() && created && !self.referenced(&name) {
            let _ = fs::remove_file(self.images.join(&name));
        }
        result
    }

    /// Moves an item to another board, keeping when it was added and whether it is done.
    /// The target is written first, so a failure in between leaves a copy, never a loss.
    /// Returns the source board.
    pub fn move_to(&self, from: &Path, key: &str, to: &Path) -> Result<Board> {
        let _guard = lock();
        if same_file(from, to) {
            return read(from);
        }
        let source = read(from)?;
        let item = source
            .items
            .iter()
            .find(|i| i.what.key() == key)
            .cloned()
            .ok_or("That item is no longer saved")?;
        let mut target = read(to)?;
        target.items.retain(|i| i.what.key() != key);
        target.items.push(item);
        write(to, &target)?;
        // The image now shows on the target, so dropping it here deletes nothing.
        self.change_locked(from, |b| {
            b.items.retain(|i| i.what.key() != key);
            Ok(())
        })
    }

    pub fn set_done(&self, path: &Path, key: &str, done: bool) -> Result<Board> {
        self.change(path, |b| {
            for i in b.items.iter_mut().filter(|i| i.what.key() == key) {
                i.done = done;
            }
            Ok(())
        })
    }

    /// Removes an item; an image's stored file goes when no board shows it any more.
    pub fn remove(&self, path: &Path, key: &str) -> Result<Board> {
        self.change(path, |b| {
            b.items.retain(|i| i.what.key() != key);
            Ok(())
        })
    }
}

fn same_file(a: &Path, b: &Path) -> bool {
    a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
}

/// Puts `what` at the end of a board, queued. An item already there keeps when it was added.
fn put(board: &mut Board, what: What) {
    let item = match board.items.iter().position(|i| i.what.key() == what.key()) {
        Some(i) => Item {
            done: false,
            ..board.items.remove(i)
        },
        None => Item {
            what,
            added: now(),
            done: false,
        },
    };
    board.items.push(item);
}

/// The stored path of a saved image. Only plain names inside the images folder are allowed.
pub fn image_path(images: &Path, name: &str) -> Result<PathBuf> {
    let plain = !name.is_empty()
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.');
    let path = images.join(name);
    if !plain || !path.is_file() {
        return Err("That image is no longer saved".into());
    }
    Ok(path)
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
/// that happens to share the name gets a numbered one. Returns the file name and whether
/// this call created it.
pub fn store(dir: &Path, bytes: &[u8], ext: &str) -> Result<(String, bool)> {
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
            Ok(existing) if existing == bytes => return Ok((name, false)),
            Ok(_) => continue,
            Err(_) => {
                let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
                tmp.write_all(bytes).map_err(|e| e.to_string())?;
                tmp.persist(&path).map_err(|e| e.to_string())?;
                return Ok((name, true));
            }
        }
    }
    unreachable!()
}

// ── The old global boards file ────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct LegacyBoard {
    id: String,
    name: String,
    #[serde(default)]
    items: Vec<Item>,
}

/// `~/.narra/later.json`. `migrated` lists the boards already copied into a workspace.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
struct Legacy {
    boards: Vec<LegacyBoard>,
    #[serde(default)]
    migrated: Vec<String>,
}

/// A link as the earliest formats stored it, without a `kind`.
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

/// Parses any format of the global file. `None` when it is missing or unreadable; the
/// flag says whether it was an older format.
fn parse_legacy(file: &Path) -> Option<(Legacy, bool)> {
    let bytes = fs::read(file).ok()?;
    if let Ok(state) = serde_json::from_slice::<Legacy>(&bytes) {
        return Some((state, false));
    }
    if let Ok(old) = serde_json::from_slice::<OldBoards>(&bytes) {
        let boards = old
            .boards
            .into_iter()
            .map(|b| LegacyBoard {
                id: b.id,
                name: b.name,
                items: b.items.into_iter().map(Item::from).collect(),
            })
            .collect();
        return Some((
            Legacy {
                boards,
                migrated: Vec::new(),
            },
            true,
        ));
    }
    let items = serde_json::from_slice::<Vec<OldItem>>(&bytes).ok()?;
    Some((
        Legacy {
            boards: vec![LegacyBoard {
                id: "inbox".into(),
                name: "Inbox".into(),
                items: items.into_iter().map(Item::from).collect(),
            }],
            migrated: Vec::new(),
        },
        true,
    ))
}

/// A board name made safe as a file name on every platform.
fn file_stem(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_control() || r#"<>:"/\|?*"#.contains(c) {
                '-'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned
        .trim()
        .trim_start_matches('.')
        .trim_end_matches([' ', '.'])
        .chars()
        .take(80)
        .collect::<String>();
    if cleaned.is_empty() {
        "Board".into()
    } else if crate::workspace::check_segment(&cleaned).is_err() {
        format!("{cleaned} board")
    } else {
        cleaned
    }
}

/// Copies every global board not yet migrated into `root` as `<Name>.later`, naming
/// duplicates "<Name> 2", and records each as migrated so it is never copied again. An
/// untouched, empty Inbox is recorded but not copied. Returns the files written.
pub fn migrate(legacy: &Path, root: &Path) -> Result<Vec<PathBuf>> {
    let _guard = lock();
    let Some((mut state, _)) = parse_legacy(legacy) else {
        return Ok(Vec::new());
    };
    let mut written = Vec::new();
    for board in state.boards.clone() {
        if state.migrated.contains(&board.id) {
            continue;
        }
        if !(board.id == "inbox" && board.items.is_empty()) {
            let stem = file_stem(&board.name);
            let text = serde_json::to_string_pretty(&Board {
                version: VERSION,
                items: board.items.clone(),
            })
            .map_err(|e| e.to_string())?;
            for n in 1.. {
                let path = root.join(if n == 1 {
                    format!("{stem}.later")
                } else {
                    format!("{stem} {n}.later")
                });
                match fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&path)
                {
                    Ok(f) => {
                        drop(f);
                        // Filled atomically, so a reader never sees half a board.
                        atomic(&path, &text)?;
                        written.push(path);
                        break;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => return Err(e.to_string()),
                }
            }
        }
        // Recorded after each board, so a failure later never copies this one twice.
        state.migrated.push(board.id);
        atomic(
            legacy,
            &serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?,
        )?;
    }
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(b: &Board) -> Vec<&str> {
        b.items.iter().map(|i| i.what.key()).collect()
    }

    fn png(w: u32, h: u32, tag: u8) -> Vec<u8> {
        let mut b = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        b.extend(w.to_be_bytes());
        b.extend(h.to_be_bytes());
        b.extend([8, 6, 0, 0, 0, tag]);
        b
    }

    /// A home with the images folder and the legacy file, and one workspace.
    struct Fixture {
        _dir: tempfile::TempDir,
        store: Store,
        root: PathBuf,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ws");
        fs::create_dir_all(&root).unwrap();
        let store = Store {
            images: dir.path().join("later").join("images"),
            roots: vec![root.clone()],
            legacy: dir.path().join("later.json"),
        };
        Fixture {
            _dir: dir,
            store,
            root,
        }
    }

    fn board(root: &Path, rel: &str) -> PathBuf {
        let p = root.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, empty()).unwrap();
        p
    }

    #[test]
    fn board_files_round_trip() {
        let f = fixture();
        let inbox = board(&f.root, "Inbox.later");
        assert_eq!(read(&inbox).unwrap(), Board::default());
        f.store.add(&inbox, " https://example.com/a ").unwrap();
        f.store.add(&inbox, "https://example.com/b").unwrap();
        let b = f.store.add(&inbox, "https://example.com/a").unwrap();
        assert_eq!(
            keys(&b),
            ["https://example.com/b", "https://example.com/a"],
            "adding twice keeps one, queued again at the end"
        );
        assert!(f.store.add(&inbox, "notes.md").is_err());
        let b = f.store.set_done(&inbox, "https://example.com/b", true).unwrap();
        assert!(b.items[0].done);
        // What is on disk is exactly what came back, in the documented shape.
        assert_eq!(read(&inbox).unwrap(), b);
        let json: serde_json::Value = serde_json::from_slice(&fs::read(&inbox).unwrap()).unwrap();
        assert_eq!(json["version"], 1);
        assert_eq!(json["items"][0]["kind"], "link");
        assert_eq!(json["items"][0]["url"], "https://example.com/b");
        assert_eq!(json["items"][0]["done"], true);
        // Hand-made files: empty is an empty board, junk is refused, missing is gone.
        fs::write(&inbox, "").unwrap();
        assert!(read(&inbox).unwrap().items.is_empty());
        fs::write(&inbox, "not json").unwrap();
        assert!(read(&inbox).is_err());
        assert!(f.store.add(&f.root.join("missing.later"), "https://a.com").is_err());
    }

    #[test]
    fn items_move_between_board_files() {
        let f = fixture();
        let a = board(&f.root, "A.later");
        let b = board(&f.root, "sub/B.later");
        f.store.add(&a, "https://a.com").unwrap();
        f.store.add(&a, "https://b.com").unwrap();
        let s = f.store.set_done(&a, "https://a.com", true).unwrap();
        let added = s.items[0].added;
        let s = f.store.move_to(&a, "https://a.com", &b).unwrap();
        assert_eq!(keys(&s), ["https://b.com"]);
        let t = read(&b).unwrap();
        assert_eq!(keys(&t), ["https://a.com"]);
        assert!(t.items[0].done, "moving keeps done");
        assert_eq!(t.items[0].added, added);
        assert!(f.store.move_to(&a, "https://gone.com", &b).is_err());
        assert!(f.store.move_to(&a, "https://b.com", &f.root.join("x.later")).is_err());
        assert_eq!(keys(&read(&a).unwrap()), ["https://b.com"], "a failed move keeps the item");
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

        let f = fixture();
        let inbox = board(&f.root, "Inbox.later");
        assert!(f.store.add_image(&inbox, b"<svg/>").is_err());
        let mut big = png(1, 1, 0);
        big.resize(MAX_IMAGE + 1, 0);
        assert!(f.store.add_image(&inbox, &big).is_err());
        assert!(f.store.add_image(&f.root.join("nope.later"), &png(1, 1, 0)).is_err());
        assert!(
            !f.store.images.exists(),
            "nothing is stored for a refused image"
        );
    }

    #[test]
    fn identical_images_are_stored_once() {
        let f = fixture();
        let a = board(&f.root, "A.later");
        let b = board(&f.root, "B.later");
        let s = f.store.add_image(&a, &png(4, 2, 1)).unwrap();
        let What::Image { file: name, w, h } = s.items[0].what.clone() else {
            panic!("an image item")
        };
        assert_eq!((w, h), (4, 2));
        assert!(name.ends_with(".png"));
        assert_eq!(fs::read(f.store.images.join(&name)).unwrap(), png(4, 2, 1));
        // The same bytes on another board share the file.
        let s = f.store.add_image(&b, &png(4, 2, 1)).unwrap();
        assert_eq!(keys(&s), [name.as_str()]);
        f.store.add_image(&a, &png(4, 2, 2)).unwrap();
        assert_eq!(fs::read_dir(&f.store.images).unwrap().count(), 2);

        // A different image that collides with a stored name keeps its own file.
        let dir = &f.store.images;
        let (fake, _) = store(dir, b"not the same", "png").unwrap();
        fs::write(dir.join(&fake), b"something else").unwrap();
        let (second, created) = store(dir, b"not the same", "png").unwrap();
        assert!(created);
        assert_ne!(fake, second);
        assert_eq!(fs::read(dir.join(&second)).unwrap(), b"not the same");
        assert_eq!(image_path(dir, &name).unwrap(), dir.join(&name));
        assert!(image_path(dir, "../later.json").is_err());
        assert!(image_path(dir, "missing.png").is_err());
    }

    #[test]
    fn images_are_deleted_only_when_no_board_anywhere_shows_them() {
        let f = fixture();
        let other_ws = f._dir.path().join("other");
        let store = Store {
            roots: vec![f.root.clone(), other_ws.clone()],
            ..f.store
        };
        fs::create_dir_all(&other_ws).unwrap();
        let a = board(&f.root, "A.later");
        let b = board(&other_ws, "deep/B.later");
        let s = store.add_image(&a, &png(3, 3, 0)).unwrap();
        let name = s.items[0].what.key().to_owned();
        let stored = store.images.join(&name);
        store.add_image(&b, &png(3, 3, 0)).unwrap();

        // Another workspace still shows it.
        store.remove(&a, &name).unwrap();
        assert!(stored.exists(), "kept while a board elsewhere shows it");
        // Moving and finishing keep it.
        store.add_image(&a, &png(3, 3, 0)).unwrap();
        store.set_done(&a, &name, true).unwrap();
        store.remove(&b, &name).unwrap();
        let c = board(&f.root, "C.later");
        store.move_to(&a, &name, &c).unwrap();
        assert!(stored.exists());
        // A known workspace that is missing (an unplugged drive) keeps everything.
        let gone = Store {
            roots: vec![f.root.clone(), f._dir.path().join("unplugged")],
            images: store.images.clone(),
            legacy: store.legacy.clone(),
        };
        gone.remove(&c, &name).unwrap();
        assert!(stored.exists(), "kept while a known workspace can't be checked");
        store.add_image(&c, &png(3, 3, 0)).unwrap();
        // A board not yet migrated out of later.json keeps it too.
        fs::write(
            &store.legacy,
            format!(r#"{{"boards":[{{"id":"x","name":"X","items":[{{"kind":"image","file":"{name}","added":1}}]}}]}}"#),
        )
        .unwrap();
        store.remove(&c, &name).unwrap();
        assert!(stored.exists(), "kept while an unmigrated global board shows it");
        store.add_image(&c, &png(3, 3, 0)).unwrap();
        fs::write(
            &store.legacy,
            format!(r#"{{"boards":[{{"id":"x","name":"X","items":[{{"kind":"image","file":"{name}","added":1}}]}}],"migrated":["x"]}}"#),
        )
        .unwrap();
        // Now nothing else shows it: the last removal deletes the file.
        store.remove(&c, &name).unwrap();
        assert!(!stored.exists());
    }

    #[test]
    fn global_boards_migrate_into_a_workspace_once() {
        let f = fixture();
        fs::write(
            &f.store.legacy,
            r#"{"boards":[
                {"id":"inbox","name":"Inbox","items":[{"url":"https://a.com","added":3,"done":true}]},
                {"id":"w","name":"Watch: later?","items":[]},
                {"id":"e","name":"Empty","items":[]}
            ]}"#,
        )
        .unwrap();
        // A note-free name collision: a board called Inbox already lives here.
        fs::write(f.root.join("Inbox.later"), empty()).unwrap();
        let written = migrate(&f.store.legacy, &f.root).unwrap();
        let names: Vec<_> = written
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["Inbox 2.later", "Watch- later-.later", "Empty.later"]);
        let inbox = read(&f.root.join("Inbox 2.later")).unwrap();
        assert_eq!(
            inbox.items,
            [Item {
                what: What::Link {
                    url: "https://a.com".into()
                },
                added: 3,
                done: true
            }]
        );
        assert!(read(&f.root.join("Inbox.later")).unwrap().items.is_empty(), "never overwritten");
        // Opening this or any other workspace again copies nothing.
        assert!(migrate(&f.store.legacy, &f.root).unwrap().is_empty());
        let other = f._dir.path().join("other");
        fs::create_dir_all(&other).unwrap();
        assert!(migrate(&f.store.legacy, &other).unwrap().is_empty());
        assert_eq!(fs::read_dir(&other).unwrap().count(), 0);
        // The old boards stay in the file, recorded as migrated.
        let (state, _) = parse_legacy(&f.store.legacy).unwrap();
        assert_eq!(state.boards.len(), 3);
        assert_eq!(state.migrated, ["inbox", "w", "e"]);
    }

    #[test]
    fn migration_handles_old_formats_and_missing_files() {
        let f = fixture();
        assert!(migrate(&f.store.legacy, &f.root).unwrap().is_empty());
        assert!(!f.store.legacy.exists(), "no file, nothing written");
        // The earliest format, a flat list of links, becomes an Inbox board.
        fs::write(&f.store.legacy, r#"[{"url":"https://a.com/x","added":5}]"#).unwrap();
        let written = migrate(&f.store.legacy, &f.root).unwrap();
        assert_eq!(written, [f.root.join("Inbox.later")]);
        assert_eq!(keys(&read(&written[0]).unwrap()), ["https://a.com/x"]);
        assert!(migrate(&f.store.legacy, &f.root).unwrap().is_empty());
        // An untouched empty Inbox is not copied.
        let g = fixture();
        fs::write(
            &g.store.legacy,
            r#"{"boards":[{"id":"inbox","name":"Inbox","items":[]}]}"#,
        )
        .unwrap();
        assert!(migrate(&g.store.legacy, &g.root).unwrap().is_empty());
        assert_eq!(fs::read_dir(&g.root).unwrap().count(), 0);
        assert_eq!(parse_legacy(&g.store.legacy).unwrap().0.migrated, ["inbox"]);
    }

    #[test]
    fn board_names_become_safe_file_names() {
        assert_eq!(file_stem("Reading"), "Reading");
        assert_eq!(file_stem("a/b\\c"), "a-b-c");
        assert_eq!(file_stem("  .hidden. "), "hidden");
        assert_eq!(file_stem("..."), "Board");
        assert_eq!(file_stem("CON"), "CON board");
    }
}
