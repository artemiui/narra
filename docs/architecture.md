# Architecture

## Source map

| Path | Responsibility |
| --- | --- |
| src/main.ts | Application startup, shortcuts, palettes, note switching and history, save queue, native events and export |
| src/api.ts | Typed wrappers for the Rust commands and shared path helpers |
| src/palette.ts | The shared chooser behind the command palette, finder and symbol dictionary |
| src/sidebar.ts | Folder tree, inline create and rename, drag to move, context menu, resizing and per-workspace UI memory |
| src/menu.ts | Keyboard-navigable context menus |
| src/links.ts | Wiki-link rendering, following, completion and the backlinks section |
| src/editor.ts | CodeMirror extensions, math indexing, decorations, typing behavior and template fields |
| src/settings.ts | Defaults, validation, CSS variables and Preferences UI |
| src/style.css | Canvas, typography, overlays, caret and print styles |
| src/commands/structures.ts | Markdown and mathematical templates |
| src/commands/symbols.ts | Symbol dictionary and aliases |
| src/commands/mathAutoExpand.ts | Alias lookup and structural expansion |
| src-tauri/src/main.rs | CLI, launch routing, window and document registry, files, watchers, fonts and IPC |
| src-tauri/src/workspace.rs | Workspace index, fuzzy and full-text search, backlinks, recursive watcher and note/folder operations |
| src-tauri/src/links.rs | Wiki-link parsing, resolution and rename rewriting |
| src-tauri/tauri.conf.json | Application, build, CSP and bundle configuration |
| src-tauri/capabilities/default.json | Webview permissions |
| scripts/ | Source installers |
| .github/workflows/release.yml | Tag-triggered release builds |

## Launch and document ownership

Clap parses an optional path and the public `--wait` flag. The launcher resolves the path, reads redirected stdin, and writes a UUID-addressed request under `~/.narra/launch/`. A child process consumes this request through a hidden internal argument.

The child hosts Tauri. The single-instance plugin forwards later request identifiers to the running application. A mutex-protected map associates window labels with document buffers, file watchers and waiting CLI connections.

