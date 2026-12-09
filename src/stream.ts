// A channel's cells, oldest first, with the composer underneath. Cells render as static
// Markdown; one editor moves into whichever cell is being edited.
import { EditorState, Prec, type Extension, type StateEffect } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { completionStatus } from "@codemirror/autocomplete";
import type { Cell } from "./api";
import { Composer } from "./composer";
import { backlinksSection, type Backlink } from "./links";
import { headingsOf, renderMarkdown, restyleLinks, type RenderHost } from "./render";

export type StreamHost = {
  /** The editor setup shared by cell editing and the composer. */
  extensions(placeholder: string): Extension[];
  render: RenderHost;
  /** Writes every cell in order. */
  save(cells: Cell[]): Promise<void>;
  /** Milliseconds of quiet before an edit saves. */
  delay(): number;
  toast(text: string, undo?: () => void): void;
  fail(e: unknown): void;
};

type Node = HTMLElement & { painted?: string };

const svg = (d: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;
const icons = {
  copy: svg("M5.5 5.5V3.5c0-.6.4-1 1-1h6c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1h-2M3.5 5.5h6c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1h-6c-.6 0-1-.4-1-1v-6c0-.6.4-1 1-1z"),
  edit: svg("M10.5 3l2.5 2.5L6 12.5H3.5V10zM9 4.5L11.5 7"),
  delete: svg("M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.1c0 .5.5.9 1 .9h3.8c.5 0 1-.4 1-.9l.6-8.1"),
};
const grip =
  '<svg viewBox="0 0 8 14" aria-hidden="true"><circle cx="2" cy="2" r="1"/><circle cx="6" cy="2" r="1"/><circle cx="2" cy="7" r="1"/><circle cx="6" cy="7" r="1"/><circle cx="2" cy="12" r="1"/><circle cx="6" cy="12" r="1"/></svg>';

const p2 = (n: number) => String(n).padStart(2, "0");
/** Now as ISO-8601 with the local offset, such as 2026-12-09T14:05:00+08:00. */
function isoNow() {
  const d = new Date(),
    off = -d.getTimezoneOffset(),
    a = Math.abs(off);
  return (
    `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}` +
    `${off >= 0 ? "+" : "-"}${p2(Math.floor(a / 60))}:${p2(a % 60)}`
  );
}
function newId(taken: (id: string) => boolean) {
  let id: string;
  do id = [...crypto.getRandomValues(new Uint8Array(8))].map((x) => (x % 36).toString(36)).join("");
  while (taken(id));
  return id;
}
const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
function dayLabel(d: Date) {
  const now = new Date(),
    days = Math.round((midnight(now) - midnight(d)) / 86400000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(d.getFullYear() !== now.getFullYear() && { year: "numeric" }),
  });
}
const dateOf = (c: Cell) => {
  const d = new Date(c.created);
  return isNaN(d.getTime()) ? null : d;
};

/** Cells near the end render right away, so a channel opens at its bottom without jumps. */
const EAGER = 30;

export class Stream {
  readonly dom: HTMLElement;
  readonly composer: Composer;
  private scroller: HTMLElement;
  private top: HTMLElement;
  private list: HTMLElement;
  private dropLine: HTMLElement;
  private cells: Cell[] = [];
  private nodes = new Map<string, Node>();
  private key: string | null = null;
  private drafts = new Map<string, string>();
  private editor: EditorView;
  private editing: string | null = null;
  /** The body and edit time before editing began, for when the text ends up unchanged. */
  private before = "";
  private beforeEdited: string | undefined;
  private dirty = false;
  private timer = 0;
  private saving: Promise<void> = Promise.resolve();
  private stick = true;
  private observer: IntersectionObserver;

