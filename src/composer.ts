// The box under a channel's cells. Whatever posts a cell, a person here or an agent later,
// goes through the host's one `submit(text)`.
import { EditorState, Prec, type ChangeSpec, type Extension } from "@codemirror/state";
import { EditorView, keymap, type ViewUpdate } from "@codemirror/view";
import { insertNewlineAndIndent } from "@codemirror/commands";
import { insertNewlineContinueMarkup } from "@codemirror/lang-markdown";
import { completionStatus, startCompletion } from "@codemirror/autocomplete";
import { equationRanges, insertTemplate } from "./editor";
import { insertImages, isWebUrl, type MediaHost } from "./media";
import { choose } from "./palette";
import "./composer.css";

export type ComposerHost = {
  /** The editor setup shared with cell editing. */
  extensions(): Extension[];
  /** Posts a new cell. */
  submit(text: string): unknown;
  /** Up in an empty composer: edit the last cell. Returns false when there is none. */
  editLast(): boolean;
  /** Escape: hand focus back to the channel. */
  leave(): void;
};

/** What the composer borrows from the app, set once at startup. */
export type ComposerTools = {
  media: MediaHost;
  /** Opens the symbol dictionary (Ctrl+M). */
  symbols(): unknown;
  /** The open workspace, so drafts of same-named notes in different folders never mix. */
  scope(): string | null;
};
let tools: ComposerTools | null = null;
export function configureComposer(t: ComposerTools) {
  tools = t;
}

