# User guide

## Workspaces

A workspace is a folder of notes. Every note is a plain Markdown file (`.md` or `.markdown`), and subfolders appear as folders in the sidebar.

```sh
narra ~/notes
narra
```

Passing a folder opens it as a workspace. Running `narra` with no path and no piped text reopens the most recent workspace. The first time, it shows a welcome screen that can open any folder, create `~/Notes` with a short getting-started note, or start a scratchpad. Each workspace has one window, and opening the same folder again focuses it. Choose File: Open Folder… in Ctrl+P to switch folders from any window.

Hidden files and folders (names starting with a dot), `node_modules` and anything matched by the folder's `.gitignore` are left out. Changes made by other programs, such as a sync client or another editor, appear in the sidebar automatically.

### Notes as cells

In a workspace, a note reads like a notebook: a column of short notes, called cells, each in its own panel and numbered [1], [2]… in the margin, in the order they sit in the file. Cells have no titles. Write headings in them if you like; Ctrl+Shift+O lists the headings of every cell.

- **Write** in the box at the bottom. Enter starts a new line; Ctrl+Enter or the arrow button adds the cell at the end. **+** attaches an image or embeds a link, and **/** lists every block you can insert.
- **Add between cells** by pointing at the gap between two cells and clicking Add cell, or focus a cell and press A (above) or B (below). A new cell left empty disappears.
- **Edit** a cell by clicking it, or press Up in the empty box to edit the last one. Escape or clicking elsewhere saves. Emptying a cell moves it to the Trash, with Undo in the notice that follows.
- **Reorder** by dragging the grip that appears beside a cell's number, with the arrows in its toolbar, or by focusing it and pressing Alt+Up or Alt+Down.
- **Hover** a cell for its toolbar: Info, Copy, Move up, Move down and Move to Trash. A focused cell also takes Enter (edit), I (info), Delete and Ctrl+C.
- **Info** shows when the cell was created and last edited, its words, characters, lines, reading time, links and wiki links, its position and its id (click the id to copy it). Escape or a click elsewhere closes it.

The note stays a plain Markdown file. Each cell starts with a comment line that Markdown renderers hide, such as `<!-- narra:cell id=k3j9x2pq created=2026-12-09T14:05:00+08:00 edited=2026-12-09T15:20:00+08:00 -->`; `edited` appears once you change the cell in Narra. A note written elsewhere, without these lines, opens as one cell dated by the file's modification time, and Narra leaves the file untouched until you change a cell. A file opened on its own, outside a workspace, keeps the plain single-document editor.

To put an image behind the window, open Preferences and set **Background** to Image. The sidebar and the box at the bottom turn to frosted glass over it, and **Dim background** keeps busy pictures from fighting the text. See [Configuration](configuration.md#background).

### Trash

Deleting a note, board, folder or cell in Narra moves it to the workspace's Trash, kept in a hidden `.narra/trash` folder inside the workspace rather than the system Recycle Bin. The Trash row at the bottom of the sidebar shows how many items it holds and opens it (also Go: Trash in Ctrl+P).

- **Restore** puts an item back where it was. A note whose name is taken comes back as "name (restored)", and a cell goes back between the cells it sat between, or at the end of its note.
- **Delete forever** removes one item from the computer, and **Empty trash** removes everything. Both ask first, because they can't be undone: the files are deleted outright, not sent to the Recycle Bin.

### Moving between notes

Notes swap in place inside the workspace window, opening at their newest cell, and the workspace reopens the last note you used.

- **Ctrl+O** opens the finder. With nothing typed it lists notes by most recent edit, so Ctrl+O then Enter returns to the previous note. Typing matches names and folders fuzzily, as in `lec4` for `physics/lecture-04`. Enter opens the highlighted note. When nothing matches exactly, the list offers to create the typed name, and Shift+Enter always creates it. Include folders in the name, as in `physics/lecture-05`, to create them too.
- **Alt+←** and **Alt+→** go back and forward through visited notes. The mouse's side buttons do the same.
- **Ctrl+\\** shows or hides the sidebar. The sidebar remembers whether it was open, its width (drag its edge, double-click to reset) and which folders were expanded.

### Organizing notes

- **Ctrl+N** creates a note in the open note's folder and asks for its name in the sidebar. Press Enter, or Enter on an empty name for "Untitled".
- **F2** renames the open note, or the focused sidebar item. A new name with slashes moves the item into those folders.
- **Drag** a note or folder onto a folder, or onto empty space for the top level, to move it. Hovering over a closed folder while dragging opens it.
- **Delete** in the sidebar moves the item to the Trash, with Undo in the notice that follows.
- **Right-click** an item for New note, New folder, Rename, Show in File Explorer and Move to Trash.

With the sidebar focused (Ctrl+Shift+E or a click), Up and Down move, Right expands a folder or enters it, Left collapses it or goes to its parent, Enter opens, and Escape returns to the editor.

## Open a single file

```sh
narra notes.md
narra "notes with spaces.md"
narra
narra --wait message.md
narra -w message.md
```

Paths are resolved relative to the invoking terminal's working directory. An existing file loads into a window. A missing file opens an empty buffer bound to its path, then saves after editing. The parent directory must already exist.

A file outside any open workspace gets its own window without a sidebar. A Markdown file inside an open workspace opens in that workspace's window instead. The welcome screen's "Write without a folder" and piped text open an untitled scratchpad. Ctrl+S prompts for a destination, and closing a scratchpad without saving discards its contents.

The launcher normally returns control to the shell after starting the GUI process. Opening a file that is already open focuses its window. Different files receive separate windows.

With `--wait`, the invoking process stays attached until the associated document window closes, and the file always gets its own window. Multiple waiting invocations for one document are tied to that window.

```sh
git config core.editor "narra --wait"
```

## Pipe text

```sh
echo "# Draft" | narra
cat notes.md | narra
```

PowerShell can send text using `Get-Content -Raw notes.md | narra`. Piped text opens in a scratchpad when a file path is absent. An existing named file takes precedence over piped text. Input is read as UTF-8 text.

## Save and synchronize

Named documents use debounced autosave, with a default delay of 300 ms after editing stops. Ctrl+S requests an immediate save. A dot next to the filename represents unsaved changes. In a workspace, posting, moving and deleting cells save at once, and edits to a cell save the same way while you type.

The backend watches the document's parent directory and compares file contents. External changes that differ from the backend buffer trigger a reload. The frontend attempts to preserve the cursor offset and scroll position. An external reload replaces the buffer, including pending local text. Keep this behavior in mind when using Narra alongside nvim or another editor.

Files are written using a temporary file in the destination directory followed by replacement. The implementation preserves existing file permissions when it can read them. It provides no recovery history or scratchpad restoration.

## Keyboard reference

| Shortcut | Action |
| --- | --- |
| Ctrl+P | Open action and structure palette, with shortcuts listed |
| Ctrl+O | Find or create a note (workspaces), or choose a folder |
| Ctrl+N | New note in the current folder |
| Ctrl+\ | Show or hide the sidebar |
| Ctrl+Shift+E | Focus the sidebar |
| Alt+← / Alt+→ | Back / forward through visited notes |
| F2 | Rename the open note |
| Ctrl+Shift+F | Search the text of every note |
| Ctrl+Shift+O | Jump to a heading in the open note |
| Enter / Shift+Enter | Add a cell / new line in the composer |
| Up (empty composer) | Edit the last cell |
| Alt+↑ / Alt+↓ | Move the focused cell |
| A / B | Add a cell above / below the focused cell |
| I | Show the focused cell's info |
| Click / Ctrl+Enter | Open the wiki link under the pointer or cursor |
| Ctrl+M | Open symbol dictionary |
| Ctrl+, | Open Preferences |
| Ctrl+S | Save or choose a scratchpad destination |
| Ctrl+= or Ctrl++ | Increase text size |
| Ctrl+- | Decrease text size |
| Ctrl+0 | Restore the default text size |
| Ctrl+Z | Undo |
| Ctrl+Y or Ctrl+Shift+Z | Redo through CodeMirror's history bindings |
| Up / Down | Select a palette result |
| Enter | Run the selected palette command |
| Escape | Dismiss an overlay |
| Tab | Advance through template fields or escape a closing delimiter |
| Alt | Reveal the titlebar |

The application also recognizes Meta for its global palette, preferences, save and zoom handlers.

## Markdown and live preview

Headings (all six levels and underlined setext headings), emphasis, inline and fenced code, blockquotes, horizontal rules and lists receive in-place styling. Markdown markers on the active line remain visible for editing. Moving away hides supported markers together with the space that follows them, so headings and quotes align with body text. On the active line a heading's `#` marks hang in the left margin, so the heading text does not shift while you edit it.

Use the live-preview command in Ctrl+P to switch to raw source. Preferences can also set raw source mode. The editor provides list and blockquote continuation on Enter. Press Enter on an empty prefixed line to leave that list or quote.

Each window shows one note at a time. Task checkboxes, custom LaTeX macro preambles and split editor panes are outside the specified feature set.

## Math

Use `$x^2$` for inline math and a pair of `$$` delimiters for display math. Moving the cursor into an equation reveals its source. Moving away renders it with KaTeX. Invalid expressions fall back to calm raw text.

Typing a dollar sign inserts a closing dollar sign. Typing a second dollar sign between the pair creates a multiline display block. Parentheses, brackets, braces, asterisks and backticks also receive closing pairs.

Ctrl+M searches individual symbols by name, category or LaTeX. Inserting outside a math range wraps the symbol in dollar delimiters. Inserting inside a math range adds the LaTeX directly.

Ctrl+P provides fractions, roots, powers, subscripts, calculus templates, matrices, cases and aligned equations. Selected text fills the first template field. Use Tab to reach subsequent fields.

## Links between notes

Write `[[note name]]` to link to another note. Typing `[[` suggests notes as you type, and Enter completes the link with its closing brackets. Typing `#` after a note's name, as in `[[lecture-04#`, suggests that note's headings.

| Syntax | Meaning |
| --- | --- |
| `[[lecture-04]]` | The note named lecture-04, in any folder |
| `[[physics/lecture-04]]` | The note at that path from the workspace root |
| `[[lecture-04#Euler–Lagrange]]` | That note, scrolled to a heading |
| `[[lecture-04\|the lecture]]` | Shown as "the lecture" |
| `[[#Summary]]` | A heading in the same note |

Names ignore case and the `.md` extension. When two notes share a name, a bare name prefers the one in the same folder as the linking note. Narra writes the path form when it completes a link whose name is ambiguous.

Off the active line, links show only their text (or alias), underlined. A link whose note doesn't exist yet appears dimmed with a dashed underline. Click a link, or put the cursor in it and press Ctrl+Enter, to open it. Clicking a link whose syntax is showing (because the cursor is in it) moves the cursor instead, so you can edit it. Following a missing link creates the note in the linking note's folder.

Renaming or moving a note or folder rewrites every link that pointed to it, keeping `#heading` and `|alias` parts. A message reports how many notes changed.

Above a note's first cell, "Linked from" lists every note that links to it, with the linking sentence. Click an entry to open that note at the cell with the link.

## Images, links and previews

Paste or drop an image into a note. Narra copies it into `attachments/` at the workspace root, or into an `attachments` folder beside a single file, and inserts `![](attachments/…)`. Images render in place once the cursor leaves them, like math. Click an image to edit its Markdown. The `attachments` folder stays out of the sidebar unless it holds notes.

`[text](https://…)` shows only its text. Ctrl+click opens web and mail links in your browser, and opens relative links to `.md` files as notes. Pasting a URL while text is selected turns the selection into a link. Bare URLs are links too. Narra reads GitHub-flavored Markdown, so `~~strikethrough~~`, tables and task lists parse as expected.

A URL alone on its own line becomes a preview card: YouTube and Vimeo videos with their thumbnails, posts on X with their text, and other pages with their title, description and image. Click a card to open it, or use its Edit button to change the URL. The file still contains only the URL.

Narra fetches each preview once and keeps it, with its thumbnail, in `~/.narra/cache/previews`, so cards and web images work offline afterwards. The editor never loads anything from the web directly. Addresses on your own machine or local network are never fetched. Turn off **Show link previews and web images** in Preferences to keep URLs as plain links and fetch nothing.

Dragging a note from the sidebar into the text inserts a `[[link]]` to it.

## Memory and CPU

The title bar shows Narra's memory and CPU use, measured as Task Manager measures it (private working set), refreshed every two seconds while the window is visible. Hover to see the web view's helper processes, which draw the editor and are reported separately. Turn the readout off with **Show memory and CPU use** in Preferences, or View: Toggle Memory and CPU Use in Ctrl+P.

## Search and outline

Ctrl+Shift+F searches the text of every note in the workspace as you type. A note matches when it contains every word you typed. Each matching line appears with the matches in bold and the note's location beneath. Searches ignore case unless you type a capital letter, and `"quoted words"` match as a phrase. Choosing a result opens the note and flashes the cell that holds the match (in a single file, the match is selected). Selected text pre-fills the search.

Ctrl+Shift+O lists the open note's headings across all its cells, indented by level. Type to filter, then Enter to jump to that cell.

## Keyword expansion

Inside a recognized math range, a space after a keyword triggers expansion when enabled. For example, `then` becomes `\\implies `, `alpha` becomes `\\alpha `, and `RR` becomes `\\mathbb{R} `. Greek and number-set aliases use exact case. General logic and operator aliases are case-insensitive.

Structural aliases include `frac`, `sqrt`, `lim`, `int`, `iint`, `iiint`, `oint`, `sum`, `prod`, `dv`, `pdv`, `vec`, `hat` and `bar`. Their fields use the same Tab navigation as palette templates. One undo restores the original keyword.

See the declarative catalogs in `src/commands/` for the complete current vocabulary.

## Focus and export

Typewriter scroll centers the active line after editing or cursor movement. Wheel and trackpad scrolling remain available. Titlebar auto-fade hides the filename and window controls while typing. Move the mouse near the top edge or press Alt to reveal them.

Ctrl+P offers Markdown copying, HTML copying, PDF export and word/character count. Markdown copying uses the current source. HTML export parses Markdown, filters markup and renders recognized equations with KaTeX. PDF export uses the platform print dialog, where PDF availability depends on the operating system.