  constructor(
    parent: HTMLElement,
    private host: StreamHost,
  ) {
    this.dom = document.createElement("div");
    this.dom.id = "channel";
    this.scroller = document.createElement("div");
    this.scroller.id = "cells";
    const inner = document.createElement("div");
    inner.className = "stream";
    this.top = document.createElement("div");
    this.top.className = "stream-top";
    this.list = document.createElement("div");
    this.list.className = "cell-list";
    this.list.setAttribute("role", "list");
    this.list.setAttribute("aria-label", "Notes");
    this.dropLine = document.createElement("div");
    this.dropLine.className = "drop-line";
    this.dropLine.hidden = true;
    inner.append(this.top, this.list, this.dropLine);
    this.scroller.append(inner);
    this.dom.append(this.scroller);
    parent.append(this.dom);
    this.composer = new Composer(this.dom, {
      extensions: () => host.extensions("Write a note…"),
      submit: (text) => this.post(text),
      editLast: () => {
        const last = this.cells[this.cells.length - 1];
        if (last) this.edit(last.id);
        return !!last;
      },
      leave: () => this.cells.length && this.focusCell(this.cells[this.cells.length - 1].id),
    });
    this.editor = new EditorView({ state: EditorState.create({ doc: "" }) });
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) this.paint(e.target as Node);
      },
      { root: this.scroller, rootMargin: "800px 0px" },
    );
    this.scroller.addEventListener(
      "scroll",
      () => {
        const s = this.scroller;
        this.stick = s.scrollHeight - s.scrollTop - s.clientHeight < 24;
        s.classList.add("scrolling");
        clearTimeout(this.scrollTimer);
        this.scrollTimer = window.setTimeout(() => s.classList.remove("scrolling"), 500);
      },
      { passive: true },
    );
    // Images, cards and the composer change height after layout; stay at the bottom.
    const keep = new ResizeObserver(() => this.stick && this.toBottom());
    keep.observe(inner);
    keep.observe(this.scroller);
    this.wire();
  }
  private scrollTimer = 0;

  // ── Loading ─────────────────────────────────────────────────────────

  /** Shows a channel, scrolled to its newest cell. `key` names it, for composer drafts. */
  load(key: string | null, cells: Cell[]) {
    this.stopEditing();
    clearTimeout(this.timer);
    this.dirty = false;
    if (this.key !== null) this.drafts.set(this.key, this.composer.text());
    this.key = key;
    this.composer.set((key !== null && this.drafts.get(key)) || "");
    this.cells = cells;
    for (const n of this.nodes.values()) this.observer.unobserve(n);
    this.nodes.clear();
    this.top.replaceChildren();
    this.layout();
    for (const c of cells.slice(-EAGER)) this.paint(this.node(c));
    this.stick = true;
    this.toBottom();
  }
  /** The file changed on disk: show its cells, keeping a cell being edited. */
  reload(cells: Cell[]) {
    const editing = this.editing;
    if (editing && !cells.some((c) => c.id === editing)) this.stopEditing();
    else if (editing) {
      // The text being typed wins over the disk for that one cell.
      const typed = this.editor.state.doc.toString();
      const edited = this.cells.find((c) => c.id === editing)?.edited;
      cells = cells.map((c) => (c.id === editing ? { ...c, body: typed, edited } : c));
    }
    const ids = new Set(cells.map((c) => c.id));
    for (const [id, n] of this.nodes)
      if (!ids.has(id)) {
        this.observer.unobserve(n);
        this.nodes.delete(id);
      }
    this.cells = cells;
    this.layout();
    for (const c of cells) {
      const n = this.nodes.get(c.id)!;
      if (n.painted !== undefined && n.painted !== c.body && c.id !== this.editing) this.paint(n);
    }
  }
  /** Renames the channel's key after its file moved. */
  rename(key: string) {
    this.key = key;
  }
  /** Records line numbers from the last write, for jumping to search results. */
  lines(written: Cell[]) {
    const at = new Map(written.map((c) => [c.id, c.line]));
    for (const c of this.cells) c.line = at.get(c.id) ?? c.line;
  }

  // ── Rendering ───────────────────────────────────────────────────────

  private node(cell: Cell): Node {
    let n = this.nodes.get(cell.id);
    if (n) return n;
    n = document.createElement("article") as Node;
    n.className = "cell";
    n.dataset.id = cell.id;
    n.tabIndex = -1;
    n.setAttribute("role", "listitem");
    const handle = document.createElement("span");
    handle.className = "grip";
    handle.draggable = true;
    handle.title = "Drag to reorder";
    handle.innerHTML = grip;
    const stamp = document.createElement("time");
    stamp.className = "stamp";
    const d = dateOf(cell);
    if (d) {
      stamp.dateTime = cell.created;
      stamp.textContent = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
      stamp.title = d.toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" });
    }
    const body = document.createElement("div");
    body.className = "body";
    // Until it renders, reserve roughly the space it will take.
    body.style.minHeight = Math.min(40, cell.body.split("\n").length) * 1.4 + "em";
    const acts = document.createElement("div");
    acts.className = "acts";
    for (const [act, label] of [
      ["copy", "Copy"],
      ["edit", "Edit"],
      ["delete", "Delete"],
    ] as const) {
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.act = act;
      b.title = label;
      b.setAttribute("aria-label", label);
      b.innerHTML = icons[act];
      acts.append(b);
    }
    n.append(handle, stamp, body, acts);
    this.nodes.set(cell.id, n);
    this.observer.observe(n);
    return n;
  }
  /** Renders a cell's Markdown if it changed since it last rendered. */
  private paint(n: Node) {
    const cell = this.cells.find((c) => c.id === n.dataset.id);
    if (!cell || cell.id === this.editing || n.painted === cell.body) return;
    const body = n.querySelector<HTMLElement>(".body")!;
    try {
      renderMarkdown(cell.body, body, this.host.render);
    } catch (e) {
      body.textContent = cell.body;
      this.host.fail(e);
    }
    body.style.minHeight = "";
    n.painted = cell.body;
  }
  /** Puts cells in order with a divider wherever the day changes. */
  private layout() {
    const out: HTMLElement[] = [];
    let last = "";
    for (const c of this.cells) {
      const d = dateOf(c);
      const day = d ? d.toDateString() : last;
      if (d && day !== last) {
        const div = document.createElement("div");
        div.className = "day";
        div.setAttribute("role", "separator");
        const label = document.createElement("span");
        label.textContent = dayLabel(d);
        div.append(label);
        out.push(div);
      }
      last = day;
      out.push(this.node(c));
    }
    if (!this.cells.length) {
      const empty = document.createElement("p");
      empty.className = "stream-empty";
      empty.textContent = "No notes here yet.";
      out.push(empty);
    }
    const focused = document.activeElement;
    this.list.replaceChildren(...out);
    if (focused instanceof HTMLElement && focused !== document.activeElement && this.list.contains(focused))
      focused.focus({ preventScroll: true });
  }
  private toBottom() {
    this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  // ── Changes ─────────────────────────────────────────────────────────

  /** Posts a new cell at the end. The one way in for the composer and, later, agents. */
  post(text: string) {
    const body = text.replace(/\s+$/, "");
    if (!body.trim()) return null;
    const cell: Cell = { id: newId((id) => this.nodes.has(id)), created: isoNow(), body, line: 0 };
    this.cells.push(cell);
    this.layout();
    this.paint(this.node(cell));
    this.stick = true;
    this.toBottom();
    this.schedule(true);
    return cell;
  }
  /** Starts editing a cell in place; `at` places the caret where the click was. */
  edit(id: string, at?: { x: number; y: number }) {
    if (this.editing === id) return this.editor.focus();
    this.stopEditing();
    const cell = this.cells.find((c) => c.id === id),
      n = this.nodes.get(id);
    if (!cell || !n) return;
    this.before = cell.body;
    this.beforeEdited = cell.edited;
    this.editing = id;
    n.classList.add("editing");
    const body = n.querySelector<HTMLElement>(".body")!;
    body.style.minHeight = "";
    this.editor.setState(
      EditorState.create({
        doc: cell.body,
        selection: { anchor: cell.body.length },
        extensions: [
          Prec.highest(
            keymap.of([
              {
                key: "Escape",
                run: (v) => {
                  if (completionStatus(v.state)) return false;
                  this.finish(true);
                  return true;
                },
              },
            ]),
          ),
          this.host.extensions(""),
          EditorView.updateListener.of((u) => {
            if (!u.docChanged) return;
            const now = this.cells.find((c) => c.id === id);
            if (now) now.edited = isoNow();
            this.schedule();
          }),
          EditorView.domEventHandlers({ blur: () => this.blurred() }),
          EditorView.contentAttributes.of({ "aria-label": "Edit note" }),
        ],
      }),
    );
    body.replaceChildren(this.editor.dom);
    n.painted = undefined;
    this.editor.focus();
    if (at)
      requestAnimationFrame(() => {
        const pos = this.editor.posAtCoords(at);
        if (pos !== null && this.editing === id) this.editor.dispatch({ selection: { anchor: pos } });
      });
    n.scrollIntoView({ block: "nearest" });
  }
  private blurred() {
    window.setTimeout(() => {
      const a = document.activeElement;
      // Palettes and other windows borrow focus and give it back; keep editing.
      if (!this.editing || !document.hasFocus() || this.editor.dom.contains(a) || a?.closest("dialog")) return;
      this.finish(false);
    }, 0);
  }
  /** Ends editing: saves the text, or deletes the cell when it was emptied. */
  finish(focus: boolean) {
    const id = this.editing;
    if (!id) return;
    const text = this.editor.state.doc.toString().replace(/\s+$/, "");
    this.stopEditing();
    const cell = this.cells.find((c) => c.id === id);
    if (!cell) return;
    if (!text.trim() || text === this.before) cell.edited = this.beforeEdited;
    if (!text.trim()) {
      cell.body = this.before;
      this.remove(id);
      if (focus) this.composer.focus();
      return;
    }
    cell.body = text;
    if (text !== this.before || this.dirty) this.schedule(true);
    const n = this.nodes.get(id)!;
    this.paint(n);
    if (focus) n.focus({ preventScroll: true });
  }
  /** Takes the editor out of its cell without saving anything new. */
  private stopEditing() {
    const id = this.editing;
    if (!id) return;
    // Keep what was typed in the cell, so a save in flight still has it.
    const cell = this.cells.find((c) => c.id === id);
    const typed = this.editor.state.doc.toString().replace(/\s+$/, "");
    if (cell && typed.trim()) cell.body = typed;
    this.editing = null;
    const n = this.nodes.get(id);
    n?.classList.remove("editing");
    this.editor.dom.remove();
    if (n) this.paint(n);
  }
  remove(id: string) {
    const i = this.cells.findIndex((c) => c.id === id);
    if (i < 0) return;
    if (this.editing === id) this.stopEditing();
    const [cell] = this.cells.splice(i, 1);
    const n = this.nodes.get(id);
    if (n) this.observer.unobserve(n);
    this.nodes.delete(id);
    this.layout();
    this.schedule(true);
    this.host.toast("Note deleted", () => {
      if (this.cells.some((c) => c.id === cell.id)) return;
      this.cells.splice(Math.min(i, this.cells.length), 0, cell);
      this.layout();
      this.schedule(true);
      this.reveal(cell.id);
    });
  }
  /** Moves a cell to index `to` (counted before the move). */
  move(id: string, to: number) {
    const from = this.cells.findIndex((c) => c.id === id);
    if (from < 0) return;
    const target = Math.max(0, Math.min(this.cells.length - 1, to > from ? to - 1 : to));
    if (target === from) return;
    const [cell] = this.cells.splice(from, 1);
    this.cells.splice(target, 0, cell);
    this.layout();
    this.schedule(true);
  }
  private copy(id: string) {
    const cell = this.cells.find((c) => c.id === id);
    if (!cell) return;
    navigator.clipboard.writeText(this.editing === id ? this.editor.state.doc.toString() : cell.body).then(
      () => this.host.toast("Copied"),
      this.host.fail,
    );
  }

  // ── Saving ──────────────────────────────────────────────────────────

  private schedule(now = false) {
    this.dirty = true;
    clearTimeout(this.timer);
    if (now) this.flush().catch(() => {});
    else this.timer = window.setTimeout(() => this.flush().catch(() => {}), this.host.delay());
  }
  /** The cells as they stand, including text being typed. */
  snapshot(): Cell[] {
    const typed = this.editing ? this.editor.state.doc.toString() : null;
    return this.cells.map((c) => ({ ...c, body: c.id === this.editing ? typed! : c.body }));
  }
  /** Waits until every change is on disk. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    if (!this.dirty) return this.saving;
    this.dirty = false;
    this.saving = this.host.save(this.snapshot()).catch((e) => {
      this.dirty = true;
      throw e;
    });
    return this.saving;
  }
  pending() {
    return this.dirty;
  }
  /** Forgets unsaved changes, as when the file was deleted. */
  discard() {
    clearTimeout(this.timer);
    this.dirty = false;
  }

  // ── Finding things ──────────────────────────────────────────────────

  /** Scrolls a cell into view and flashes it. */
  reveal(id: string) {
    const n = this.nodes.get(id);
    if (!n) return;
    this.paint(n);
    n.scrollIntoView({ block: "center" });
    n.classList.remove("flash");
    void n.offsetWidth;
    n.classList.add("flash");
    n.focus({ preventScroll: true });
  }
  /** Reveals the cell holding a line of the file. */
  revealLine(line: number) {
    let hit: Cell | undefined;
    for (const c of this.cells) if (c.line <= line && (!hit || c.line >= hit.line)) hit = c;
    if (hit) this.reveal(hit.id);
  }
  headings() {
    return this.cells.flatMap((c) => headingsOf(c.body).map((h) => ({ ...h, id: c.id })));
  }
  /** Every cell's Markdown, for copying and exporting the channel. */
  markdown() {
    return this.snapshot()
      .map((c) => c.body)
      .filter((b) => b.trim())
      .join("\n\n");
  }
  /** The editor commands such as the symbol dictionary act on. */
  active() {
    return this.editing ? this.editor : this.composer.view;
  }
  focus() {
    if (this.editing) this.editor.focus();
    else this.composer.focus();
  }
  private focusCell(id: string) {
    this.nodes.get(id)?.focus();
    this.nodes.get(id)?.scrollIntoView({ block: "nearest" });
  }
  setBacklinks(list: Backlink[] | null) {
    this.top.replaceChildren(...(list?.length ? [backlinksSection(list, this.host.render.links)] : []));
  }
  /** Notes appeared or disappeared: restyle wiki links. */
  refreshLinks() {
    restyleLinks(this.list, this.host.render);
  }
  /** Re-renders every shown cell, as when link previews are switched. */
  repaint() {
    for (const n of this.nodes.values())
      if (n.painted !== undefined) {
        n.painted = undefined;
        this.paint(n);
      }
  }
  /** Applies a configuration change to both editors. */
  reconfigure(effects: StateEffect<unknown>) {
    this.editor.dispatch({ effects });
    this.composer.view.dispatch({ effects });
  }

  // ── Events ──────────────────────────────────────────────────────────

  private wire() {
    const idOf = (t: EventTarget | null) => (t as Element | null)?.closest?.<HTMLElement>(".cell")?.dataset.id;
    this.list.addEventListener("click", (e) => {
      const t = e.target as Element;
      const id = idOf(t);
      if (!id) return;
      const act = t.closest<HTMLElement>("[data-act]")?.dataset.act;
      if (act === "copy") return this.copy(id);
      if (act === "edit") return this.edit(id);
      if (act === "delete") return this.remove(id);
      if (this.editing === id || !t.closest(".body") || t.closest("a, .cm-embed, input, button")) return;
      // Selecting text to copy shouldn't start editing.
      if (!window.getSelection()?.isCollapsed) return;
      this.edit(id, { x: e.clientX, y: e.clientY });
    });
    this.list.addEventListener("keydown", (e) => {
      const n = e.target as HTMLElement;
      if (!n.classList.contains("cell")) return;
      const id = n.dataset.id!;
      const i = this.cells.findIndex((c) => c.id === id);
      const key = (e.altKey ? "Alt+" : "") + (e.ctrlKey || e.metaKey ? "Ctrl+" : "") + e.key;
      const run: Record<string, () => unknown> = {
        "Alt+ArrowUp": () => this.move(id, i - 1),
        "Alt+ArrowDown": () => this.move(id, i + 2),
        ArrowUp: () => i > 0 && this.focusCell(this.cells[i - 1].id),
        ArrowDown: () => (i < this.cells.length - 1 ? this.focusCell(this.cells[i + 1].id) : this.composer.focus()),
        Enter: () => this.edit(id),
        Delete: () => this.remove(id),
        Backspace: () => this.remove(id),
        Escape: () => this.composer.focus(),
        "Ctrl+c": () => window.getSelection()?.isCollapsed !== false && this.copy(id),
      };
      const fn = run[key];
      if (!fn) return;
      e.preventDefault();
      e.stopPropagation();
      fn();
      if (key.startsWith("Alt+")) n.focus({ preventScroll: true }), n.scrollIntoView({ block: "nearest" });
    });
    // Dragging by the grip: a line shows where the cell will land.
    const TYPE = "application/x-narra-cell";
    let dragged: string | null = null;
    let slot = -1;
    let frame = 0;
    this.list.addEventListener("dragstart", (e) => {
      const g = (e.target as Element).closest?.(".grip");
      const n = g?.closest<HTMLElement>(".cell");
      if (!n || !e.dataTransfer) return;
      if (this.editing) this.finish(false);
      dragged = n.dataset.id!;
      e.dataTransfer.setData(TYPE, dragged);
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setDragImage(n, 16, 16);
      // Dim the cell after the browser has taken its drag image.
      frame = requestAnimationFrame(() => n.classList.add("dragging"));
    });
    const end = () => {
      cancelAnimationFrame(frame);
      this.dropLine.hidden = true;
      if (dragged) this.nodes.get(dragged)?.classList.remove("dragging");
      dragged = null;
      slot = -1;
    };
    this.scroller.addEventListener("dragover", (e) => {
      if (!dragged || !e.dataTransfer?.types.includes(TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const cells = [...this.list.querySelectorAll<HTMLElement>(".cell")];
      slot = cells.findIndex((c) => {
        const r = c.getBoundingClientRect();
        return e.clientY < r.top + r.height / 2;
      });
      if (slot < 0) slot = cells.length;
      const box = this.list.getBoundingClientRect();
      const edge = slot < cells.length ? cells[slot].getBoundingClientRect().top : cells[cells.length - 1].getBoundingClientRect().bottom;
      this.dropLine.style.top = edge - box.top + this.list.offsetTop - 1 + "px";
      this.dropLine.hidden = false;
    });
    this.scroller.addEventListener("drop", (e) => {
      if (!dragged || slot < 0) return;
      e.preventDefault();
      const id = dragged;
      const to = slot;
      end();
      this.move(id, to);
      this.nodes.get(id)?.focus({ preventScroll: true });
    });
    this.list.addEventListener("dragend", end);
  }
}
