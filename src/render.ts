// Static rendering of a cell's Markdown for the stream: the same math, wiki links, images
// and link cards the editor's live preview draws, without an editor per cell.
import { Marked, type Tokens } from "marked";
import katex from "katex";
import { cardNode, imageNode, isWebUrl, type MediaHost } from "./media";
import { resolver, type LinkHost } from "./links";

export type RenderHost = { media: MediaHost; links: LinkHost };

/** Marks the placeholders this module emits, so raw HTML in a note can't pose as one. */
const nonce = crypto.randomUUID().slice(0, 8);
const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const text = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

const md = new Marked({ gfm: true, breaks: true });
md.use({
  extensions: [
    {
      name: "mathBlock",
      level: "block",
      start: (src: string) => src.match(/^ {0,3}\$\$/m)?.index,
      tokenizer(src: string) {
        const m = /^ {0,3}\$\$([\s\S]+?)\$\$[ \t]*(?:\n|$)/.exec(src);
        if (m) return { type: "mathBlock", raw: m[0], tex: m[1].trim(), display: true };
      },
      renderer: (t) => `<div class="math" data-n="${nonce}" data-display="1" data-tex="${attr(t.tex)}"></div>`,
    },
    {
      name: "math",
      level: "inline",
      start: (src: string) => src.indexOf("$"),
      tokenizer(src: string) {
        const block = /^\$\$([\s\S]+?)\$\$/.exec(src);
        if (block) return { type: "math", raw: block[0], tex: block[1].trim(), display: true };
        const inline = /^\$(?!\$)((?:\\[^\n]|[^\\$\n])+?)\$/.exec(src);
        if (inline) return { type: "math", raw: inline[0], tex: inline[1], display: false };
      },
      renderer: (t) =>
        `<span class="math" data-n="${nonce}"${t.display ? ' data-display="1"' : ""} data-tex="${attr(t.tex)}"></span>`,
    },
    {
      name: "wikilink",
      level: "inline",
      start: (src: string) => src.indexOf("[["),
      tokenizer(src: string) {
        const m = /^!?\[\[([^[\]\n]+?)\]\]/.exec(src);
        if (!m) return;
        const inner = m[1],
          pipe = inner.indexOf("|"),
          hash = inner.indexOf("#");
        const end = Math.min(...[pipe, hash].filter((i) => i >= 0), inner.length);
        const target = inner.slice(0, end).trim();
        const heading = hash >= 0 && (pipe < 0 || hash < pipe) ? inner.slice(hash + 1, pipe < 0 ? undefined : pipe).trim() : "";
        const label = pipe >= 0 ? inner.slice(pipe + 1) : inner;
        return { type: "wikilink", raw: m[0], target, heading, label };
      },
      renderer: (t) =>
        `<a class="cm-wikilink" data-n="${nonce}" data-target="${attr(t.target)}" data-heading="${attr(t.heading)}">${text(t.label)}</a>`,
    },
  ],
  renderer: {
    image({ href, text: alt }: Tokens.Image) {
      return `<span class="cm-image" data-n="${nonce}" data-src="${attr(href)}" data-alt="${attr(alt)}"></span>`;
    },
    paragraph({ text: body }: Tokens.Paragraph) {
      const url = body.trim();
      if (/^https?:\/\/\S+$/i.test(url)) return `<div class="card" data-n="${nonce}" data-url="${attr(url)}"></div>\n`;
      return false;
    },
  },
});

const allowed = new Set(
  "P H1 H2 H3 H4 H5 H6 UL OL LI STRONG EM DEL S PRE CODE BLOCKQUOTE HR BR A TABLE THEAD TBODY TR TD TH SPAN DIV INPUT".split(" "),
);

