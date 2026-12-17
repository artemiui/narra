# Narra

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
| Click, Ctrl+Enter | Open a `[[wiki link]]` |
| Ctrl+M | Math symbol dictionary |

## Development

Browse the [documentation](docs/README.md) for installation, usage, configuration, architecture, contributor guidance and troubleshooting.

Run `npm ci` followed by `npm run tauri -- dev -- -- ~/notes`. For browser-only work, run `npm run dev`. Workspaces, file watching, system font discovery and CLI routing require the desktop runtime. Run `npm run build` to type-check and bundle the frontend, and `cargo test --manifest-path src-tauri/Cargo.toml` for the workspace index tests.
