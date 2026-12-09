// A note's cells as a notebook: numbered panels in file order, with the "new cell" box
// underneath. Cells render as static Markdown; one editor moves into whichever cell is
// being edited. Times and other details stay out of the way, in each cell's info panel.
import { EditorState, Prec, type Extension, type StateEffect } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { completionStatus } from "@codemirror/autocomplete";
import type { Cell } from "./api";
import { Composer } from "./composer";
import { backlinksSection, type Backlink } from "./links";
import { headingsOf, renderMarkdown, restyleLinks, type RenderHost } from "./render";
import "./notebook.css";

export type StreamHost = {
  /** The editor setup shared by cell editing and the composer. */
  extensions(placeholder: string): Extension[];
  render: RenderHost;
  /** Writes every cell in order. */
  save(cells: Cell[]): Promise<void>;
  /** Milliseconds of quiet before an edit saves. */
  delay(): number;
  /** Keeps a deleted cell in the Trash; resolves to its Trash id. */
  trash(cell: Cell, prev: string | null, next: string | null): Promise<string | null>;
  /** Drops a Trash item whose cell came back through Undo. */
  untrash(id: string): void;
  toast(text: string, undo?: () => void): void;
  fail(e: unknown): void;
};

type Node = HTMLElement & { painted?: string; index?: HTMLElement };

const svg = (d: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;
const icons = {
  info: svg("M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 7.25V11M8 5.1v.01"),
  copy: svg("M5.5 5.5V3.5c0-.6.4-1 1-1h6c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1h-2M3.5 5.5h6c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1h-6c-.6 0-1-.4-1-1v-6c0-.6.4-1 1-1z"),
  up: svg("M8 12.5v-9M4.5 7L8 3.5 11.5 7"),
  down: svg("M8 3.5v9M4.5 9L8 12.5 11.5 9"),
  delete: svg("M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.1c0 .5.5.9 1 .9h3.8c.5 0 1-.4 1-.9l.6-8.1"),
};
const acts = [
  ["info", "Info (I)"],
  ["copy", "Copy"],
  ["up", "Move up (Alt+↑)"],
  ["down", "Move down (Alt+↓)"],
  ["delete", "Move to Trash (Del)"],
] as const;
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

// ── Cell info ─────────────────────────────────────────────────────────

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
/** "3 minutes ago", "yesterday", "2 months ago". */
export function ago(d: Date) {
  const s = (d.getTime() - Date.now()) / 1000;
  const steps: [number, Intl.RelativeTimeFormatUnit][] = [
    [60, "second"],
    [3600, "minute"],
    [86400, "hour"],
    [86400 * 7, "day"],
    [86400 * 30, "week"],
    [86400 * 365, "month"],
  ];
  if (Math.abs(s) < 45) return "just now";
  let unit: Intl.RelativeTimeFormatUnit = "year",
    size = 86400 * 365;
  for (const [limit, u] of steps)
    if (Math.abs(s) < limit) {
      unit = u;
      break;
    }
  const sizes: Record<string, number> = { second: 1, minute: 60, hour: 3600, day: 86400, week: 604800, month: 2592000 };
  size = sizes[unit] ?? size;
  return relative.format(Math.round(s / size), unit);
}
const when = (iso: string | undefined) => {
  if (!iso) return null;
  const d = new Date(iso);
  return isNaN(d.getTime()) ? { absolute: iso, relative: "" } : {
    absolute: d.toLocaleString(undefined, {
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }),
    relative: ago(d),
    iso,
  };
};
/** Counts for the info panel, worked out when it opens. */
export function stats(body: string) {
  const wiki = body.match(/!?\[\[[^[\]\n]+\]\]/g)?.length ?? 0;
  const md = /!?\[[^\]\n]*\]\(([^)\s]+)[^)\n]*\)/g;
  const mdLinks = body.match(md)?.length ?? 0;
  const urls = /\b(?:https?:\/\/|www\.)[^\s<>()]+/gi;
  const bare = body.replace(md, " ").match(urls)?.length ?? 0;
  // Words are prose: math, link targets, URLs and task boxes don't count.
  const prose = body
    .replace(/\$\$[\s\S]*?\$\$|\$[^$\n]+\$/g, " ")
    .replace(/\]\([^)\n]*\)/g, "]")
    .replace(urls, " ")
    .replace(/\[[ xX]\]/g, " ");
  const words = prose.match(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu)?.length ?? 0;
  return {
    words,
    characters: [...body].length,
    lines: body ? body.split("\n").length : 0,
    reading: words < 120 ? "< 1 min" : `${Math.round(words / 230) || 1} min`,
    links: mdLinks + bare,
    wiki,
  };
}

