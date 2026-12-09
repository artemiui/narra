// Images, Markdown links, bare URLs and link-preview cards in the editor, plus pasting and
// dropping images and notes. Everything remote goes through Rust's cache; the webview
// only loads local files (asset protocol), so writing never contacts other sites.
import type { Range } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { convertFileSrc } from "@tauri-apps/api/core";
import { refreshLinks } from "./links";

export type Preview = {
  url: string;
  kind: "video" | "reel" | "post" | "page";
  title: string | null;
  description: string | null;
  site: string | null;
  author: string | null;
  image: string | null;
  ok: boolean;
};

export type MediaHost = {
  /** Whether link previews (fetching page metadata) are enabled. */
  previews(): boolean;
  /** Absolute folder of the open note, for resolving relative image paths. */
  noteDir(): string | null;
  preview(url: string): Promise<Preview>;
  cachedImage(url: string): Promise<string>;
  openUrl(url: string): unknown;
  /** Follows a relative link such as `other.md` or `../notes/x.md#Heading`. */
  openRelative(target: string): unknown;
  /** Saves an image beside the notes and returns its Markdown path. */
  saveImage(file: File): Promise<string>;
  /** Link text for a note dragged in from the sidebar. */
  linkFor(rel: string): string;
  fail(e: unknown): void;
};

