import { EditorState, Compartment, Transaction } from "@codemirror/state";
import { EditorView, keymap, drawSelection, placeholder } from "@codemirror/view";
import { history, historyKeymap, defaultKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { save as choosePath, open as chooseFolder } from "@tauri-apps/plugin-dialog";
import katex from "katex";
import "katex/dist/katex.min.css";
import "./fonts.css";
import "./style.css";
import { engine, preview, inMath, insertTemplate, equationsIn } from "./editor";
import { structures } from "./commands/structures";
import { symbols } from "./commands/symbols";
import { appearance, settings, defaults, readPreferences, type Pref } from "./settings";
import { api, isBoard, native, split, type Buffer, type Cell, type Session, type Space, type Tree } from "./api";
import { choose, type Row } from "./palette";
import { Sidebar, boardIcon, memory, noteIcon } from "./sidebar";
import { closeMenu, elide, menuOpenFrom, showMenu, type MenuItem } from "./menu";
import { links, linkPreview, refreshLinks, setBacklinks, resolver, type LinkHost } from "./links";
import { syntaxTree } from "@codemirror/language";
import { media, mediaPreview, type MediaHost } from "./media";
import markSvg from "../brand/narra-mark-animated.svg?raw";
import sleepSvg from "../brand/narra-sleep.svg?raw";
import { updates, checkForUpdates } from "./updates";
import { Stream } from "./stream";
import { configureComposer } from "./composer";
import "./glass.css";

const dialog = document.querySelector("dialog")!,
  panel = document.querySelector<HTMLElement>("#panel")!,
  title = document.querySelector<HTMLElement>("#name")!,
  blank = document.querySelector<HTMLElement>("#blank")!,
  toastEl = document.querySelector<HTMLElement>("#toast")!,
  sideToggle = document.querySelector<HTMLButtonElement>("#side-toggle")!,
  mode = new Compartment();
let path: string | null = null,
  rel: string | null = null,
  diskVersion = 0,
  revision = 0,
  saved = 0,
  timer = 0,
  external = false,
  queue = Promise.resolve(),
  prefsQueue = Promise.resolve();
let p = { ...defaults },
  /** The single-document editor, for files outside a workspace. */
  view: EditorView,
  /** A workspace note's cells, shown in place of the single-document editor. */
  stream: Stream | null = null,
  sidebar: Sidebar | null = null,
  session: Session = { root: null, name: null, welcome: false, workspaces: [], notesHome: null };
const actions: Record<string, () => unknown> = {};
/** Workspace notes show as a stream of cells; single files keep the plain editor. */
const inStream = () => stream !== null && session.root !== null;
/** The editor that commands such as the symbol dictionary act on. */
const active = () => (inStream() ? stream!.active() : view);
/** The open note's Markdown. */
const docText = () => (inStream() ? stream!.markdown() : view.state.doc.toString());
const back: string[] = [],
  ahead: string[] = [];

function message(heading: string, detail: string) {
  panel.replaceChildren();
  const h = document.createElement("h1");
  h.id = "heading";
  h.textContent = heading;
  const para = document.createElement("p");
  para.textContent = detail;
  const close = document.createElement("button");
  close.className = "quiet";
  close.textContent = "Close";
  close.onclick = () => dialog.close();
  panel.append(h, para, close);
  if (!dialog.open) dialog.showModal();
}
const fail = (e: unknown) => toast(String(e), true);
let toastTimer = 0;
/** A short notice at the bottom; with `undo`, it carries a button (Undo, or `label`) for a while. */
function toast(text: string, error = false, undo?: () => void, label = "Undo") {
  toastEl.textContent = text;
  if (undo) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.onclick = () => {
      toastEl.classList.remove("shown", "action");
      undo();
    };
    toastEl.append(b);
  }
  toastEl.classList.toggle("error", error);
  toastEl.classList.toggle("action", !!undo);
  toastEl.classList.add("shown");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.remove("shown", "action"), error ? 5000 : undo ? 6000 : 2600);
}
function confirm(heading: string, detail: string, action: string) {
  return new Promise<boolean>((resolve) => {
    panel.replaceChildren();
    const h = document.createElement("h1");
    h.id = "heading";
    h.textContent = heading;
    const para = document.createElement("p");
    para.textContent = detail;
    const row = document.createElement("footer");
    const cancel = document.createElement("button");
    cancel.className = "quiet";
    cancel.textContent = "Cancel";
    const ok = document.createElement("button");
    ok.className = "primary";
    ok.textContent = action;
    row.append(cancel, ok);
    panel.append(h, para, row);
    let answer = false;
    cancel.onclick = () => dialog.close();
    ok.onclick = () => {
      answer = true;
      dialog.close();
    };
    dialog.addEventListener("close", () => resolve(answer), { once: true });
    if (!dialog.open) dialog.showModal();
    ok.focus();
  });
}
let boardShown = false,
  trashShown = false;
function label() {
  if (boardShown || trashShown) return;
  const dirty = revision !== saved ? "•  " : "";
  title.replaceChildren(dirty);
  let name: string;
  if (rel) {
    const parts = split(rel);
    name = parts.name;
    if (parts.folder) {
      const crumb = document.createElement("span");
      crumb.className = "crumb";
      crumb.textContent = parts.folder.replaceAll("/", " / ") + " / ";
      title.append(crumb);
    }
  } else name = path?.split(/[\\/]/).pop() || (session.root || session.welcome ? "" : "Untitled");
  title.append(name);
  document.title = [dirty + name, session.name, "Narra"].filter(Boolean).join(" — ");
}
// ── Resource monitor: Narra's memory and CPU, sampled every 2 s while visible ──
const usageEl = document.querySelector<HTMLElement>("#usage")!;
let usageRun = 0;
const megabytes = (bytes: number) =>
  bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(1) + " GB" : Math.round(bytes / 1024 ** 2) + " MB";
