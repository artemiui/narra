mod cells;
mod later;
mod links;
mod monitor;
mod preview;
mod trash;
mod update;
mod workspace;

use clap::Parser;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use notify_debouncer_mini::Debouncer;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::{self, IsTerminal, Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use uuid::Uuid;
use trash::Trash;
use workspace::{atomic, is_note, Backlink, Found, Hit, Tree, Workspace};

#[derive(Parser)]
#[command(version, about = "A fast Markdown and LaTeX notes editor")]
struct Args {
    /// A note to edit, or a folder to open as a workspace. Omit to reopen the last workspace.
    path: Option<PathBuf>,
    /// Keep the terminal attached until the note's window closes (for git and other tools).
    #[arg(short, long)]
    wait: bool,
    #[arg(long, hide = true)]
    request: Option<Uuid>,
}
#[derive(Serialize, Deserialize)]
struct Request {
    path: Option<PathBuf>,
    text: String,
    port: Option<u16>,
}
#[derive(Clone, Serialize)]
struct Buffer {
    path: Option<PathBuf>,
    text: String,
    version: u64,
    /// Workspace-relative path when the note belongs to the window's workspace.
    rel: Option<String>,
}
#[derive(Default)]
struct Doc {
    buffer: Buffer,
    watchers: Option<RecommendedWatcher>,
    waits: Vec<TcpStream>,
    workspace: Option<Arc<Workspace>>,
    tree_watcher: Option<Debouncer<RecommendedWatcher>>,
    welcome: bool,
}
impl Default for Buffer {
    fn default() -> Self {
        Buffer {
            path: None,
            text: String::new(),
            version: 0,
            rel: None,
        }
    }
}
type Docs = Mutex<HashMap<String, Doc>>;
type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn home() -> Result<PathBuf> {
    if let Some(dir) = std::env::var_os("NARRA_HOME") {
        return Ok(PathBuf::from(dir));
    }
    Ok(dirs::home_dir()
        .ok_or("Home directory unavailable")?
        .join(".narra"))
}
fn inbox(id: Uuid) -> Result<PathBuf> {
    Ok(home()?.join("launch").join(id.to_string()))
}
fn canonical(p: &Path) -> Result<PathBuf> {
    if p.exists() {
        dunce::canonicalize(p).map_err(err)
    } else {
        Ok(dunce::canonicalize(p.parent().ok_or("Missing parent")?)
            .map_err(err)?
            .join(p.file_name().ok_or("Missing filename")?))
    }
}

/// A folder the user has opened as a workspace.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
struct Known {
    path: PathBuf,
    name: String,
    /// Unix milliseconds; 0 for entries carried over from the old `recent` list.
    #[serde(default)]
    last_opened: u64,
}
const MAX_KNOWN: usize = 30;
fn folder_name(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| p.display().to_string())
}
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

// Known workspaces, most recent first, persisted in ~/.narra/state.json.
#[derive(Serialize, Deserialize, Default)]
struct Saved {
    /// The old most-recent-first list of paths; read once and folded into `workspaces`.
    #[serde(default, skip_serializing)]
    recent: Vec<PathBuf>,
    #[serde(default)]
    workspaces: Vec<Known>,
    /// Unix seconds of the last update check, so automatic checks run at most once a day.
    #[serde(default)]
    update_checked: u64,
}
impl Saved {
    /// Folds the old `recent` paths into `workspaces`, keeping their order after dated ones.
    fn migrate(mut self) -> Self {
        for p in std::mem::take(&mut self.recent) {
            if !self.workspaces.iter().any(|k| k.path == p) {
                self.workspaces.push(Known {
                    name: folder_name(&p),
                    path: p,
                    last_opened: 0,
                });
            }
        }
        self.workspaces
            .sort_by(|a, b| b.last_opened.cmp(&a.last_opened));
        self
    }
    fn touch(&mut self, root: &Path, at: u64) {
        match self.workspaces.iter_mut().find(|k| k.path == root) {
            Some(k) => k.last_opened = at,
            None => self.workspaces.push(Known {
                path: root.to_path_buf(),
                name: folder_name(root),
                last_opened: at,
            }),
        }
        self.workspaces
            .sort_by(|a, b| b.last_opened.cmp(&a.last_opened));
        self.workspaces.truncate(MAX_KNOWN);
    }
    fn forget(&mut self, root: &Path) {
        self.workspaces.retain(|k| k.path != root);
    }
}
fn saved() -> Saved {
    home()
        .ok()
        .and_then(|h| fs::read(h.join("state.json")).ok())
        .and_then(|b| serde_json::from_slice::<Saved>(&b).ok())
        .unwrap_or_default()
        .migrate()
}
fn remember(root: &Path) -> Result<()> {
    let mut state = saved();
    state.touch(root, now_ms());
    store(&state)
}
/// What the webview shows for a known workspace.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Space {
    path: PathBuf,
    name: String,
    last_opened: u64,
    /// False when the folder is missing, such as an unplugged drive.
    available: bool,
}
fn spaces() -> Vec<Space> {
    saved()
        .workspaces
        .into_iter()
        .map(|k| Space {
            available: k.path.is_dir(),
            path: k.path,
            name: k.name,
            last_opened: k.last_opened,
        })
        .collect()
}
fn update_checked() -> u64 {
    saved().update_checked
}
fn set_update_checked(at: u64) -> Result<()> {
    let mut state = saved();
    state.update_checked = at;
    store(&state)
}
fn store(state: &Saved) -> Result<()> {
    let dir = home()?;
    fs::create_dir_all(&dir).map_err(err)?;
    atomic(
        &dir.join("state.json"),
        &serde_json::to_string_pretty(state).map_err(err)?,
    )
}

