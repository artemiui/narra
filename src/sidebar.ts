import { api, split, trashName, type Tree } from "./api";
import { showMenu, type MenuItem } from "./menu";
import { Later, type LaterHost } from "./later";
import "./rail.css";

/** What the sidebar needs from the editor window. */
export type Host = LaterHost & {
  open(rel: string): Promise<void>;
  current(): string | null;
  /** Saves pending edits before the file system changes underneath them. */
  flush(): Promise<void>;
  moved(from: string, to: string): void;
  removed(rel: string): void;
  confirm(heading: string, detail: string, action: string): Promise<boolean>;
  fail(e: unknown): void;
  focusEditor(): void;
  toggled(open: boolean): void;
  notify(text: string): void;
  /** Opens the workspace menu under the header's name. */
  spaces(anchor: HTMLElement): void;
};

type Entry = { name: string; path: string; dir: boolean; kids: Entry[] };
type Edit = { kind: "rename" | "note" | "folder"; path: string; folder: string };
type Tab = "notes" | "later";
type Memory = { open?: boolean; width?: number; expanded?: string[]; last?: string; tab?: Tab };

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

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const reveal = /Windows/i.test(navigator.userAgent) ? "Show in File Explorer" : "Show in file manager";
const parentOf = (path: string) => split(path).folder;
const join = (folder: string, name: string) => (folder ? folder + "/" : "") + name;
const chevron =
  '<svg class="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>';

function build(tree: Tree): Entry[] {
  const root: Entry = { name: "", path: "", dir: true, kids: [] };
  const dirs = new Map<string, Entry>([["", root]]);
  const dir = (path: string): Entry => {
    let node = dirs.get(path);
    if (node) return node;
    node = { name: path.slice(path.lastIndexOf("/") + 1), path, dir: true, kids: [] };
    dir(parentOf(path)).kids.push(node);
    dirs.set(path, node);
    return node;
  };
  tree.dirs.forEach(dir);
  for (const note of tree.notes) {
    const { folder, name } = split(note);
    dir(folder).kids.push({ name, path: note, dir: false, kids: [] });
  }
  const sort = (n: Entry) => {
    n.kids.sort((a, b) => (a.dir === b.dir ? collator.compare(a.name, b.name) : a.dir ? -1 : 1));
    n.kids.forEach(sort);
  };
  sort(root);
  return root.kids;
}

export class Sidebar {
  private tree: Tree = { dirs: [], notes: [] };
  private nodes: Entry[] = [];
  private expanded: Set<string>;
  private focused: string | null = null;
  private editing: Edit | null = null;
  private transient = false;
  private dragging: string | null = null;
  private hover = 0;
  private list: HTMLElement;
  private store: ReturnType<typeof memory>;
  private later: Later;
  private tab: Tab = "notes";
  private rail: HTMLElement;

  constructor(
    private el: HTMLElement,
    name: string,
    root: string,
    private host: Host,
  ) {
    this.store = memory(root);
    const saved = this.store.get();
    this.expanded = new Set(saved.expanded ?? []);
    el.innerHTML = `
      <div class="side-head" data-tauri-drag-region>
        <button class="space" type="button" aria-haspopup="menu" aria-expanded="false"><span></span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 6.5l3 3 3-3"/></svg></button>
        <button class="icon" data-act="note" aria-label="New note" title="New note (Ctrl+N)"><svg viewBox="0 0 16 16"><path d="M8 3.5v9M3.5 8h9"/></svg></button>
        <button class="icon" data-act="folder" aria-label="New folder" title="New folder"><svg viewBox="0 0 16 16"><path d="M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1V12c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z"/><path d="M8 7.2v3.6M6.2 9h3.6"/></svg></button>
        <button class="icon" data-act="board" aria-label="New board" title="New board" hidden><svg viewBox="0 0 16 16"><path d="M8 3.5v9M3.5 8h9"/></svg></button>
      </div>
      <div id="tree" role="tree" aria-label="Notes"></div>
      <div class="later" role="tabpanel" aria-label="Later" hidden></div>
      <div class="resize" role="separator" aria-orientation="vertical" aria-label="Resize sidebar"></div>`;
    const space = el.querySelector<HTMLButtonElement>(".space")!;
    space.onclick = () => host.spaces(space);
    this.label(name, root);
    this.list = el.querySelector("#tree")!;
    this.later = new Later(el.querySelector(".later")!, host);
    this.rail = this.buildRail();
    this.show(saved.tab ?? "notes", false);
    el.querySelector<HTMLElement>("[data-act=note]")!.onclick = () => this.create("note", this.target());
    el.querySelector<HTMLElement>("[data-act=folder]")!.onclick = () => this.create("folder", this.target());
    el.querySelector<HTMLElement>("[data-act=board]")!.onclick = () => this.later.create();
    this.width(saved.width ?? 248);
    this.wire();
    this.toggle(saved.open ?? true, false);
  }

