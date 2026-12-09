// Wiki links in the editor: rendering, following, completion and the backlinks section.
// Resolution mirrors src-tauri/src/links.rs so styling matches what Rust indexes.
import { StateEffect, StateField, type EditorState, type Range } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { autocompletion, type CompletionContext } from "@codemirror/autocomplete";
import { split } from "./api";

export type Backlink = { path: string; line: number; context: string; ranges: [number, number][]; count: number };

export type LinkHost = {
  notes(): string[];
  current(): string | null;
  follow(target: string, heading: string | null): unknown;
  headings(rel: string): Promise<string[]>;
  open(rel: string, line: number): unknown;
};

const LINK = /(!?)\[\[([^[\]\n]+?)\]\]/g;
const stem = (rel: string) => rel.replace(/\.(md|markdown)$/i, "");
const folderOf = (rel: string) => rel.slice(0, Math.max(0, rel.lastIndexOf("/")));

/** Builds a resolver for the current set of notes (same rules as Rust's `Names`). */
export function resolver(notes: string[]) {
  const byPath = new Map<string, string>(),
    byName = new Map<string, string[]>();
  for (const rel of notes) {
    const key = stem(rel).toLowerCase();
    byPath.set(key, rel);
    const name = key.slice(key.lastIndexOf("/") + 1);
    const list = byName.get(name);
    if (list) list.push(rel);
    else byName.set(name, [rel]);
  }
  const resolve = (target: string, from: string): string | null => {
    const key = stem(target.trim().replaceAll("\\", "/").replace(/^\/+/, "")).toLowerCase();
    if (key.includes("/")) {
      const here = folderOf(from).toLowerCase();
      return byPath.get(key) ?? (here ? byPath.get(here + "/" + key) : undefined) ?? null;
    }
    const list = byName.get(key);
    if (!list) return null;
    return list.find((c) => folderOf(c).toLowerCase() === folderOf(from).toLowerCase()) ?? list[0];
  };
  /** The shortest link text that reliably reaches `rel` from `from`. */
  const text = (rel: string, from: string) => {
    const s = stem(rel),
      name = s.slice(s.lastIndexOf("/") + 1);
    const unique = (byName.get(name.toLowerCase())?.length ?? 0) === 1;
    const near = folderOf(rel).toLowerCase() === folderOf(from).toLowerCase();
    return (unique || near) && resolve(name, from) === rel ? name : s;
  };
  return { resolve, text };
}

let cached: { notes: string[]; r: ReturnType<typeof resolver> } | null = null;
function names(host: LinkHost) {
  const notes = host.notes();
  if (cached?.notes !== notes) cached = { notes, r: resolver(notes) };
  return cached.r;
}

function inCode(state: EditorState, pos: number) {
  for (let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent)
    if (/^(FencedCode|InlineCode|CodeBlock|CodeText)$/.test(n.name)) return true;
  return false;
}

type Parsed = { from: number; to: number; open: number; close: number; target: string; heading: string | null; pipe: number };
function parse(match: RegExpMatchArray, base: number): Parsed {
  const from = base + match.index!,
    to = from + match[0].length,
    open = from + match[1].length + 2,
    inner = match[2];
  const pipe = inner.indexOf("|"),
    hash = inner.indexOf("#");
  const end = Math.min(...[pipe, hash].filter((i) => i >= 0), inner.length);
  const heading = hash >= 0 && (pipe < 0 || hash < pipe) ? inner.slice(hash + 1, pipe < 0 ? undefined : pipe).trim() : null;
  return { from, to, open, close: to - 2, target: inner.slice(0, end).trim(), heading, pipe };
}

/** The wiki link under `pos`, if any. */
export function linkAt(state: EditorState, pos: number) {
  const line = state.doc.lineAt(pos);
  for (const m of line.text.matchAll(LINK)) {
    const link = parse(m, line.from);
    if (pos >= link.from && pos <= link.to && !inCode(state, link.from)) return link;
  }
  return null;
}

/** Notes changed: re-style links whose targets appeared or disappeared. */
export const refreshLinks = StateEffect.define<null>();

function decorate(view: EditorView, host: LinkHost): DecorationSet {
  const out: Range<Decoration>[] = [];
  const { resolve } = names(host);
  const from = host.current() ?? "";
  const sel = view.state.selection.main;
  const hide = Decoration.replace({});
  const bracket = Decoration.mark({ class: "cm-wikilink-bracket" });
  for (const range of view.visibleRanges) {
    const text = view.state.sliceDoc(range.from, range.to);
    for (const m of text.matchAll(LINK)) {
      const link = parse(m, range.from);
      if (inCode(view.state, link.from)) continue;
      const missing = link.target !== "" && !resolve(link.target, from);
      const mark = Decoration.mark({
        class: "cm-wikilink" + (missing ? " cm-wikilink-missing" : ""),
        attributes: {
          title: missing ? `Create “${link.target}”` : `Open ${link.target}`,
          spellcheck: "false", // note names aren't dictionary words
        },
      });
      if (sel.from <= link.to && sel.to >= link.from) {
        // Editing: keep the syntax, but quiet the brackets.
        out.push(bracket.range(link.from, link.open), mark.range(link.open, link.close), bracket.range(link.close, link.to));
        continue;
      }
      const shown = link.pipe >= 0 ? link.open + link.pipe + 1 : link.open;
      out.push(hide.range(link.from, shown));
      if (link.close > shown) out.push(mark.range(shown, link.close));
      out.push(hide.range(link.close, link.to));
    }
  }
  return Decoration.set(out, true);
}