fn watch(app: &AppHandle, label: &str, path: &Path) -> Result<RecommendedWatcher> {
    let target = path.to_path_buf();
    let handle = app.clone();
    let key = label.to_owned();
    let mut watcher = notify::recommended_watcher(move |ev: notify::Result<notify::Event>| {
        let Ok(ev) = ev else { return };
        if !ev.paths.iter().any(|p| p == &target) {
            return;
        }
        let docs = handle.state::<Docs>();
        let mut map = docs.lock().unwrap();
        if let Some(doc) = map.get_mut(&key) {
            if let Ok(text) = fs::read_to_string(&target) {
                if doc.buffer.path.as_ref() == Some(&target) && text != doc.buffer.text {
                    doc.buffer.text = text;
                    doc.buffer.version += 1;
                    let _ = handle.emit_to(key.as_str(), "disk-change", &doc.buffer);
                }
            }
        }
    })
    .map_err(err)?;
    watcher
        .watch(
            path.parent().ok_or("Missing parent")?,
            RecursiveMode::NonRecursive,
        )
        .map_err(err)?;
    Ok(watcher)
}
fn focus(app: &AppHandle, label: &str) -> Result<()> {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.unminimize();
        w.set_focus().map_err(err)?
    }
    Ok(())
}
fn window(app: &AppHandle, label: &str) -> Result<()> {
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::default())
        .title("Narra")
        .inner_size(1100., 760.)
        .min_inner_size(420., 320.)
        .decorations(false)
        // HTML drag and drop moves notes in the sidebar and receives dropped images.
        .disable_drag_drop_handler()
        // Lets the Later board's paste button read the clipboard without a permission prompt.
        .enable_clipboard_access();
    // Debug builds only: expose the webview over the DevTools protocol for UI automation.
    #[cfg(all(windows, debug_assertions))]
    let builder = match std::env::var("NARRA_DEBUG_PORT") {
        Ok(port) => builder.additional_browser_args(&format!(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port={port}"
        )),
        Err(_) => builder,
    };
    builder.build().map(|_| ()).map_err(err)
}
/// Registers a document and opens its window, unregistering it if the window fails.
fn spawn(app: &AppHandle, doc: Doc) -> Result<String> {
    let label = format!("doc-{}", Uuid::new_v4());
    let state = app.state::<Docs>();
    state.lock().unwrap().insert(label.clone(), doc);
    if let Err(e) = window(app, &label) {
        state.lock().unwrap().remove(&label);
        return Err(e);
    }
    Ok(label)
}
fn workspace_window(app: &AppHandle, root: &Path) -> Option<String> {
    app.state::<Docs>()
        .lock()
        .unwrap()
        .iter()
        .find(|(_, d)| d.workspace.as_ref().is_some_and(|w| w.root == root))
        .map(|(k, _)| k.clone())
}
fn attach(
    app: &AppHandle,
    label: &str,
    root: PathBuf,
) -> Result<(Arc<Workspace>, Debouncer<RecommendedWatcher>)> {
    // Images in the workspace render through the asset protocol.
    let _ = app.asset_protocol_scope().allow_directory(&root, true);
    // Boards from the old global file move into the first workspace opened after the
    // change, before the scan so they list right away.
    if let Err(e) = later_file().and_then(|f| later::migrate(&f, &root)) {
        eprintln!("Could not move Later boards into {}: {e}", root.display());
    }
    let ws = Arc::new(Workspace::open(root));
    let (handle, board_handle) = (app.clone(), app.clone());
    let (key, board_key) = (label.to_owned(), label.to_owned());
    let watcher = workspace::watch(
        ws.clone(),
        move |tree| {
            let _ = handle.emit_to(key.as_str(), "tree-changed", tree);
        },
        move |rel| {
            let _ = board_handle.emit_to(board_key.as_str(), "board-changed", rel);
        },
    )?;
    Ok((ws, watcher))
}
/// Focuses the window for `root`, or opens a new workspace window for it.
fn open_workspace_window(app: &AppHandle, root: &Path) -> Result<()> {
    let root = canonical(root)?;
    if !root.is_dir() {
        return Err(format!("{} is not a folder", root.display()));
    }
    let _ = remember(&root);
    if let Some(label) = workspace_window(app, &root) {
        return focus(app, &label);
    }
    let label = format!("doc-{}", Uuid::new_v4());
    let (ws, tree_watcher) = attach(app, &label, root)?;
    let state = app.state::<Docs>();
    state.lock().unwrap().insert(
        label.clone(),
        Doc {
            workspace: Some(ws),
            tree_watcher: Some(tree_watcher),
            ..Default::default()
        },
    );
    if let Err(e) = window(app, &label) {
        state.lock().unwrap().remove(&label);
        return Err(e);
    }
    Ok(())
}
fn open(app: &AppHandle, req: Request) -> Result<()> {
    let path = req.path.as_deref().map(canonical).transpose()?;
    if let Some(dir) = path.as_ref().filter(|p| p.is_dir()) {
        if req.port.is_some() {
            return Err("--wait needs a file, not a folder".into());
        }
        return open_workspace_window(app, dir);
    }
    if path.is_none() && req.text.is_empty() && req.port.is_none() {
        if let Some(last) = saved().workspaces.into_iter().find(|k| k.path.is_dir()) {
            return open_workspace_window(app, &last.path);
        }
        spawn(
            app,
            Doc {
                welcome: true,
                ..Default::default()
            },
        )?;
        return Ok(());
    }
    // A note inside an open workspace opens there, unless a tool is waiting on its window.
    if let (Some(p), None) = (&path, req.port) {
        if is_note(p) {
            let state = app.state::<Docs>();
            let target = state.lock().unwrap().iter().find_map(|(k, d)| {
                let ws = d.workspace.as_ref()?;
                ws.rel(p).map(|rel| (k.clone(), rel))
            });
            if let Some((label, rel)) = target {
                if p.exists() {
                    app.emit_to(label.as_str(), "open-note", rel).map_err(err)?;
                    return focus(app, &label);
                }
            }
        }
    }
    let mut waits = req
        .port
        .map(|p| TcpStream::connect(("127.0.0.1", p)))
        .transpose()
        .map_err(err)?;
    let state = app.state::<Docs>();
    let mut docs = state.lock().unwrap();
    if let Some((label, doc)) = docs
        .iter_mut()
        .find(|(_, d)| path.is_some() && path == d.buffer.path)
    {
        let label = label.clone();
        if let Some(ref mut socket) = waits {
            socket.write_all(&[1]).map_err(err)?;
        }
        doc.waits.extend(waits);
        drop(docs);
        return focus(app, &label);
    }
    drop(docs);
    let text = match path.as_ref() {
        Some(p) if p.exists() => fs::read_to_string(p).map_err(err)?,
        _ => req.text,
    };
    let label = format!("doc-{}", Uuid::new_v4());
    let watchers = path.as_deref().map(|p| watch(app, &label, p)).transpose()?;
    if let Some(dir) = path.as_deref().and_then(Path::parent) {
        let _ = app.asset_protocol_scope().allow_directory(dir, true);
    }
    state.lock().unwrap().insert(
        label.clone(),
        Doc {
            buffer: Buffer {
                path,
                text,
                ..Default::default()
            },
            watchers,
            ..Default::default()
        },
    );
    if let Err(e) = window(app, &label) {
        state.lock().unwrap().remove(&label);
        return Err(e);
    }
    if let Some(mut socket) = waits {
        socket.write_all(&[1]).map_err(err)?;
        if let Some(doc) = state.lock().unwrap().get_mut(&label) {
            doc.waits.push(socket);
        }
    }
    Ok(())
}
fn route(app: &AppHandle, id: Uuid) -> Result<()> {
    let file = inbox(id)?;
    let data = match fs::read(&file) {
        // A relaunch after an update repeats the original `--request`, whose file is gone:
        // open what a plain launch would.
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return open(
                app,
                Request {
                    path: None,
                    text: String::new(),
                    port: None,
                },
            )
        }
        r => r.map_err(err)?,
    };
    fs::remove_file(file).map_err(err)?;
    open(app, serde_json::from_slice(&data).map_err(err)?)
}
fn workspace_of(docs: &Docs, label: &str) -> Result<Arc<Workspace>> {
    docs.lock()
        .unwrap()
        .get(label)
        .ok_or("Window closed")?
        .workspace
        .clone()
        .ok_or_else(|| "Open a folder first".into())
}