  /** The Discord-style icon rail left of the sidebar; it stays when the sidebar collapses. */
  private buildRail() {
    const rail = document.createElement("nav");
    rail.className = "rail";
    rail.setAttribute("data-tauri-drag-region", "");
    rail.innerHTML = `
      <div class="rail-items" role="tablist" aria-orientation="vertical" aria-label="Sidebar">
        <button class="rail-item" role="tab" data-tab="notes" aria-label="Notes" data-tip="Notes"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h5.5l3 3V13c0 .3-.2.5-.5.5H4c-.3 0-.5-.2-.5-.5V3c0-.3.2-.5.5-.5z"/><path d="M9.5 2.5v3h3M6 8.5h4M6 11h4"/></svg></button>
        <button class="rail-item" role="tab" data-tab="later" aria-label="Later" data-tip="Later"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 2.5h7c.3 0 .5.2.5.5v10.5L8 11l-4 2.5V3c0-.3.2-.5.5-.5z"/></svg></button>
      </div>`;
    const items = [...rail.querySelectorAll<HTMLElement>("[data-tab]")];
    for (const b of items) {
      b.onclick = () => {
        this.show(b.dataset.tab as Tab, true);
        if (!this.visible) this.toggle(true);
      };
      b.onkeydown = (e) => {
        const i = items.indexOf(b);
        const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
        if (step) {
          e.preventDefault();
          items[(i + step + items.length) % items.length].focus();
        } else if (e.key === "Home" || e.key === "End") {
          e.preventDefault();
          items[e.key === "Home" ? 0 : items.length - 1].focus();
        }
      };
    }
    this.el.before(rail);
    return rail;
  }

  private label(name: string, root: string) {
    const space = this.el.querySelector<HTMLElement>(".space")!;
    space.querySelector("span")!.textContent = name;
    space.title = root;
    space.setAttribute("aria-label", `Workspace ${name}, switch workspace`);
  }

  /** Points the sidebar at another workspace; Later boards are global and stay. */
  setRoot(name: string, root: string) {
    this.store = memory(root);
    this.expanded = new Set(this.store.get().expanded ?? []);
    this.focused = null;
    this.editing = null;
    this.tree = { dirs: [], notes: [] };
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
    const shown = tree.notes.some((n) => n.startsWith("attachments/"))
      ? tree
      : { ...tree, dirs: tree.dirs.filter((d) => d !== "attachments" && !d.startsWith("attachments/")) };
    this.nodes = build(shown);
    this.render();
  }

  /** Re-renders, expanding folders so the open note is visible. */
  mark() {
    const current = this.host.current();
    if (current) for (let f = parentOf(current); f; f = parentOf(f)) this.expanded.add(f);
    this.render();
    this.list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }

  toggle(open = !this.visible, persist = true) {
    this.el.hidden = !open;
    if (persist) this.store.set({ open });
    this.host.toggled(open);
  }

  /** Switches between the note tree and the Later queue. */
  show(tab: Tab, persist: boolean) {
    this.tab = tab;
    for (const b of this.rail.querySelectorAll<HTMLElement>("[data-tab]")) {
      const on = b.dataset.tab === tab;
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
    }
    this.list.hidden = tab !== "notes";
    this.el.querySelector<HTMLElement>(".later")!.hidden = tab !== "later";
    this.el
      .querySelectorAll<HTMLElement>(".side-head .icon")
      .forEach((b) => (b.hidden = (b.dataset.act === "board") !== (tab === "later")));
    // Choosing Later shows its board; going back to Notes restores the editor.
    if (tab === "later") this.later.show(persist);
    else this.later.close();
    if (persist) this.store.set({ tab });
  }

