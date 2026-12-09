//! The "Later" queue: links saved to read or watch later, kept in `~/.narra/later.json`
//! for every workspace. Each change rewrites the whole file atomically.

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

/// Windows share one file; serialize read-modify-write cycles.
static LOCK: Mutex<()> = Mutex::new(());

pub fn list(file: &Path) -> Vec<Item> {
    fs::read(file)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn change(file: &Path, edit: impl FnOnce(&mut Vec<Item>) -> Result<()>) -> Result<Vec<Item>> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut items = list(file);
    edit(&mut items)?;
    fs::create_dir_all(file.parent().ok_or("Missing parent")?).map_err(|e| e.to_string())?;
    atomic(
        file,
        &serde_json::to_string_pretty(&items).map_err(|e| e.to_string())?,
    )?;
    Ok(items)
}

/// Queues `url`; adding a link that is already queued leaves the list unchanged.
pub fn add(file: &Path, url: &str) -> Result<Vec<Item>> {
    let url = url.trim();
    host_of(url).ok_or("Only web links can be saved for later")?;
    change(file, |items| {
        if !items.iter().any(|i| i.url == url) {
            let added = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |d| d.as_secs());
            items.push(Item {
                url: url.to_owned(),
                added,
                done: false,
            });
        }
        Ok(())
    })
}

pub fn set_done(file: &Path, url: &str, done: bool) -> Result<Vec<Item>> {
    change(file, |items| {
        for i in items.iter_mut().filter(|i| i.url == url) {
            i.done = done;
        }
        Ok(())
    })
}

pub fn remove(file: &Path, url: &str) -> Result<Vec<Item>> {
    change(file, |items| {
        items.retain(|i| i.url != url);
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queue_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("nested").join("later.json");
        assert!(list(&file).is_empty());
        add(&file, " https://example.com/a ").unwrap();
        let items = add(&file, "https://example.com/a").unwrap();
        assert_eq!(items.len(), 1, "adding twice keeps one entry");
        assert_eq!(items[0].url, "https://example.com/a");
        assert!(add(&file, "notes.md").is_err());
        add(&file, "https://example.com/b").unwrap();
        let items = set_done(&file, "https://example.com/a", true).unwrap();
        assert!(items[0].done && !items[1].done);
        let items = remove(&file, "https://example.com/b").unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(list(&file), items);
    }
}