/** Whether `pos` sits inside an open fenced code block. */
function inFence(state: EditorState, pos: number) {
  let fence: string | null = null;
  const upto = state.doc.lineAt(pos).number;
  for (let i = 1; i <= upto; i++) {
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(state.doc.line(i).text);
    if (!f) continue;
    if (fence === null) fence = f[1];
    else if (f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = null;
  }
  return fence !== null;
}
const inDisplayMath = (state: EditorState, pos: number) =>
  equationRanges(state).some((r) => r.display && pos >= r.from + 2 && pos <= r.to - 2);
/** Lines whose Enter continues the structure instead of sending: lists, quotes, tables. */
const STRUCTURE = /^\s*([-*+] |\d+[.)] |>|\|)/;
/** A leading Markdown block marker, which the list and heading tools replace. */
const MARKER = /^(\s*)(#{1,6} |[-*+] \[[ xX]\] |[-*+] |\d+[.)] |> )?/;

// ── Formatting ────────────────────────────────────────────────────────

/** Sets each selected line's block marker to `prefix(i)`, or clears it when all have it already. */
function setPrefix(v: EditorView, prefix: (i: number) => string, test: RegExp) {
  const { state } = v,
    sel = state.selection.main;
  const first = state.doc.lineAt(sel.from).number,
    last = state.doc.lineAt(sel.to).number;
  const lines = [];
  for (let n = first; n <= last; n++) lines.push(state.doc.line(n));
  const used = lines.filter((l) => l.text.trim() || lines.length === 1);
  const off = used.every((l) => test.test(l.text.replace(/^\s*/, "")));
  const changes: ChangeSpec[] = used.map((l, i) => {
    const m = MARKER.exec(l.text)!;
    const from = l.from + m[1].length;
    return { from, to: from + (m[2]?.length ?? 0), insert: off ? "" : prefix(i) };
  });
  v.dispatch({ changes, userEvent: "input", scrollIntoView: true });
  v.focus();
}
function cycleHeading(v: EditorView) {
  const line = v.state.doc.lineAt(v.state.selection.main.head);
  const level = /^(#{1,6}) /.exec(line.text)?.[1].length ?? 0;
  const next = level >= 3 ? "" : "#".repeat(level + 1) + " ";
  const m = MARKER.exec(line.text)!;
  const from = line.from + m[1].length;
  v.dispatch({ changes: { from, to: from + (m[2]?.length ?? 0), insert: next }, userEvent: "input" });
  v.focus();
}
/** Inserts a multi-line block on lines of its own, wrapping whole selected lines. */
function block(v: EditorView, template: string) {
  const { state } = v,
    sel = state.selection.main;
  if (!sel.empty) {
    const from = state.doc.lineAt(sel.from).from,
      to = state.doc.lineAt(sel.to).to;
    insertTemplate(v, template, from, to);
  } else {
    const line = state.doc.lineAt(sel.head);
    if (line.text.trim()) insertTemplate(v, "\n" + template, line.to, line.to, "");
    else insertTemplate(v, template, line.from, line.to, "");
  }
  v.focus();
}
function link(v: EditorView) {
  const sel = v.state.selection.main;
  const text = v.state.sliceDoc(sel.from, sel.to);
  if (sel.empty) insertTemplate(v, "[@](@)");
  else if (isWebUrl(text)) insertTemplate(v, `[@](${text})`, sel.from, sel.to, "");
  else insertTemplate(v, `[${text}](@)`, sel.from, sel.to, "");
  v.focus();
}
/** "[[" with its closing pair, then the note list. */
function noteLink(v: EditorView) {
  const { from, to } = v.state.selection.main;
  v.dispatch({ changes: { from, to, insert: "[[]]" }, selection: { anchor: from + 2 }, userEvent: "input.type" });
  v.focus();
  startCompletion(v);
}
/** Puts a URL on a line of its own, where it shows as a preview card. */
function embed(v: EditorView, url: string) {
  const line = v.state.doc.lineAt(v.state.selection.main.head);
  const after = !!line.text.trim();
  const insert = (after ? "\n" : "") + url + "\n";
  const from = after ? line.to : line.from;
  v.dispatch({
    changes: { from, to: line.to, insert },
    selection: { anchor: from + insert.length },
    userEvent: "input",
    scrollIntoView: true,
  });
  v.focus();
}
function embedPrompt(v: EditorView) {
  choose({
    title: "Embed link",
    placeholder: "Paste a link",
    empty: "Paste a video, post or page link",
    onError: (e) => tools?.media.fail(e),
    source: (q) =>
      /^https?:\/\/\S+$/i.test(q.trim()) ? [{ label: q.trim(), hint: "Embed", run: () => embed(v, q.trim()) }] : [],
  });
}

/**
 * After pasting or dropping an image or a bare URL as the last line, start a fresh line
 * below so it renders right away as it will in the cell.
 */
const roomAfterMedia = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !(tr.isUserEvent("input.paste") || tr.isUserEvent("input.drop"))) return tr;
  const doc = tr.newDoc,
    head = tr.newSelection.main.head,
    line = doc.lineAt(head);
  if (head !== line.to || line.number !== doc.lines) return tr;
  const text = line.text.trim();
  if (!/^!\[[^\]\n]*\]\([^)\n]+\)$/.test(text) && !/^https?:\/\/\S+$/i.test(text)) return tr;
  return [tr, { changes: { from: doc.length, insert: "\n" }, selection: { anchor: doc.length + 1 }, sequential: true }];
});

// ── Icons ─────────────────────────────────────────────────────────────