  /** Restores the editor if a Later board is showing in its place. */
  closeBoard() {
    this.later.close();
  }

  focus() {
    if (!this.visible) this.toggle(true);
    if (this.tab === "later") return this.later.focus();
    const row =
      this.row(this.focused) ??
      this.list.querySelector<HTMLElement>('[aria-selected="true"]') ??
      this.list.querySelector<HTMLElement>(".row");
    row?.focus();
  }

  contains(node: Element | null) {
    return node instanceof Element && this.el.contains(node);
  }

  /** Starts inline naming of a new note or folder inside `folder`. */
  create(kind: "note" | "folder", folder: string) {
    if (!this.visible) {
      this.transient = true;
      this.toggle(true, false);
    }
    if (this.tab !== "notes") this.show("notes", true);
    if (folder) this.expanded.add(folder);
    for (let f = parentOf(folder); f; f = parentOf(f)) this.expanded.add(f);
    this.editing = { kind, path: "", folder };
    this.render();
  }

  rename(path: string) {
    if (!this.visible) {
      this.transient = true;
      this.toggle(true, false);
    }
    if (this.tab !== "notes") this.show("notes", true);
    for (let f = parentOf(path); f; f = parentOf(f)) this.expanded.add(f);
    this.editing = { kind: "rename", path, folder: parentOf(path) };
    this.render();
  }

  async remove(path: string) {
    const dir = this.tree.dirs.includes(path);
    const name = dir ? path.slice(path.lastIndexOf("/") + 1) : split(path).name;
    const ok = await this.host.confirm(
      `Move “${name}” to the ${trashName}?`,
      "You can restore it from there.",
      `Move to ${trashName}`,
    );
    if (!ok) return;
    try {
      const current = this.host.current();
      if (current && (current === path || current.startsWith(path + "/"))) await this.host.flush();
      const tree = await api.trash(path);
      this.host.removed(path);
      this.setTree(tree);
    } catch (e) {
      this.host.fail(e);
    }
  }