/** Cells near the end render right away, so a note opens at its bottom without jumps. */
const EAGER = 30;

export class Stream {
  readonly dom: HTMLElement;
  readonly composer: Composer;
  private scroller: HTMLElement;
  private inner: HTMLElement;
  private top: HTMLElement;
  private list: HTMLElement;
  private dropLine: HTMLElement;
  private adder: HTMLButtonElement;
  /** The gap the "Add cell" button stands in: the index a new cell would take. */
  private adderAt = -1;
  private popover: HTMLElement | null = null;
  private cells: Cell[] = [];
  private nodes = new Map<string, Node>();
  private key: string | null = null;
  private editor: EditorView;
  private editing: string | null = null;
  /** A cell added between others and not yet written in; dropped quietly if left empty. */
  private fresh: string | null = null;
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
    const inner = (this.inner = document.createElement("div"));
    inner.className = "stream";
    this.top = document.createElement("div");
    this.top.className = "stream-top";
    this.list = document.createElement("div");
    this.list.className = "cell-list";
    this.list.setAttribute("role", "list");
    this.list.setAttribute("aria-label", "Cells");
    this.dropLine = document.createElement("div");
    this.dropLine.className = "drop-line";
    this.dropLine.hidden = true;
    this.adder = document.createElement("button");
    this.adder.type = "button";
    this.adder.className = "adder";
    this.adder.tabIndex = -1;
    this.adder.innerHTML = `<span>${svg("M8 3.5v9M3.5 8h9")}Add cell</span>`;
    this.adder.title = "Add a cell here (A above, B below a focused cell)";
    inner.append(this.top, this.list, this.dropLine, this.adder);
    this.scroller.append(inner);
    this.dom.append(this.scroller);
    parent.append(this.dom);
    this.composer = new Composer(this.dom, {
      extensions: () => host.extensions("New cell…"),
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
        this.closeInfo(false);
      },
      { passive: true },
    );
    // Images, cards and the composer change height after layout; stay at the bottom.
    const keep = new ResizeObserver(() => this.stick && this.toBottom());
    keep.observe(inner);
    keep.observe(this.scroller);
    // The cells fade out above the floating composer, however tall it grows.
    new ResizeObserver(([e]) => {
      const box = e.borderBoxSize[0].blockSize + parseFloat(getComputedStyle(this.composer.dom).marginBottom);
      this.dom.style.setProperty("--composer", box + "px");
    }).observe(this.composer.dom);
    this.wire();
  }
  private scrollTimer = 0;

  // ── Loading ─────────────────────────────────────────────────────────

  /** Shows a note's cells, scrolled to the last one. `key` names it, for composer drafts. */
  load(key: string | null, cells: Cell[]) {
    this.closeInfo(false);
    this.stopEditing();
    clearTimeout(this.timer);
    this.dirty = false;
    this.key = key;
    this.composer.open(key);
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
    if (editing && editing !== this.fresh && !cells.some((c) => c.id === editing)) this.stopEditing();
    else if (editing) {
      // The text being typed wins over the disk for that one cell.
      const typed = this.editor.state.doc.toString();
      const mine = this.cells.find((c) => c.id === editing);
      if (cells.some((c) => c.id === editing))
        cells = cells.map((c) => (c.id === editing ? { ...c, body: typed, edited: mine?.edited } : c));
      else if (mine) {
        // A new cell not written yet: keep it where it was.
        const at = Math.min(this.cells.indexOf(mine), cells.length);
        cells = [...cells.slice(0, at), { ...mine, body: typed }, ...cells.slice(at)];
      }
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
  /** Renames the note's key after its file moved. */
  rename(key: string) {
    this.key = key;
    this.composer.rename(key);
  }
  /** Records line numbers from the last write, for jumping to search results. */
  lines(written: Cell[]) {
    const at = new Map(written.map((c) => [c.id, c.line]));
    for (const c of this.cells) c.line = at.get(c.id) ?? c.line;
  }
  /** Whether the open note has a cell with this id. */
  has(id: string) {
    return this.cells.some((c) => c.id === id);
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
    const gutter = document.createElement("div");
    gutter.className = "gutter";
    const handle = document.createElement("span");
    handle.className = "grip";
    handle.draggable = true;
    handle.title = "Drag to reorder";
    handle.innerHTML = grip;
    const index = document.createElement("span");
    index.className = "index";
    index.setAttribute("aria-hidden", "true");
    gutter.append(handle, index);
    n.index = index;
    const panel = document.createElement("div");
    panel.className = "panel";
    const body = document.createElement("div");
    body.className = "body";
    // Until it renders, reserve roughly the space it will take.
    body.style.minHeight = Math.min(40, cell.body.split("\n").length) * 1.4 + "em";
    const bar = document.createElement("div");
    bar.className = "acts";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Cell");
    for (const [act, label] of acts) {
      const b = document.createElement("button");
      b.type = "button";
      b.tabIndex = -1;
      b.dataset.act = act;
      b.title = label;
      b.setAttribute("aria-label", label.replace(/ \(.*\)$/, ""));
      b.innerHTML = icons[act];
      bar.append(b);
    }
    panel.append(body, bar);
    n.append(gutter, panel);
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
  /** Puts the cells in order and numbers them. */
  private layout() {
    const out: HTMLElement[] = this.cells.map((c, i) => {
      const n = this.node(c);
      const label = String(i + 1);
      if (n.index!.textContent !== label) {
        n.index!.textContent = label;
        n.setAttribute("aria-label", `Cell ${i + 1}`);
      }
      return n;
    });
    if (!this.cells.length) {
      const empty = document.createElement("div");
      empty.className = "stream-empty";
      empty.innerHTML = "<p>An empty note</p><span>Write below to add the first cell.</span>";
      out.push(empty);
    }
    const focused = document.activeElement;
    this.list.replaceChildren(...out);
    if (focused instanceof HTMLElement && focused !== document.activeElement && this.list.contains(focused))
      focused.focus({ preventScroll: true });
    this.hideAdder();
  }
  private toBottom() {
    this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  // ── Changes ─────────────────────────────────────────────────────────

  /**
   * Adds a cell holding `text`, at the end or at index `at`. The one way in for the
   * composer and, later, agents.
   */
  post(text: string, at = this.cells.length) {
    const body = text.replace(/\s+$/, "");
    if (!body.trim()) return null;
    const cell: Cell = { id: newId((id) => this.nodes.has(id)), created: isoNow(), body, line: 0 };
    const end = at >= this.cells.length;
    this.cells.splice(Math.max(0, at), 0, cell);
    this.layout();
    this.paint(this.node(cell));
    if (end) {
      this.stick = true;
      this.toBottom();
    }
    this.schedule(true);
    return cell;
  }
  /** Opens an empty cell for writing at index `at`; it is dropped if left empty. */
  insert(at: number) {
    if (this.editing) this.finish(false);
    const cell: Cell = { id: newId((id) => this.nodes.has(id)), created: isoNow(), body: "", line: 0 };
    this.cells.splice(Math.max(0, Math.min(at, this.cells.length)), 0, cell);
    this.fresh = cell.id;
    this.layout();
    this.edit(cell.id);
  }
  /** Starts editing a cell in place; `at` places the caret where the click was. */
  edit(id: string, at?: { x: number; y: number }) {
    if (this.editing === id) return this.editor.focus();
    this.stopEditing();
    const cell = this.cells.find((c) => c.id === id),
      n = this.nodes.get(id);
    if (!cell || !n) return;
    this.closeInfo(false);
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
          this.host.extensions(this.fresh === id ? "New cell…" : ""),
          EditorView.updateListener.of((u) => {
            if (!u.docChanged) return;
            const now = this.cells.find((c) => c.id === id);
            // A cell being written for the first time has only its created time.
            if (now && id !== this.fresh) now.edited = isoNow();
            this.schedule();
          }),
          EditorView.domEventHandlers({ blur: () => this.blurred() }),
          EditorView.contentAttributes.of({ "aria-label": "Edit cell" }),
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
  /** Ends editing: saves the text, or moves the cell to the Trash when it was emptied. */
  finish(focus: boolean) {
    const id = this.editing;
    if (!id) return;
    const text = this.editor.state.doc.toString().replace(/\s+$/, "");
    const cell = this.cells.find((c) => c.id === id);
    if (cell && (!text.trim() || text === this.before)) cell.edited = this.beforeEdited;
    this.stopEditing();
    if (!this.cells.includes(cell!)) {
      // A new cell left empty is gone without a trace.
      if (focus) this.composer.focus();
      return;
    }
    if (!cell) return;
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
    const fresh = this.fresh === id;
    this.fresh = null;
    const n = this.nodes.get(id);
    n?.classList.remove("editing");
    this.editor.dom.remove();
    if (cell && fresh && !cell.body.trim()) {
      this.cells.splice(this.cells.indexOf(cell), 1);
      if (n) this.observer.unobserve(n);
      this.nodes.delete(id);
      this.layout();
      return;
    }
    if (n) this.paint(n);
  }
  /** Moves a cell to the Trash, with Undo in the notice that follows. */
  remove(id: string) {
    const i = this.cells.findIndex((c) => c.id === id);
    if (i < 0) return;
    if (this.editing === id) this.stopEditing();
    if (!this.cells[i] || this.cells[i].id !== id) return;
    this.closeInfo(false);
    const [cell] = this.cells.splice(i, 1);
    const prev = this.cells[i - 1]?.id ?? null,
      next = this.cells[i]?.id ?? null;
    const n = this.nodes.get(id);
    if (n) this.observer.unobserve(n);
    this.nodes.delete(id);
    this.layout();
    this.schedule(true);
    const kept = this.host.trash({ ...cell }, prev, next).catch((e) => {
      this.host.fail(e);
      return null;
    });
    this.host.toast("Cell moved to Trash", () => {
      if (this.cells.some((c) => c.id === cell.id)) return;
      this.cells.splice(Math.min(i, this.cells.length), 0, cell);
      this.layout();
      this.schedule(true);
      this.reveal(cell.id);
      kept.then((trashId) => trashId && this.host.untrash(trashId));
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

  // ── Info ────────────────────────────────────────────────────────────

  /**
   * Opens a cell's info panel under its info button, worked out now and not kept current.
   * With `toggle`, a second call for the same cell closes it instead.
   */
  info(id: string, toggle = false) {
    const open = this.popover?.dataset.id === id;
    this.closeInfo(false);
    if (open && toggle) return;
    const i = this.cells.findIndex((c) => c.id === id),
      cell = this.cells[i],
      n = this.nodes.get(id);
    if (!cell || !n) return;
    const button = n.querySelector<HTMLElement>('[data-act="info"]')!;
    const anchor = button;
    const body = this.editing === id ? this.editor.state.doc.toString() : cell.body;
    const s = stats(body);
    const pop = document.createElement("div");
    pop.className = "cell-info";
    pop.dataset.id = id;
    pop.tabIndex = -1;
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", `Cell ${i + 1} info`);
    const time = (label: string, iso: string | undefined, none: string) => {
      const row = document.createElement("div");
      row.className = "info-time";
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      const w = when(iso);
      if (!w) {
        dd.className = "none";
        dd.textContent = none;
      } else {
        const t = document.createElement("time");
        if (w.iso) t.dateTime = w.iso;
        t.textContent = w.absolute;
        dd.append(t);
        if (w.relative) {
          const small = document.createElement("small");
          small.textContent = w.relative;
          dd.append(small);
        }
      }
      row.append(dt, dd);
      return row;
    };
    const times = document.createElement("dl");
    times.append(
      time("Created", cell.created, "Unknown"),
      time("Last edited", cell.edited, "Not edited since"),
    );
    const grid = document.createElement("dl");
    grid.className = "info-stats";
    const fmt = new Intl.NumberFormat();
    for (const [label, value] of [
      ["Words", fmt.format(s.words)],
      ["Characters", fmt.format(s.characters)],
      ["Lines", fmt.format(s.lines)],
      ["Reading", s.reading],
      ["Links", fmt.format(s.links)],
      ["Wiki links", fmt.format(s.wiki)],
    ]) {
      const tile = document.createElement("div");
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      dd.textContent = value;
      tile.append(dt, dd);
      grid.append(tile);
    }
    const foot = document.createElement("div");
    foot.className = "info-foot";
    const pos = document.createElement("span");
    pos.textContent = `Cell ${i + 1} of ${this.cells.length}`;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "info-id";
    copy.title = "Copy cell id";
    copy.setAttribute("aria-label", `Copy cell id ${cell.id}`);
    const code = document.createElement("code");
    code.textContent = cell.id;
    copy.append(code);
    copy.insertAdjacentHTML("beforeend", icons.copy);
    copy.onclick = () =>
      navigator.clipboard.writeText(cell.id).then(() => {
        copy.classList.add("copied");
        this.host.toast("Cell id copied");
      }, this.host.fail);
    foot.append(pos, copy);
    if (this.editing === id && body !== this.before) {
      const note = document.createElement("p");
      note.className = "info-note";
      note.textContent = "Counts include unsaved typing.";
      pop.append(times, grid, note, foot);
    } else pop.append(times, grid, foot);
    this.dom.append(pop);
    this.popover = pop;
    n.classList.add("informed");
    button.setAttribute("aria-expanded", "true");
    // One measurement, on open: below the button, or above when there is no room.
    const a = anchor.getBoundingClientRect(),
      box = this.dom.getBoundingClientRect(),
      w = pop.offsetWidth,
      h = pop.offsetHeight;
    const below = a.bottom + 6 + h < window.innerHeight - 8;
    const top = below ? a.bottom + 6 : Math.max(box.top + 8, a.top - 6 - h);
    const left = Math.max(box.left + 8, Math.min(a.right - w, window.innerWidth - w - 8));
    pop.style.transform = `translate(${Math.round(left - box.left)}px, ${Math.round(top - box.top)}px)`;
    pop.classList.toggle("above", !below);
    requestAnimationFrame(() => pop.classList.add("shown"));
    pop.focus({ preventScroll: true });
    pop.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.closeInfo(true);
      } else if (e.key === "Tab") {
        // Two stops: the panel and its copy button.
        e.preventDefault();
        (document.activeElement === copy ? pop : copy).focus();
      }
    });
    const outside = (e: PointerEvent) => {
      const t = e.target as Element;
      if (pop.contains(t) || t.closest?.('[data-act="info"]') === button) return;
      this.closeInfo(false);
    };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("resize", this.closeOnResize);
    this.unbindInfo = () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("resize", this.closeOnResize);
    };
  }
  private unbindInfo = () => {};
  private closeOnResize = () => this.closeInfo(false);
  /** Closes the info panel; `focus` returns focus to its cell. */
  closeInfo(focus: boolean) {
    const pop = this.popover;
    if (!pop) return;
    this.popover = null;
    this.unbindInfo();
    const n = this.nodes.get(pop.dataset.id!);
    n?.classList.remove("informed");
    n?.querySelector('[data-act="info"]')?.setAttribute("aria-expanded", "false");
    pop.remove();
    if (focus) n?.focus({ preventScroll: true });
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
  /** Every cell's Markdown, for copying and exporting the note. */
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

  // ── Add between cells ───────────────────────────────────────────────

  /** Shows the "Add cell" button in the gap above cell `at` (or below the last one). */
  private showAdder(at: number) {
    if (at === this.adderAt) return;
    const cells = this.list.children;
    const ref = cells[Math.min(at, this.cells.length - 1)] as HTMLElement | undefined;
    if (!ref?.classList.contains("cell")) return this.hideAdder();
    // offsetTop is relative to .stream, the adder's own parent.
    const gap = 10;
    const y = at < this.cells.length ? ref.offsetTop - gap / 2 : ref.offsetTop + ref.offsetHeight + gap / 2;
    this.adderAt = at;
    this.adder.style.transform = `translateY(${Math.round(y)}px)`;
    this.adder.classList.add("shown");
  }
  private hideAdder() {
    this.adderAt = -1;
    this.adder.classList.remove("shown");
  }

  // ── Events ──────────────────────────────────────────────────────────

  private wire() {
    const idOf = (t: EventTarget | null) => (t as Element | null)?.closest?.<HTMLElement>(".cell")?.dataset.id;
    this.list.addEventListener("click", (e) => {
      const t = e.target as Element;
      const id = idOf(t);
      if (!id) return;
      const button = t.closest<HTMLElement>("[data-act]");
      const act = button?.dataset.act;
      const i = this.cells.findIndex((c) => c.id === id);
      if (act === "info") return this.info(id, true);
      if (act === "copy") return this.copy(id);
      if (act === "up" || act === "down") {
        this.move(id, act === "up" ? i - 1 : i + 2);
        return this.nodes.get(id)?.scrollIntoView({ block: "nearest" });
      }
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
        i: () => this.info(id),
        a: () => this.insert(i),
        b: () => this.insert(i + 1),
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
    // The "Add cell" button follows the pointer to the gap between two cells.
    let frame = 0,
      px = 0,
      py = 0,
      over: Element | null = null;
    const track = () => {
      frame = 0;
      if (this.dragging || !over) return this.hideAdder();
      if (this.adder.contains(over)) return;
      const zone = 9;
      const cell = over.closest<HTMLElement>(".cell");
      if (cell) {
        const r = cell.getBoundingClientRect();
        const i = this.cells.findIndex((c) => c.id === cell.dataset.id);
        if (py - r.top < zone) return this.showAdder(i);
        if (r.bottom - py < zone) return this.showAdder(i + 1);
        return this.hideAdder();
      }
      if (over === this.list) {
        // In a gap: the cell just below the pointer starts the next slot.
        const below = document.elementFromPoint(px, py + zone)?.closest<HTMLElement>(".cell");
        const i = below ? this.cells.findIndex((c) => c.id === below.dataset.id) : -1;
        return i >= 0 ? this.showAdder(i) : this.hideAdder();
      }
      this.hideAdder();
    };
    this.inner.addEventListener("mousemove", (e) => {
      px = e.clientX;
      py = e.clientY;
      over = e.target as Element;
      if (!frame) frame = requestAnimationFrame(track);
    });
    this.inner.addEventListener("mouseleave", () => {
      over = null;
      this.hideAdder();
    });
    this.adder.addEventListener("mousedown", (e) => e.preventDefault());
    this.adder.addEventListener("click", () => {
      const at = this.adderAt;
      if (at >= 0) this.insert(at);
    });
    // Dragging by the grip: a line shows where the cell will land.
    const TYPE = "application/x-narra-cell";
    let dragged: string | null = null;
    let slot = -1;
    let dimFrame = 0;
    this.list.addEventListener("dragstart", (e) => {
      const g = (e.target as Element).closest?.(".grip");
      const n = g?.closest<HTMLElement>(".cell");
      if (!n || !e.dataTransfer) return;
      if (this.editing) this.finish(false);
      this.closeInfo(false);
      dragged = n.dataset.id!;
      this.dragging = true;
      this.hideAdder();
      e.dataTransfer.setData(TYPE, dragged);
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setDragImage(n.querySelector(".panel") ?? n, 16, 16);
      // Dim the cell after the browser has taken its drag image.
      dimFrame = requestAnimationFrame(() => n.classList.add("dragging"));
    });
    const end = () => {
      cancelAnimationFrame(dimFrame);
      this.dropLine.hidden = true;
      if (dragged) this.nodes.get(dragged)?.classList.remove("dragging");
      dragged = null;
      this.dragging = false;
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
      const edge =
        slot < cells.length
          ? cells[slot].getBoundingClientRect().top - 5
          : cells[cells.length - 1].getBoundingClientRect().bottom + 5;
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
  private dragging = false;
}
