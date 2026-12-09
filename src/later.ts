// The open Later board: a .later file in the workspace, shown as a card board in place of
// the editor (see board.ts). The sidebar lists boards beside notes and opens them here.
import { api, itemKey, split, type Board } from "./api";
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
  /** A short notice; with `undo`, it carries a button (Undo, or `label`) for a while. */
  notify(text: string, undo?: () => void, label?: string): void;
  /** Shows the board view in place of the editor (the board's path), or restores the editor (null). */
  board(rel: string | null): void;
  /** Every board in the workspace, for moving items between them. */
  boards(): string[];
  /** Starts naming a new board next to `rel`. */
  newBoard(near: string): void;
};

const links = (text: string) =>
  [...new Set(text.split(/\s+/).filter((u) => isWebUrl(u) && /^https?:/i.test(u)))];

export class Later {
  private rel: string | null = null;
  private data: Board | null = null;
  private view: BoardView | null = null;
  private loads = 0;

  constructor(private host: LaterHost) {
    // Ctrl+V adds links and images while a board is showing, unless focus is in
    // something editable.
    document.addEventListener("paste", (e) => {
      if (this.rel === null) return;
      const t = document.activeElement;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t?.closest(".cm-editor")) return;
      e.preventDefault();
      const images = imageFiles(e.clipboardData?.files);
      if (images.length) this.addImages(images);
      else this.add(e.clipboardData?.getData("text/plain") ?? "", "paste");
    });
  }

  /** The board showing, or null while the editor is. */
  get current() {
    return this.rel;
  }

  /** Reads the board at `rel` and shows it in place of the editor. */
  async open(rel: string, focus = true) {
    const load = ++this.loads;
    const board = await api.boardRead(rel);
    if (load !== this.loads) return;
    this.rel = rel;
    this.set(board);
    if (focus) this.view!.el.focus({ preventScroll: true });
  }

  /** Re-reads the open board when its file changed on disk. */
  async changed(rel: string) {
    if (rel !== this.rel) return;
    const load = ++this.loads;
    try {
      const board = await api.boardRead(rel);
      if (load === this.loads && rel === this.rel) this.set(board);
    } catch {
      /* Deleted or half-written; the tree update or the next write settles it. */
    }
  }

  /** Puts the editor back in place of the board. */
  close() {
    this.loads++;
    if (this.rel === null) return;
    this.rel = null;
    this.host.board(null);
  }

  /** Follows a rename or move of the board or a folder holding it. */
  moved(from: string, to: string) {
    const r = this.rel;
    if (r === null) return;
    if (r === from) this.rel = to;
    else if (r.startsWith(from + "/")) this.rel = to + r.slice(from.length);
    else return;
    this.set(this.data!);
  }

  /** Leaves the board if it, or a folder holding it, was deleted. */
  removed(gone: string) {
    if (this.rel !== null && (this.rel === gone || this.rel.startsWith(gone + "/"))) this.close();
  }

  private set(board: Board) {
    const rel = this.rel!;
    this.data = board;
    if (!this.view) {
      this.view = new BoardView({
        previews: () => this.host.previews(),
        add: (text, source) => this.add(text, source),
        addImages: (images) => this.addImages(images),
        act: (act, key, button) => this.act(act, key, button),
      });
      document.querySelector("#pane")!.append(this.view.el);
    }
    this.view.show(rel, split(rel).name, board);
    this.host.board(rel);
  }

  /** Runs a change against the open board and shows the result, unless the user moved on. */
  private async update(change: (rel: string) => Promise<Board>) {
    const rel = this.rel;
    if (rel === null) return;
    try {
      const board = await change(rel);
      if (rel === this.rel) this.set(board);
    } catch (e) {
      this.host.fail(e);
    }
  }

  private async add(text: string, source: "button" | "paste") {
    const board = this.data;
    if (!board || this.rel === null) return;
    const urls = links(text);
    if (!urls.length) {
      if (source === "button") this.host.notify("No link on the clipboard");
      return;
    }
    const fresh = urls.filter((u) => !board.items.some((i) => itemKey(i) === u && !i.done));
    if (!fresh.length) return this.host.notify(`Already on ${split(this.rel).name}`);
    await this.update(async (rel) => {
      let state!: Board;
      for (const url of fresh) state = await api.boardAdd(rel, url);
      return state;
    });
  }

  /** Saves images in order; Rust checks each one's type and size. */
  private async addImages(images: Blob[]) {
    await this.update(async (rel) => {
      let state!: Board;
      for (const image of images) state = await api.boardAddImage(rel, image);
      return state;
    });
  }

  private act(act: Act, key: string, button: HTMLElement) {
    const item = this.data?.items.find((i) => itemKey(i) === key);
    const image = item?.kind === "image";
    if (act === "open") {
      // Images show in the app; only links go to the browser.
      if (image) this.view!.view(key).catch(this.host.fail);
      else api.openUrl(key).catch(this.host.fail);
    } else if (act === "insert") {
      if (image) this.host.insertImage(key);
      else this.host.insert(key);
    } else if (act === "done") this.update((rel) => api.boardSetDone(rel, key, true));
    else if (act === "undo") this.update((rel) => api.boardSetDone(rel, key, false));
    else if (act === "remove") this.update((rel) => api.boardRemove(rel, key));
    else if (act === "move") {
      const here = this.rel!;
      const items: MenuItem[] = this.host
        .boards()
        .filter((b) => b !== here)
        .map((b) => {
          const { folder, name } = split(b);
          return {
            label: name,
            note: folder || undefined,
            run: () => this.update((rel) => api.boardMove(rel, key, b)),
          };
        });
      if (!items.length) items.push({ label: "New board", run: () => this.host.newBoard(here) });
      const r = button.getBoundingClientRect();
      showMenu(r.left, r.bottom + 4, items, this.host.fail);
    }
  }
}
