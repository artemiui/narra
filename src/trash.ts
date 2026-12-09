// The Trash: what was deleted in this workspace, shown in place of the editor. Items wait
// in <workspace>/.narra/trash/ until restored or deleted for good (see trash.rs); nothing
// here goes through the system Recycle Bin.
import { api, split, type Restored, type TrashItem } from "./api";
import { ago } from "./stream";
import "./notebook.css";

export type TrashHost = {
  confirm(heading: string, detail: string, action: string): Promise<boolean>;
  fail(e: unknown): void;
  /** Saves pending edits before files change underneath them. */
  flush(): Promise<void>;
  /** The view took the main pane (true) or gave it back (false). */
  shown(open: boolean): void;
  /** Something came back: update the tree and offer to open it. */
  restored(r: Restored, item: TrashItem): void;
  /** How many items the Trash holds, for the sidebar. */
  count(n: number): void;
};

const svg = (d: string, box = 16) => `<svg viewBox="0 0 ${box} ${box}" aria-hidden="true"><path d="${d}"/></svg>`;
export const trashIcon = svg("M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.1c0 .5.5.9 1 .9h3.8c.5 0 1-.4 1-.9l.6-8.1");
const kinds: Record<TrashItem["kind"], { label: string; icon: string }> = {
  note: { label: "Note", icon: svg("M6.6 2.5L5 13.5M11 2.5L9.4 13.5M3 5.8h10.5M2.5 10.2H13") },
  board: { label: "Board", icon: svg("M4.5 2.5h7c.3 0 .5.2.5.5v10.5L8 11l-4 2.5V3c0-.3.2-.5.5-.5z") },
  folder: { label: "Folder", icon: svg("M2.5 4.5c0-.6.4-1 1-1h3l1.5 1.5h4.5c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1h-9c-.6 0-1-.4-1-1z") },
  cell: { label: "Cell", icon: svg("M3.5 3h9c.6 0 1 .4 1 1v8c0 .6-.4 1-1 1h-9c-.6 0-1-.4-1-1V4c0-.6.4-1 1-1zM5.5 6.5h5M5.5 9.5h3") },
};
const bigIcon = svg("M4.5 6.5h15M9.5 6.5V4.5h5v2M6.5 6.5l.9 12.2c.1.9.8 1.6 1.7 1.6h5.8c.9 0 1.6-.7 1.7-1.6l.9-12.2M10 10.5v6M14 10.5v6", 24);

function bytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}
/** Where an item was: "in physics / waves", "from lecture-04", "at the top level". */
function origin(item: TrashItem) {
  const { folder, name } = split(item.origin);
  const where = folder.replaceAll("/", " / ");
  if (item.kind === "cell") return `from ${name}` + (where ? ` in ${where}` : "");
  return where ? `in ${where}` : "at the top level";
}
const title = (item: TrashItem) => item.name || (item.kind === "cell" ? "Untitled cell" : "Untitled");

export class TrashView {
  readonly el: HTMLElement;
  private items: TrashItem[] = [];
  private open = false;
  private list: HTMLElement;
  private lede: HTMLElement;
  private empty: HTMLElement;
  private count: HTMLElement;
  private clear: HTMLButtonElement;
  private loads = 0;

  constructor(private host: TrashHost) {
    const el = (this.el = document.createElement("section"));
    el.id = "trash";
    el.tabIndex = -1;
    el.setAttribute("aria-label", "Trash");
    el.innerHTML = `
      <div class="trash-inner">
        <div class="trash-bar">
          <h1 class="trash-title">Trash</h1>
          <span class="trash-count"></span>
          <button class="trash-clear" type="button">Empty trash</button>
        </div>
        <p class="trash-lede">Deleted notes, boards, folders and cells stay here until you delete them for good.</p>
        <div class="trash-list" role="list" aria-label="Deleted items"></div>
        <div class="trash-empty" hidden>
          <span class="trash-empty-icon">${bigIcon}</span>
          <p class="trash-empty-title">Trash is empty</p>
          <p>Notes, boards and cells you delete wait here until you restore them or delete them for good.</p>
        </div>
      </div>`;
    this.list = el.querySelector(".trash-list")!;
    this.lede = el.querySelector(".trash-lede")!;
    this.empty = el.querySelector(".trash-empty")!;
    this.count = el.querySelector(".trash-count")!;
    this.clear = el.querySelector(".trash-clear")!;
    this.clear.onclick = () => this.emptyAll();
    this.list.addEventListener("click", (e) => {
      const b = (e.target as Element).closest<HTMLElement>("button[data-act]");
      const id = b?.closest<HTMLElement>(".trash-item")?.dataset.id;
      const item = this.items.find((i) => i.id === id);
      if (!b || !item) return;
      if (b.dataset.act === "restore") this.restore(item);
      else this.forget(item);
    });
    document.querySelector("#pane")!.append(el);
  }