/** Keeps the tags Markdown produces and drops every attribute but a safe few. */
function sanitize(root: HTMLElement) {
  for (const el of [...root.querySelectorAll("*")]) {
    if (!allowed.has(el.tagName) || (el.tagName === "INPUT" && el.getAttribute("type") !== "checkbox")) {
      el.replaceWith(document.createTextNode(el.textContent || ""));
      continue;
    }
    const ours = el.getAttribute("data-n") === nonce;
    for (const a of [...el.attributes]) {
      const keep =
        (ours && (a.name === "class" || a.name.startsWith("data-"))) ||
        (el.tagName === "A" && a.name === "href") ||
        (el.tagName === "INPUT" && (a.name === "type" || a.name === "checked")) ||
        ((el.tagName === "TD" || el.tagName === "TH") && a.name === "align");
      if (!keep) el.removeAttribute(a.name);
    }
    if (el.tagName === "INPUT") el.setAttribute("disabled", "");
    if ((el.tagName === "SPAN" || el.tagName === "DIV") && !ours && !el.attributes.length) {
      // Plain wrappers from raw HTML add nothing; keep their contents only.
      el.replaceWith(...el.childNodes);
    }
  }
}

/** Renders a cell's Markdown into `into`, replacing its contents. */
export function renderMarkdown(body: string, into: HTMLElement, host: RenderHost) {
  into.innerHTML = md.parse(body, { async: false }) as string;
  sanitize(into);
  const { resolve } = resolver(host.links.notes());
  const from = host.links.current() ?? "";
  for (const el of into.querySelectorAll<HTMLElement>("[data-n]")) {
    const d = el.dataset;
    if (el.classList.contains("math")) {
      const display = d.display === "1";
      try {
        katex.render(d.tex ?? "", el, { displayMode: display, throwOnError: true, trust: false });
      } catch {
        el.className = "raw";
        el.textContent = d.tex ?? "";
      }
    } else if (el.classList.contains("cm-wikilink")) {
      const target = d.target ?? "",
        heading = d.heading || null;
      el.classList.toggle("cm-wikilink-missing", target !== "" && !resolve(target, from));
      el.title = target ? `Open ${target}` : heading ? `Go to ${heading}` : "";
      el.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        Promise.resolve(host.links.follow(target, heading)).catch(host.media.fail);
      };
    } else if (el.classList.contains("cm-image")) {
      el.replaceWith(imageNode(d.src ?? "", d.alt ?? "", host.media));
    } else if (el.classList.contains("card")) {
      const url = d.url ?? "";
      if (host.media.previews()) {
        const card = cardNode(url, host.media);
        card.classList.add("block");
        el.replaceWith(card);
      } else {
        const a = document.createElement("a");
        a.href = url;
        a.textContent = url;
        const p = document.createElement("p");
        p.append(a);
        el.replaceWith(p);
      }
    }
    el.removeAttribute("data-n");
  }
  for (const a of into.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const href = a.getAttribute("href")!;
    a.className = "cm-link";
    a.title = href;
    a.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (isWebUrl(href)) host.media.openUrl(href);
      else if (!/^[a-z]+:/i.test(href)) host.media.openRelative(decodeURI(href));
    };
  }
}

/** Refreshes wiki-link styling after notes appear or disappear. */
export function restyleLinks(root: HTMLElement, host: RenderHost) {
  const { resolve } = resolver(host.links.notes());
  const from = host.links.current() ?? "";
  for (const a of root.querySelectorAll<HTMLElement>("a.cm-wikilink[data-target]")) {
    const target = a.dataset.target!;
    a.classList.toggle("cm-wikilink-missing", target !== "" && !resolve(target, from));
  }
}

/** ATX headings in a cell's Markdown, skipping fenced code. */
export function headingsOf(body: string) {
  const out: { level: number; text: string }[] = [];
  let fence: string | null = null;
  for (const line of body.split("\n")) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (fence === null) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length && !line.trim().slice(f[1].length)) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const h = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (h && h[2].trim()) out.push({ level: h[1].length, text: h[2].trim() });
  }
  return out;
}
