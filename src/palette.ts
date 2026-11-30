import katex from "katex";

export type Row = {
  label: string;
  /** Second line under the label, such as a note's folder or a symbol's category. */
  detail?: string;
  /** Right-aligned muted text, such as a keyboard shortcut or an edit time. */
  hint?: string;
  /** Right-aligned LaTeX source. */
  code?: string;
  /** KaTeX source rendered as a leading glyph. */
  glyph?: string;
  /** UTF-16 offsets in `label` and `detail` to emphasize as matches. */
  marks?: number[];
  detailMarks?: number[];
  run: () => unknown;
};

export type Chooser = {
  title: string;
  placeholder: string;
  source: (query: string) => Row[] | Promise<Row[]>;
  /** Shift+Enter: act on the typed text itself, e.g. create a note with that name. */
  alternate?: (query: string) => unknown;
  empty?: string;
  /** Text to start with, selected so typing replaces it. */
  initial?: string;
  onError: (e: unknown) => void;
};

const dialog = document.querySelector("dialog")!;
const panel = document.querySelector<HTMLElement>("#panel")!;

function emphasize(text: string, marks?: number[]) {
  const span = document.createElement("span");
  if (!marks?.length) {
    span.textContent = text;
    return span;
  }
  const hit = new Set(marks);
  let run = "",
    marked = false;
  const flush = () => {
    if (!run) return;
    if (marked) {
      const m = document.createElement("mark");
      m.textContent = run;
      span.append(m);
    } else span.append(run);
    run = "";
  };
  for (let i = 0; i < text.length; i++) {
    if (hit.has(i) !== marked) {
      flush();
      marked = !marked;
    }
    run += text[i];
  }
  flush();
  return span;
}

export function choose(o: Chooser) {
  panel.innerHTML =
    '<div class="cap"><h1 id="heading"></h1><kbd>Esc</kbd></div><input id="search" type="search" autocomplete="off" spellcheck="false"><div class="results" role="listbox" id="palette-options"></div>';
  panel.querySelector("h1")!.textContent = o.title;
  const input = panel.querySelector("input")!,
    list = panel.querySelector<HTMLElement>(".results")!;
  input.placeholder = o.placeholder;
  input.setAttribute("aria-label", o.placeholder);
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", list.id);
  input.setAttribute("aria-expanded", "true");
  let rows: Row[] = [],
    index = 0,
    seq = 0;

  function pick(i: number) {
    const row = rows[i];
    if (!row) return;
    dialog.close();
    Promise.resolve(row.run()).catch(o.onError);
  }
  function highlight() {
    input.setAttribute("aria-activedescendant", rows.length ? "choice-" + index : "");
    list.querySelectorAll<HTMLElement>("[role=option]").forEach((b, i) => {
      b.setAttribute("aria-selected", String(i === index));
      if (i === index) b.scrollIntoView({ block: "nearest" });
    });
  }
  function render() {
    list.replaceChildren();
    rows.forEach((row, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.tabIndex = -1;
      btn.id = "choice-" + i;
      btn.setAttribute("role", "option");
      if (row.glyph !== undefined) {
        const glyph = document.createElement("i");
        katex.render(row.glyph, glyph, { throwOnError: false });
        btn.append(glyph);
      }
      const name = emphasize(row.label, row.marks);
      name.className = "label";
      if (row.detail) {
        const small = emphasize(row.detail, row.detailMarks);
        const wrap = document.createElement("small");
        wrap.append(...small.childNodes);
        name.append(wrap);
      }
      btn.append(name);
      if (row.code) {
        const code = document.createElement("code");
        code.textContent = row.code;
        btn.append(code);
      }
      if (row.hint) {
        const hint = document.createElement("span");
        hint.className = "hint";
        hint.textContent = row.hint;
        btn.append(hint);
      }
      btn.onclick = () => pick(i);
      btn.onmousemove = () => {
        if (index !== i) {
          index = i;
          highlight();
        }
      };
      list.append(btn);
    });
    if (!rows.length) {
      const none = document.createElement("p");
      none.className = "none";
      none.textContent = o.empty ?? "No matches";
      list.append(none);
    }
    highlight();
  }
  async function draw() {
    const mine = ++seq;
    let next: Row[];
    try {
      next = await o.source(input.value);
    } catch (e) {
      o.onError(e);
      return;
    }
    if (mine !== seq || !dialog.open) return; // a newer keystroke already answered
    rows = next;
    index = 0;
    render();
  }
  input.oninput = draw;
  input.onkeydown = (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!rows.length) return;
      index = (index + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
      highlight();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey && o.alternate && input.value.trim()) {
        dialog.close();
        Promise.resolve(o.alternate(input.value)).catch(o.onError);
      } else pick(index);
    }
  };
  if (o.initial) input.value = o.initial;
  if (!dialog.open) dialog.showModal();
  draw();
  input.focus();
  input.select();
}
