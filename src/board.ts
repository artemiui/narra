// The board view: one Later board (a .later file in the workspace) laid out as a masonry of link and image cards in place
// of the editor. Link cards reuse the link-preview cache and image cards show the stored
// copy, so everything is a local file and nothing loads from remote sites in the webview.
// Previews are fetched only for cards near the viewport, a few at a time; card nodes are
// kept across renders so images never reload.
import { convertFileSrc } from "@tauri-apps/api/core";
import { api, itemKey, type Board, type LaterItem } from "./api";
import type { Preview } from "./media";

export type Act = "open" | "insert" | "move" | "done" | "undo" | "remove";
export type BoardHost = {
  previews(): boolean;
  /** Saves every web link in `text` to the board. */
  add(text: string, source: "button" | "paste"): void;
  /** Saves pasted or dropped images to the board. */
  addImages(images: Blob[]): void;
  act(act: Act, key: string, button: HTMLElement): void;
};

export const domain = (url: string) => url.replace(/^[a-z]+:\/\/(www\.)?/i, "").split(/[/?#]/)[0];
/** Portrait short videos, matching `preview::is_reel`, so cards get their shape before any preview. */
function isReel(url: string) {
  const m = /^https?:\/\/([^/?#]+)([^?#]*)/i.exec(url.trim());
  if (!m) return false;
  const host = m[1].toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
  const path = m[2].toLowerCase();
  if (host === "instagram.com") return ["/reel/", "/reels/", "/p/"].some((p) => path.includes(p));
  if (host === "youtube.com") return path.startsWith("/shorts/");
  if (host === "tiktok.com") return path.includes("/video/");
  return false;
}

const paths: Record<Act, string> = {
  open: "M9.5 2.5h4v4M13.5 2.5L7.5 8.5M11.5 9.5v3c0 .6-.4 1-1 1h-7c-.6 0-1-.4-1-1v-7c0-.6.4-1 1-1h3",
  insert: "M3 4.5h10M3 8h6M3 11.5h6M12 8.5v5M9.5 11h5",
  move: "M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1V12c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1zM6.5 9h4M9 7l2 2-2 2",
  done: "M3 8.5l3 3 7-7",
  undo: "M5 4.5L2.5 7 5 9.5M2.5 7h7c2 0 3.5 1.5 3.5 3.5S11.5 14 9.5 14H7",
  remove: "M4 4l8 8M12 4l-8 8",
};
const expand = "M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9 7M2.5 13.5L7 9";
const labels: Record<Act, string> = {
  open: "Open in browser",
  insert: "Insert into note",
  move: "Move to board",
  done: "Mark done",
  undo: "Mark not done",
  remove: "Remove",
};
const svg = (d: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;

// Shared preview requests, at most four in flight.
const previews = new Map<string, Promise<Preview>>();
const waiting: (() => void)[] = [];
let running = 0;
function preview(url: string) {
  let p = previews.get(url);
  if (!p) {
    p = new Promise<void>((go) => (running < 4 ? (running++, go()) : waiting.push(go)))
      .then(() => api.linkPreview(url))
      .finally(() => {
        const next = waiting.shift();
        if (next) next();
        else running--;
      });
    previews.set(url, p);
  }
  return p;
}

// Saved images are local files in one folder, asked for once.
let imagesDir: Promise<string> | null = null;
async function imageSrc(file: string) {
  const dir = await (imagesDir ??= api.laterImages());
  return convertFileSrc(dir + (dir.includes("\\") ? "\\" : "/") + file);
}

/** Image files and blobs among clipboard or dropped files. */
export const imageFiles = (list: FileList | null | undefined) =>
  [...(list ?? [])].filter((f) => f.type.startsWith("image/"));

/** Shortest-column masonry. Heights are estimated from each card's shape, so placing
 * cards never reads layout; columns are rebuilt only when the order or count changes. */
class Masonry {
  private cards: { node: HTMLElement; h: number }[] = [];
  private cols = 0;
  private key = "";
  private observer: ResizeObserver;

  constructor(private el: HTMLElement) {
    this.observer = new ResizeObserver(([e]) => {
      // A hidden board measures zero wide; keep its columns until it shows again.
      if (!e.contentRect.width) return;
      const cols = Math.max(1, Math.floor((e.contentRect.width + 16) / (236 + 16)));
      if (cols !== this.cols) {
        this.cols = cols;
        this.layout(true);
      }
    });
    this.observer.observe(el);
  }

  set(cards: { node: HTMLElement; h: number }[]) {
    this.cards = cards;
    this.layout(false);
  }

  private layout(force: boolean) {
    const key = this.cols + ":" + this.cards.map((c) => c.node.dataset.key).join("\n");
    if (!this.cols || (!force && key === this.key)) return;
    this.key = key;
    const cols = Array.from({ length: this.cols }, () => {
      const col = document.createElement("div");
      col.className = "pin-col";
      return { col, h: 0 };
    });
    for (const c of this.cards) {
      const short = cols.reduce((a, b) => (b.h < a.h ? b : a));
      short.col.append(c.node);
      short.h += c.h;
    }
    this.el.replaceChildren(...cols.map((c) => c.col));
  }
}

export class BoardView {
  readonly el: HTMLElement;
  private name: HTMLElement;
  private count: HTMLElement;
  private empty: HTMLElement;
  private queue: Masonry;
  private done: HTMLDetailsElement;
  private doneGrid: Masonry;
  private doneSummary: HTMLElement;
  private lightbox: HTMLDialogElement;
  private cards = new Map<string, HTMLElement>();
  private board: Board | null = null;
  private rel: string | null = null;
  private title = "";
  private seen = new Set<string>();
  private lazy: IntersectionObserver;

  constructor(private host: BoardHost) {
    const el = (this.el = document.createElement("section"));
    el.id = "board";
    el.tabIndex = -1;
    el.setAttribute("aria-label", "Board");
    el.innerHTML = `
      <div class="board-bar">
        <h1 class="board-name"></h1>
        <span class="board-count"></span>
        <button class="board-add" type="button" title="Paste link or image (Ctrl+V)">
          ${svg("M8 3.5v9M3.5 8h9")}<span>Paste</span>
        </button>
      </div>
      <div class="board-empty" hidden>
        <span class="board-empty-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 3.5h11a1 1 0 0 1 1 1v16l-6.5-4.2-6.5 4.2v-16a1 1 0 0 1 1-1z"/></svg></span>
        <p class="board-empty-title">Nothing saved yet</p>
        <p>Copy a link or an image, then press <kbd>Ctrl+V</kbd></p>
      </div>
      <div class="pins" aria-label="Saved items"></div>
      <details class="board-done"><summary></summary><div class="pins"></div></details>
      <dialog class="lightbox" aria-label="Image"><img alt="" /></dialog>`;
    this.name = el.querySelector(".board-name")!;
    this.count = el.querySelector(".board-count")!;
    this.empty = el.querySelector(".board-empty")!;
    const [queue, done] = el.querySelectorAll<HTMLElement>(".pins");
    this.queue = new Masonry(queue);
    this.doneGrid = new Masonry(done);
    this.done = el.querySelector("details")!;
    this.doneSummary = el.querySelector("summary")!;
    this.done.ontoggle = () => this.render();
    // A modal dialog closes on Esc by itself; a click anywhere closes it too.
    this.lightbox = el.querySelector("dialog")!;
    this.lightbox.onclick = () => this.lightbox.close();
    this.lightbox.onclose = () => this.lightbox.querySelector("img")!.removeAttribute("src");
    this.lazy = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          this.lazy.unobserve(e.target);
          this.fill(e.target as HTMLElement);
        }
      },
      { root: el, rootMargin: "600px 0px" },
    );
    el.querySelector<HTMLElement>(".board-add")!.onclick = () => this.pasteFromClipboard();
    el.addEventListener("click", (e) => {
      const target = e.target as Element;
      const card = target.closest<HTMLElement>(".pin");
      const key = card?.dataset.key;
      if (!key) return;
      const btn = target.closest<HTMLElement>("button[data-act]");
      if (btn) host.act(btn.dataset.act as Act, key, btn);
      else if (card.classList.contains("image") && target.closest(".pin-thumb")) host.act("open", key, card);
    });
    // Dropped image files are saved like pasted ones.
    const files = (e: DragEvent) => e.dataTransfer?.types.includes("Files");
    el.addEventListener("dragover", (e) => {
      if (!files(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = "copy";
      el.classList.add("dropping");
    });
    el.addEventListener("dragleave", (e) => {
      if (!el.contains(e.relatedTarget as Node | null)) el.classList.remove("dropping");
    });
    el.addEventListener("drop", (e) => {
      el.classList.remove("dropping");
      if (!files(e)) return;
      e.preventDefault();
      const images = imageFiles(e.dataTransfer!.files);
      if (images.length) host.addImages(images);
    });
  }

  /** The button: an image on the clipboard wins over text. */
  private async pasteFromClipboard() {
    const images: Blob[] = [];
    let text = "";
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((t) => t.startsWith("image/"));
        if (type) images.push(await item.getType(type));
        else if (item.types.includes("text/plain"))
          text += (await (await item.getType("text/plain")).text()) + "\n";
      }
    } catch {
      /* An unreadable clipboard counts as having nothing on it. */
    }
    if (images.length) this.host.addImages(images);
    else this.host.add(text, "button");
  }

  /** Shows a saved image over the board until Esc or a click. */
  async view(file: string) {
    const img = this.lightbox.querySelector("img")!;
    img.src = await imageSrc(file);
    if (!this.lightbox.open) this.lightbox.showModal();
  }

  /** Shows the board file `rel`, titled `name`, reusing card nodes for items that were
   * already on screen. */
  show(rel: string, name: string, board: Board) {
    const switched = rel !== this.rel;
    this.rel = rel;
    this.title = name;
    this.board = board;
    if (switched) {
      this.seen = new Set(board.items.map(itemKey));
      this.done.open = false;
      this.el.scrollTop = 0;
    }
    this.render();
  }

  private render() {
    const board = this.board;
    if (!board) return;
    const newest = [...board.items].sort((a, b) => b.added - a.added);
    const queued = newest.filter((i) => !i.done);
    const done = newest.filter((i) => i.done);
    this.name.textContent = this.title;
    this.count.textContent = queued.length ? `${queued.length} saved` : "";
    this.empty.hidden = queued.length > 0;
    this.done.hidden = !done.length;
    this.doneSummary.textContent = `Done · ${done.length}`;
    const live = new Set<string>();
    const cards = (items: LaterItem[]) =>
      items.map((item) => {
        live.add(itemKey(item));
        return { node: this.card(item), h: this.estimate(item) };
      });
    this.queue.set(cards(queued));
    // Done cards are built only while the section is open.
    this.doneGrid.set(this.done.open ? cards(done) : []);
    for (const [key, node] of this.cards)
      if (!live.has(key)) {
        this.lazy.unobserve(node);
        this.cards.delete(key);
      }
    for (const i of board.items) this.seen.add(itemKey(i));
  }

  /** Relative card height per unit of column width. */
  private estimate(item: LaterItem) {
    if (item.kind === "image") return ratio(item);
    const card = this.cards.get(item.url);
    const kind = card?.dataset.kind;
    const bare = card?.classList.contains("bare") || !this.host.previews();
    if (bare) return 0.42;
    return (kind ? kind === "reel" : isReel(item.url)) ? 4 / 3 + 0.3 : 9 / 16 + 0.3;
  }

  private card(item: LaterItem) {
    const key = itemKey(item);
    let card = this.cards.get(key);
    if (!card) {
      card = document.createElement("article");
      card.className = "pin";
      card.dataset.key = key;
      if (!this.seen.has(key)) {
        card.classList.add("fresh");
        card.addEventListener("animationend", () => card!.classList.remove("fresh"), { once: true });
      }
      if (item.kind === "image") this.imageCard(card, item);
      else this.linkCard(card, item.url);
      const actions = document.createElement("div");
      actions.className = "pin-actions";
      for (const act of ["open", "insert", "move", "done", "remove"] as const) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "icon";
        b.dataset.act = act;
        actions.append(b);
      }
      card.append(actions);
      this.cards.set(key, card);
    }
    card.classList.toggle("done", item.done);
    const toggle = card.querySelector<HTMLElement>('[data-act="done"],[data-act="undo"]')!;
    const act: Act = item.done ? "undo" : "done";
    if (toggle.dataset.act !== act || !toggle.firstChild) {
      const image = item.kind === "image";
      for (const b of card.querySelectorAll<HTMLElement>(".pin-actions button")) {
        if (b === toggle) b.dataset.act = act;
        const a = b.dataset.act as Act;
        const label = image && a === "open" ? "View image" : labels[a];
        b.title = label;
        b.setAttribute("aria-label", label);
        b.innerHTML = svg(image && a === "open" ? expand : paths[a]);
      }
    }
    return card;
  }

  private imageCard(card: HTMLElement, item: LaterItem & { kind: "image" }) {
    card.classList.add("image");
    const thumb = document.createElement("div");
    thumb.className = "pin-thumb";
    thumb.style.aspectRatio = String(1 / ratio(item));
    const img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    img.loading = "lazy";
    img.decoding = "async";
    img.onload = () => img.classList.add("in");
    imageSrc(item.file).then((src) => (img.src = src));
    thumb.append(img);
    card.append(thumb);
  }

  private linkCard(card: HTMLElement, url: string) {
    if (isReel(url)) card.classList.add("reel");
    if (this.host.previews()) {
      const thumb = document.createElement("div");
      thumb.className = "pin-thumb";
      card.append(thumb);
      this.lazy.observe(card);
    } else card.classList.add("bare");
    const body = document.createElement("div");
    body.className = "pin-body";
    const title = document.createElement("span");
    title.className = "pin-title";
    title.textContent = url.replace(/^https?:\/\/(www\.)?/i, "");
    title.title = url;
    const site = document.createElement("span");
    site.className = "pin-site";
    site.textContent = domain(url);
    body.append(title, site);
    card.append(body);
  }

  private async fill(card: HTMLElement) {
    let p: Preview;
    try {
      p = await preview(card.dataset.key!);
    } catch {
      return card.classList.add("bare");
    }
    const thumb = card.querySelector(".pin-thumb");
    if (!p.ok) {
      thumb?.remove();
      card.classList.add("bare");
      return;
    }
    card.dataset.kind = p.kind;
    card.classList.toggle("reel", p.kind === "reel");
    const title = card.querySelector(".pin-title")!;
    title.textContent = p.title ?? p.description ?? p.url;
    card.querySelector(".pin-site")!.textContent =
      [p.site ?? domain(p.url), p.author].filter(Boolean).join(" · ");
    if (p.kind === "video" || p.kind === "reel") card.classList.add("playable");
    if (p.image && thumb) {
      const img = document.createElement("img");
      img.alt = "";
      img.draggable = false;
      img.loading = "lazy";
      img.decoding = "async";
      img.onload = () => {
        // A landscape thumbnail of a portrait video has bars baked in; zoom to the 9:16 frame.
        if (card.classList.contains("reel") && img.naturalWidth > img.naturalHeight) {
          img.classList.add("boxed");
          img.style.width = (img.naturalWidth / img.naturalHeight) * (16 / 9) * 100 + "%";
        }
        img.classList.add("in");
      };
      img.src = convertFileSrc(p.image);
      thumb.append(img);
    } else {
      thumb?.remove();
      card.classList.add("bare");
    }
  }
}

/** Height per unit of width for an image card: its natural shape, kept between a wide
 * banner and a tall strip so one odd image can't take over a column. Square when unknown. */
function ratio(item: { w: number; h: number }) {
  return item.w && item.h ? Math.min(3, Math.max(0.25, item.h / item.w)) : 1;
}