/** Short, portrait videos show like videos in notes. */
const kindOf = (p: Preview) => (p.kind === "reel" ? "video" : p.kind);
export const isWebUrl = (s: string) => /^(https?:\/\/|mailto:)\S+$/i.test(s.trim());
const domain = (url: string) => url.replace(/^[a-z]+:\/\/(www\.)?/i, "").split(/[/?#]/)[0];

// Results are shared across widgets and redraws, so cards and images never flicker.
const previews = new Map<string, Promise<Preview>>();
const sources = new Map<string, Promise<string>>();

function joinPath(dir: string, rel: string) {
  const sep = dir.includes("\\") ? "\\" : "/";
  const parts = dir.split(/[\\/]/);
  for (const part of rel.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join(sep);
}

function imageSource(src: string, host: MediaHost) {
  const key = (host.noteDir() ?? "") + "|" + src;
  let found = sources.get(key);
  if (!found) {
    if (/^data:image\//i.test(src)) found = Promise.resolve(src);
    else if (/^https?:\/\//i.test(src))
      found = host.previews()
        ? host.cachedImage(src).then((p) => convertFileSrc(p))
        : Promise.reject(new Error("Remote images load when link previews are on"));
    else {
      const dir = host.noteDir();
      found = dir
        ? Promise.resolve(convertFileSrc(joinPath(dir, decodeURI(src.split(/[?#]/)[0]))))
        : Promise.reject(new Error("Save the note to show relative images"));
    }
    sources.set(key, found);
  }
  return found;
}

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly host: MediaHost,
  ) {
    super();
  }
  eq(other: ImageWidget) {
    return other.src === this.src && other.alt === this.alt;
  }
  toDOM(view: EditorView) {
    return imageNode(this.src, this.alt, this.host, () => view.requestMeasure());
  }
  ignoreEvent() {
    return false; // a click places the cursor, revealing the Markdown to edit
  }
}

/** An image from a note, loaded through the cache or the asset protocol. */
export function imageNode(src: string, alt: string, host: MediaHost, measure: () => void = () => {}) {
  const wrap = document.createElement("span");
  wrap.className = "cm-image";
  const img = document.createElement("img");
  img.alt = alt;
  img.draggable = false;
  img.onload = measure;
  const broken = (why: string) => {
    wrap.classList.add("cm-image-broken");
    wrap.textContent = (alt ? alt + " · " : "") + why;
    measure();
  };
  img.onerror = () => broken("image not found");
  imageSource(src, host).then(
    (url) => (img.src = url),
    (e) => broken(e instanceof Error ? e.message : String(e)),
  );
  wrap.append(img);
  return wrap;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string | null) {
  const node = document.createElement(tag);
  node.className = cls;
  if (text) node.textContent = text;
  return node;
}

function fillCard(card: HTMLElement, p: Preview, measure: () => void) {
  card.className = "cm-embed " + (p.ok ? kindOf(p) : "plain");
  card.replaceChildren();
  const body = el("span", "cm-embed-body");
  const site = el("span", "cm-embed-site", [p.site, p.kind === "post" ? null : p.author].filter(Boolean).join(" · ") || domain(p.url));
  if (!p.ok) body.append(site, el("span", "cm-embed-url", p.url));
  else if (p.kind === "post") body.append(el("span", "cm-embed-title", p.author ?? p.site), el("span", "cm-embed-text", p.description), site);
  else {
    body.append(site, el("span", "cm-embed-title", p.title));
    if (p.description) body.append(el("span", "cm-embed-desc", p.description));
  }
  let thumb: HTMLElement | null = null;
  if (p.ok && p.image) {
    thumb = el("span", "cm-embed-thumb");
    const img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    img.onload = measure;
    img.src = convertFileSrc(p.image);
    thumb.append(img);
    if (kindOf(p) === "video") thumb.append(el("span", "cm-embed-play"));
  }
  // Videos lead with a large thumbnail; pages keep a small one at the side.
  if (thumb && kindOf(p) === "video") card.append(thumb, body);
  else card.append(body, ...(thumb ? [thumb] : []));
  measure();
}

/** A link-preview card for a URL on a line of its own; `extra` stays on top of it. */
export function cardNode(url: string, host: MediaHost, measure: () => void = () => {}, extra?: HTMLElement) {
  const card = el("span", "cm-embed loading");
  card.setAttribute("role", "link");
  card.title = url;
  card.append(el("span", "cm-embed-body"));
  card.querySelector(".cm-embed-body")!.append(el("span", "cm-embed-site", domain(url)), el("span", "cm-embed-url", url));
  if (extra) card.append(extra);
  card.onclick = () => host.openUrl(url);
  let preview = previews.get(url);
  if (!preview) previews.set(url, (preview = host.preview(url)));
  preview.then(
    (p) => {
      fillCard(card, p, measure);
      if (extra) card.append(extra);
    },
    () => card.classList.replace("loading", "plain"),
  );
  return card;
}

class EmbedWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly host: MediaHost,
  ) {
    super();
  }
  eq(other: EmbedWidget) {
    return other.url === this.url;
  }
  toDOM(view: EditorView) {
    let card: HTMLElement;
    const edit = el("button", "cm-embed-edit", "Edit");
    edit.type = "button";
    edit.title = "Edit link";
    edit.onmousedown = (e) => e.preventDefault();
    edit.onclick = (e) => {
      e.stopPropagation();
      const pos = view.posAtDOM(card);
      view.dispatch({ selection: { anchor: pos + this.url.length } });
      view.focus();
    };
    card = cardNode(this.url, this.host, () => view.requestMeasure(), edit);
    return card;
  }
  ignoreEvent() {
    return true;
  }
}

/** The URL a link-like syntax node points to, or null. */
function urlOf(state: EditorView["state"], node: { name: string; from: number; to: number; node: { getChild(n: string): { from: number; to: number } | null } }) {
  if (node.name === "URL") return state.sliceDoc(node.from, node.to);
  const url = node.node.getChild("URL");
  return url ? state.sliceDoc(url.from, url.to) : null;
}

function decorate(view: EditorView, host: MediaHost): DecorationSet {
  const out: Range<Decoration>[] = [];
  const state = view.state,
    sel = state.selection.main;
  const touches = (from: number, to: number) => sel.from <= to && sel.to >= from;
  const hide = Decoration.replace({});
  for (const { from, to } of view.visibleRanges)
    syntaxTree(state).iterate({
      from,
      to,
      enter(n) {
        if (n.name === "Image") {
          const src = urlOf(state, n);
          if (src && !touches(n.from, n.to)) {
            const alt = /^!\[([^\]]*)\]/.exec(state.sliceDoc(n.from, n.to))?.[1] ?? "";
            out.push(Decoration.replace({ widget: new ImageWidget(src, alt, host) }).range(n.from, n.to));
          }
          return false;
        }
        if (n.name === "Link") {
          const href = urlOf(state, n);
          const marks = n.node.getChildren("LinkMark");
          const close = marks.find((m) => state.sliceDoc(m.from, m.to) === "]");
          if (!href || !close) return false;
          const mark = Decoration.mark({ class: "cm-link", attributes: { title: href + " (Ctrl+click)" } });
          if (touches(n.from, n.to)) {
            out.push(Decoration.mark({ class: "cm-link-syntax" }).range(close.from, n.to));
            if (close.from > n.from + 1) out.push(mark.range(n.from + 1, close.from));
          } else if (close.from > n.from + 1) {
            out.push(hide.range(n.from, n.from + 1), mark.range(n.from + 1, close.from), hide.range(close.from, n.to));
          }
          return false;
        }
        if (n.name === "Autolink") {
          const url = n.node.getChild("URL");
          if (url) out.push(Decoration.mark({ class: "cm-link" }).range(url.from, url.to));
          return false;
        }
        if (n.name === "URL") {
          const url = state.sliceDoc(n.from, n.to);
          const line = state.doc.lineAt(n.from);
          const alone = line.text.trim() === url && /^https?:\/\//i.test(url);
          if (alone && host.previews() && !touches(line.from, line.to))
            out.push(Decoration.replace({ widget: new EmbedWidget(url, host) }).range(n.from, n.to));
          else out.push(Decoration.mark({ class: "cm-link", attributes: { title: "Ctrl+click to open" } }).range(n.from, n.to));
        }
      },
    });
  return Decoration.set(out, true);
}

/** Live-preview rendering of images, links and embeds. */
export function mediaPreview(host: MediaHost) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = decorate(view, host);
      }
      update(u: ViewUpdate) {
        if (
          u.docChanged ||
          u.viewportChanged ||
          u.selectionSet ||
          syntaxTree(u.startState) !== syntaxTree(u.state) ||
          u.transactions.some((t) => t.effects.some((e) => e.is(refreshLinks)))
        )
          this.decorations = decorate(u.view, host);
      }
    },
    { decorations: (v) => v.decorations },
  );
}

function stamp() {
  const d = new Date(),
    p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Saves images and inserts each as its own `![](path)` line at `pos`. */
export async function insertImages(view: EditorView, files: File[], pos: number, host: MediaHost) {
  try {
    const links: string[] = [];
    for (const file of files) {
      const named = /^image\.\w+$/i.test(file.name) || !file.name ? new File([file], `pasted-${stamp()}.${file.type.split("/")[1] || "png"}`, { type: file.type }) : file;
      links.push(await host.saveImage(named));
    }
    const line = view.state.doc.lineAt(pos);
    const before = pos > line.from && line.text.slice(0, pos - line.from).trim() ? "\n" : "";
    const after = pos < line.to ? "\n" : "";
    const insert = before + links.map((l) => `![](${l.replace(/ /g, "%20")})`).join("\n") + after;
    view.dispatch({ changes: { from: pos, insert }, selection: { anchor: pos + insert.length }, userEvent: "input.paste" });
  } catch (e) {
    host.fail(e);
  }
}

const images = (list: FileList | undefined | null) => [...(list ?? [])].filter((f) => f.type.startsWith("image/"));

/** Link following, pasting and dropping; active in both live preview and raw mode. */
export function media(host: MediaHost) {
  return EditorView.domEventHandlers({
    mousedown(e, view) {
      if (!(e.ctrlKey || e.metaKey) || e.button !== 0) return false;
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos === null) return false;
      for (let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(view.state).resolveInner(pos, -1); n; n = n.parent) {
        if (!/^(Link|URL|Autolink|Image)$/.test(n.name)) continue;
        const href = urlOf(view.state, n);
        if (!href) return false;
        e.preventDefault();
        if (isWebUrl(href)) host.openUrl(href);
        else if (!/^[a-z]+:/i.test(href)) host.openRelative(decodeURI(href));
        return true;
      }
      return false;
    },
    paste(e, view) {
      const files = images(e.clipboardData?.files);
      if (files.length) {
        e.preventDefault();
        insertImages(view, files, view.state.selection.main.from, host);
        return true;
      }
      const text = e.clipboardData?.getData("text/plain").trim() ?? "";
      const { from, to } = view.state.selection.main;
      const selected = view.state.sliceDoc(from, to);
      if (isWebUrl(text) && selected && !selected.includes("\n") && !isWebUrl(selected)) {
        e.preventDefault();
        view.dispatch({
          changes: { from, to, insert: `[${selected}](${text})` },
          selection: { anchor: from + selected.length + text.length + 4 },
          userEvent: "input.paste",
        });
        return true;
      }
      return false;
    },
    dragover(e) {
      const types = e.dataTransfer?.types ?? [];
      if (!types.includes("Files") && !types.includes("application/x-narra-note")) return false;
      e.preventDefault();
      e.dataTransfer!.dropEffect = "copy";
      return true;
    },
    drop(e, view) {
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? view.state.selection.main.head;
      const note = e.dataTransfer?.getData("application/x-narra-note");
      if (note) {
        e.preventDefault();
        const insert = `[[${host.linkFor(note)}]]`;
        view.dispatch({ changes: { from: pos, insert }, selection: { anchor: pos + insert.length }, userEvent: "input.drop" });
        view.focus();
        return true;
      }
      const files = images(e.dataTransfer?.files);
      if (!files.length) return false;
      e.preventDefault();
      insertImages(view, files, pos, host);
      return true;
    },
  });
}