Each buffer contains an optional path, text, a version counter and, inside a workspace, its workspace-relative path. Canonical path equality guards duplicate documents. Paths are canonicalized with `dunce`, so Windows paths stay in their ordinary form rather than the `\\?\` verbatim form. Window labels use a generated `doc-` prefix and UUID.

A request is routed by what it names. A folder opens or focuses that folder's workspace window. With no path, no piped text and no `--wait`, the most recent workspace from `~/.narra/state.json` opens, or a welcome window when there is none. A Markdown file inside an open workspace is sent to that window as an `open-note` event unless the caller is waiting. Everything else gets a single-file window as before.

For waiting invocations, the launcher binds a loopback TCP listener. The GUI connects and acknowledges opening, then retains the connection with the document. Closing the window drops that connection and releases the waiting launcher. Opening has a 30-second connection deadline. The launcher polls a non-blocking listener, then switches the accepted socket back to blocking mode, because on Windows it inherits the listener's mode and the acknowledgement read would otherwise fail when the window takes time to open.

## IPC and events

| Command | Purpose |
| --- | --- |
| buffer | Return the calling window's document |
| save | Persist text with an expected buffer version and optional path |
| list_system_fonts | Return sorted, unique font family names |
| config | Load native JSON preferences |
| configure | Write preferences and broadcast them |
| open_config | Open the raw configuration in a document window |
| session | Describe the window: workspace root and name, welcome state, recent workspaces |
| tree | List the workspace's folders and notes |
| find | Fuzzy-match note paths, or list notes by recency for an empty query |
| open_note | Swap the window's note in place (or close it) |
| create_note, create_folder | Create items, adding `.md` to note names without a Markdown extension |
| rename_entry | Rename or move a note or folder and retarget every window whose note moved |
| trash_entry | Move a note, board or folder to the workspace Trash (`.narra/trash/`, see trash.rs) |
| trash_list, trash_cell | List the Trash; keep a deleted cell with its neighbours' ids |
| trash_restore, trash_delete | Put an item back (renaming on a clash), or delete one or all for good |
| reveal_entry | Show an item in the system file manager |
| open_workspace | Open a folder as a workspace, converting an empty welcome window in place |
| search | Full-text search across every note |
| backlinks | Notes linking to a note, with the first mention's line |
| headings | A note's headings, for `[[note#` completion |
| link_preview | Cached metadata and thumbnail for a URL |
| cached_image | A remote image downloaded once into the cache |
| open_url | Open an http, https or mailto link in the system handler |
| save_attachment | Save pasted or dropped image bytes (raw request body) and return the Markdown path |
| usage | Memory and CPU of the app's whole process tree |

The `disk-change` event carries an updated buffer to its window. The `preferences` event broadcasts configuration to open windows. `tree-changed` carries a workspace's new folder and note list after notes or folders appear, disappear or move. `open-note` asks a workspace window to show a note, and `moved` tells a window its note's path changed.

Workspace and file-system commands are `async`, so Tauri runs them on worker threads. A slow disk therefore never blocks the main thread that delivers events and input.

The frontend tracks local edit and saved revisions separately from the backend buffer version. Saves are serialized through a promise queue. A stale expected backend version returns the current buffer so the frontend can reload it.

## Filesystem synchronization

Writes use a temporary file in the destination directory and then persist it over the target. Existing permissions are copied when available. Notify watches the parent directory so replacement-style external writes can be observed.

Watcher callbacks compare the disk text with the backend buffer. Equal text suppresses self-generated reloads. Differing text increments the version and emits an update. This is content-based suppression and does not provide a merge algorithm.

## Workspace index

`Workspace::open` walks the folder with the `ignore` crate's parallel walker, which honors `.gitignore` and skips hidden entries and `node_modules`. The index holds every folder and, for every note, its text, its parsed wiki links and a modification stamp (nanosecond mtime and size), all behind a read-write lock. Files over 8 MB are listed but not indexed. A rescan reuses the text and links of notes whose stamp is unchanged, so file operations only reread what actually changed.

A recursive watcher, debounced by 120 ms through `notify-debouncer-mini`, keeps the index current. Events for known notes reread only that note, so autosaves never trigger rescans or sidebar updates. Events for other files, such as images, are ignored. Anything else (a new, removed or moved note or folder) triggers a rescan, and the window receives `tree-changed` only when the set of notes or folders actually changed. File operations also rescan synchronously and return the new tree, so the sidebar updates without waiting for the watcher.

Finder queries run `nucleo-matcher` with path-aware bonuses over workspace-relative paths without extensions. Results are sorted by score, then recency, and returned with match positions converted to UTF-16 offsets for highlighting in the webview. User-supplied names are validated segment by segment: nothing can escape the root, start with a dot, or use characters and names that Windows reserves.

## Links, backlinks and search

`links.rs` parses `[[target#heading|alias]]` and `![[embed]]`, skipping fenced code blocks and inline code. `Names` resolves a target: a path form (containing `/`) is looked up from the root, then relative to the linking note's folder. A bare name matches file names in any folder, preferring the linking note's folder. Matching ignores case and the Markdown extension. `src/links.ts` mirrors these rules so the editor styles missing links exactly as Rust indexes them.

Backlinks resolve every indexed link and group the hits by linking note. Each entry includes the first mention's line, shortened around the highlighted link.

Renames plan the link rewrite against the index before anything moves. For each link, Rust compares what it resolved to before the move with what the same text would resolve to afterwards, given the new set of names. When they differ, it writes the shortest text that reliably resolves to the moved note: the bare name when it's unique or in the same folder, otherwise the root path. Path-form links stay path-form. This also repairs links that a rename would otherwise make ambiguous. Only then does the move happen, and the changed notes are written atomically at their new locations.

Search splits the query into terms, keeping `"quoted phrases"` together, and is case-sensitive only when the query contains a capital letter. It runs in two phases with `rayon`. First, every note that contains all terms is scanned once with a single alternation regex, recording up to 20 matching lines as offsets without building strings. Then the notes are ranked by matching lines and recency, and snippets with UTF-16 highlight ranges are built only for the first 300 lines returned.

Measured on a generated 5,000-note, 10 MB workspace in a release build (`cargo test --release bench_large_workspace -- --ignored --nocapture`):

| Operation | Time |
| --- | --- |
| Open: walk, read and parse links | ~105 ms |
| Rescan with nothing changed | ~25 ms |
| Fuzzy find | ~2 ms |
| Full-text search where every note matches | ~19 ms |
| Phrase search | ~8 ms |
| Backlinks for one note | ~5 ms |
| Rename and rewrite links | ~40 ms |

In the editor, wiki links are a view plugin inside the live-preview compartment, so raw mode shows plain text. Following links (Ctrl+click, Alt+Enter), completion and the backlinks block widget work in both modes. Completion activates on typing; bracket auto-pairing marks its edits as `input.type` for that reason. HTML and PDF export replace wiki links with their visible text.

## Media, previews and the monitor

`src/media.ts` renders `Image`, `Link`, `Autolink` and bare `URL` nodes from the GitHub-flavored Markdown parser. Images and preview cards are replacing widgets shown when the selection is elsewhere. Local images resolve against the open note's folder and load through Tauri's asset protocol, whose scope grows at runtime to each workspace root, each single file's folder and the preview cache. The content security policy allows images only from the app, `data:`, `blob:` and the asset protocol, so the webview never contacts other sites.

`preview.rs` fetches with `ureq` on a blocking worker. YouTube and Vimeo use oEmbed. X posts use `publish.twitter.com/oembed`, reading the post text from its HTML without running X's script. Everything else reads OpenGraph and Twitter card tags. Thumbnails and remote note images are downloaded into `~/.narra/cache/previews`, keyed by an FNV-1a hash of the URL. Failures are cached and retried after a week. Hosts on loopback, private or link-local addresses, `.local` names and IPv6 literals are never fetched.

`monitor.rs` uses `sysinfo` to find every descendant of the app process every 10 s and refreshes only those in between. On Windows, memory is each process's private working set from `K32GetProcessMemoryInfo`, the figure Task Manager shows. Summing total working sets would count shared system libraries once per process. The readout shows Narra's own process; the web view's helpers are reported separately. CPU is divided by the logical core count, as Task Manager does.

## Brand

`brand/narra-icon.svg` is the app icon: a pixel-art seedling on a 32 × 32 grid. `brand/narra-mark.svg` is the bare mark in `currentColor`. `src-tauri/icons/` is generated with `npx tauri icon brand/narra-icon.svg`, except the 16 px image in `icon.ico`, which is drawn by hand so the eyes stay legible.

## Note switching

The frontend flushes pending saves before every switch, rename, move or delete that affects the open note. It keeps the last 40 visited notes' CodeMirror states keyed by relative path, and reuses one when the disk text still matches, which preserves cursor, scroll and undo history. Saves send no path for named buffers, so the backend's path, which follows renames and moves, is authoritative. Deleting the open note marks it saved before leaving it, so an autosave can't recreate it. Back and forward stacks hold relative paths and are rewritten on rename and pruned on delete.

## Rendering and typing

CodeMirror's Markdown language parser supplies syntax nodes for visible-range Markdown decorations. The active line retains editable syntax.

A state field indexes delimited equations. Ordinary changes map existing ranges, while delimiter-affecting changes rescan. Math preview decorations replace inactive ranges with KaTeX widgets and expose active ranges as raw monospace text.

A bounded 512-entry map caches rendered DOM templates by expression and display mode. Widgets clone the cached template to obtain independently mounted nodes. Invalid KaTeX expressions fall back to raw text.

Templates use `@` as field markers. Insertion creates one text transaction and records remaining field positions in a state field. Subsequent changes map those positions, and Tab advances through them. Undo isolation keeps expansions individually reversible.

## Configuration and export

Preference changes update CSS variables immediately, then enter a persistence queue. The raw-mode compartment can reconfigure preview extensions without replacing the editor.

HTML export lazily loads marked, substitutes equation placeholders, filters parsed markup and renders math. PDF export places that HTML into a print-only article and invokes the platform print dialog. The configured content security policy restricts loaded content and permits the inline styles required by the editor and KaTeX.

## Performance and verification

The design targets fast startup, responsive typing and low idle resource use. These remain measurement targets. Syntax checks and successful compilation establish a narrower level of confidence than native lifecycle, cross-platform, memory or latency testing.
