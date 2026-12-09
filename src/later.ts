// The Later side of the sidebar: boards of links and images to come back to, shared by every
// workspace (~/.narra/later.json). Boards list like notes; selecting one shows it as a
// card board in place of the editor (see board.ts).
import { api, itemKey, type Board, type Boards } from "./api";
import { BoardView, imageFiles, type Act } from "./board";
import { isWebUrl } from "./media";
import { showMenu, type MenuItem } from "./menu";
import "./later.css";

export type LaterHost = {
  previews(): boolean;
  /** Puts the URL on its own line in the last open note. */
  insert(url: string): void;
  /** Copies a saved image beside the last open note and inserts it there. */
  insertImage(file: string): void;
  fail(e: unknown): void;
  notify(text: string): void;
  confirm(heading: string, detail: string, action: string): Promise<boolean>;
  /** Shows the board view in place of the editor (a board name), or restores the editor (null). */
  board(name: string | null): void;
  focusEditor(): void;
};

type Edit = { id: string | null };
const key = "narra.later.board";
const links = (text: string) =>
  [...new Set(text.split(/\s+/).filter((u) => isWebUrl(u) && /^https?:/i.test(u)))];

export class Later {
  private boards: Board[] = [];
  private selected: string | null = localStorage.getItem(key);
  private shown = false;
  private editing: Edit | null = null;
  private view: BoardView | null = null;
  private loading: Promise<void> | null = null;