  get isOpen() {
    return this.open;
  }

  /** Shows the Trash in place of the editor. */
  async show(focus = true) {
    await this.host.flush();
    this.open = true;
    this.host.shown(true);
    await this.refresh();
    if (focus) this.el.focus({ preventScroll: true });
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.host.shown(false);
  }

  /** Re-reads the Trash, as after something was deleted. */
  async refresh() {
    const load = ++this.loads;
    try {
      const items = await api.trashList();
      if (load === this.loads) this.set(items);
    } catch (e) {
      this.host.fail(e);
    }
  }

  private set(items: TrashItem[]) {
    this.items = items;
    this.host.count(items.length);
    if (this.open) this.render();
  }

  private render() {
    const n = this.items.length;
    this.count.textContent = n ? `${n} ${n === 1 ? "item" : "items"}` : "";
    this.clear.disabled = !n;
    this.empty.hidden = n > 0;
    this.list.hidden = this.lede.hidden = !n;
    this.list.replaceChildren(
      ...this.items.map((item) => {
        const kind = kinds[item.kind];
        const row = document.createElement("article");
        row.className = "trash-item";
        row.dataset.id = item.id;
        row.dataset.kind = item.kind;
        row.setAttribute("role", "listitem");
        const icon = document.createElement("span");
        icon.className = "trash-kind";
        icon.title = kind.label;
        icon.innerHTML = kind.icon;
        const text = document.createElement("div");
        text.className = "trash-text";
        const name = document.createElement("p");
        name.className = "trash-name";
        name.textContent = title(item);
        const meta = document.createElement("p");
        meta.className = "trash-meta";
        const deleted = new Date(item.deletedAt);
        for (const [part, hint] of [
          [kind.label, ""],
          [origin(item), item.origin],
          [`Deleted ${ago(deleted)}`, deleted.toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" })],
          [bytes(item.size), ""],
        ]) {
          const span = document.createElement("span");
          span.textContent = part;
          if (hint) span.title = hint;
          meta.append(span);
        }
        text.append(name, meta);
        const acts = document.createElement("div");
        acts.className = "trash-acts";
        for (const [act, label] of [
          ["restore", "Restore"],
          ["forget", "Delete forever"],
        ]) {
          const b = document.createElement("button");
          b.type = "button";
          b.dataset.act = act;
          b.textContent = label;
          b.setAttribute("aria-label", `${label}: ${title(item)}`);
          acts.append(b);
        }
        row.append(icon, text, acts);
        return row;
      }),
    );
  }

  private async restore(item: TrashItem) {
    try {
      await this.host.flush();
      const r = await api.trashRestore(item.id);
      this.set(this.items.filter((i) => i.id !== item.id));
      this.host.restored(r, item);
    } catch (e) {
      this.host.fail(e);
      this.refresh();
    }
  }

  private async forget(item: TrashItem) {
    const ok = await this.host.confirm(
      `Delete “${title(item)}” forever?`,
      "It will be removed from this computer, not moved to the Recycle Bin. This can't be undone.",
      "Delete forever",
    );
    if (!ok) return;
    try {
      this.set(await api.trashDelete(item.id));
    } catch (e) {
      this.host.fail(e);
    }
  }

  private async emptyAll() {
    const n = this.items.length;
    if (!n) return;
    const ok = await this.host.confirm(
      "Empty the Trash?",
      `${n === 1 ? "1 item" : `${n} items`} will be removed from this computer for good, not moved to the Recycle Bin. This can't be undone.`,
      "Empty trash",
    );
    if (!ok) return;
    try {
      this.set(await api.trashDelete(null));
    } catch (e) {
      this.host.fail(e);
    }
  }
}