const svg = (d: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;
const icon = {
  bold: svg("M4.5 3h4a2.5 2.5 0 0 1 0 5h-4zM4.5 8h4.75a2.5 2.5 0 0 1 0 5H4.5z"),
  italic: svg("M7 3h5M4 13h5M9.5 3l-3 10"),
  heading: svg("M3.5 3v10M10.5 3v10M3.5 8h7M12.5 7.5l1.5-1V13"),
  h1: svg("M2.5 3.5v9M8.5 3.5v9M2.5 8h6M11.5 6.5l2-1.5v7.5"),
  h2: svg("M2 3.5v9M7.5 3.5v9M2 8h5.5M10.5 6.5a1.75 1.75 0 0 1 3.5.3c0 1.7-3.5 3.2-3.5 5.7H14"),
  h3: svg("M2 3.5v9M7.5 3.5v9M2 8h5.5M10.5 5.5h3.25l-1.75 2.25a1.9 1.9 0 1 1-1.6 3.4"),
  list: svg("M6.5 4.5h7M6.5 8h7M6.5 11.5h7M3 4.5h.01M3 8h.01M3 11.5h.01"),
  numbered: svg("M7 4.5h6.5M7 8h6.5M7 11.5h6.5M2.5 3.5l1-.5v3M2.5 9.25a1 1 0 0 1 2 .2c0 .8-2 1.3-2 2.55h2"),
  check: svg("M2.5 3h3.5v3.5H2.5zM8.5 4.75h5M2.5 10.5l1.25 1.25L6 9.5M8.5 10.75h5"),
  quote: svg("M3.5 3.5v9M6.5 5.5h7M6.5 8h7M6.5 10.5h4.5"),
  code: svg("M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5"),
  math: svg("M12 3.5H4l4 4.5-4 4.5h8"),
  table: svg("M2.5 3h11v10h-11zM2.5 6.5h11M2.5 10h11M7 6.5V13"),
  divider: svg("M2 8h12M5 4.5h6M5 11.5h6"),
  link: svg("M7 9.25a2.5 2.5 0 0 0 3.54 0l2-2a2.5 2.5 0 0 0-3.54-3.54l-.5.5M9 6.75a2.5 2.5 0 0 0-3.54 0l-2 2a2.5 2.5 0 0 0 3.54 3.54l.5-.5"),
  image: svg("M2.5 3h11v10h-11zM2.5 11l3.25-3.25L9 11l1.75-1.75L13.5 12M10.5 6.25h.01"),
  embed: svg("M2.5 3.5h11v9h-11zM6.75 6v4l3.5-2z"),
  symbol: svg("M5.5 13l1-10M10.5 13l1-10M3 6h11M2.5 10h11"),
  note: svg("M4 2.5h5.5L12.5 5.5v8H4zM9.5 2.5v3h3M6.5 8.5h3.5M6.5 11h2"),
  send: svg("M8 13V3.5M4 7.5l4-4 4 4"),
};

// ── Slash menu ────────────────────────────────────────────────────────

type Command = {
  label: string;
  /** Extra words the filter matches. */
  words: string;
  icon: string;
  hint?: string;
  /** Runs with the typed "/query" already removed. */
  run(v: EditorView): void;
};
const heading = (n: number) => (v: EditorView) => setPrefix(v, () => "#".repeat(n) + " ", new RegExp(`^#{${n}} `));
const bulleted = (v: EditorView) => setPrefix(v, () => "- ", /^[-*+] (?!\[[ xX]\] )/);
const checklist = (v: EditorView) => setPrefix(v, () => "- [ ] ", /^[-*+] \[[ xX]\] /);
const COMMANDS: Command[] = [
  { label: "Heading 1", words: "h1 title", icon: icon.h1, hint: "#", run: heading(1) },
  { label: "Heading 2", words: "h2 subtitle", icon: icon.h2, hint: "##", run: heading(2) },
  { label: "Heading 3", words: "h3", icon: icon.h3, hint: "###", run: heading(3) },
  { label: "Checklist", words: "todo task checkbox", icon: icon.check, hint: "- [ ]", run: checklist },
  { label: "Bulleted list", words: "ul unordered bullet", icon: icon.list, hint: "-", run: bulleted },
  { label: "Numbered list", words: "ol ordered", icon: icon.numbered, hint: "1.", run: (v) => setPrefix(v, (i) => `${i + 1}. `, /^\d+[.)] /) },
  { label: "Quote", words: "blockquote cite", icon: icon.quote, hint: ">", run: (v) => setPrefix(v, () => "> ", /^> /) },
  { label: "Code block", words: "pre fence snippet", icon: icon.code, hint: "```", run: (v) => block(v, "```\n@\n```") },
  { label: "Math block", words: "latex equation katex display", icon: icon.math, hint: "$$", run: (v) => block(v, "$$\n@\n$$") },
  { label: "Table", words: "grid columns rows", icon: icon.table, run: (v) => block(v, "| @ | @ |\n| --- | --- |\n| @ | @ |") },
  {
    label: "Divider",
    words: "hr rule line separator",
    icon: icon.divider,
    hint: "---",
    // After a paragraph, "---" would make it a heading; keep a blank line between.
    run: (v) => {
      const line = v.state.doc.lineAt(v.state.selection.main.head);
      const above = line.number > 1 && v.state.doc.line(line.number - 1).text.trim();
      insertTemplate(v, (above ? "\n" : "") + "---\n@", line.from, line.to, "");
    },
  },
  { label: "Image…", words: "picture photo upload file", icon: icon.image, run: () => composer?.pickImage() },
  { label: "Embed link…", words: "url video youtube tiktok instagram reel vimeo x twitter article card", icon: icon.embed, run: embedPrompt },
  { label: "Symbol", words: "greek math dictionary", icon: icon.symbol, hint: "Ctrl+M", run: () => tools?.symbols() },
  { label: "Link to note", words: "wiki backlink page", icon: icon.note, hint: "[[", run: noteLink },
];
/** The one live composer, for commands that open the image picker. */
let composer: Composer | null = null;

