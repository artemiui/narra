//! Self-update through the Tauri updater: check the GitHub release feed, download, install.
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};

const DAY: u64 = 24 * 60 * 60;

#[derive(Default)]
pub struct Updates {
    /// The newest release found, if it is newer than this build.
    found: Option<Update>,
    /// The downloaded, not yet installed package for `found`.
    package: Option<Vec<u8>>,
    downloading: bool,
    /// Windows that answered the save request before installing: label → saved cleanly.
    saved: HashMap<String, bool>,
}
pub type Shared = Mutex<Updates>;

#[derive(Clone, Serialize)]
pub struct Available {
    version: String,
    /// True once the package is downloaded and ready to install.
    ready: bool,
}
#[derive(Clone, Serialize)]
struct Progress {
    downloaded: u64,
    total: Option<u64>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}
/// Whether an automatic check is due, given when the last one ran.
pub fn due(last: u64, now: u64) -> bool {
    now.saturating_sub(last) >= DAY || last > now
}
fn available(u: &Updates) -> Option<Available> {
    u.found.as_ref().map(|f| Available {
        version: f.version.clone(),
        ready: u.package.is_some(),
    })
}

/// The update to offer. `mode` is "known" (what this run already found, no network),
/// "daily" (asks the feed at most once a day) or "now" (always asks the feed).
#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    updates: State<'_, Shared>,
    mode: String,
) -> crate::Result<Option<Available>> {
    if mode != "now" {
        let known = available(&updates.lock().unwrap());
        if mode == "known" || known.is_some() || !due(crate::update_checked(), now()) {
            return Ok(known);
        }
    }
    let _ = crate::set_update_checked(now());
    let found = app
        .updater()
        .map_err(crate::err)?
        .check()
        .await
        .map_err(crate::err)?;
    let mut u = updates.lock().unwrap();
    if found.as_ref().map(|f| &f.version) != u.found.as_ref().map(|f| &f.version) {
        u.package = None;
    }
    u.found = found;
    let result = available(&u);
    if let Some(a) = &result {
        let _ = app.emit("update-available", a);
    }
    Ok(result)
}

/// Downloads the found update, reporting `update-progress` to the asking window.
#[tauri::command]
pub async fn update_download(
    window: WebviewWindow,
    updates: State<'_, Shared>,
) -> crate::Result<()> {
    let update = {
        let mut u = updates.lock().unwrap();
        if u.package.is_some() {
            return Ok(());
        }
        if u.downloading {
            return Err("The update is already downloading".into());
        }
        let found = u.found.clone().ok_or("No update to download")?;
        u.downloading = true;
        found
    };
    let mut downloaded = 0u64;
    let mut last = Instant::now() - Duration::from_secs(1);
    let result = update
        .download(
            |chunk, total| {
                downloaded += chunk as u64;
                if last.elapsed() >= Duration::from_millis(100) {
                    last = Instant::now();
                    let _ = window.emit_to(window.label(), "update-progress", Progress { downloaded, total });
                }
            },
            || {},
        )
        .await;
    let mut u = updates.lock().unwrap();
    u.downloading = false;
    let bytes = result.map_err(crate::err)?;
    if u.found.as_ref().map(|f| &f.version) == Some(&update.version) {
        u.package = Some(bytes);
    }
    let _ = window.emit("update-ready", &update.version);
    Ok(())
}

/// A window's answer to `update-save`.
#[tauri::command]
pub fn update_saved(window: WebviewWindow, updates: State<'_, Shared>, ok: bool) {
    updates
        .lock()
        .unwrap()
        .saved
        .insert(window.label().to_owned(), ok);
}

/// Saves every window's note, then installs the downloaded update. On Windows the installer
/// takes over and the app exits; elsewhere the caller restarts the app.
#[tauri::command]
pub async fn update_install(app: AppHandle, updates: State<'_, Shared>) -> crate::Result<()> {
    let labels: Vec<String> = app.webview_windows().into_keys().collect();
    updates.lock().unwrap().saved.clear();
    app.emit("update-save", ()).map_err(crate::err)?;
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        {
            let u = updates.lock().unwrap();
            if u.saved.values().any(|ok| !ok) {
                return Err("A note could not be saved, so the update waits".into());
            }
            if labels.iter().all(|l| u.saved.contains_key(l) || app.get_webview_window(l).is_none()) {
                break;
            }
        }
        if Instant::now() > deadline {
            return Err("Notes are still saving, so the update waits".into());
        }
        pause(Duration::from_millis(40)).await;
    }
    let (update, bytes) = {
        let u = updates.lock().unwrap();
        let bytes = u.package.clone().ok_or("Download the update first")?;
        (u.found.clone().ok_or("No update to install")?, bytes)
    };
    let installed = tauri::async_runtime::spawn_blocking(move || update.install(bytes))
        .await
        .map_err(crate::err)?;
    installed.map_err(crate::err)
}

async fn pause(d: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(d)).await;
}

#[cfg(test)]
mod tests {
    use super::due;

    #[test]
    fn checks_at_most_daily() {
        assert!(due(0, 1_000_000));
        assert!(!due(1_000_000, 1_000_000 + 60));
        assert!(due(1_000_000, 1_000_000 + 24 * 3600));
        // A clock set back must not stop checks for good.
        assert!(due(2_000_000, 1_000_000));
    }
}