#[tauri::command]
fn buffer(window: WebviewWindow, docs: State<Docs>) -> Result<Buffer> {
    Ok(docs
        .lock()
        .unwrap()
        .get(window.label())
        .ok_or("Window closed")?
        .buffer
        .clone())
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    root: Option<PathBuf>,
    name: Option<String>,
    welcome: bool,
    workspaces: Vec<Space>,
    notes_home: Option<PathBuf>,
}
fn session_of(doc: &Doc) -> Session {
    let root = doc.workspace.as_ref().map(|w| w.root.clone());
    Session {
        name: root.as_deref().map(folder_name),
        root,
        welcome: doc.welcome,
        workspaces: spaces(),
        notes_home: dirs::home_dir().map(|h| h.join("Notes")),
    }
}
#[tauri::command]
fn session(window: WebviewWindow, docs: State<Docs>) -> Result<Session> {
    let map = docs.lock().unwrap();
    Ok(session_of(map.get(window.label()).ok_or("Window closed")?))
}
/// Known workspaces, most recent first, for the switcher.
#[tauri::command]
async fn workspaces() -> Result<Vec<Space>> {
    Ok(spaces())
}
/// Drops a folder from the known list. The folder and its notes stay on disk.
#[tauri::command]
async fn forget_workspace(path: PathBuf) -> Result<Vec<Space>> {
    let mut state = saved();
    state.forget(&path);
    store(&state)?;
    Ok(spaces())
}
/// Creates `name` inside `parent` for a new workspace and returns its path.
#[tauri::command]
async fn create_workspace(parent: PathBuf, name: String) -> Result<PathBuf> {
    let name = name.trim();
    if name.contains('/') {
        return Err("Names can't contain “/”".into());
    }
    workspace::check_segment(name)?;
    let parent = canonical(&parent)?;
    if !parent.is_dir() {
        return Err(format!("{} is not a folder", parent.display()));
    }
    let dir = parent.join(name);
    if dir.exists() {
        return Err(format!("“{name}” already exists there"));
    }
    fs::create_dir(&dir).map_err(err)?;
    canonical(&dir)
}
#[tauri::command]
async fn tree(window: WebviewWindow, docs: State<'_, Docs>) -> Result<Tree> {
    Ok(workspace_of(&docs, window.label())?.tree())
}
#[tauri::command]
async fn find(window: WebviewWindow, docs: State<'_, Docs>, query: String) -> Result<Vec<Hit>> {
    Ok(workspace_of(&docs, window.label())?.find(&query))
}
// File-system commands are async so Tauri runs them off the main thread: a slow disk or
// the shell's Recycle Bin call must never freeze the window.