function matches(query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return COMMANDS;
  const terms = q.split(/\s+/);
  return COMMANDS.filter((c) => {
    const words = (c.label + " " + c.words).toLowerCase().split(/[\s…]+/);
    return terms.every((t) => words.some((w) => w.startsWith(t)));
  });
}

class SlashMenu {
  readonly el: HTMLElement;
  private items: Command[] = [];
  private index = 0;
  /** Where the "/" sits; the query runs from here to the caret. */
  from = -1;
  constructor(private view: EditorView) {
    this.el = document.createElement("div");
    this.el.className = "menu slash-menu";
    this.el.setAttribute("role", "listbox");
    this.el.setAttribute("aria-label", "Insert");
    this.el.id = "slash-menu";
    this.el.hidden = true;
    // Clicking a row keeps the caret in the editor.
    this.el.onmousedown = (e) => e.preventDefault();
    document.body.append(this.el);
  }
  get open() {
    return !this.el.hidden;
  }
  show(from: number, query: string) {
    const items = matches(query);
    if (!items.length) return this.close();
    const same = this.open && this.items.length === items.length && this.items.every((c, i) => c === items[i]);
    this.from = from;
    if (!same) {
      this.items = items;
      this.index = 0;
      this.render();
    }
    this.el.hidden = false;
    this.view.contentDOM.setAttribute("aria-controls", this.el.id);
    this.view.contentDOM.setAttribute("aria-expanded", "true");
    this.place();
  }
  close() {
    if (!this.open) return;
    this.el.hidden = true;
    this.from = -1;
    this.view.contentDOM.setAttribute("aria-expanded", "false");
    this.view.contentDOM.removeAttribute("aria-activedescendant");
  }
  move(step: number) {
    this.index = (this.index + step + this.items.length) % this.items.length;
    this.highlight();
  }
  /** Runs the highlighted command (or `i`) in place of the typed "/query". */
  pick(i = this.index) {
    const c = this.items[i],
      v = this.view;
    if (!c) return;
    const from = this.from,
      to = v.state.selection.main.head;
    this.close();
    v.dispatch({ changes: { from, to }, selection: { anchor: from }, userEvent: "delete" });
    c.run(v);
  }
  private render() {
    this.el.replaceChildren(
      ...this.items.map((c, i) => {
        const b = document.createElement("button");
        b.type = "button";
        b.tabIndex = -1;
        b.id = "slash-" + i;
        b.setAttribute("role", "option");
        b.innerHTML = c.icon;
        const label = document.createElement("span");
        label.className = "label";
        label.textContent = c.label;
        b.append(label);
        if (c.hint) {
          const k = document.createElement("kbd");
          k.textContent = c.hint;
          b.append(k);
        }
        b.onmousemove = () => {
          if (this.index === i) return;
          this.index = i;
          this.highlight();
        };
        b.onclick = () => this.pick(i);
        return b;
      }),
    );
    this.highlight();
  }
  private highlight() {
    this.el.querySelectorAll<HTMLElement>("[role=option]").forEach((b, i) => {
      b.setAttribute("aria-selected", String(i === this.index));
      if (i === this.index) b.scrollIntoView({ block: "nearest" });
    });
    this.view.contentDOM.setAttribute("aria-activedescendant", "slash-" + this.index);
  }
  /** Opens upward from the "/", since the composer sits at the bottom of the window. */
  private place() {
    const at = this.view.coordsAtPos(this.from);
    if (!at) return;
    const { width } = this.el.getBoundingClientRect();
    this.el.style.left = Math.max(8, Math.min(at.left - 10, innerWidth - width - 8)) + "px";
    this.el.style.bottom = innerHeight - at.top + 6 + "px";
  }
}