/** Live-preview rendering of wiki links; belongs with the other preview decorations. */
export function linkPreview(host: LinkHost) {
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

// ── Backlinks section at the end of the note ──────────────────────────

export const setBacklinks = StateEffect.define<Backlink[] | null>();

class BacklinksWidget extends WidgetType {
  constructor(
    readonly list: Backlink[],
    readonly host: LinkHost,
  ) {
    super();
  }
  eq(other: BacklinksWidget) {
    return JSON.stringify(other.list) === JSON.stringify(this.list);
  }
  toDOM() {
    return backlinksSection(this.list, this.host);
  }
  ignoreEvent() {
    return true;
  }
}

/** "Linked from N notes": each linking note with the line that mentions this one. */
export function backlinksSection(list: Backlink[], host: LinkHost) {
  const section = document.createElement("section");
  section.className = "backlinks";
  section.setAttribute("aria-label", "Linked from");
  const h = document.createElement("h2");
  h.textContent = `Linked from ${list.length} ${list.length === 1 ? "note" : "notes"}`;
  section.append(h);
  for (const b of list) {
    const { folder, name } = split(b.path);
    const button = document.createElement("button");
    button.type = "button";
    const title = document.createElement("span");
    title.className = "from";
    title.textContent = name;
    if (folder) {
      const where = document.createElement("small");
      where.textContent = folder;
      title.append(where);
    }
    if (b.count > 1) {
      const count = document.createElement("small");
      count.textContent = `${b.count} mentions`;
      title.append(count);
    }
    const context = document.createElement("span");
    context.className = "context";
    let last = 0;
    for (const [a, z] of b.ranges) {
      context.append(b.context.slice(last, a));
      const m = document.createElement("mark");
      m.textContent = b.context.slice(a, z);
      context.append(m);
      last = z;
    }
    context.append(b.context.slice(last));
    button.append(title, context);
    button.onclick = () => host.open(b.path, b.line);
    section.append(button);
  }
  return section;
}

function backlinksField(host: LinkHost) {
  const build = (state: EditorState, list: Backlink[] | null) =>
    list?.length
      ? Decoration.set([
          Decoration.widget({ widget: new BacklinksWidget(list, host), block: true, side: 1 }).range(state.doc.length),
        ])
      : Decoration.none;
  return StateField.define<{ list: Backlink[] | null; deco: DecorationSet }>({
    create: () => ({ list: null, deco: Decoration.none }),
    update(value, tr) {
      let list = value.list;
      for (const e of tr.effects) if (e.is(setBacklinks)) list = e.value;
      if (list === value.list && !tr.docChanged) return value;
      return { list, deco: build(tr.state, list) };
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
  });
}

// ── Completion after "[[" and "[[note#" ──────────────────────────────

function completions(host: LinkHost) {
  return async (ctx: CompletionContext) => {
    const head = ctx.matchBefore(/\[\[[^[\]|\n]*$/);
    if (!head || inCode(ctx.state, head.from)) return null;
    const inner = head.text.slice(2);
    const closed = ctx.state.sliceDoc(ctx.pos, ctx.pos + 2) === "]]";
    const apply = (text: string) => (view: EditorView, _c: unknown, from: number, to: number) =>
      view.dispatch({
        changes: { from, to, insert: closed ? text : text + "]]" },
        selection: { anchor: from + text.length + 2 },
      });
    const from = host.current() ?? "";
    const { resolve, text } = names(host);
    const hash = inner.indexOf("#");
    if (hash >= 0) {
      const target = inner.slice(0, hash);
      const rel = target.trim() ? resolve(target, from) : host.current();
      if (!rel) return null;
      const headings = await host.headings(rel);
      return {
        from: head.from + 2 + hash + 1,
        options: headings.map((h) => ({ label: h, type: "heading", apply: apply(h) })),
        validFor: /^[^[\]|#\n]*$/,
      };
    }
    return {
      from: head.from + 2,
      options: host
        .notes()
        .filter((n) => n !== host.current())
        .map((n) => {
          const label = text(n, from);
          const folder = split(n).folder;
          return { label, detail: label.includes("/") ? undefined : folder || undefined, apply: apply(label) };
        }),
      validFor: /^[^[\]|#\n]*$/,
    };
  };
}

/** Wiki-link behavior that applies in both live preview and raw mode. */
export function links(host: LinkHost) {
  const followAt = (view: EditorView, pos: number) => {
    const link = linkAt(view.state, pos);
    if (!link) return false;
    Promise.resolve(host.follow(link.target, link.heading)).catch(() => {});
    return true;
  };
  return [
    backlinksField(host),
    autocompletion({ override: [completions(host)], icons: false, maxRenderedOptions: 60 }),
    // Ctrl+Enter (Alt+Enter too) opens the link under the cursor; otherwise Enter behaves as usual.
    keymap.of([
      { key: "Mod-Enter", run: (v) => followAt(v, v.state.selection.main.head) },
      { key: "Alt-Enter", run: (v) => followAt(v, v.state.selection.main.head) },
    ]),
    EditorView.domEventHandlers({
      mousedown(e, view) {
        if (e.button !== 0 || e.shiftKey || e.altKey) return false;
        const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
        if (pos === null) return false;
        // A plain click opens a rendered link; a link being edited takes the click as a caret move.
        if (!(e.ctrlKey || e.metaKey)) {
          const link = linkAt(view.state, pos);
          const sel = view.state.selection.main;
          const editing = link && sel.from <= link.to && sel.to >= link.from;
          if (!link || editing || !(e.target as Element).closest?.(".cm-wikilink")) return false;
        }
        if (!followAt(view, pos)) return false;
        e.preventDefault();
        return true;
      },
    }),
  ];
}