/// Swaps the window's note in place. `None` leaves the workspace with no note open.
#[tauri::command]
async fn open_note(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    rel: Option<String>,
) -> Result<Buffer> {
    let label = window.label();
    let ws = workspace_of(&docs, label)?;
    let path = rel.as_deref().map(|r| ws.abs(r)).transpose()?;
    let path = path.as_deref().map(canonical).transpose()?;
    let app = window.app_handle();
    let mut map = docs.lock().unwrap();
    if let Some(p) = &path {
        if let Some(other) = map
            .iter()
            .find(|(k, d)| k.as_str() != label && d.buffer.path.as_ref() == Some(p))
            .map(|(k, _)| k.clone())
        {
            drop(map);
            focus(app, &other)?;
            return Err("That note is open in another window".into());
        }
    }
    let text = match &path {
        Some(p) => fs::read_to_string(p).map_err(|e| match e.kind() {
            io::ErrorKind::NotFound => "That note no longer exists".to_owned(),
            io::ErrorKind::InvalidData => "That file isn't UTF-8 text".to_owned(),
            _ => e.to_string(),
        })?,
        None => String::new(),
    };
    let watcher = path.as_deref().map(|p| watch(app, label, p)).transpose()?;
    let doc = map.get_mut(label).ok_or("Window closed")?;
    doc.buffer = Buffer {
        rel: path.as_deref().and_then(|p| ws.rel(p)),
        path,
        text,
        version: doc.buffer.version + 1,
    };
    doc.watchers = watcher;
    Ok(doc.buffer.clone())
}
#[derive(Serialize)]
struct Changed {
    rel: String,
    tree: Tree,
    /// Notes whose links were rewritten by a rename.
    updated: usize,
}
#[tauri::command]
async fn create_note(window: WebviewWindow, docs: State<'_, Docs>, rel: String) -> Result<Changed> {
    let ws = workspace_of(&docs, window.label())?;
    let rel = ws.create_note(&rel)?;
    Ok(Changed {
        rel,
        tree: ws.tree(),
        updated: 0,
    })
}
#[tauri::command]
async fn create_folder(window: WebviewWindow, docs: State<'_, Docs>, rel: String) -> Result<Tree> {
    let ws = workspace_of(&docs, window.label())?;
    ws.create_folder(&rel)?;
    Ok(ws.tree())
}
/// Renames or moves a note or folder, retargeting every window whose note moved with it.
#[tauri::command]
async fn rename_entry(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    from: String,
    to: String,
) -> Result<Changed> {
    let ws = workspace_of(&docs, window.label())?;
    let renamed = ws.rename(&from, &to)?;
    let (source, target) = (&renamed.source, &renamed.target);
    let app = window.app_handle();
    let mut map = docs.lock().unwrap();
    for (label, doc) in map.iter_mut() {
        let Some(old) = doc.buffer.path.clone() else {
            continue;
        };
        let Ok(rest) = old.strip_prefix(source) else {
            continue;
        };
        let moved = if rest.as_os_str().is_empty() {
            target.clone()
        } else {
            target.join(rest)
        };
        doc.watchers = watch(app, label, &moved).ok();
        doc.buffer.rel = doc.workspace.as_ref().and_then(|w| w.rel(&moved));
        doc.buffer.path = Some(moved);
        let _ = app.emit_to(label.as_str(), "moved", &doc.buffer);
    }
    Ok(Changed {
        rel: renamed.rel,
        tree: ws.tree(),
        updated: renamed.updated,
    })
}
#[tauri::command]
async fn search(window: WebviewWindow, docs: State<'_, Docs>, query: String) -> Result<Vec<Found>> {
    Ok(workspace_of(&docs, window.label())?.search(&query))
}
#[tauri::command]
async fn backlinks(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    rel: String,
) -> Result<Vec<Backlink>> {
    Ok(workspace_of(&docs, window.label())?.backlinks(&rel))
}
#[tauri::command]
async fn headings(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    rel: String,
) -> Result<Vec<String>> {
    Ok(workspace_of(&docs, window.label())?.headings(&rel))
}
#[derive(Serialize)]
struct Trashed {
    item: trash::Item,
    tree: Tree,
}
/// Moves a note, board or folder to the workspace's trash.
#[tauri::command]
async fn trash_entry(window: WebviewWindow, docs: State<'_, Docs>, rel: String) -> Result<Trashed> {
    let ws = workspace_of(&docs, window.label())?;
    let item = ws.trash(&rel)?;
    Ok(Trashed {
        item,
        tree: ws.tree(),
    })
}
#[tauri::command]
async fn trash_list(window: WebviewWindow, docs: State<'_, Docs>) -> Result<Vec<trash::Item>> {
    Ok(Trash::new(&workspace_of(&docs, window.label())?.root).list())
}
/// Keeps a cell deleted from the note `rel`, with the ids of the cells around it.
#[tauri::command]
async fn trash_cell(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    rel: String,
    cell: cells::Cell,
    prev: Option<String>,
    next: Option<String>,
) -> Result<trash::Item> {
    let ws = workspace_of(&docs, window.label())?;
    ws.abs(&rel)?;
    Trash::new(&ws.root).put_cell(&rel, &cell, prev, next)
}
#[derive(Serialize)]
struct Restored {
    #[serde(flatten)]
    restored: trash::Restored,
    tree: Tree,
}
#[tauri::command]
async fn trash_restore(window: WebviewWindow, docs: State<'_, Docs>, id: String) -> Result<Restored> {
    let ws = workspace_of(&docs, window.label())?;
    let restored = Trash::new(&ws.root).restore(&id)?;
    ws.rescan();
    Ok(Restored {
        restored,
        tree: ws.tree(),
    })
}
/// Deletes one item for good, or with no id the whole trash. Not undoable.
#[tauri::command]
async fn trash_delete(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    id: Option<String>,
) -> Result<Vec<trash::Item>> {
    let trash = Trash::new(&workspace_of(&docs, window.label())?.root);
    match id {
        Some(id) => trash.delete(&id)?,
        None => trash.empty()?,
    }
    Ok(trash.list())
}
#[tauri::command]
async fn reveal_entry(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    rel: Option<String>,
) -> Result<()> {
    let ws = workspace_of(&docs, window.label())?;
    let path = match rel {
        Some(r) => ws.abs(&r)?,
        None => ws.root.clone(),
    };
    tauri_plugin_opener::reveal_item_in_dir(path).map_err(err)
}
const WELCOME_NOTE: &str = "# Welcome to Narra

This folder is your workspace. Every note is a plain Markdown file you can open anywhere.