// ── The composer ──────────────────────────────────────────────────────

const DRAFT = "narra.draft:";
const tip = (label: string, keys?: string) => (keys ? `${label}  ${keys}` : label);

export class Composer {
  readonly view: EditorView;
  readonly dom: HTMLElement;
  private box: HTMLElement;
  private sendButton: HTMLButtonElement;
  private count: HTMLElement;
  private file: HTMLInputElement;
  private slash: SlashMenu;
  /** localStorage key of the draft being typed, fixed when its note opened. */
  private draftKey: string | null = null;
  private draftTimer = 0;
  constructor(
    parent: HTMLElement,
    private host: ComposerHost,
  ) {
    composer = this;
    this.dom = document.createElement("div");
    this.dom.id = "composer";
    this.box = document.createElement("div");
    this.box.className = "composer-box";
    const foot = document.createElement("div");
    foot.className = "composer-foot";
    const bar = document.createElement("div");
    bar.className = "composer-tools";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Formatting");
    this.count = document.createElement("span");
    this.count.className = "composer-count";
    this.count.setAttribute("aria-hidden", "true");
    this.sendButton = this.button(icon.send, "Send", "Enter", () => this.send());
    this.sendButton.className = "composer-send";
    this.file = document.createElement("input");
    this.file.type = "file";
    this.file.accept = "image/*";
    this.file.multiple = true;
    this.file.hidden = true;
    this.file.onchange = () => {
      const files = [...(this.file.files ?? [])].filter((f) => f.type.startsWith("image/"));
      this.file.value = "";
      if (files.length && tools) this.attach(files);
    };
    foot.append(bar, this.count, this.sendButton);
    this.box.append(foot, this.file);
    this.dom.append(this.box);
    parent.append(this.dom);
    this.view = new EditorView({ state: this.state("") });
    this.box.prepend(this.view.dom);
    this.slash = new SlashMenu(this.view);
    const v = () => this.view;
    const buttons: [string, string, string | undefined, () => unknown][] = [
      [icon.bold, "Bold", "Ctrl+B", () => insertTemplate(v(), "**@**")],
      [icon.italic, "Italic", "Ctrl+I", () => insertTemplate(v(), "*@*")],
      [icon.heading, "Heading", undefined, () => cycleHeading(v())],
      [icon.list, "Bulleted list", "-", () => bulleted(v())],
      [icon.check, "Checklist", "- [ ]", () => checklist(v())],
      [icon.code, "Code block", "```", () => block(v(), "```\n@\n```")],
      [icon.math, "Math block", "$$", () => block(v(), "$$\n@\n$$")],
      [icon.link, "Link", "Ctrl+K", () => link(v())],
      [icon.image, "Image", "Paste or drop", () => this.pickImage()],
    ];
    for (const [svgIcon, label, keys, run] of buttons)
      bar.append(
        this.button(svgIcon, label, keys, () => {
          run();
          this.view.focus();
        }),
      );
    const slash = this.button("<span>/</span>", "Commands", "/", () => this.openSlash());
    slash.classList.add("slash");
    bar.append(slash);
    // Files dropped on the box but outside the text land at the end.
    this.box.addEventListener("dragover", (e) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      this.box.classList.add("dropping");
    });
    this.box.addEventListener("dragleave", (e) => {
      if (!this.box.contains(e.relatedTarget as Node)) this.box.classList.remove("dropping");
    });
    this.box.addEventListener("drop", (e) => {
      this.box.classList.remove("dropping");
      if (this.view.dom.contains(e.target as Node)) return;
      const files = [...(e.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith("image/"));
      if (!files.length) return;
      e.preventDefault();
      this.attach(files, this.view.state.doc.length);
    });
    this.box.addEventListener("mousedown", (e) => {
      // A click in the padding around the text still puts the caret in it.
      if (e.target === this.box || e.target === foot || e.target === bar) {
        e.preventDefault();
        this.view.focus();
      }
    });
    addEventListener("pagehide", () => this.saveDraft());
    addEventListener("resize", () => this.slash.close());
    this.refresh();
  }
  private button(svgIcon: string, label: string, keys: string | undefined, run: () => unknown) {
    const b = document.createElement("button");
    b.type = "button";
    b.innerHTML = svgIcon;
    b.setAttribute("aria-label", label);
    b.dataset.tip = tip(label, keys);
    if (keys && keys.startsWith("Ctrl")) b.setAttribute("aria-keyshortcuts", keys.replace("Ctrl", "Control"));
    // Keep the caret and selection in the editor while clicking.
    b.onmousedown = (e) => e.preventDefault();
    b.onclick = () => run();
    return b;
  }
  private state(text: string) {
    const enter = (v: EditorView) => {
      if (this.slash.open) {
        this.slash.pick();
        return true;
      }
      if (completionStatus(v.state) === "active") return false;
      const { head } = v.state.selection.main;
      if (inFence(v.state, head) || inDisplayMath(v.state, head)) return insertNewlineAndIndent(v);
      if (STRUCTURE.test(v.state.doc.lineAt(head).text))
        return insertNewlineContinueMarkup(v) || insertNewlineAndIndent(v);
      this.send();
      return true;
    };
    const menu = (run: () => void) => () => {
      if (!this.slash.open) return false;
      run();
      return true;
    };
    return EditorState.create({
      doc: text,
      extensions: [
        Prec.highest(
          keymap.of([
            { key: "ArrowDown", run: menu(() => this.slash.move(1)) },
            { key: "ArrowUp", run: (v) => menu(() => this.slash.move(-1))() || (!v.state.doc.length && this.host.editLast()) },
            { key: "Tab", run: menu(() => this.slash.pick()) },
            { key: "Enter", run: enter },
            { key: "Mod-Enter", run: () => (this.send(), true) },
            { key: "Shift-Enter", run: (v) => insertNewlineContinueMarkup(v) || insertNewlineAndIndent(v) },
            { key: "Mod-b", run: (v) => (insertTemplate(v, "**@**"), true) },
            { key: "Mod-i", run: (v) => (insertTemplate(v, "*@*"), true) },
            { key: "Mod-k", run: (v) => (link(v), true) },
            {
              key: "Escape",
              run: (v) => {
                if (this.slash.open) return this.slash.close(), true;
                if (completionStatus(v.state)) return false;
                this.host.leave();
                if (v.hasFocus) v.contentDOM.blur();
                return true;
              },
            },
          ]),
        ),
        this.host.extensions(),
        roomAfterMedia,
        EditorView.updateListener.of((u) => this.updated(u)),
        EditorView.domEventHandlers({ blur: () => this.slash?.close() }),
        EditorView.contentAttributes.of({ "aria-label": "New cell", "aria-haspopup": "listbox" }),
      ],
    });
  }
  private updated(u: ViewUpdate) {
    if (u.docChanged) {
      this.refresh();
      clearTimeout(this.draftTimer);
      this.draftTimer = window.setTimeout(() => this.saveDraft(), 400);
    }
    if (u.docChanged || u.selectionSet) this.watchSlash(u);
  }
  /** Opens the menu when "/" is typed at the start of a line, and filters it as typing goes on. */
  private watchSlash(u: ViewUpdate) {
    const { state } = u,
      sel = state.selection.main,
      line = state.doc.lineAt(sel.head);
    const before = state.sliceDoc(line.from, sel.head);
    const m = sel.empty ? /^\/([\p{L}\d ]{0,24})$/u.exec(before) : null;
    if (!m || inFence(state, sel.head)) return this.slash.close();
    const typedSlash = before === "/" && u.transactions.some((t) => t.isUserEvent("input.type"));
    if (this.slash.open || typedSlash) this.slash.show(line.from, m[1]);
  }
  private openSlash() {
    const v = this.view,
      line = v.state.doc.lineAt(v.state.selection.main.head);
    const insert = line.text.trim() ? "\n/" : "/";
    const from = line.text.trim() ? line.to : line.from;
    v.dispatch({ changes: { from, to: line.to, insert }, selection: { anchor: from + insert.length } });
    v.focus();
    this.slash.show(from + insert.length - 1, "");
  }
  /** Shows the image picker; chosen images are saved beside the note like pasted ones. */
  pickImage() {
    this.file.click();
  }
  private attach(files: File[], pos = this.view.state.selection.main.head) {
    if (!tools) return;
    insertImages(this.view, files, pos, tools.media).then(() => this.view.focus());
  }
  private refresh() {
    const text = this.text();
    const empty = !text.trim();
    this.sendButton.disabled = empty;
    this.box.classList.toggle("has-text", !empty);
    if (empty) this.count.textContent = "";
    else {
      const words = text.match(/\S+/g)?.length ?? 0;
      this.count.textContent = `${words} ${words === 1 ? "word" : "words"} · ${[...text].length} chars`;
    }
  }
  /** Posts what is typed, if anything, and empties the box. */
  send() {
    const text = this.text();
    if (!text.trim()) return;
    this.set("");
    this.saveDraft();
    this.host.submit(text);
  }
  text() {
    return this.view.state.doc.toString();
  }
  /** Replaces the draft, starting a fresh undo history. */
  set(text: string) {
    this.slash.close();
    this.view.setState(this.state(text));
    this.view.dispatch({ selection: { anchor: text.length } });
    this.refresh();
  }
  /** Switches to the draft of note `key` (null: no note), keeping the one being left. */
  open(key: string | null) {
    this.saveDraft();
    this.draftKey = key === null ? null : DRAFT + (tools?.scope() ?? "") + "|" + key;
    this.set((this.draftKey && localStorage.getItem(this.draftKey)) || "");
  }
  /** The note moved: its draft follows it. */
  rename(key: string) {
    if (this.draftKey) localStorage.removeItem(this.draftKey);
    this.draftKey = DRAFT + (tools?.scope() ?? "") + "|" + key;
    this.saveDraft();
  }
  private saveDraft() {
    clearTimeout(this.draftTimer);
    if (!this.draftKey) return;
    const text = this.text();
    try {
      if (text.trim()) localStorage.setItem(this.draftKey, text);
      else localStorage.removeItem(this.draftKey);
    } catch {
      // Storage full: the draft still lives in the box until the window closes.
    }
  }
  focus() {
    this.view.focus();
  }
}