  constructor(
    private el: HTMLElement,
    private host: LaterHost,
  ) {
    el.setAttribute("role", "listbox");
    this.wire();
    // Ctrl+V adds links and images while the board is showing, unless focus is in
    // something editable.
    document.addEventListener("paste", (e) => {
      if (!this.shown) return;
      const t = document.activeElement;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t?.closest(".cm-editor")) return;
      e.preventDefault();
      const images = imageFiles(e.clipboardData?.files);
      if (images.length) this.addImages(images);
      else this.add(e.clipboardData?.getData("text/plain") ?? "", "paste");
    });
  }

  get open() {
    return this.shown;
  }

  /** Reloads the boards (another window may have changed them). With `reveal`, shows the
   * selected board in the main area. */
  async show(reveal = false) {
    this.loading ??= api
      .laterList()
      .then((s) => this.set(s))
      .catch(this.host.fail)
      .finally(() => (this.loading = null));
    await this.loading;
    if (reveal) this.select(this.current()?.id ?? null, false);
  }

  focus() {
    this.show();
    const row =
      this.el.querySelector<HTMLElement>('.row[aria-selected="true"]') ??
      this.el.querySelector<HTMLElement>(".row[data-id]");
    row?.focus();
  }

  /** Puts the editor back in place of the board. */
  close() {
    if (!this.shown) return;
    this.shown = false;
    this.host.board(null);
    this.render();
  }

  /** Starts naming a new board. */
  create() {
    this.editing = { id: null };
    this.render();
  }

  private current() {
    return this.boards.find((b) => b.id === this.selected) ?? this.boards[0] ?? null;
  }

  private set(state: Boards) {
    this.boards = state.boards;
    if (!this.boards.some((b) => b.id === this.selected)) this.selected = this.boards[0]?.id ?? null;
    if (this.shown) {
      const board = this.current();
      if (board) {
        this.view!.show(board);
        this.host.board(board.name);
      } else this.close();
    }
    this.render();
  }

  private async update(request: Promise<Boards>) {
    try {
      this.set(await request);
    } catch (e) {
      this.host.fail(e);
    }
  }

  private select(id: string | null, focusBoard: boolean) {
    if (id === null) return;
    this.selected = id;
    localStorage.setItem(key, id);
    if (!this.view) {
      this.view = new BoardView({
        previews: () => this.host.previews(),
        add: (text, source) => this.add(text, source),
        addImages: (images) => this.addImages(images),
        act: (act, key, button) => this.act(act, key, button),
      });
      document.querySelector("#pane")!.append(this.view.el);
    }
    const board = this.current()!;
    this.shown = true;
    this.view.show(board);
    this.host.board(board.name);
    this.render();
    if (focusBoard) this.view.el.focus({ preventScroll: true });
  }

  private async add(text: string, source: "button" | "paste") {
    const board = this.current();
    const urls = links(text);
    if (!board) return;
    if (!urls.length) {
      if (source === "button") this.host.notify("No link on the clipboard");
      return;
    }
    const fresh = urls.filter((u) => !board.items.some((i) => itemKey(i) === u && !i.done));
    if (!fresh.length) return this.host.notify(`Already on ${board.name}`);
    await this.update(
      (async () => {
        let state!: Boards;
        for (const url of fresh) state = await api.laterAdd(board.id, url);
        return state;
      })(),
    );
  }

  /** Saves images in order; Rust checks each one's type and size. */
  private async addImages(images: Blob[]) {
    const board = this.current();
    if (!board) return;
    await this.update(
      (async () => {
        let state!: Boards;
        for (const image of images) state = await api.laterAddImage(board.id, image);
        return state;
      })(),
    );
  }

  private act(act: Act, key: string, button: HTMLElement) {
    const item = this.current()?.items.find((i) => itemKey(i) === key);
    const image = item?.kind === "image";
    if (act === "open") {
      // Images show in the app; only links go to the browser.
      if (image) this.view!.view(key).catch(this.host.fail);
      else api.openUrl(key).catch(this.host.fail);
    } else if (act === "insert") {
      if (image) this.host.insertImage(key);
      else this.host.insert(key);
    } else if (act === "done") this.update(api.laterSetDone(key, true));
    else if (act === "undo") this.update(api.laterSetDone(key, false));
    else if (act === "remove") this.update(api.laterRemove(key));
    else if (act === "move") {
      const here = this.current()?.id;
      const others = this.boards.filter((b) => b.id !== here);
      const items: MenuItem[] = others.map((b) => ({
        label: b.name,
        run: () => this.update(api.laterMove(key, b.id)),
      }));
      if (!items.length) items.push({ label: "New board", run: () => this.create() });
      const r = button.getBoundingClientRect();
      showMenu(r.left, r.bottom + 4, items, this.host.fail);
    }
  }

  private row(id: string | null) {
    return id === null ? null : this.el.querySelector<HTMLElement>(`.row[data-id="${CSS.escape(id)}"]`);
  }

  private render() {
    const frag = document.createDocumentFragment();
    const edit = this.editing;
    const input = (value: string, placeholder: string) => {
      const row = document.createElement("div");
      row.className = "row editing";
      row.style.setProperty("--depth", "0");
      const field = document.createElement("input");
      field.value = value;
      field.placeholder = placeholder;
      field.spellcheck = false;
      field.setAttribute("aria-label", placeholder);
      row.append(field);
      return row;
    };
    const focusId = this.el.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.id
      : undefined;
    for (const b of this.boards) {
      if (edit?.id === b.id) {
        frag.append(input(b.name, "Board name"));
        continue;
      }
      const row = document.createElement("div");
      row.className = "row board-row";
      row.dataset.id = b.id;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(this.shown && b.id === this.selected));
      row.style.setProperty("--depth", "0");
      row.tabIndex = -1;
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = b.name;
      row.append(name);
      const queued = b.items.filter((i) => !i.done).length;
      if (queued) {
        const count = document.createElement("span");
        count.className = "board-tally";
        count.textContent = String(queued);
        count.setAttribute("aria-label", `${queued} saved`);
        row.append(count);
      }
      frag.append(row);
    }
    if (edit?.id === null) frag.append(input("", "Board name"));
    if (!this.boards.length && !edit) {
      const hint = document.createElement("p");
      hint.className = "side-empty";
      hint.textContent = "Boards collect links to read or watch later";
      frag.append(hint);
    }
    this.el.replaceChildren(frag);
    const tab = this.row(focusId ?? null) ?? this.row(this.selected) ?? this.el.querySelector(".row[data-id]");
    if (tab instanceof HTMLElement) {
      tab.tabIndex = 0;
      if (focusId) tab.focus();
    }
    const field = this.el.querySelector<HTMLInputElement>(".editing input");
    if (field) this.edit(field);
  }

  private edit(field: HTMLInputElement) {
    field.focus();
    field.select();
    field.scrollIntoView({ block: "nearest" });
    let done = false;
    const finish = async (commit: boolean) => {
      if (done) return;
      done = true;
      const edit = this.editing!;
      this.editing = null;
      const value = field.value.trim();
      const old = this.boards.find((b) => b.id === edit.id);
      if (!commit || (edit.id !== null && (!value || value === old?.name))) {
        this.render();
        return this.row(edit.id)?.focus();
      }
      try {
        if (edit.id === null) {
          const state = await api.laterCreateBoard(value);
          this.set(state);
          const made = state.boards[state.boards.length - 1];
          this.select(made.id, true);
          this.row(made.id)?.focus();
        } else {
          this.set(await api.laterRenameBoard(edit.id, value));
          this.row(edit.id)?.focus();
        }
      } catch (e) {
        this.render();
        this.host.fail(e);
      }
    };
    field.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === "Enter") finish(true);
      else if (e.key === "Escape") finish(false);
    };
    field.onblur = () => finish(true);
  }

  private rename(id: string) {
    this.editing = { id };
    this.render();
  }

  private async remove(id: string) {
    const board = this.boards.find((b) => b.id === id);
    if (!board) return;
    const n = board.items.length;
    const ok = await this.host.confirm(
      `Delete the board “${board.name}”?`,
      n ? `Its ${n} ${n === 1 ? "link goes" : "links go"} with it.` : "It is empty.",
      "Delete board",
    );
    if (!ok) return;
    const next = this.boards[this.boards.indexOf(board) + 1] ?? this.boards[this.boards.indexOf(board) - 1];
    if (this.selected === id) this.selected = next?.id ?? null;
    await this.update(api.laterDeleteBoard(id));
    this.row(this.selected)?.focus();
  }

  private menu(x: number, y: number, id: string | null) {
    const items: MenuItem[] = [];
    if (id !== null) items.push({ label: "Open board", run: () => this.select(id, true) }, "-");
    items.push({ label: "New board", run: () => this.create() });
    if (id !== null)
      items.push(
        "-",
        { label: "Rename", keys: "F2", run: () => this.rename(id) },
        { label: "Delete board", keys: "Del", run: () => this.remove(id) },
      );
    showMenu(x, y, items, this.host.fail);
  }

  private wire() {
    const el = this.el;
    const idOf = (t: EventTarget | null) =>
      (t as Element | null)?.closest<HTMLElement>(".row[data-id]")?.dataset.id ?? null;
    el.addEventListener("click", (e) => {
      const id = idOf(e.target);
      if (id !== null) this.select(id, false);
    });
    el.addEventListener("focusin", (e) => {
      const id = idOf(e.target);
      if (id === null) return;
      for (const r of el.querySelectorAll<HTMLElement>(".row[data-id]")) r.tabIndex = r.dataset.id === id ? 0 : -1;
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const id = idOf(e.target);
      if (id !== null) this.row(id)?.focus();
      this.menu(e.clientX, e.clientY, id);
    });
    el.addEventListener("keydown", (e) => {
      const id = idOf(e.target);
      if (id === null) return;
      const rows = [...el.querySelectorAll<HTMLElement>(".row[data-id]")];
      const i = rows.findIndex((r) => r.dataset.id === id);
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
        case "Enter":
        case " ":
          e.preventDefault();
          return this.select(id, e.key === "Enter");
        case "F2":
          e.preventDefault();
          return this.rename(id);
        case "Delete":
          e.preventDefault();
          this.remove(id);
          return;
        case "Escape":
          e.preventDefault();
          return this.shown ? this.view!.el.focus() : this.host.focusEditor();
        case "ContextMenu": {
          e.preventDefault();
          const b = rows[i].getBoundingClientRect();
          return this.menu(b.left + 24, b.bottom, id);
        }
      }
    });
  }
}
