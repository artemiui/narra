# Narra documentation

Narra is a Markdown and LaTeX notes app. It opens a folder of notes as a workspace with a sidebar and fuzzy finder, and also edits single files from the terminal. It uses Tauri v2 with a Rust backend for indexing and file work, CodeMirror 6 and KaTeX, with Windows as the primary platform and Linux as a build target.

| Guide | Contents |
| --- | --- |
| [Getting started](getting-started.md) | Prerequisites, installation, development and release builds |
| [User guide](user-guide.md) | Workspaces, navigation, CLI, saving, keyboard commands, Markdown, math and export |
| [Configuration](configuration.md) | Every persisted setting, defaults, ranges and themes |
| [Architecture](architecture.md) | Source layout, IPC, document lifecycle and rendering |
| [Contributing](contributing.md) | Extending catalogs, making changes and verifying behavior |
| [Troubleshooting](troubleshooting.md) | Build problems, file issues and verification limits |

These guides describe the current source implementation. On Windows, workspaces, navigation, file operations, CLI routing, deferred creation and `--wait` have been exercised end to end in the desktop app through scripted UI automation. Linux runtime behavior and performance thresholds have yet to be measured.