function monitor() {
  const run = ++usageRun;
  usageEl.hidden = !native || !p.monitor;
  if (usageEl.hidden || document.hidden) return;
  api
    .usage()
    .then((u) => {
      if (run !== usageRun) return;
      usageEl.textContent = `Narra ${megabytes(u.memory)} · CPU ${u.cpu.toFixed(1)}%`;
      usageEl.title =
        `Narra: ${megabytes(u.memory)} memory, ${u.cpu.toFixed(1)}% CPU
` +
        `Web view, ${u.helpers} helper processes: ${megabytes(u.webviewMemory)} memory, ${u.webviewCpu.toFixed(1)}% CPU`;
    })
    .catch(() => (usageEl.hidden = true))
    .finally(() => {
      if (run === usageRun) window.setTimeout(() => run === usageRun && monitor(), 2000);
    });
}
document.addEventListener("visibilitychange", monitor);
function apply(delta: Partial<Pref>, persist = true) {
  const previous = p.raw,
    fetching = p.previews;
  Object.assign(p, readPreferences({ ...p, ...delta }));
  appearance(p);
  if (view && previous !== p.raw) {
    view.dispatch({ effects: mode.reconfigure(live()) });
    stream?.reconfigure(mode.reconfigure(live()));
  }
  if (view && fetching !== p.previews) {
    view.dispatch({ effects: refreshLinks.of(null) });
    stream?.reconfigure(refreshLinks.of(null));
    stream?.repaint();
  }
  if (usageEl.hidden === p.monitor) monitor();
  if (persist) {
    const value = { ...p };
    prefsQueue = prefsQueue
      .then(async () => {
        if (native) await invoke("configure", { value });
        else localStorage.setItem("narra.settings", JSON.stringify(value));
      })
      .catch(fail);
  }
}
function save(explicit = false) {
  if (inStream()) return stream!.flush();
  clearTimeout(timer);
  queue = queue.then(async () => {
    if (!native) {
      if (explicit) {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([view.state.doc.toString()]));
        a.download = "Untitled.md";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      }
      return;
    }
    let target = path;
    if (!target) {
      if (!explicit || session.root) return;
      target = await choosePath({ defaultPath: "Untitled.md" });
      if (!target) return;
    }
    if (revision === saved && path) return;
    const version = revision;
    const text = view.state.doc.toString();
    // A named buffer saves to the path the backend holds, which follows renames.
    const b = await invoke<Buffer>("save", { text, version: diskVersion, path: path ? null : target });
    if (b.version < diskVersion) return;
    if (b.text !== text) {
      reload(b);
      return;
    }
    diskVersion = b.version;
    path = b.path;
    rel = b.rel;
    saved = version;
    label();
  });
  return queue.catch((e) => {
    queue = Promise.resolve();
    fail(e);
    throw e;
  });
}
/** Writes the open channel's cells, unless the file changed on disk meanwhile. */
function saveCells(cells: Cell[]) {
  const run = queue.then(async () => {
    if (!path) return;
    const r = await api.saveCells(cells, diskVersion);
    if (r.buffer.version < diskVersion) return;
    if (!r.written) return reload(r.buffer);
    diskVersion = r.buffer.version;
    path = r.buffer.path;
    rel = r.buffer.rel;
    stream?.lines(r.cells);
  });
  queue = run.catch(() => {});
  return run.catch((e) => {
    fail(e);
    throw e;
  });
}
/** Waits until every edit to the current note is on disk. */
async function flush() {
  if (inStream()) return stream!.flush();
  clearTimeout(timer);
  if (path && revision !== saved) await save();
  else await queue;
}
function raw() {
  if (dialog.open) dialog.close();
  if (native) invoke("open_config").catch(fail);
  else message("config.json", "The desktop app keeps preferences in ~/.narra/config.json.");
}
function preferences() {
  settings(panel, p, apply, raw);
  if (!dialog.open) dialog.showModal();
}
async function safeHTML(source: string) {
  const { marked } = await import("marked");
  const wiki = /!?\[\[([^[\]\n|#]*)(?:#([^[\]\n|]*))?(?:\|([^[\]\n]*))?\]\]/g;
  const plain = (s: string) => s.replace(wiki, (_m, t: string, h?: string, alias?: string) => alias ?? [t, h].filter(Boolean).join(" › "));
  const token = "NARRAMATH" + crypto.randomUUID().replaceAll("-", "") + "X";
  const state = EditorState.create({ doc: source, extensions: markdown({ base: markdownLanguage }) });
  const ranges = equationsIn(state);
  const parts: string[] = [];
  let last = 0;
  ranges.forEach((r, i) => {
    parts.push(plain(state.sliceDoc(last, r.from)), token + i + "Z");
    last = r.to;
  });
  parts.push(plain(state.sliceDoc(last)));
  const doc = new DOMParser().parseFromString(
    marked.parse(parts.join(""), { async: false }) as string,
    "text/html",
  );
  const allowed = new Set(
    "P H1 H2 H3 H4 H5 H6 UL OL LI STRONG EM PRE CODE BLOCKQUOTE HR BR A TABLE THEAD TBODY TR TD TH".split(" "),
  );
  for (const el of [...doc.body.querySelectorAll("*")]) {
    if (!allowed.has(el.tagName)) {
      el.replaceWith(document.createTextNode(el.textContent || ""));
      continue;
    }
    const href = el.getAttribute("href");
    for (const a of [...el.attributes]) el.removeAttribute(a.name);
    if (el.tagName === "A" && href && /^https?:\/\//i.test(href)) el.setAttribute("href", href);
  }
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    if (node.parentElement?.closest("code,pre")) continue;
    const frag = document.createDocumentFragment();
    let pos = 0;
    for (const m of node.data.matchAll(new RegExp(token + "([0-9]+)Z", "g"))) {
      frag.append(node.data.slice(pos, m.index));
      const span = document.createElement("span");
      const r = ranges[Number(m[1])],
        n = r.display ? 2 : 1;
      const latex = state.sliceDoc(r.from + n, r.to - n);
      try {
        katex.render(latex, span, { displayMode: r.display });
      } catch {
        span.textContent = latex;
      }
      frag.append(span);
      pos = m.index! + m[0].length;
    }
    if (pos) {
      frag.append(node.data.slice(pos));
      node.replaceWith(frag);
    }
  }
  return doc.body.innerHTML;
}

// ── Notes and workspaces ──────────────────────────────────────────────

const focusEditor = () => {
  if (!blank.hidden) blank.querySelector<HTMLElement>("button")?.focus();
  else if (inStream()) stream!.focus();
  else view.focus();
};
/** Puts a URL on a line of its own at the cursor, where it shows as a link card. */
function insertLine(url: string) {
  if (!blank.hidden || (boardShown && !rel && !path)) return toast("Open a note to insert the link", true);
  putLine(url);
}
/** Copies a saved Later image beside the note, as pasting does, and inserts it on its own line. */
async function insertImage(file: string) {
  if (!blank.hidden || (boardShown && !rel && !path)) return toast("Open a note to insert the image", true);
  try {
    const link = await api.laterAttachImage(file);
    putLine(`![](${link.replace(/ /g, "%20")})`);
  } catch (e) {
    fail(e);
  }
}
function putLine(url: string) {
  if (inStream()) {
    // In a channel, a link or image from a board arrives as a cell of its own.
    stream!.post(url);
    if (boardShown) toast(`Posted to ${rel ? split(rel).name : "the open note"}`);
    else stream!.focus();
    return;
  }
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const blankLine = !line.text.trim();
  const insert = blankLine ? url : "\n" + url;
  const from = blankLine ? line.from : line.to;
  view.dispatch({
    changes: { from, to: line.to, insert },
    selection: { anchor: from + insert.length },
    scrollIntoView: !boardShown,
  });
  // From a Later board the note stays out of sight; say where the link went.
  if (boardShown) toast(`Inserted into ${rel ? split(rel).name : "the open note"}`);
  else view.focus();
}
/** Swaps the editor for a Later board (its path) and back (null). */
function showBoard(board: string | null) {
  boardShown = board !== null;
  document.body.classList.toggle("boarding", boardShown);
  if (board === null) return label();
  const { folder, name } = split(board);
  title.replaceChildren();
  if (folder) {
    const crumb = document.createElement("span");
    crumb.className = "crumb";
    crumb.textContent = folder.replaceAll("/", " / ") + " / ";
    title.append(crumb);
  }
  title.append(name);
  document.title = [name, session.name, "Narra"].filter(Boolean).join(" — ");
}
/** Swaps the editor for the Trash (true) and back (false). */
function showTrash(open: boolean) {
  trashShown = open;
  document.body.classList.toggle("trashing", open);
  if (!open) return label();
  title.replaceChildren("Trash");
  document.title = ["Trash", session.name, "Narra"].filter(Boolean).join(" — ");
}
/** Opens a note and shows one of its cells, once it has arrived from disk. */
async function openCell(note: string, id: string) {
  await openNote(note);
  for (let i = 0; i < 20 && inStream() && !stream!.has(id); i++) await new Promise((r) => setTimeout(r, 100));
  if (inStream()) stream!.reveal(id);
}
/** Shows the welcome screen, the "no note open" screen, or the editor (null). */
function screen(kind: "welcome" | "empty" | null, focus = true) {
  document.querySelector("main")!.hidden = kind !== null;
  blank.hidden = kind === null;
  if (!kind) return;
  blank.replaceChildren();
  const inner = document.createElement("div");
  inner.className = "blank-inner";
  const choice = (text: string, detail: string, run: () => unknown) => {
    const b = document.createElement("button");
    const t = document.createElement("span");
    t.textContent = text;
    b.append(t);
    if (detail) {
      const d = document.createElement(detail.startsWith("Ctrl") ? "kbd" : "small");
      d.textContent = detail;
      b.append(d);
    }
    b.onclick = () => Promise.resolve(run()).catch(fail);
    return b;
  };
  const list = document.createElement("div");
  list.className = "choices";
  if (kind === "welcome") {
    const h = document.createElement("h1");
    h.className = "brand";
    h.setAttribute("aria-label", "Narra");
    h.innerHTML = markSvg + '<span aria-hidden="true">NARRA</span>';
    inner.append(h);
    list.append(choice("Open a folder…", "Ctrl+O", openFolder));
    if (session.notesHome && !session.workspaces.some((w) => w.path === session.notesHome))
      list.append(choice("Create a notes folder", session.notesHome, () => switchTo(null)));
    for (const w of session.workspaces.filter((w) => w.available).slice(0, 5))
      list.append(choice(w.name, w.path, () => switchTo(w.path)));
    list.append(
      choice("Write without a folder", "", () => {
        session.welcome = false;
        screen(null);
        label();
        view.focus();
      }),
    );
  } else {
    const h = document.createElement("p");
    h.className = "lede";
    h.textContent = sidebarEmpty() ? "No notes yet" : "No note open";
    if (sidebarEmpty()) {
      const art = document.createElement("span");
      art.className = "logo-art sleeping";
      art.setAttribute("aria-hidden", "true");
      art.innerHTML = sleepSvg;
      inner.append(art);
    }
    inner.append(h);
    list.append(choice("New note", "Ctrl+N", newNote), choice("Find a note", "Ctrl+O", finder));
  }
  inner.append(list);
  blank.append(inner);
  // Arrow keys move between the choices.
  list.onkeydown = (e) => {
    const all = [...list.querySelectorAll("button")];
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      all[(i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length].focus();
    }
  };
  if (focus) list.querySelector("button")?.focus();
}
let knownTree: Tree = { dirs: [], notes: [], boards: [] };
const sidebarEmpty = () => !knownTree.notes.length && !knownTree.boards.length;
function setTree(tree: Tree) {
  knownTree = tree;
  sidebar?.setTree(tree);
  if (!path && session.root && !blank.hidden) screen("empty", false);
  if (view) {
    view.dispatch({ effects: refreshLinks.of(null) });
    stream?.refreshLinks();
    loadBacklinks();
  }
}
/** Moves the caret to a line (and optional column span) and centers it. */
function reveal(line: number, from = 0, to = from) {
  if (inStream()) return stream!.revealLine(line);
  const doc = view.state.doc;
  const l = doc.line(Math.min(Math.max(line + 1, 1), doc.lines));
  const a = Math.min(l.from + from, l.to),
    b = Math.min(l.from + to, l.to);
  view.dispatch({ selection: { anchor: a, head: b }, effects: EditorView.scrollIntoView(a, { y: "center" }) });
  view.focus();
}
/** The open note's headings from the syntax tree: level, text and position. */
function outlineOf() {
  const out: { level: number; text: string; line: number }[] = [];
  syntaxTree(view.state).iterate({
    enter(n) {
      const m = /^(ATX|Setext)Heading(\d)$/.exec(n.name);
      if (!m) return;
      const line = view.state.doc.lineAt(n.from);
      const text = line.text.replace(/^\s{0,3}#{1,6}\s+/, "").replace(/\s+#+\s*$/, "").trim();
      if (text) out.push({ level: +m[2], text, line: line.number - 1 });
      return false;
    },
  });
  return out;
}
function jumpToHeading(heading: string) {
  const want = heading.trim().toLowerCase();
  if (inStream()) {
    const hit = stream!.headings().find((h) => h.text.toLowerCase() === want);
    if (hit) stream!.reveal(hit.id);
    return;
  }
  const found = outlineOf().find((h) => h.text.toLowerCase() === want);
  if (found) reveal(found.line);
}
let backlinkSeq = 0;
function loadBacklinks() {
  if (!session.root || !rel) return;
  const mine = ++backlinkSeq,
    note = rel;
  api
    .backlinks(note)
    .then((list) => {
      if (mine !== backlinkSeq || note !== rel) return;
      if (inStream()) stream!.setBacklinks(list);
      else view.dispatch({ effects: setBacklinks.of(list) });
    })
    .catch(() => {});
}
/** Follows a wiki link: opens the note it names, creating it next to this one if missing. */
async function follow(target: string, heading: string | null) {
  if (!session.root) return toast("Open a folder to follow links between notes");
  if (!target) return heading && jumpToHeading(heading);
  const found = resolver(knownTree.notes).resolve(target, rel ?? "");
  if (found) await openNote(found);
  else {
    const name = target.includes("/") || !rel ? target : split(rel).folder ? split(rel).folder + "/" + target : target;
    await createNamed(name);
  }
  if (heading) jumpToHeading(heading);
}
const linkHost: LinkHost = {
  notes: () => knownTree.notes,
  current: () => rel,
  follow,
  headings: (note) => (session.root ? api.headings(note) : Promise.resolve([])),
  open: (note, line) => openNote(note).then(() => reveal(line)),
};
const linkView = linkPreview(linkHost);
const dirname = (file: string) => file.replace(/[\\/][^\\/]*$/, "");
const mediaHost: MediaHost = {
  previews: () => p.previews,
  noteDir: () => (path ? dirname(path) : null),
  preview: (url) => api.linkPreview(url),
  cachedImage: (url) => api.cachedImage(url),
  openUrl: (url) => api.openUrl(url).catch(fail),
  openRelative: (target) => {
    const [file, heading] = target.split("#");
    if (!session.root || !/\.(md|markdown)$/i.test(file)) return toast("Only links to notes open inside Narra");
    const parts = rel ? split(rel).folder.split("/").filter(Boolean) : [];
    for (const part of file.split("/")) {
      if (part === "..") parts.pop();
      else if (part && part !== ".") parts.push(part);
    }
    return openNote(parts.join("/")).then(() => heading && jumpToHeading(heading)).catch(fail);
  },
  saveImage: (file) => api.saveAttachment(file),
  linkFor: (note) => resolver(knownTree.notes).text(note, rel ?? ""),
  fail,
};
const mediaView = mediaPreview(mediaHost);
configureComposer({ media: mediaHost, symbols: () => dictionary(), scope: () => session.root });
const live = () => (p.raw ? [] : [preview, linkView, mediaView]);
/** The editing setup every editor shares: the document, a cell, the composer. */
const shared = (hint: string) => [
  history(),
  // GitHub-flavored Markdown: autolinked URLs, ~~strikethrough~~, tables and task lists.
  markdown({ base: markdownLanguage }),
  engine(() => p.expand),
  mode.of(live()),
  links(linkHost),
  media(mediaHost),
  drawSelection(),
  EditorView.lineWrapping,
  ...(hint ? [placeholder(hint)] : []),
  keymap.of([...historyKeymap, ...defaultKeymap]),
  EditorView.contentAttributes.of({ spellcheck: "true" }),
];
const extensions = () => [
  shared("Start writing…"),
  EditorView.contentAttributes.of({ "aria-label": "Markdown document" }),
  EditorView.updateListener.of((u) => {
    if (u.docChanged && !external) {
      revision++;
      label();
      if (p.fade) document.body.classList.add("writing");
      if (path) {
        clearTimeout(timer);
        timer = window.setTimeout(() => save().catch(() => {}), p.delay);
      }
    }
    if ((u.docChanged || u.selectionSet) && p.typewriter && !external)
      view.requestMeasure({
        key: "center-caret",
        read: (v) => {
          const caret = v.coordsAtPos(v.state.selection.main.head);
          const rect = v.scrollDOM.getBoundingClientRect();
          return caret ? v.scrollDOM.scrollTop + (caret.top + caret.bottom - rect.top - rect.bottom) / 2 : null;
        },
        write: (top, v) => {
          if (top !== null)
            v.scrollDOM.scrollTo({
              top,
              behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
            });
        },
      });
  }),
];
const makeState = (text: string) => EditorState.create({ doc: text, extensions: extensions() });

let showSeq = 0;
/** Puts a workspace note from the backend on screen as its stream of cells. */
async function show(b: Buffer) {
  const mine = ++showSeq;
  const cells = b.path ? await api.parseCells(b.text) : [];
  if (mine !== showSeq) return;
  path = b.path;
  rel = b.rel;
  diskVersion = b.version;
  revision = saved = 0;
  stream!.load(rel, cells);
  screen(path || !session.root ? null : "empty");
  label();
  sidebar?.mark();
  if (session.root && rel) memory(session.root).set({ last: rel });
  loadBacklinks();
}
/** Swaps the window's note in place. `how` decides what happens to back/forward history. */
async function openNote(target: string | null, how: "push" | "back" | "ahead" | "replace" = "push") {
  if (!session.root) return;
  sidebar?.closeBoard();
  if (target !== null && target === rel) return focusEditor();
  await flush();
  const b = await api.openNote(target);
  if (rel && how !== "replace") {
    (how === "back" ? ahead : back).push(rel);
    if (how === "push") ahead.length = 0;
    if (back.length > 100) back.shift();
  }
  await show(b);
  focusEditor();
}
async function travel(direction: "back" | "ahead") {
  const stack = direction === "back" ? back : ahead;
  while (stack.length) {
    const target = stack.pop()!;
    if (!knownTree.notes.includes(target)) continue; // skip notes deleted since
    return openNote(target, direction);
  }
}
/** Rewrites remembered paths after a note or folder moves. */
function moved(from: string, to: string) {
  const map = (x: string) => (x === from ? to : x.startsWith(from + "/") ? to + x.slice(from.length) : x);
  for (const stack of [back, ahead]) stack.splice(0, stack.length, ...stack.map(map));
  if (rel) rel = map(rel);
  if (rel) stream?.rename(rel);
  label();
  if (session.root && rel) memory(session.root).set({ last: rel });
}
/** Forgets a deleted note or folder and leaves it if it was open. */
function removed(gone: string) {
  const hit = (x: string) => x === gone || x.startsWith(gone + "/");
  for (const stack of [back, ahead]) stack.splice(0, stack.length, ...stack.filter((x) => !hit(x)));
  if (rel && hit(rel)) {
    clearTimeout(timer);
    stream?.discard();
    saved = revision; // nothing left to save; never recreate the deleted file
    rel = path = null;
    const previous = back.pop() ?? null;
    openNote(previous, "replace").catch(fail);
  }
}
function newNote() {
  if (!sidebar) return openFolder();
  sidebar.create("note", rel ? split(rel).folder : "");
}
async function createNamed(name: string) {
  const want = name.trim().replace(/^\/+|\/+$/g, "");
  if (!want) return;
  try {
    const r = await api.createNote(want);
    setTree(r.tree);
    await openNote(r.rel);
  } catch (e) {
    if (!/already exists/.test(String(e))) throw e;
    await openNote(/\.(md|markdown)$/i.test(want) ? want : want + ".md");
  }
}
function ago(ms: number) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + " min ago";
  if (s < 86400) return Math.floor(s / 3600) + " h ago";
  if (s < 86400 * 7) return Math.floor(s / 86400) + " d ago";
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
function search() {
  if (!session.root) return spacesPalette();
  const ed = active();
  const selected = ed.state.sliceDoc(ed.state.selection.main.from, ed.state.selection.main.to);
  choose({
    title: "Search notes",
    placeholder: "Text to find",
    empty: "Use \"quotes\" for an exact phrase",
    initial: selected.includes("\n") ? "" : selected,
    onError: fail,
    source: async (q) => {
      if (q.trim().length < 2) return [];
      const found = await api.search(q);
      return found.map((f) => {
        const { folder, name } = split(f.path);
        const marks = f.ranges.flatMap(([a, z]) => Array.from({ length: z - a }, (_, i) => a + i));
        return {
          label: f.text,
          marks,
          detail: (folder ? folder.replaceAll("/", " / ") + " / " : "") + name + " · line " + (f.line + 1),
          run: async () => {
            await openNote(f.path);
            if (inStream()) return stream!.revealLine(f.line);
            // Select the first match on that line.
            const lineText = view.state.doc.line(Math.min(f.line + 1, view.state.doc.lines)).text;
            const term = f.ranges.length ? f.text.slice(f.ranges[0][0], f.ranges[0][1]) : "";
            const at = term ? lineText.toLowerCase().indexOf(term.toLowerCase()) : -1;
            reveal(f.line, Math.max(at, 0), at >= 0 ? at + term.length : 0);
          },
        };
      });
    },
  });
}
/**
 * Scores how well `query` matches `text`: contiguous matches beat scattered ones, and
 * earlier or word-start matches beat later ones. Returns -1 when it doesn't match.
 */
function score(query: string, text: string) {
  const q = query.trim().toLowerCase(),
    t = text.toLowerCase();
  if (!q) return 0;
  const at = t.indexOf(q);
  if (at >= 0) return 2000 - at + (at === 0 || /[\s:/(–-]/.test(t[at - 1]) ? 500 : 0);
  let offset = 0,
    gaps = 0;
  for (const ch of q) {
    const i = t.indexOf(ch, offset);
    if (i < 0) return -1;
    if (offset && i > offset) gaps += i - offset;
    offset = i + 1;
  }
  return 1000 - gaps;
}
/** Keeps the items matching `query`, best first; ties keep their original order. */
function ranked<T>(items: T[], query: string, text: (item: T) => string) {
  return items
    .map((item, i) => ({ item, i, s: score(query, text(item)) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.item);
}
function outline() {
  if (inStream()) {
    const all = stream!.headings();
    return choose({
      title: "Outline",
      placeholder: "Heading",
      empty: all.length ? "No matching heading" : "No headings",
      onError: fail,
      source: (q) =>
        ranked(all, q, (h) => h.text).map((h) => ({
          label: "\u2003".repeat(Math.max(0, h.level - 1)) + h.text,
          hint: "H" + h.level,
          run: () => stream!.reveal(h.id),
        })),
    });
  }
  const headings = outlineOf();
  choose({
    title: "Outline",
    placeholder: "Heading",
    empty: headings.length ? "No matching heading" : "No headings",
    onError: fail,
    source: (q) =>
      ranked(headings, q, (h) => h.text).map((h) => ({
          label: "\u2003".repeat(Math.max(0, h.level - 1)) + h.text,
          hint: "H" + h.level,
          run: () => reveal(h.line),
        })),
  });
}
function finder() {
  if (!session.root) return spacesPalette();
  choose({
    title: "Open",
    placeholder: "Note or board name",
    empty: "Type a name to create a note",
    onError: fail,
    alternate: createNamed,
    source: async (q) => {
      const hits = await api.find(q);
      const query = q.trim();
      const shown = sidebar?.showing() ?? rel;
      const rows: Row[] = hits
        // With nothing typed this lists recent notes and boards, so Enter returns to the previous one.
        .filter((h) => query || h.path !== shown)
        .map((h) => {
          const { folder, name } = split(h.path);
          const offset = folder ? folder.length + 1 : 0;
          const board = isBoard(h.path);
          return {
            label: name,
            icon: board ? boardIcon : noteIcon,
            detail: folder,
            marks: h.indices.filter((i) => i >= offset).map((i) => i - offset),
            detailMarks: h.indices.filter((i) => i < folder.length),
            hint: query ? undefined : ago(h.mtime),
            run: () => (board ? sidebar!.openBoard(h.path) : openNote(h.path)),
          };
        });
      const want = query.replace(/\.(md|markdown)$/i, "").replace(/^\/+|\/+$/g, "");
      const exact = hits.some(
        (h) => h.path.replace(/\.(md|markdown|later)$/i, "").toLowerCase() === want.toLowerCase(),
      );
      if (want && !exact)
        rows.push({ label: `Create “${want}”`, hint: "Shift+Enter", run: () => createNamed(want) });
      return rows;
    },
  });
}
/**
 * Opens a folder (null: ~/Notes) in this window: saves the note, swaps the root and
 * restores that workspace's last note. A window holding a single file or unsaved loose
 * text keeps it and opens the folder in a window of its own.
 */
async function switchTo(folder: string | null) {
  if (folder !== null && folder === session.root) return focusEditor();
  if (!session.root && (path || view.state.doc.length)) return api.openWorkspace(folder);
  await flush();
  const next = await api.switchWorkspace(folder);
  if (next) await enter(next);
}
/** Resets everything tied to the old folder and shows the new one. */
async function enter(next: Session) {
  clearTimeout(timer);
  session = next;
  back.length = ahead.length = 0;
  backlinkSeq++;
  path = rel = null;
  revision = saved = 0;
  external = true;
  try {
    view.setState(makeState(""));
  } finally {
    external = false;
  }
  if (sidebar) sidebar.setRoot(session.name ?? "Notes", session.root!);
  else mountWorkspace();
  stream!.load(null, []);
  stream!.setBacklinks(null);
  sidebar!.closeBoard();
  label();
  await restoreLast();
}
async function openFolder() {
  const folder = await chooseFolder({ directory: true, title: "Open a folder" });
  if (typeof folder === "string") await switchTo(folder);
}
/** Asks for a name and a parent folder, creates the folder and switches to it. */
function newWorkspace() {
  let parent = dirname(session.root ?? session.notesHome ?? "");
  panel.replaceChildren();
  const h = document.createElement("h1");
  h.id = "heading";
  h.textContent = "New workspace";
  const para = document.createElement("p");
  para.textContent = "Creates an empty folder for notes.";
  const form = document.createElement("form");
  form.className = "new-space";
  const name = document.createElement("input");
  name.className = "text";
  name.placeholder = "Name";
  name.spellcheck = false;
  name.setAttribute("aria-label", "Workspace name");
  const where = document.createElement("div");
  where.className = "where";
  const at = document.createElement("code");
  const show = () => {
    const sep = parent.includes("\\") ? "\\" : "/";
    const full = (parent || "Choose a location") + (parent && name.value.trim() ? sep + name.value.trim() : "");
    at.textContent = elide(full, 52);
    at.title = full;
  };
  const change = document.createElement("button");
  change.type = "button";
  change.className = "quiet";
  change.textContent = "Change…";
  change.onclick = async () => {
    const dir = await chooseFolder({ directory: true, title: "Create the workspace in", defaultPath: parent || undefined });
    if (typeof dir === "string") parent = dir;
    show();
    name.focus();
  };
  where.append(at, change);
  const row = document.createElement("footer");
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "quiet";
  cancel.textContent = "Cancel";
  cancel.onclick = () => dialog.close();
  const ok = document.createElement("button");
  ok.className = "primary";
  ok.textContent = "Create";
  row.append(cancel, ok);
  form.append(name, where, row);
  name.oninput = show;
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!name.value.trim()) return name.focus();
    if (!parent) return change.click();
    try {
      const dir = await api.createWorkspace(parent, name.value);
      dialog.close();
      await switchTo(dir);
    } catch (err) {
      fail(err);
    }
  };
  show();
  panel.append(h, para, form);
  if (!dialog.open) dialog.showModal();
  name.focus();
}
const windowIcon =
  '<svg viewBox="0 0 16 16"><path d="M9 2.5h4.5V7M13.5 2.5L8 8M11.5 9.5v3c0 .6-.4 1-1 1h-7c-.6 0-1-.4-1-1v-7c0-.6.4-1 1-1h3"/></svg>';
const removeIcon = '<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>';
/** Drops a workspace from the list (never its files), then shows the list again. */
async function forget(w: Space, again: () => unknown) {
  session.workspaces = await api.forgetWorkspace(w.path);
  toast(`Removed “${w.name}” from the list. The folder stays on disk.`);
  await again();
}
function spaceRun(w: Space) {
  return () => (w.available ? switchTo(w.path) : toast(`Can't find the folder for “${w.name}”`, true));
}
/** The workspace menu under the sidebar's name. */
async function spaceMenu(anchor: HTMLElement) {
  if (menuOpenFrom(anchor)) return closeMenu();
  const list = (session.workspaces = await api.workspaces());
  const items: MenuItem[] = list.map((w) => {
    const current = w.path === session.root;
    return {
      label: w.name,
      checked: current,
      note: w.available ? undefined : "Unavailable",
      detail: w.path,
      run: spaceRun(w),
      actions: current
        ? []
        : [
            ...(w.available
              ? [{ label: "Open in new window", icon: windowIcon, key: "Shift+Enter" as const, run: () => api.openWorkspace(w.path) }]
              : []),
            { label: "Remove from list", icon: removeIcon, key: "Delete" as const, run: () => forget(w, () => spaceMenu(anchor)) },
          ],
    };
  });
  items.push("-", { label: "Open folder…", run: openFolder }, { label: "New workspace…", run: newWorkspace });
  const r = anchor.getBoundingClientRect();
  showMenu(r.left, r.bottom + 2, items, fail, { className: "spaces", anchor });
}
/** "Switch Workspace…": the same list in the palette. */
async function spacesPalette() {
  if (!native) return;
  const list = (session.workspaces = await api.workspaces());
  choose({
    title: "Switch workspace",
    placeholder: "Workspace",
    onError: fail,
    source: (q) => [
      ...ranked(list, q, (w) => w.name + " " + w.path).map((w) => ({
        label: w.name,
        detail: elide(w.path, 72),
        mono: true,
        hint: w.path === session.root ? "Current" : w.available ? undefined : "Unavailable",
        run: spaceRun(w),
      })),
      ...ranked(
        [
          { label: "Open folder…", run: openFolder },
          { label: "New workspace…", run: newWorkspace },
        ],
        q,
        (r) => r.label,
      ),
    ],
  });
}

// ── Commands and palettes ─────────────────────────────────────────────

const zoom = (n: number) => apply({ size: Math.max(12, Math.min(32, n)) });
const shortcuts: Record<string, string> = {
  "File: Save": "Ctrl+S",
  "File: Open Note…": "Ctrl+O",
  "File: New Note": "Ctrl+N",
  "File: Rename Note": "F2",
  "Settings: Open Preferences": "Ctrl+,",
  "View: Toggle Sidebar": "Ctrl+\\",
  "View: Focus Sidebar": "Ctrl+Shift+E",
  "View: Zoom In": "Ctrl+=",
  "View: Zoom Out": "Ctrl+-",
  "View: Reset Zoom": "Ctrl+0",
  "Go: Back": "Alt+←",
  "Go: Forward": "Alt+→",
  "Math: Symbol Dictionary": "Ctrl+M",
  "Go: Search All Notes": "Ctrl+Shift+F",
  "Go: Outline": "Ctrl+Shift+O",
  "Go: Follow Link Under Cursor": "Ctrl+Enter",
  "File: Switch Workspace…": "Ctrl+Alt+O",
};
Object.assign(actions, {
  "Settings: Open Preferences": preferences,
  "Settings: Open config.json": raw,
  "View: Toggle Dark Mode": () =>
    apply({ theme: document.documentElement.dataset.scheme === "dark" ? "Warm Paper" : "True Dark" }),
  "View: Toggle Raw Markdown": () => apply({ raw: !p.raw }),
  "View: Toggle Typewriter Scroll": () => apply({ typewriter: !p.typewriter }),
  "View: Toggle Memory and CPU Use": () => apply({ monitor: !p.monitor }),
  ...(native && { "Settings: Check for Updates": checkForUpdates }),
  "Math: Toggle Keyword Expansion": () => apply({ expand: !p.expand }),
  "Math: Symbol Dictionary": () => dictionary(),
  "Go: Outline": () => outline(),
  "View: Zoom In": () => zoom(p.size + 1),
  "View: Zoom Out": () => zoom(p.size - 1),
  "View: Reset Zoom": () => zoom(defaults.size),
  "File: Save": () => save(true),
  "File: Open Folder…": openFolder,
  ...(native && { "File: Switch Workspace…": spacesPalette, "File: New Workspace…": newWorkspace }),
  "File: Copy as Markdown": () => navigator.clipboard.writeText(docText()),
  "File: Copy as HTML": async () => navigator.clipboard.writeText(await safeHTML(docText())),
  "File: Export to PDF": async () => {
    document.querySelector("#print")!.innerHTML = await safeHTML(docText());
    window.print();
  },
  "File: Word Count": () => {
    const t = docText();
    message(
      "Word count",
      (t.trim().match(/\S+/g)?.length ?? 0) + " words · " + [...t].length + " characters",
    );
  },
});
function workspaceActions() {
  Object.assign(actions, {
    "File: Open Note…": finder,
    "File: New Note": newNote,
    "File: New Folder": () => sidebar!.create("folder", rel ? split(rel).folder : ""),
    "File: Rename Note": () => rel && sidebar!.rename(rel),
    "File: Move Note to Trash": () => rel && sidebar!.remove(rel),
    "File: Show Note in File Manager": () => api.reveal(rel),
    "View: Toggle Sidebar": () => sidebar!.toggle(),
    "View: Focus Sidebar": () => sidebar!.focus(),
    "Go: Back": () => travel("back"),
    "Go: Forward": () => travel("ahead"),
    "Go: Search All Notes": search,
    "Go: Trash": () => sidebar!.openTrash(),
  });
}
for (const [name, template] of Object.entries(structures))
  actions[name] = () => {
    const ed = active();
    const wrap =
      !name.startsWith("Format:") && !template.startsWith("$") && !inMath(ed.state, ed.state.selection.main.head);
    insertTemplate(ed, wrap ? "$" + template + "$" : template);
  };
const recent: string[] = JSON.parse(localStorage.getItem("narra.recent") || "[]");
function commands() {
  choose({
    title: "Command palette",
    placeholder: "Command",
    onError: fail,
    source: (q) => {
      const used = (name: string) => (recent.includes(name) ? 100 - recent.indexOf(name) : 0);
      const byUse = Object.keys(actions).sort((a, b) => used(b) - used(a));
      // Match on the name without its "Category:" prefix too, so "sidebar" finds "View: Toggle Sidebar".
      return ranked(byUse, q, (name) => name.replace(/^[^:]+:\s*/, "") + " " + name).map((name) => ({
          label: name,
          hint: shortcuts[name],
          run: () => {
            if (recent.includes(name)) recent.splice(recent.indexOf(name), 1);
            recent.unshift(name);
            localStorage.setItem("narra.recent", JSON.stringify(recent.slice(0, 30)));
            return actions[name]();
          },
        }));
    },
  });
}
function dictionary() {
  choose({
    title: "Symbol dictionary",
    placeholder: "Name, category or LaTeX",
    onError: fail,
    source: (q) => {
      const query = q.toLowerCase();
      return symbols
        .filter((s) => {
          const hay = [s.name, ...s.aliases, s.code, s.category].join(" ").toLowerCase();
          let offset = 0;
          return (
            query.trim().split(/\s+/).every((term) => hay.includes(term)) &&
            [...query].every((ch) => (offset = hay.indexOf(ch, offset) + 1) > 0)
          );
        })
        .map((s) => ({
          label: s.name,
          detail: s.category,
          glyph: s.code,
          code: s.code,
          run: () => {
            const ed = active();
            ed.focus();
            const code = inMath(ed.state, ed.state.selection.main.from) ? s.code + " " : "$" + s.code + "$";
            ed.dispatch(ed.state.replaceSelection(code));
          },
        }));
    },
  });
}
async function reload(buffer: Buffer) {
  if (buffer.version <= diskVersion) return;
  diskVersion = buffer.version;
  if (inStream()) {
    const cells = await api.parseCells(buffer.text);
    if (buffer.version === diskVersion) stream!.reload(cells);
    return;
  }
  clearTimeout(timer);
  external = true;
  const scroll = view.scrollDOM.scrollTop;
  try {
    const length = EditorState.create({ doc: buffer.text }).doc.length;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: buffer.text },
      selection: { anchor: Math.min(view.state.selection.main.head, length) },
      annotations: Transaction.addToHistory.of(false),
    });
    saved = ++revision;
    label();
    requestAnimationFrame(() => (view.scrollDOM.scrollTop = scroll));
  } finally {
    external = false;
  }
}

/** Builds the sidebar and workspace commands the first time a window has a folder. */
function mountWorkspace() {
  workspaceActions();
  document.body.classList.add("workspace");
  stream = new Stream(document.querySelector("main")!, {
    extensions: shared,
    render: { media: mediaHost, links: linkHost },
    save: saveCells,
    delay: () => p.delay,
    trash: async (cell, prev, next) => {
      if (!rel) return null;
      const item = await api.trashCell(rel, cell, prev, next);
      sidebar?.trashChanged();
      return item.id;
    },
    untrash: (id) =>
      api
        .trashDelete(id)
        .then(() => sidebar?.trashChanged())
        .catch(fail),
    toast: (text, undo) => toast(text, false, undo),
    fail,
  });
  sidebar = new Sidebar(document.querySelector("#sidebar")!, session.name ?? "Notes", session.root!, {
    open: (target) => openNote(target),
    current: () => rel,
    flush,
    moved,
    removed,
    confirm,
    fail,
    focusEditor,
    toggled: (open) => sideToggle.setAttribute("aria-pressed", String(open)),
    notify: (text, undo, label) => toast(text, false, undo, label),
    trash: showTrash,
    preferences,
    openCell,
    previews: () => p.previews,
    insert: insertLine,
    insertImage,
    board: showBoard,
    spaces: (anchor) => spaceMenu(anchor).catch(fail),
  });
  sideToggle.hidden = false;
  sideToggle.onclick = () => sidebar!.toggle();
}
/** Loads the tree and reopens the workspace's last note, else its most recent one. */
async function restoreLast() {
  const root = session.root!;
  setTree(await api.tree());
  const last = memory(root).get().last;
  const first =
    last && knownTree.notes.includes(last)
      ? last
      : ((await api.find("")).find((h) => !isBoard(h.path))?.path ?? null);
  if (root !== session.root) return; // switched again meanwhile
  if (first) await openNote(first, "replace").catch(fail);
  else screen("empty");
}
async function start() {
  let b: Buffer = { path: null, text: "", version: 0, rel: null };
  if (native) {
    [b, p, session] = await Promise.all([
      api.buffer(),
      invoke<Partial<Pref>>("config").then(readPreferences).catch(() => ({ ...defaults })),
      api.session(),
    ]);
  } else Object.assign(p, JSON.parse(localStorage.getItem("narra.settings") || "{}"));
  path = b.path;
  rel = b.rel;
  diskVersion = b.version;
  appearance(p);
  monitor();
  view = new EditorView({ parent: document.querySelector("main")!, state: makeState(b.text) });
  label();
  if (session.root) {
    mountWorkspace();
    await restoreLast();
  } else if (session.welcome) screen("welcome");
  else view.focus();
  let scrollTimer = 0;
  view.scrollDOM.addEventListener(
    "scroll",
    () => {
      view.scrollDOM.classList.add("scrolling");
      clearTimeout(scrollTimer);
      scrollTimer = window.setTimeout(() => view.scrollDOM.classList.remove("scrolling"), 500);
    },
    { passive: true },
  );
  if (native) {
    const win = getCurrentWindow();
    const nav = document.querySelector("nav")!;
    for (const [name, icon, fn] of [
      ["Minimize", "M2 8h10", () => win.minimize()],
      ["Maximize", "M2 2h10v10H2z", () => win.toggleMaximize()],
      ["Close", "M2 2l10 10M12 2L2 12", () => win.close()],
    ] as const) {
      const btn = document.createElement("button");
      btn.setAttribute("aria-label", name);
      btn.innerHTML = '<svg viewBox="0 0 14 14"><path d="' + icon + '"/></svg>';
      btn.onclick = fn;
      nav.append(btn);
    }
    await listen<Partial<Pref>>("preferences", (e) => apply(e.payload, false));
    await listen<Buffer>("disk-change", (e) => reload(e.payload).catch(fail));
    await listen<Tree>("tree-changed", (e) => setTree(e.payload));
    await listen<string>("open-note", (e) => openNote(e.payload).catch(fail));
    await listen<string>("board-changed", (e) => sidebar?.boardChanged(e.payload));
    await listen<Buffer>("moved", (e) => {
      path = e.payload.path;
      rel = e.payload.rel;
      if (rel) stream?.rename(rel);
      label();
      sidebar?.mark();
    });
    if (!session.root) await reload(await api.buffer());
    await updates({ flush, toast }, p.updates);
    await win.onCloseRequested(async (e) => {
      if (inStream() && stream!.pending()) {
        e.preventDefault();
        try {
          await stream!.flush();
          await win.destroy();
        } catch {}
        return;
      }
      if (path && revision !== saved) {
        e.preventDefault();
        try {
          await save();
          if (revision === saved) await win.destroy();
        } catch {}
      }
    });
  }
}
dialog.onclose = () => {
  // Closing restores focus to where it was; only fall back to the editor when nothing has it,
  // so commands that focus something else (like an inline rename) keep it.
  if (view && (document.activeElement === document.body || !document.activeElement)) focusEditor();
};
const holdMod = (e: KeyboardEvent | MouseEvent) => document.body.classList.toggle("mod", e.ctrlKey || e.metaKey);
window.addEventListener("keydown", holdMod);
window.addEventListener("keyup", holdMod);
window.addEventListener("blur", () => document.body.classList.remove("mod"));
window.addEventListener("focus", () => loadBacklinks());
window.addEventListener("mousemove", (e) => {
  if (e.clientY < 55) document.body.classList.remove("writing");
});
// Mouse back and forward buttons walk note history.
window.addEventListener("mouseup", (e) => {
  if (!session.root || (e.button !== 3 && e.button !== 4)) return;
  e.preventDefault();
  travel(e.button === 3 ? "back" : "ahead").catch(fail);
});
window.addEventListener(
  "keydown",
  (e) => {
    if (e.key === "Alt") document.body.classList.remove("writing");
    if (!view) return;
    const key =
      (e.ctrlKey || e.metaKey ? "Ctrl+" : "") +
      (e.shiftKey ? "Shift+" : "") +
      (e.altKey ? "Alt+" : "") +
      (e.code === "Backslash" ? "\\" : e.key.length === 1 ? e.key.toLowerCase() : e.key);
    const ws = session.root !== null;
    const keys: Record<string, () => unknown> = {
      "Ctrl+p": commands,
      "Ctrl+o": finder,
      "Ctrl+m": dictionary,
      "Ctrl+Shift+o": outline,
      "Ctrl+Alt+o": spacesPalette,
      "Ctrl+,": preferences,
      "Ctrl+s": () => save(true),
      "Ctrl+=": () => zoom(p.size + 1),
      "Ctrl++": () => zoom(p.size + 1),
      "Ctrl+Shift++": () => zoom(p.size + 1),
      "Ctrl+-": () => zoom(p.size - 1),
      "Ctrl+0": () => zoom(defaults.size),
    };
    if (ws)
      Object.assign(keys, {
        "Ctrl+n": newNote,
        "Ctrl+\\": () => sidebar!.toggle(),
        "Ctrl+Shift+e": () => sidebar!.focus(),
        "Ctrl+Shift+f": search,
        "Alt+ArrowLeft": () => travel("back"),
        "Alt+ArrowRight": () => travel("ahead"),
      });
    // F2 renames the open note from the editor; the sidebar handles F2 for its own rows.
    if (ws && rel && !sidebar!.contains(document.activeElement)) keys.F2 = () => sidebar!.rename(rel!);
    const fn = keys[key];
    if (!fn) return;
    // Capture phase: stop CodeMirror from also acting (it binds Ctrl+M and Alt+Arrows).
    e.preventDefault();
    e.stopPropagation();
    closeMenu();
    if (dialog.open) dialog.close();
    Promise.resolve(fn()).catch(fail);
  },
  true,
);
start().catch(fail);