- **Ctrl+N** creates a note, **Ctrl+O** finds one by name
- **Ctrl+\\\\** shows or hides the sidebar
- **Alt+←** and **Alt+→** go back and forward
- **Ctrl+P** lists every command, **Ctrl+M** finds math symbols

Notes save themselves as you type. Delete this one whenever you like.
";
/// ~/Notes, created with a welcome note the first time.
fn notes_home() -> Result<PathBuf> {
    let dir = dirs::home_dir()
        .ok_or("Home directory unavailable")?
        .join("Notes");
    let fresh = !dir.exists();
    fs::create_dir_all(&dir).map_err(err)?;
    if fresh {
        atomic(&dir.join("Welcome to Narra.md"), WELCOME_NOTE)?;
    }
    Ok(dir)
}
fn folder(path: Option<PathBuf>) -> Result<PathBuf> {
    let root = canonical(&match path {
        Some(p) => p,
        None => notes_home()?,
    })?;
    if !root.is_dir() {
        return Err(format!("{} is missing or not a folder", root.display()));
    }
    Ok(root)
}
/// Opens a folder (`None`: ~/Notes) as a workspace in its own window, or focuses the
/// window that already has it.
#[tauri::command]
async fn open_workspace(window: WebviewWindow, path: Option<PathBuf>) -> Result<()> {
    open_workspace_window(window.app_handle(), &folder(path)?)
}
/// Swaps this window's workspace for another folder (`None`: ~/Notes) in place. The
/// webview saves its note first. Returns the new session, or `None` when another window
/// already has that folder and was focused instead.
#[tauri::command]
async fn switch_workspace(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    path: Option<PathBuf>,
) -> Result<Option<Session>> {
    let app = window.app_handle();
    let root = folder(path)?;
    let label = window.label().to_owned();
    if let Some(other) = workspace_window(app, &root) {
        if other != label {
            focus(app, &other)?;
            return Ok(None);
        }
    }
    {
        let map = docs.lock().unwrap();
        let doc = map.get(&label).ok_or("Window closed")?;
        if doc.workspace.is_none() && doc.buffer.path.is_some() {
            return Err("This window edits a single file; open the folder in a new window".into());
        }
    }
    let _ = remember(&root);
    // Indexing the new folder happens here, off the main thread, before the swap.
    let (ws, tree_watcher) = attach(app, &label, root)?;
    let mut map = docs.lock().unwrap();
    let doc = map.get_mut(&label).ok_or("Window closed")?;
    doc.workspace = Some(ws);
    doc.tree_watcher = Some(tree_watcher);
    doc.watchers = None;
    doc.welcome = false;
    doc.buffer = Buffer {
        version: doc.buffer.version + 1,
        ..Default::default()
    };
    Ok(Some(session_of(doc)))
}
#[tauri::command]
fn save(
    window: WebviewWindow,
    docs: State<Docs>,
    text: String,
    path: Option<PathBuf>,
    version: u64,
) -> Result<Buffer> {
    write(&window, &docs, text, path, version).map(|(b, _)| b)
}
/// The note's cells. Cells without a marker are dated by the file's modification time.
#[tauri::command]
fn parse_cells(window: WebviewWindow, docs: State<Docs>, text: String) -> Result<Vec<cells::Cell>> {
    let path = docs
        .lock()
        .unwrap()
        .get(window.label())
        .ok_or("Window closed")?
        .buffer
        .path
        .clone();
    let modified = path
        .and_then(|p| fs::metadata(p).ok()?.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or_else(now_ms, |d| d.as_millis() as u64);
    Ok(cells::parse(&text, &cells::iso(modified)))
}
#[derive(Serialize)]
struct SavedCells {
    buffer: Buffer,
    /// False when the file changed since `version`; `buffer` then holds what is on disk.
    written: bool,
    /// The cells as written, with their line numbers in the file.
    cells: Vec<cells::Cell>,
}
/// Writes the note's cells in order, keeping its line endings.
#[tauri::command]
fn save_cells(
    window: WebviewWindow,
    docs: State<Docs>,
    cells: Vec<cells::Cell>,
    version: u64,
) -> Result<SavedCells> {
    let current = docs
        .lock()
        .unwrap()
        .get(window.label())
        .ok_or("Window closed")?
        .buffer
        .text
        .clone();
    let text = cells::serialize(&cells, cells::style(&current));
    let written_cells = cells::parse(&text, "");
    let (buffer, written) = write(&window, &docs, text, None, version)?;
    Ok(SavedCells {
        buffer,
        written,
        cells: written_cells,
    })
}
/// Writes `text` to the window's file (or `path`) unless the buffer moved past `version`.
fn write(
    window: &WebviewWindow,
    docs: &Docs,
    text: String,
    path: Option<PathBuf>,
    version: u64,
) -> Result<(Buffer, bool)> {
    let mut map = docs.lock().unwrap();
    let key = window.label();
    let target = path
        .as_deref()
        .map(canonical)
        .transpose()?
        .or_else(|| map.get(key)?.buffer.path.clone())
        .ok_or("Choose a file first")?;
    if map
        .iter()
        .any(|(k, d)| k != key && d.buffer.path.as_ref() == Some(&target))
    {
        return Err("File already open".into());
    }
    let doc = map.get_mut(key).ok_or("Window closed")?;
    if doc.buffer.version != version {
        return Ok((doc.buffer.clone(), false));
    }
    let changed = doc.buffer.path.as_ref() != Some(&target);
    if !changed && text == doc.buffer.text && target.exists() {
        return Ok((doc.buffer.clone(), true));
    }
    let watcher = if changed {
        Some(watch(window.app_handle(), key, &target)?)
    } else {
        None
    };
    atomic(&target, &text)?;
    if changed {
        doc.watchers = watcher
    }
    if canonical(&home()?.join("config.json")).ok().as_ref() == Some(&target) {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
            if value.is_object() {
                let _ = window.app_handle().emit("preferences", value);
            }
        }
    }
    doc.buffer = Buffer {
        rel: doc.workspace.as_ref().and_then(|w| w.rel(&target)),
        path: Some(target),
        text,
        version: version + 1,
    };
    Ok((doc.buffer.clone(), true))
}
/// Memory and CPU used by Narra's whole process tree, for the in-app monitor.
#[tauri::command]
async fn usage(monitor: State<'_, Mutex<monitor::Monitor>>) -> Result<monitor::Usage> {
    monitor
        .lock()
        .unwrap()
        .sample()
        .ok_or_else(|| "Usage is unavailable on this system".into())
}
fn preview_cache() -> Result<PathBuf> {
    Ok(home()?.join("cache").join("previews"))
}
/// Metadata and a cached thumbnail for a URL on a line of its own.
#[tauri::command]
async fn link_preview(url: String) -> Result<preview::Preview> {
    let dir = preview_cache()?;
    tauri::async_runtime::spawn_blocking(move || preview::preview(&dir, &url))
        .await
        .map_err(err)?
}
/// The old global boards file, read only to migrate it (see later.rs).
fn later_file() -> Result<PathBuf> {
    Ok(home()?.join("later.json"))
}
/// The shared folder of images saved on boards.
fn later_images_dir() -> Result<PathBuf> {
    Ok(home()?.join("later").join("images"))
}
/// A board in the window's workspace, with what changing it needs.
fn board_of(docs: &Docs, label: &str, rel: &str) -> Result<(PathBuf, later::Store)> {
    let ws = workspace_of(docs, label)?;
    let path = ws.abs(rel)?;
    if !workspace::is_board(&path) {
        return Err("That isn't a board".into());
    }
    let mut roots: Vec<PathBuf> = saved().workspaces.into_iter().map(|k| k.path).collect();
    if !roots.contains(&ws.root) {
        roots.push(ws.root.clone());
    }
    let store = later::Store {
        images: later_images_dir()?,
        roots,
        legacy: later_file()?,
    };
    Ok((path, store))
}
#[tauri::command]
async fn board_read(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    rel: String,
) -> Result<later::Board> {
    later::read(&board_of(&docs, window.label(), &rel)?.0)
}
#[tauri::command]
async fn create_board(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    rel: String,
) -> Result<Changed> {
    let ws = workspace_of(&docs, window.label())?;
    let rel = ws.create_board(&rel, &later::empty())?;
    Ok(Changed {
        rel,
        tree: ws.tree(),
        updated: 0,
    })
}
#[tauri::command]
async fn board_add(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    board: String,
    url: String,
) -> Result<later::Board> {
    let (path, store) = board_of(&docs, window.label(), &board)?;
    store.add(&path, &url)
}
/// Moves an item to another board and returns the board it left.
#[tauri::command]
async fn board_move(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    board: String,
    key: String,
    to: String,
) -> Result<later::Board> {
    let (path, store) = board_of(&docs, window.label(), &board)?;
    let (target, _) = board_of(&docs, window.label(), &to)?;
    store.move_to(&path, &key, &target)
}
#[tauri::command]
async fn board_set_done(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    board: String,
    key: String,
    done: bool,
) -> Result<later::Board> {
    let (path, store) = board_of(&docs, window.label(), &board)?;
    store.set_done(&path, &key, done)
}
#[tauri::command]
async fn board_remove(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    board: String,
    key: String,
) -> Result<later::Board> {
    let (path, store) = board_of(&docs, window.label(), &board)?;
    store.remove(&path, &key)
}
/// Saves a pasted or dropped image, sent as the raw request body, on a board.
#[tauri::command]
async fn board_add_image(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    request: tauri::ipc::Request<'_>,
) -> Result<later::Board> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected image bytes".into());
    };
    let board = request
        .headers()
        .get("x-board")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode)
        .ok_or("Missing board")?;
    let (path, store) = board_of(&docs, window.label(), &board)?;
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || store.add_image(&path, &bytes))
        .await
        .map_err(err)?
}
/// The folder of window background images, copied there so the originals can move.
fn backgrounds_dir() -> Result<PathBuf> {
    Ok(home()?.join("backgrounds"))
}
#[tauri::command]
fn backgrounds() -> Result<PathBuf> {
    backgrounds_dir()
}
/// Copies a chosen image into the backgrounds folder and returns its stored name.
#[tauri::command]
async fn set_background(path: PathBuf) -> Result<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = fs::read(&path).map_err(err)?;
        let ext = later::image_type(&bytes).ok_or("Choose a PNG, JPEG, WebP or GIF image")?;
        Ok(later::store(&backgrounds_dir()?, &bytes, ext)?.0)
    })
    .await
    .map_err(err)?
}
/// The folder that holds saved images, for showing them as local files.
#[tauri::command]
fn later_images() -> Result<PathBuf> {
    later_images_dir()
}
/// Copies a saved image beside the open note, like a pasted one, and returns its link.
#[tauri::command]
fn later_attach_image(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    file: String,
) -> Result<String> {
    let path = later::image_path(&later_images_dir()?, &file)?;
    let bytes = fs::read(&path).map_err(err)?;
    save_beside_note(&window, &docs, &file, &bytes)
}
/// A remote image from a note, downloaded once into the cache.
#[tauri::command]
async fn cached_image(url: String) -> Result<PathBuf> {
    let dir = preview_cache()?;
    tauri::async_runtime::spawn_blocking(move || preview::image(&dir, &url))
        .await
        .map_err(err)?
}
/// Opens a web or mail link in the system's default handler.
#[tauri::command]
fn open_url(url: String) -> Result<()> {
    let lower = url.trim().to_ascii_lowercase();
    if !["http://", "https://", "mailto:"]
        .iter()
        .any(|s| lower.starts_with(s))
    {
        return Err("Only web and mail links open from notes".into());
    }
    tauri_plugin_opener::open_url(url.trim(), None::<&str>).map_err(err)
}
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(b) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
/// A file name safe on every platform, keeping letters, digits, dots, dashes and underscores.
fn safe_name(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_alphanumeric() || matches!(c, '.' | '_' | '-') {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let out = out.trim_matches(['-', '.']).to_owned();
    if out.is_empty() {
        "image".into()
    } else {
        out
    }
}
fn sniff(bytes: &[u8]) -> Option<&'static str> {
    Some(match () {
        _ if bytes.starts_with(b"\x89PNG") => "png",
        _ if bytes.starts_with(&[0xFF, 0xD8]) => "jpg",
        _ if bytes.starts_with(b"GIF8") => "gif",
        _ if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" => "webp",
        _ => return None,
    })
}
/// The path from a note's folder to a file, with forward slashes, for a Markdown link.
fn relative_link(from_dir: &Path, to: &Path) -> String {
    let a: Vec<_> = from_dir.components().collect();
    let b: Vec<_> = to.components().collect();
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let mut parts = vec!["..".to_owned(); a.len() - common];
    parts.extend(
        b[common..]
            .iter()
            .map(|c| c.as_os_str().to_string_lossy().into_owned()),
    );
    parts.join("/")
}
/// Saves a pasted or dropped image beside the notes and returns its link from the open note.
/// Workspaces keep images in `attachments/` at the root; single files in one next to them.
#[tauri::command]
async fn save_attachment(
    window: WebviewWindow,
    docs: State<'_, Docs>,
    request: tauri::ipc::Request<'_>,
) -> Result<String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected image bytes".into());
    };
    if bytes.len() > 50 << 20 {
        return Err("Images over 50 MB aren't copied into notes".into());
    }
    let name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode)
        .unwrap_or_default();
    save_beside_note(&window, &docs, &name, bytes)
}
fn save_beside_note(
    window: &WebviewWindow,
    docs: &Docs,
    name: &str,
    bytes: &[u8],
) -> Result<String> {
    let (dir, note_dir) = {
        let map = docs.lock().unwrap();
        let doc = map.get(window.label()).ok_or("Window closed")?;
        let note = doc
            .buffer
            .path
            .as_ref()
            .ok_or("Save this note before adding images")?;
        let note_dir = note.parent().ok_or("Missing parent")?.to_path_buf();
        let dir = match &doc.workspace {
            Some(ws) => ws.root.join("attachments"),
            None => note_dir.join("attachments"),
        };
        (dir, note_dir)
    };
    let mut file = safe_name(name);
    let has_ext = Path::new(&file).extension().is_some();
    if !has_ext {
        file.push('.');
        file.push_str(sniff(bytes).unwrap_or("png"));
    }
    fs::create_dir_all(&dir).map_err(err)?;
    let stem = Path::new(&file)
        .file_stem()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let ext = Path::new(&file)
        .extension()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let mut target = dir.join(&file);
    for n in 2.. {
        if !target.exists() {
            break;
        }
        target = dir.join(format!("{stem}-{n}.{ext}"));
    }
    fs::write(&target, bytes).map_err(err)?;
    let _ = window
        .app_handle()
        .asset_protocol_scope()
        .allow_directory(&dir, true);
    Ok(relative_link(&canonical(&note_dir)?, &canonical(&target)?))
}
#[tauri::command]
async fn list_system_fonts() -> Result<Vec<String>> {
    let mut names = font_kit::source::SystemSource::new()
        .all_families()
        .map_err(err)?;
    names.sort_unstable();
    names.dedup();
    Ok(names)
}
#[tauri::command]
fn config() -> Result<serde_json::Value> {
    let p = home()?.join("config.json");
    if !p.exists() {
        return Ok(serde_json::json!({}));
    }
    serde_json::from_slice(&fs::read(p).map_err(err)?).map_err(err)
}
#[tauri::command]
fn configure(app: AppHandle, value: serde_json::Value) -> Result<()> {
    let root = home()?;
    fs::create_dir_all(&root).map_err(err)?;
    atomic(
        &root.join("config.json"),
        &serde_json::to_string_pretty(&value).map_err(err)?,
    )?;
    app.emit("preferences", value).map_err(err)
}
#[tauri::command]
async fn open_config(app: AppHandle) -> Result<()> {
    let root = home()?;
    fs::create_dir_all(&root).map_err(err)?;
    open(
        &app,
        Request {
            path: Some(root.join("config.json")),
            text: String::new(),
            port: None,
        },
    )
}
fn run() -> Result<()> {
    let args = Args::parse();
    if let Some(id) = args.request {
        tauri::Builder::default()
            .plugin(tauri_plugin_single_instance::init(|app, argv, _| {
                if let Ok(Args {
                    request: Some(id), ..
                }) = Args::try_parse_from(argv)
                {
                    let handle = app.clone();
                    std::thread::spawn(move || {
                        if let Err(e) = route(&handle, id) {
                            eprintln!("{e}");
                        }
                    });
                }
            }))
            .plugin(tauri_plugin_dialog::init())
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_process::init())
            .manage(Docs::default())
            .manage(update::Shared::default())
            .manage(Mutex::new(monitor::Monitor::new()))
            .invoke_handler(tauri::generate_handler![
                buffer,
                session,
                tree,
                find,
                search,
                backlinks,
                headings,
                open_note,
                create_note,
                create_folder,
                rename_entry,
                trash_entry,
                trash_list,
                trash_cell,
                trash_restore,
                trash_delete,
                reveal_entry,
                open_workspace,
                switch_workspace,
                workspaces,
                forget_workspace,
                create_workspace,
                save,
                parse_cells,
                save_cells,
                list_system_fonts,
                config,
                configure,
                open_config,
                link_preview,
                cached_image,
                open_url,
                create_board,
                board_read,
                board_add,
                board_move,
                board_set_done,
                board_remove,
                board_add_image,
                later_images,
                later_attach_image,
                backgrounds,
                set_background,
                save_attachment,
                usage,
                update::update_check,
                update::update_download,
                update::update_saved,
                update::update_install
            ])
            .setup(move |app| {
                if let Ok(cache) = preview_cache() {
                    let _ = std::fs::create_dir_all(&cache);
                    let _ = app.asset_protocol_scope().allow_directory(&cache, true);
                }
                if let Ok(dir) = backgrounds_dir() {
                    let _ = std::fs::create_dir_all(&dir);
                    let _ = app.asset_protocol_scope().allow_directory(&dir, true);
                }
                if let Ok(images) = later_images_dir() {
                    let _ = std::fs::create_dir_all(&images);
                    let _ = app.asset_protocol_scope().allow_directory(&images, true);
                }
                route(app.handle(), id).map_err(io::Error::other)?;
                Ok(())
            })
            .on_window_event(|w, e| {
                if matches!(e, tauri::WindowEvent::Destroyed) {
                    let closed = w.state::<Docs>().lock().unwrap().remove(w.label());
                    drop(closed);
                }
            })
            .run(tauri::generate_context!())
            .map_err(err)?;
        return Ok(());
    }
    let path = args
        .path
        .map(|p| std::env::current_dir().map(|cwd| cwd.join(p)))
        .transpose()
        .map_err(err)?;
    if let Some(p) = &path {
        let p = canonical(p)?;
        if p.is_file() {
            fs::File::open(p).map_err(err)?;
        }
    }
    let mut text = String::new();
    if !io::stdin().is_terminal() {
        // A launch from a shortcut has no usable stdin; treat that like an empty pipe.
        let _ = io::stdin().read_to_string(&mut text);
    }
    let listener = args
        .wait
        .then(|| TcpListener::bind(("127.0.0.1", 0)))
        .transpose()
        .map_err(err)?;
    let req = Request {
        path,
        text,
        port: listener.as_ref().map(|l| l.local_addr().unwrap().port()),
    };
    let id = Uuid::new_v4();
    let file = inbox(id)?;
    fs::create_dir_all(file.parent().unwrap()).map_err(err)?;
    atomic(&file, &serde_json::to_string(&req).map_err(err)?)?;
    let mut cmd = Command::new(std::env::current_exe().map_err(err)?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd
        .args(["--request", &id.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(err)?;
    if let Some(l) = listener {
        l.set_nonblocking(true).map_err(err)?;
        let started = std::time::Instant::now();
        let mut stream = loop {
            match l.accept() {
                Ok((s, _)) => break s,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                Err(e) => return Err(err(e)),
            }
            if child.try_wait().map_err(err)?.is_some_and(|s| !s.success())
                || started.elapsed().as_secs() > 30
            {
                return Err("The editor could not open the requested window".into());
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        };
        // On Windows an accepted socket inherits the listener's non-blocking mode, which made
        // the acknowledgement read fail with WouldBlock whenever the window took time to open.
        stream.set_nonblocking(false).map_err(err)?;
        stream
            .read_exact(&mut [0])
            .map_err(|_| "The requested document could not be opened".to_owned())?;
        stream.read_to_end(&mut Vec::new()).map_err(err)?;
    }
    Ok(())
}
fn main() {
    if let Err(e) = run() {
        eprintln!("narra: {e}");
        std::process::exit(1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_names_and_links() {
        assert_eq!(
            safe_name("Screenshot 2026-11-30 at 4.15 PM.png"),
            "Screenshot-2026-11-30-at-4.15-PM.png"
        );
        assert_eq!(safe_name("../../evil?.png"), "evil-.png");
        assert_eq!(safe_name("???"), "image");
        assert_eq!(percent_decode("caf%C3%A9%20photo.png"), "café photo.png");
        assert_eq!(percent_decode("100%"), "100%");
        let root = Path::new("C:/notes");
        assert_eq!(
            relative_link(root, &root.join("attachments/a.png")),
            "attachments/a.png"
        );
        assert_eq!(
            relative_link(
                &root.join("physics/lectures"),
                &root.join("attachments/a.png")
            ),
            "../../attachments/a.png"
        );
    }

    #[test]
    fn known_workspaces_migrate_and_order() {
        let old = r#"{"recent": ["C:/a", "C:/b"], "update_checked": 7}"#;
        let mut state = serde_json::from_str::<Saved>(old).unwrap().migrate();
        let paths = |s: &Saved| {
            s.workspaces
                .iter()
                .map(|k| k.path.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            paths(&state),
            [PathBuf::from("C:/a"), PathBuf::from("C:/b")]
        );
        assert_eq!(state.workspaces[1].name, "b");
        assert_eq!(state.update_checked, 7);
        // The old list is folded in once, never written back.
        let json = serde_json::to_string(&state).unwrap();
        assert!(!json.contains("recent"));
        let again = serde_json::from_str::<Saved>(&json).unwrap().migrate();
        assert_eq!(paths(&again), paths(&state));

        state.touch(Path::new("C:/b"), 10);
        state.touch(Path::new("C:/c"), 20);
        assert_eq!(
            paths(&state),
            [
                PathBuf::from("C:/c"),
                PathBuf::from("C:/b"),
                PathBuf::from("C:/a")
            ]
        );
        assert_eq!(state.workspaces[0].last_opened, 20);
        state.touch(Path::new("C:/b"), 30);
        assert_eq!(state.workspaces.len(), 3);
        assert_eq!(state.workspaces[0].path, PathBuf::from("C:/b"));
        state.forget(Path::new("C:/c"));
        assert_eq!(
            paths(&state),
            [PathBuf::from("C:/b"), PathBuf::from("C:/a")]
        );
        for i in 0..40 {
            state.touch(&PathBuf::from(format!("C:/n{i}")), 100 + i);
        }
        assert_eq!(state.workspaces.len(), MAX_KNOWN);
        assert_eq!(state.workspaces[0].path, PathBuf::from("C:/n39"));
    }
}
