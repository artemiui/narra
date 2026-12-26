// The sidebar: one list of the workspace, Discord style. Folders are collapsible
// categories, notes and Later boards are channels inside them, each with a small icon
// saying which it is. Notes open in the editor; boards open as a card board (later.ts).
import { api, isBoard, split, type Restored, type TrashItem, type Tree } from "./api";
import { showMenu, closeMenu, menuOpenFrom, type MenuItem } from "./menu";
import { Later, type LaterHost } from "./later";
import { TrashView, trashIcon } from "./trash";
import { onUpdate } from "./updates";

// The familiar toothed cog (Lucide "settings", ISC).
const gearIcon = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>`;

/** What the sidebar needs from the editor window. */
export type Host = Omit<LaterHost, "boards" | "newBoard"> & {
  /** The Trash view took the main pane (true) or gave it back (false). */
  trash(open: boolean): void;
  /** Opens a note and shows one of its cells. */
  openCell(rel: string, id: string): Promise<void>;
  open(rel: string): Promise<void>;
  /** The open note, whether or not a board is showing over it. */
  current(): string | null;
  /** Saves pending edits before the file system changes underneath them. */
  flush(): Promise<void>;
  moved(from: string, to: string): void;
  removed(rel: string): void;
  confirm(heading: string, detail: string, action: string): Promise<boolean>;
  fail(e: unknown): void;
  focusEditor(): void;
  toggled(open: boolean): void;
  /** Opens Preferences. */
  preferences(): void;
  /** Opens the workspace menu under the header's name. */
  spaces(anchor: HTMLElement): void;
};

type Kind = "dir" | "note" | "board";
type Entry = { name: string; path: string; kind: Kind; kids: Entry[] };
type Edit = { kind: "rename" | "note" | "board" | "folder"; path: string; folder: string };
type Memory = { open?: boolean; width?: number; collapsed?: string[]; last?: string };

/** Per-workspace UI state kept in the webview's local storage. */
export function memory(root: string) {
  const key = "narra.ws:" + root;
  return {
    get(): Memory {
      try {
        return JSON.parse(localStorage.getItem(key) || "{}");
      } catch {
        return {};
      }
    },
    set(patch: Memory) {
      localStorage.setItem(key, JSON.stringify({ ...this.get(), ...patch }));
    },
  };
}

const svg = (d: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;
/** Channel icons, also used by quick open. */
export const noteIcon = svg("M6.6 2.5L5 13.5M11 2.5L9.4 13.5M3 5.8h10.5M2.5 10.2H13");
export const boardIcon = svg("M4.5 2.5h7c.3 0 .5.2.5.5v10.5L8 11l-4 2.5V3c0-.3.2-.5.5-.5z");
const plus = svg("M8 3.5v9M3.5 8h9");
const chevron = '<svg class="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5l3.5 3.5 3.5-3.5"/></svg>';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const reveal = /Windows/i.test(navigator.userAgent) ? "Show in File Explorer" : "Show in file manager";
const parentOf = (path: string) => split(path).folder;
const join = (folder: string, name: string) => (folder ? folder + "/" : "") + name;
const leaf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Folders become categories; within one, channels come first, then sub-categories. */
function build(tree: Tree): Entry[] {
  const root: Entry = { name: "", path: "", kind: "dir", kids: [] };
  const dirs = new Map<string, Entry>([["", root]]);
  const dir = (path: string): Entry => {
    let node = dirs.get(path);
    if (node) return node;
    node = { name: leaf(path), path, kind: "dir", kids: [] };
    dir(parentOf(path)).kids.push(node);
    dirs.set(path, node);
    return node;
  };
  tree.dirs.forEach(dir);
  for (const [list, kind] of [[tree.notes, "note"], [tree.boards, "board"]] as const)
    for (const file of list) {
      const { folder, name } = split(file);
      dir(folder).kids.push({ name, path: file, kind, kids: [] });
    }
  const sort = (n: Entry) => {
    n.kids.sort((a, b) =>
      (a.kind === "dir") === (b.kind === "dir") ? collator.compare(a.name, b.name) : a.kind === "dir" ? 1 : -1,
    );
    n.kids.forEach(sort);
  };
  sort(root);
  return root.kids;
}

export class Sidebar {
  private tree: Tree = { dirs: [], notes: [], boards: [] };
  private nodes: Entry[] = [];
  private collapsed: Set<string>;
  private focused: string | null = null;
  private editing: Edit | null = null;
  private transient = false;
  private dragging: string | null = null;
  private hover = 0;
  private list: HTMLElement;
  private store: ReturnType<typeof memory>;
  private later: Later;
  private trash: TrashView;
  private trashRow: HTMLButtonElement;

  constructor(
    private el: HTMLElement,
    name: string,
    root: string,
    private host: Host,
  ) {
    this.store = memory(root);
    const saved = this.store.get();
    this.collapsed = new Set(saved.collapsed ?? []);
    el.innerHTML = `
      <div class="side-head" data-tauri-drag-region>
        <button class="space" type="button" aria-haspopup="menu" aria-expanded="false"><span></span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 6.5l3 3 3-3"/></svg></button>
        <button class="icon" data-act="new" type="button" aria-haspopup="menu" aria-expanded="false" aria-label="New" title="New">${plus}</button>
      </div>
      <div id="tree" role="tree" aria-label="Notes and boards"></div>
      <div class="side-foot">
        <button class="trash-row" type="button" aria-pressed="false" title="Deleted items, kept until you empty the Trash">
          <span class="glyph">${trashIcon}</span><span class="name">Trash</span><span class="count"></span>
        </button>
        <button class="icon gear" data-act="prefs" type="button" aria-label="Preferences" title="Preferences (Ctrl+,)">${gearIcon}</button>
      </div>
      <div class="resize" role="separator" aria-orientation="vertical" aria-label="Resize sidebar"></div>`;
    const space = el.querySelector<HTMLButtonElement>(".space")!;
    space.onclick = () => host.spaces(space);
    this.label(name, root);
    this.list = el.querySelector("#tree")!;
    this.later = new Later({
      ...host,
      board: (rel) => {
        host.board(rel);
        this.render();
      },
      boards: () => this.tree.boards,
      newBoard: (near) => this.create("board", parentOf(near)),
    });
    this.trashRow = el.querySelector(".trash-row")!;
    this.trashRow.onclick = () => this.openTrash();
    const gear = el.querySelector<HTMLButtonElement>(".gear")!;
    gear.onclick = () => host.preferences();
    // Background checks have no other sign once the title-bar notice is gone.
    let stop: (() => void) | undefined;
    stop = onUpdate(({ found }) => {
      if (!gear.isConnected && stop) return stop();
      gear.classList.toggle("dot", !!found);
      const label = found ? (found.ready ? "Preferences, update ready" : "Preferences, update available") : "Preferences";
      gear.setAttribute("aria-label", label);
      gear.title = `${label} (Ctrl+,)`;
    });
    this.trash = new TrashView({
      confirm: host.confirm,
      fail: host.fail,
      flush: host.flush,
      shown: (open) => {
        this.trashRow.setAttribute("aria-pressed", String(open));
        host.trash(open);
        this.render();
      },
      count: (n) => {
        const count = this.trashRow.querySelector(".count")!;
        count.textContent = n ? String(n) : "";
        this.trashRow.setAttribute("aria-label", n ? `Trash, ${n} ${n === 1 ? "item" : "items"}` : "Trash, empty");
      },
      restored: (r, item) => this.restored(r, item),
    });
    this.trash.refresh();
    const add = el.querySelector<HTMLElement>("[data-act=new]")!;
    add.onclick = () => this.newMenu(add, this.target());
    this.width(saved.width ?? 248);
    this.wire();
    this.toggle(saved.open ?? true, false);
  }

  private label(name: string, root: string) {
    const space = this.el.querySelector<HTMLElement>(".space")!;
    space.querySelector("span")!.textContent = name;
    space.title = root;
    space.setAttribute("aria-label", `Workspace ${name}, switch workspace`);
  }

  /** Points the sidebar at another workspace. */
  setRoot(name: string, root: string) {
    this.later.close();
    this.trash.close();
    this.trash.refresh();
    this.store = memory(root);
    this.collapsed = new Set(this.store.get().collapsed ?? []);
    this.focused = null;
    this.editing = null;
    this.tree = { dirs: [], notes: [], boards: [] };
    this.nodes = [];
    this.label(name, root);
    this.render();
  }

  get visible() {
    return !this.el.hidden;
  }

  setTree(tree: Tree) {
    this.tree = tree;
    // Pasted images live in attachments/; hide it unless someone keeps notes there.
    const inside = (p: string) => p.startsWith("attachments/");
    const shown =
      tree.notes.some(inside) || tree.boards.some(inside)
        ? tree
        : { ...tree, dirs: tree.dirs.filter((d) => d !== "attachments" && !inside(d)) };
    // Avoid rendering thousands of hidden tree DOM nodes when opening a large workspace for the first time.
    if (this.store.get().collapsed === undefined && shown.notes.length + shown.boards.length > 200) {
      this.collapsed = new Set(shown.dirs);
    }
    this.nodes = build(shown);
    // A board deleted or moved outside the app closes.
    const board = this.later.current;
    if (board && !tree.boards.includes(board)) this.later.close();
    this.render();
  }

  /** The note or board showing in the main pane; null while the Trash is. */
  showing() {
    if (this.trash.isOpen) return null;
    return this.later.current ?? this.host.current();
  }
  private shown() {
    return this.showing();
  }

  /** Re-renders, opening categories so the open note or board is visible. */
  mark() {
    const shown = this.shown();
    if (shown) for (let f = parentOf(shown); f; f = parentOf(f)) this.collapsed.delete(f);
    this.render();
    this.list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }

  toggle(open = !this.visible, persist = true) {
    this.el.hidden = !open;
    if (persist) this.store.set({ open });
    this.host.toggled(open);
  }

  /** Shows the board at `rel` in the main pane. */
  async openBoard(rel: string, focus = true) {
    try {
      await this.host.flush();
      this.trash.close();
      await this.later.open(rel, focus);
      this.mark();
    } catch (e) {
      this.host.fail(e);
    }
  }

  /** Restores the editor if a board or the Trash is showing in its place. */
  closeBoard() {
    this.later.close();
    this.trash.close();
  }

  /** Shows the Trash in the main pane. */
  async openTrash() {
    if (this.trash.isOpen) return this.trash.el.focus();
    this.later.close();
    await this.trash.show().catch((e) => this.host.fail(e));
  }

  /** Something was deleted or came back: re-read the Trash. */
  trashChanged() {
    this.trash.refresh();
  }

  private restored(r: Restored, item: TrashItem) {
    this.setTree(r.tree);
    const name = item.kind === "cell" ? "the cell" : `“${item.name}”`;
    let open: (() => unknown) | undefined;
    if (r.kind === "cell" && r.cell) open = () => this.host.openCell(r.rel, r.cell!);
    else if (r.kind === "note") open = () => this.host.open(r.rel);
    else if (r.kind === "board") open = () => this.openBoard(r.rel);
    else {
      this.reveal(r.rel);
      this.focused = r.rel;
      this.persist();
      this.render();
    }
    const renamed = r.kind !== "cell" && r.rel !== item.origin ? ` as “${split(r.rel).file}”` : "";
    this.host.notify(`Restored ${name}${renamed}`, open && (() => Promise.resolve(open()).catch(this.host.fail)), "Open");
  }

  /** Re-reads the open board after its file changed on disk. */
  boardChanged(rel: string) {
    this.later.changed(rel);
  }

  focus() {
    if (!this.visible) this.toggle(true);
    const row =
      this.row(this.focused) ??
      this.list.querySelector<HTMLElement>('[aria-selected="true"]') ??
      this.list.querySelector<HTMLElement>(".row[data-path]");
    row?.focus();
  }

  contains(node: Element | null) {
    return node instanceof Element && this.el.contains(node);
  }

  private reveal(path: string) {
    for (let f = path; f; f = parentOf(f)) this.collapsed.delete(f);
  }

  /** Starts inline naming of a new note, board or folder inside `folder`. */
  create(kind: "note" | "board" | "folder", folder: string) {
    if (!this.visible) {
      this.transient = true;
      this.toggle(true, false);
    }
    this.reveal(folder);
    this.editing = { kind, path: "", folder };
    this.render();
  }

  rename(path: string) {
    if (!this.visible) {
      this.transient = true;
      this.toggle(true, false);
    }
    this.reveal(parentOf(path));
    this.editing = { kind: "rename", path, folder: parentOf(path) };
    this.render();
  }

  /** Moves a note, board or folder to the workspace's Trash, with Undo in the notice. */
  async remove(path: string) {
    const dir = this.tree.dirs.includes(path);
    const name = dir ? leaf(path) : split(path).name;
    try {
      const current = this.host.current();
      const open = !!current && (current === path || current.startsWith(path + "/"));
      if (open) await this.host.flush();
      const wasBoard = this.later.current === path;
      const { item, tree } = await api.trash(path);
      this.later.removed(path);
      this.host.removed(path);
      this.setTree(tree);
      this.trashChanged();
      this.host.notify(`Moved “${name}” to Trash`, () =>
        api
          .trashRestore(item.id)
          .then(async (r) => {
            this.setTree(r.tree);
            this.trashChanged();
            if (wasBoard) await this.openBoard(r.rel, false);
            else if (open && current === path) await this.host.open(r.rel);
          })
          .catch((e) => this.host.fail(e)),
      );
    } catch (e) {
      this.host.fail(e);
    }
  }

  /** The folder new items go into: the focused category, else the open item's folder. */
  private target() {
    const f = this.focused;
    if (f && this.contains(document.activeElement)) return this.tree.dirs.includes(f) ? f : parentOf(f);
    const shown = this.shown();
    return shown ? parentOf(shown) : "";
  }

  /** New note, board or folder inside `folder`, from a "+" button. */
  private newMenu(anchor: HTMLElement, folder: string) {
    if (menuOpenFrom(anchor)) return closeMenu();
    const r = anchor.getBoundingClientRect();
    showMenu(
      r.left,
      r.bottom + 2,
      [
        { label: "New note", keys: "Ctrl+N", run: () => this.create("note", folder) },
        { label: "New board", run: () => this.create("board", folder) },
        { label: "New folder", run: () => this.create("folder", folder) },
      ],
      (e) => this.host.fail(e),
      { anchor },
    );
  }

  private width(px: number) {
    const w = Math.max(180, Math.min(480, Math.round(px)));
    document.documentElement.style.setProperty("--side", w + "px");
    return w;
  }

  private row(path: string | null) {
    return path === null ? null : this.list.querySelector<HTMLElement>(`.row[data-path="${CSS.escape(path)}"]`);
  }

  private rows() {
    return [...this.list.querySelectorAll<HTMLElement>(".row[data-path]")];
  }

  private render() {
    const frag = document.createDocumentFragment();
    const shown = this.shown();
    const edit = this.editing;
    const input = (depth: number, value: string, placeholder: string, kind: Kind) => {
      const row = document.createElement("div");
      row.className = "row editing" + (kind === "dir" ? " category" : "");
      row.style.setProperty("--depth", String(depth));
      if (kind !== "dir") row.insertAdjacentHTML("afterbegin", `<span class="glyph">${kind === "board" ? boardIcon : noteIcon}</span>`);
      const field = document.createElement("input");
      field.value = value;
      field.placeholder = placeholder;
      field.spellcheck = false;
      field.setAttribute("aria-label", placeholder);
      row.append(field);
      return row;
    };
    const fresh = (depth: number) => {
      const kind = edit!.kind;
      return kind === "folder"
        ? input(depth, "", "Folder name", "dir")
        : input(depth, "", kind === "board" ? "Board name" : "Note name", kind === "board" ? "board" : "note");
    };
    const walk = (nodes: Entry[], depth: number) => {
      // New files go before the sub-categories, new folders after them.
      const add = (folder: string, where: "files" | "dirs") => {
        if (!edit || edit.kind === "rename" || edit.folder !== folder) return;
        if ((edit.kind === "folder") === (where === "dirs")) frag.append(fresh(depth));
      };
      const folder = nodes.length ? parentOf(nodes[0].path) : null;
      let dirsStarted = false;
      for (const n of nodes) {
        if (n.kind === "dir" && !dirsStarted && folder !== null) {
          dirsStarted = true;
          add(folder, "files");
        }
        if (edit?.kind === "rename" && edit.path === n.path) {
          frag.append(input(depth, n.name, "New name", n.kind));
          if (n.kind === "dir" && !this.collapsed.has(n.path)) walk(n.kids, depth + 1);
          continue;
        }
        const row = document.createElement("div");
        row.className = "row";
        row.dataset.path = n.path;
        row.setAttribute("role", "treeitem");
        row.setAttribute("aria-level", String(depth + 1));
        row.style.setProperty("--depth", String(depth));
        row.tabIndex = -1;
        row.draggable = true;
        const label = document.createElement("span");
        label.className = "name";
        label.textContent = n.name;
        if (n.kind === "dir") {
          const open = !this.collapsed.has(n.path);
          row.classList.add("category");
          row.dataset.dir = "";
          row.setAttribute("aria-expanded", String(open));
          row.insertAdjacentHTML("afterbegin", chevron);
          row.append(label);
          const b = document.createElement("button");
          b.type = "button";
          b.className = "add";
          b.tabIndex = -1;
          b.title = `New in ${n.name}`;
          b.setAttribute("aria-label", `New in ${n.name}`);
          b.setAttribute("aria-haspopup", "menu");
          b.innerHTML = plus;
          row.append(b);
          frag.append(row);
          if (open) {
            if (n.kids.length) walk(n.kids, depth + 1);
            else if (edit && edit.kind !== "rename" && edit.folder === n.path) frag.append(fresh(depth + 1));
          }
          continue;
        }
        row.classList.add("channel");
        row.dataset.kind = n.kind;
        row.setAttribute("aria-selected", String(n.path === shown));
        row.insertAdjacentHTML(
          "afterbegin",
          `<span class="glyph" title="${n.kind === "board" ? "Board" : "Note"}">${n.kind === "board" ? boardIcon : noteIcon}</span>`,
        );
        row.append(label);
        frag.append(row);
      }
      if (folder !== null) {
        if (!dirsStarted) add(folder, "files");
        add(folder, "dirs");
      }
    };
    if (!this.nodes.length && edit && edit.kind !== "rename" && edit.folder === "") frag.append(fresh(0));
    walk(this.nodes, 0);
    if (!this.nodes.length && !edit) {
      const hint = document.createElement("p");
      hint.className = "side-empty";
      hint.textContent = "Nothing here yet. Press Ctrl+N to write a note.";
      frag.append(hint);
    }
    this.list.replaceChildren(frag);
    const rows = this.rows();
    const tab = this.row(this.focused) ?? this.row(shown) ?? rows[0];
    if (tab) tab.tabIndex = 0;
    const field = this.list.querySelector<HTMLInputElement>(".editing input");
    if (field) this.edit(field);
  }

  private edit(field: HTMLInputElement) {
    field.focus();
    field.select();
    field.scrollIntoView({ block: "nearest" });
    let done = false;
    const finish = (commit: boolean) => {
      if (done) return;
      done = true;
      const edit = this.editing;
      this.editing = null;
      // A sidebar opened just for this edit closes again afterwards.
      const hide = this.transient;
      this.transient = false;
      if (hide) this.toggle(false, false);
      if (commit && edit)
        this.commit(edit, field.value.trim()).then(() => hide && this.host.focusEditor());
      else {
        this.render();
        if (edit?.kind === "rename" && !hide) this.row(edit.path)?.focus();
        else this.host.focusEditor();
      }
    };
    field.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === "Enter") finish(true);
      else if (e.key === "Escape") finish(false);
    };
    field.onblur = () => finish(true);
  }

  private untitled(folder: string, board: boolean) {
    const taken = board ? this.tree.boards : this.tree.notes;
    const base = board ? "Untitled board" : "Untitled";
    for (let i = 1; ; i++) {
      const name = i === 1 ? base : `${base} ${i}`;
      if (!taken.includes(join(folder, name + (board ? ".later" : ".md")))) return name;
    }
  }

  private async commit(edit: Edit, value: string) {
    try {
      if (edit.kind === "note") {
        const r = await api.createNote(join(edit.folder, value || this.untitled(edit.folder, false)));
        this.setTree(r.tree);
        await this.host.open(r.rel);
        this.host.focusEditor();
      } else if (edit.kind === "board") {
        const r = await api.createBoard(join(edit.folder, value || this.untitled(edit.folder, true)));
        this.setTree(r.tree);
        this.focused = r.rel;
        await this.openBoard(r.rel);
      } else if (edit.kind === "folder") {
        if (!value) return this.render();
        const path = join(edit.folder, value);
        this.setTree(await api.createFolder(path));
        this.focused = path;
        this.row(path)?.focus();
      } else {
        const dir = this.tree.dirs.includes(edit.path);
        const { name, file } = split(edit.path);
        if (!value || value === (dir ? leaf(edit.path) : name)) return this.render();
        // Keep the file's own extension unless the new name supplies one.
        const ext = dir || /\.(md|markdown|later)$/i.test(value) ? "" : file.slice(name.length);
        const current = this.host.current();
        if (current && (current === edit.path || current.startsWith(edit.path + "/"))) await this.host.flush();
        const r = await api.rename(edit.path, join(edit.folder, value + ext));
        this.updatedLinks(r.updated);
        this.renamed(edit.path, r.rel);
        this.setTree(r.tree);
        this.row(r.rel)?.focus();
      }
      this.persist();
    } catch (e) {
      this.render();
      this.host.fail(e);
    }
  }

  /** Carries collapsed state, the open board and the editor's paths across a move. */
  private renamed(from: string, to: string) {
    const map = (x: string) => (x === from ? to : x.startsWith(from + "/") ? to + x.slice(from.length) : x);
    this.collapsed = new Set([...this.collapsed].map(map));
    this.later.moved(from, to);
    this.host.moved(from, to);
    this.focused = to;
  }

  private updatedLinks(count: number) {
    if (count) this.host.notify(`Updated links in ${count} ${count === 1 ? "note" : "notes"}`);
  }

  private persist() {
    this.store.set({ collapsed: [...this.collapsed] });
  }

  private flip(path: string, open = this.collapsed.has(path)) {
    if (open) this.collapsed.delete(path);
    else this.collapsed.add(path);
    this.persist();
    this.render();
    this.row(path)?.focus();
  }

  /** Opens a note in the editor or a board in its place. */
  private activate(path: string, focus: boolean) {
    if (isBoard(path)) return this.openBoard(path, focus);
    return this.host.open(path).then(
      () => focus && this.host.focusEditor(),
      (err) => this.host.fail(err),
    );
  }

  private async move(from: string, folder: string) {
    const to = join(folder, leaf(from));
    if (to === from) return;
    try {
      const current = this.host.current();
      if (current && (current === from || current.startsWith(from + "/"))) await this.host.flush();
      const r = await api.rename(from, to);
      this.updatedLinks(r.updated);
      this.renamed(from, r.rel);
      this.reveal(folder);
      this.setTree(r.tree);
      this.persist();
    } catch (e) {
      this.host.fail(e);
    }
  }

  private menu(x: number, y: number, path: string | null) {
    const dir = path === null || this.tree.dirs.includes(path);
    const folder = path === null ? "" : dir ? path : parentOf(path);
    const items: MenuItem[] = [];
    if (path !== null && !dir) items.push({ label: "Open", run: () => this.activate(path, true) }, "-");
    items.push(
      { label: "New note", keys: "Ctrl+N", run: () => this.create("note", folder) },
      { label: "New board", run: () => this.create("board", folder) },
      { label: "New folder", run: () => this.create("folder", folder) },
    );
    if (path !== null)
      items.push(
        "-",
        { label: "Rename", keys: "F2", run: () => this.rename(path) },
        { label: reveal, run: () => api.reveal(path) },
        "-",
        { label: "Move to Trash", keys: "Del", run: () => this.remove(path) },
      );
    else items.push("-", { label: reveal, run: () => api.reveal(null) });
    showMenu(x, y, items, (e) => this.host.fail(e));
  }

  private wire() {
    const list = this.list;
    const pathOf = (t: EventTarget | null) =>
      (t as Element | null)?.closest<HTMLElement>(".row[data-path]")?.dataset.path ?? null;

    list.addEventListener("click", (e) => {
      const path = pathOf(e.target);
      if (path === null) return;
      this.focused = path;
      const add = (e.target as Element).closest<HTMLElement>("button.add");
      if (add) return this.newMenu(add, path);
      if (this.tree.dirs.includes(path)) this.flip(path);
      else this.activate(path, false);
    });
    list.addEventListener("focusin", (e) => {
      const path = pathOf(e.target);
      if (path === null) return;
      this.focused = path;
      for (const r of this.rows()) r.tabIndex = r.dataset.path === path ? 0 : -1;
    });
    list.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const path = pathOf(e.target);
      if (path !== null) {
        this.focused = path;
        this.row(path)?.focus();
      }
      this.menu(e.clientX, e.clientY, path);
    });
    list.addEventListener("keydown", (e) => {
      const path = pathOf(e.target);
      if (path === null) return;
      const rows = this.rows(),
        i = rows.findIndex((r) => r.dataset.path === path),
        dir = this.tree.dirs.includes(path),
        open = !this.collapsed.has(path);
      const go = (r?: HTMLElement) => {
        e.preventDefault();
        r?.focus();
      };
      switch (e.key) {
        case "ArrowDown":
          return go(rows[i + 1]);
        case "ArrowUp":
          return go(rows[i - 1]);
        case "Home":
          return go(rows[0]);
        case "End":
          return go(rows[rows.length - 1]);
        case "ArrowRight":
          e.preventDefault();
          if (dir && !open) this.flip(path, true);
          else if (dir) rows[i + 1]?.focus();
          return;
        case "ArrowLeft":
          e.preventDefault();
          if (dir && open) this.flip(path, false);
          else this.row(parentOf(path) || null)?.focus();
          return;
        case "Enter":
        case " ":
          e.preventDefault();
          if (dir) this.flip(path);
          else this.activate(path, true);
          return;
        case "F2":
          e.preventDefault();
          return this.rename(path);
        case "Delete":
          e.preventDefault();
          this.remove(path);
          return;
        case "Escape":
          e.preventDefault();
          return this.host.focusEditor();
        case "ContextMenu": {
          e.preventDefault();
          const b = rows[i].getBoundingClientRect();
          return this.menu(b.left + 24, b.bottom, path);
        }
      }
    });

    // Drag a row onto a category (or empty space for the top level) to move it.
    const dropFolder = (e: DragEvent) => {
      const path = pathOf(e.target);
      if (path === null) return "";
      return this.tree.dirs.includes(path) ? path : parentOf(path);
    };
    const valid = (from: string, folder: string) =>
      folder !== parentOf(from) && folder !== from && !folder.startsWith(from + "/");
    const clear = () => {
      list.classList.remove("drop");
      list.querySelectorAll(".drop").forEach((r) => r.classList.remove("drop"));
      clearTimeout(this.hover);
    };
    list.addEventListener("dragstart", (e) => {
      const path = pathOf(e.target);
      if (path === null || !e.dataTransfer) return;
      this.dragging = path;
      e.dataTransfer.effectAllowed = "copyMove";
      e.dataTransfer.setData("text/plain", path);
      // Dropping a note into the editor inserts a [[link]] to it.
      if (this.tree.notes.includes(path)) e.dataTransfer.setData("application/x-narra-note", path);
    });
    list.addEventListener("dragover", (e) => {
      if (this.dragging === null) return;
      const folder = dropFolder(e);
      if (!valid(this.dragging, folder)) return clear();
      e.preventDefault();
      e.dataTransfer!.dropEffect = "move";
      const target = folder ? this.row(folder) : list;
      if (target?.classList.contains("drop")) return;
      clear();
      target?.classList.add("drop");
      // Hovering a collapsed category opens it so deeper ones can be reached.
      if (folder && this.collapsed.has(folder))
        this.hover = window.setTimeout(() => {
          this.collapsed.delete(folder);
          this.render();
          this.row(folder)?.classList.add("drop");
        }, 650);
    });
    list.addEventListener("dragleave", (e) => {
      if (!list.contains(e.relatedTarget as Node)) clear();
    });
    list.addEventListener("drop", (e) => {
      const from = this.dragging;
      if (from === null) return;
      e.preventDefault();
      clear();
      const folder = dropFolder(e);
      if (valid(from, folder)) this.move(from, folder);
    });
    list.addEventListener("dragend", () => {
      this.dragging = null;
      clear();
    });

    const handle = this.el.querySelector<HTMLElement>(".resize")!;
    handle.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      const left = this.el.getBoundingClientRect().left;
      const moveTo = (ev: PointerEvent) => this.width(ev.clientX - left);
      const stop = (ev: PointerEvent) => {
        handle.removeEventListener("pointermove", moveTo);
        handle.removeEventListener("pointerup", stop);
        this.store.set({ width: this.width(ev.clientX - left) });
      };
      handle.addEventListener("pointermove", moveTo);
      handle.addEventListener("pointerup", stop);
    });
    handle.addEventListener("dblclick", () => this.store.set({ width: this.width(248) }));
  }
}