  /** The folder new items go into: the focused folder, else the open note's folder. */
  private target() {
    const f = this.focused;
    if (f && this.contains(document.activeElement)) return this.tree.dirs.includes(f) ? f : parentOf(f);
    const current = this.host.current();
    return current ? parentOf(current) : "";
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
    const current = this.host.current();
    const edit = this.editing;
    const input = (depth: number, value: string, placeholder: string) => {
      const row = document.createElement("div");
      row.className = "row editing";
      row.style.setProperty("--depth", String(depth));
      const field = document.createElement("input");
      field.value = value;
      field.placeholder = placeholder;
      field.spellcheck = false;
      field.setAttribute("aria-label", placeholder);
      row.append(field);
      return row;
    };
    const fresh = (depth: number) =>
      input(depth, "", edit!.kind === "note" ? "Note name" : "Folder name");
    const walk = (nodes: Entry[], depth: number) => {
      for (const n of nodes) {
        if (edit?.kind === "rename" && edit.path === n.path) {
          frag.append(input(depth, n.name, "New name"));
          if (n.dir && this.expanded.has(n.path)) walk(n.kids, depth + 1);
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
        if (n.dir) {
          row.dataset.dir = "";
          row.setAttribute("aria-expanded", String(this.expanded.has(n.path)));
          row.insertAdjacentHTML("afterbegin", chevron);
        } else row.setAttribute("aria-selected", String(n.path === current));
        const label = document.createElement("span");
        label.className = "name";
        label.textContent = n.name;
        row.append(label);
        frag.append(row);
        if (n.dir && this.expanded.has(n.path)) {
          if (edit && edit.kind !== "rename" && edit.folder === n.path) frag.append(fresh(depth + 1));
          walk(n.kids, depth + 1);
        }
      }
    };
    if (edit && edit.kind !== "rename" && edit.folder === "") frag.append(fresh(0));
    walk(this.nodes, 0);
    if (!this.nodes.length && !edit) {
      const hint = document.createElement("p");
      hint.className = "side-empty";
      hint.textContent = "No notes yet. Press Ctrl+N to write one.";
      frag.append(hint);
    }
    this.list.replaceChildren(frag);
    const rows = this.rows();
    const tab = this.row(this.focused) ?? this.row(current) ?? rows[0];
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

  private untitled(folder: string) {
    for (let i = 1; ; i++) {
      const name = i === 1 ? "Untitled" : `Untitled ${i}`;
      if (!this.tree.notes.includes(join(folder, name + ".md"))) return name;
    }
  }

  private async commit(edit: Edit, value: string) {
    try {
      if (edit.kind === "note") {
        const r = await api.createNote(join(edit.folder, value || this.untitled(edit.folder)));
        this.setTree(r.tree);
        await this.host.open(r.rel);
        this.host.focusEditor();
      } else if (edit.kind === "folder") {
        if (!value) return this.render();
        const path = join(edit.folder, value);
        this.expanded.add(path);
        this.setTree(await api.createFolder(path));
        this.focused = path;
        this.row(path)?.focus();
      } else {
        const dir = this.tree.dirs.includes(edit.path);
        const { name, file } = split(edit.path);
        if (!value || value === (dir ? edit.path.slice(edit.path.lastIndexOf("/") + 1) : name))
          return this.render();
        // Keep the note's own extension unless the new name supplies one.
        const ext = dir || /\.(md|markdown)$/i.test(value) ? "" : file.slice(name.length);
        const current = this.host.current();
        if (current && (current === edit.path || current.startsWith(edit.path + "/"))) await this.host.flush();
        const r = await api.rename(edit.path, join(edit.folder, value + ext));
        this.updatedLinks(r.updated);
        if (dir && this.expanded.delete(edit.path)) this.expanded.add(r.rel);
        this.host.moved(edit.path, r.rel);
        this.focused = r.rel;
        this.setTree(r.tree);
        this.row(r.rel)?.focus();
      }
      this.persist();
    } catch (e) {
      this.render();
      this.host.fail(e);
    }
  }

  private updatedLinks(count: number) {
    if (count) this.host.notify(`Updated links in ${count} ${count === 1 ? "note" : "notes"}`);
  }

  private persist() {
    this.store.set({ expanded: [...this.expanded] });
  }

  private flip(path: string, open = !this.expanded.has(path)) {
    if (open) this.expanded.add(path);
    else this.expanded.delete(path);
    this.persist();
    this.render();
    this.row(path)?.focus();
  }

  private async move(from: string, folder: string) {
    const to = join(folder, from.slice(from.lastIndexOf("/") + 1));
    if (to === from) return;
    try {
      const current = this.host.current();
      if (current && (current === from || current.startsWith(from + "/"))) await this.host.flush();
      const r = await api.rename(from, to);
      this.updatedLinks(r.updated);
      if (this.expanded.delete(from)) this.expanded.add(r.rel);
      if (folder) this.expanded.add(folder);
      this.host.moved(from, r.rel);
      this.focused = r.rel;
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
    if (path !== null && !dir) items.push({ label: "Open", run: () => this.host.open(path) }, "-");
    items.push(
      { label: "New note", keys: "Ctrl+N", run: () => this.create("note", folder) },
      { label: "New folder", run: () => this.create("folder", folder) },
    );
    if (path !== null)
      items.push(
        "-",
        { label: "Rename", keys: "F2", run: () => this.rename(path) },
        { label: reveal, run: () => api.reveal(path) },
        "-",
        { label: `Move to ${trashName}`, keys: "Del", run: () => this.remove(path) },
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
      if (this.tree.dirs.includes(path)) this.flip(path);
      else this.host.open(path).catch((err) => this.host.fail(err));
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
        open = this.expanded.has(path);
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
          else this.host.open(path).then(() => this.host.focusEditor(), (err) => this.host.fail(err));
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

    // Drag a row onto a folder (or empty space for the top level) to move it.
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
      if (!this.tree.dirs.includes(path)) e.dataTransfer.setData("application/x-narra-note", path);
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
      // Hovering a closed folder opens it so deeper folders can be reached.
      if (folder && !this.expanded.has(folder))
        this.hover = window.setTimeout(() => {
          this.expanded.add(folder);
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
