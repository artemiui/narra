# Narra

A fast, keyboard-native Markdown and LaTeX notes app for Windows and Linux. Notes are plain `.md` files in a folder you choose. Rust indexes, searches and watches the folder, so the editor stays quick however many notes you keep. It also works as a single-file editor from the terminal, alongside nvim or as your git editor.

## Install from source

Install Node.js 22, npm and stable Rust. Builds on Windows require MSVC C++ Build Tools and WebView2. On Linux install the Tauri v2 WebKitGTK 4.1 development prerequisites, Fontconfig headers and libxdo development files.

From a checkout, run `./scripts/install.ps1` in PowerShell or `sh scripts/install.sh` on Linux. Reopen the shell after updating PATH.

## Terminal

```sh
narra ~/notes          # open a folder of notes as a workspace
narra                  # reopen your last workspace (or the welcome screen)
narra notes.md         # edit one file
echo "# Draft" | narra # start a scratchpad from piped text
narra --wait message.md
git config core.editor "narra --wait"
```

Opening a note that lives inside an open workspace shows it in that workspace's window. Opening a folder that already has a window focuses it. `--wait` always uses its own window and keeps the terminal attached until it closes.

## Notes and navigation

| Shortcut | Action |
| --- | --- |
| Ctrl+O | Find a note by name (fuzzy). Enter opens it; Shift+Enter creates the typed name |
| Ctrl+N | New note in the current folder |
| Ctrl+\\ | Show or hide the sidebar |
| Ctrl+Shift+E | Move focus to the sidebar |
| Alt+← / Alt+→ | Back and forward through visited notes (mouse side buttons too) |
| F2 | Rename the open note |
| Ctrl+P | Every command, with its shortcut |
| Ctrl+Shift+F | Search the text of every note |
| Ctrl+Shift+O | Jump to a heading |
| Ctrl+click, Alt+Enter | Follow a `[[wiki link]]` |
| Ctrl+M | Math symbol dictionary |

In the sidebar, arrow keys move and expand, Enter opens, F2 renames and Delete moves to the Recycle Bin or Trash. Drag notes and folders to move them, and right-click for more. Notes save as you type, and each note keeps its cursor, scroll position and undo history while you move between them.

Paste images straight into notes, and put a URL on its own line to get a preview card (fetched once, cached, offline afterwards). The title bar shows Narra's memory and CPU use.

Link notes with `[[note name]]`. Typing `[[` suggests notes, links you rename stay connected, and every note ends with a list of the notes that link to it. On a 5,000-note workspace, fuzzy finding takes about 2 ms and full-text search under 20 ms.

## Writing

Ctrl+P searches commands and templates. Ctrl+M searches individual symbols by name, category or LaTeX. Use arrow keys and Enter to choose, Escape to dismiss and Tab to move between template fields. The command palette includes Markdown and HTML copying, document count and PDF export through the print dialog.

Open Preferences with Ctrl+, to change the theme, fonts, writing width, line spacing, caret, math expansion and autosave delay. Ctrl+= and Ctrl+- adjust the type size and Ctrl+0 restores the default. Preferences are stored in `~/.narra/config.json`.

## Development

Browse the [documentation](docs/README.md) for installation, usage, configuration, architecture, contributor guidance and troubleshooting.

Run `npm ci` followed by `npm run tauri -- dev -- -- ~/notes`. For browser-only work, run `npm run dev`. Workspaces, file watching, system font discovery and CLI routing require the desktop runtime. Run `npm run build` to type-check and bundle the frontend, and `cargo test --manifest-path src-tauri/Cargo.toml` for the workspace index tests.
