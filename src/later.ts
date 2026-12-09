// The "Later" sidebar tab: a queue of links to read or watch later, shared by every
// workspace (~/.narra/later.json). Cards reuse the link-preview cache, so thumbnails
// are local files and nothing loads from remote sites in the webview.
import { convertFileSrc } from "@tauri-apps/api/core";
import { api, type LaterItem } from "./api";
import { isWebUrl, type Preview } from "./media";
import "./later.css";

export type LaterHost = {
  previews(): boolean;
  /** Puts the URL on its own line in the open note. */
  insert(url: string): void;
  fail(e: unknown): void;
};

const domain = (url: string) => url.replace(/^[a-z]+:\/\/(www\.)?/i, "").split(/[/?#]/)[0];
const icons = {
  open: "M9.5 2.5h4v4M13.5 2.5L7.5 8.5M11.5 9.5v3c0 .6-.4 1-1 1h-7c-.6 0-1-.4-1-1v-7c0-.6.4-1 1-1h3",
  insert: "M3 4.5h10M3 8h6M3 11.5h6M12 8.5v5M9.5 11h5",
  done: "M3 8.5l3 3 7-7",
  undo: "M5 4.5L2.5 7 5 9.5M2.5 7h7c2 0 3.5 1.5 3.5 3.5S11.5 14 9.5 14H7",
  remove: "M4 4l8 8M12 4l-8 8",
};
const previews = new Map<string, Promise<Preview>>();

export class Later {
  private items: LaterItem[] = [];
  private loaded = false;
  private showDone = false;
  private list: HTMLElement;
  private field: HTMLInputElement;

  constructor(
    private el: HTMLElement,
    private host: LaterHost,
  ) {
    el.innerHTML = `
      <form class="later-add"><input type="text" placeholder="+ Paste a link" aria-label="Save a link for later" spellcheck="false" /></form>
      <div class="later-list" tabindex="0" aria-label="Saved for later"></div>`;
    this.list = el.querySelector(".later-list")!;
    this.field = el.querySelector("input")!;
    el.querySelector("form")!.onsubmit = (e) => {
      e.preventDefault();
      const text = this.field.value;
      this.field.value = "";
      this.add(text);
    };
    // Ctrl+V anywhere in the tab queues every link on the clipboard.
    el.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (!text.split(/\s+/).some(isWebUrl)) return;
      e.preventDefault();
      this.field.value = "";
      this.add(text);
    });
    this.list.addEventListener("click", (e) => {
      const btn = (e.target as Element).closest<HTMLElement>("button[data-act]");
      const url = btn?.closest<HTMLElement>(".later-card")?.dataset.url;
      if (!btn || !url) return;
      const act = btn.dataset.act;
      if (act === "open") api.openUrl(url).catch(this.host.fail);
      else if (act === "insert") this.host.insert(url);
      else if (act === "done") this.update(api.laterSetDone(url, true));
      else if (act === "undo") this.update(api.laterSetDone(url, false));
      else if (act === "remove") this.update(api.laterRemove(url));
    });
  }

  /** Loads the queue the first time the tab is shown. */
  show() {
    if (!this.loaded) {
      this.loaded = true;
      this.update(api.laterList());
    }
  }

  focus() {
    this.show();
    this.list.focus();
  }

  private async add(text: string) {
    const urls = text.split(/\s+/).filter(isWebUrl).filter((u) => /^https?:/i.test(u));
    if (!urls.length) return;
    await this.update(
      (async () => {
        let items = this.items;
        for (const url of urls) items = await api.laterAdd(url);
        return items;
      })(),
    );
  }

  private async update(request: Promise<LaterItem[]>) {
    try {
      this.items = await request;
      this.render();
    } catch (e) {
      this.host.fail(e);
    }
  }

  private render() {
    const newest = [...this.items].sort((a, b) => b.added - a.added);
    const queued = newest.filter((i) => !i.done);
    const done = newest.filter((i) => i.done);
    const frag = document.createDocumentFragment();
    for (const item of queued) frag.append(this.card(item));
    if (!queued.length) {
      const hint = document.createElement("p");
      hint.className = "side-empty";
      hint.textContent = "Nothing saved. Paste a link here to read or watch it later.";
      frag.append(hint);
    }
    if (done.length) {
      const group = document.createElement("details");
      group.className = "later-done";
      group.open = this.showDone;
      group.ontoggle = () => (this.showDone = group.open);
      const summary = document.createElement("summary");
      summary.textContent = `Done (${done.length})`;
      group.append(summary, ...done.map((i) => this.card(i)));
      frag.append(group);
    }
    this.list.replaceChildren(frag);
  }

  private card(item: LaterItem) {
    const card = document.createElement("article");
    card.className = "later-card";
    card.dataset.url = item.url;
    card.title = item.url;
    const body = document.createElement("div");
    body.className = "later-body";
    const title = document.createElement("span");
    title.className = "later-title";
    title.textContent = item.url;
    const meta = document.createElement("span");
    meta.className = "later-meta";
    meta.textContent = domain(item.url);
    body.append(title, meta);
    const actions = document.createElement("div");
    actions.className = "later-actions";
    const button = (act: keyof typeof icons, label: string) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "icon";
      b.dataset.act = act;
      b.title = label;
      b.setAttribute("aria-label", label);
      b.innerHTML = `<svg viewBox="0 0 16 16"><path d="${icons[act]}"/></svg>`;
      return b;
    };
    actions.append(
      button("open", "Open in browser"),
      button("insert", "Insert into note"),
      item.done ? button("undo", "Move back to queue") : button("done", "Mark done"),
      button("remove", "Remove"),
    );
    card.append(body, actions);
    if (this.host.previews()) {
      let preview = previews.get(item.url);
      if (!preview) previews.set(item.url, (preview = api.linkPreview(item.url)));
      preview.then((p) => this.fill(card, title, meta, p)).catch(() => {});
    }
    return card;
  }

  private fill(card: HTMLElement, title: HTMLElement, meta: HTMLElement, p: Preview) {
    if (!p.ok) return;
    card.classList.add(p.kind);
    title.textContent = p.title ?? p.description ?? p.url;
    meta.textContent = [p.site, p.author].filter(Boolean).join(" · ") || domain(p.url);
    const badge = document.createElement("span");
    badge.className = "later-kind";
    badge.textContent = p.kind;
    meta.after(badge);
    if (p.image) {
      const thumb = document.createElement("div");
      thumb.className = "later-thumb";
      const img = document.createElement("img");
      img.alt = "";
      img.draggable = false;
      img.src = convertFileSrc(p.image);
      thumb.append(img);
      card.prepend(thumb);
    }
  }
}
