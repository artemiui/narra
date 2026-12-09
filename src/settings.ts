import { invoke, isTauri } from "@tauri-apps/api/core";
export const themes: Record<string, string[]> = {
  "Warm Paper": ["#FAF8F5", "#24211D", "#9E9589"],
  "Pure Light": ["#FFFFFF", "#18181B", "#A1A1AA"],
  "True Dark": ["#0E0E10", "#E6E6E8", "#7C7C84"],
  "Nordic Slate": ["#11161D", "#DCE4EE", "#5C6B7E"],
};
export const defaults = {
  theme: "True Dark",
  body: "Inter",
  mono: "Consolas",
  size: 19,
  height: 1.35,
  width: 740,
  scale: 1,
  bg: "#0e0e10",
  ink: "#e6e6e8",
  accent: "#806d49",
  caret: "Bar",
  blink: "Smooth",
  fade: true,
  raw: false,
  typewriter: false,
  expand: true,
  delay: 300,
  previews: true,
  monitor: true,
  updates: true,
};
export type Pref = typeof defaults;
export function readPreferences(input:unknown):Pref {
  const result={...defaults};
  if(!input||typeof input!=="object")return result;
  const values=input as Record<string,unknown>;
  for(const k of ["size","height","width","scale","delay"] as const){
    const bounds={size:[12,32],height:[1,2.2],width:[540,1100],scale:[.85,1.35],delay:[100,2000]};
    const value=values[k];
    if(typeof value==="number"&&Number.isFinite(value))result[k]=Math.max(bounds[k][0],Math.min(bounds[k][1],value));
  }
  for(const k of ["bg","ink","accent"] as const){
    const v=values[k];if(typeof v==="string"&&/^#[0-9a-f]{6}$/i.test(v))result[k]=v;
  }
  for(const k of ["body","mono"] as const){const v=values[k];if(typeof v==="string")result[k]=v}
  for(const k of ["raw","fade","expand","typewriter","previews","monitor","updates"] as const){const v=values[k];if(typeof v==="boolean")result[k]=v}
  for(const [k,allowed] of Object.entries({theme:[...Object.keys(themes),"Custom"],caret:["Bar","Block","Underline"],blink:["Smooth","Standard","Solid"]}) as [("theme"|"caret"|"blink"),string[]][]){
    const v=values[k];if(typeof v==="string"&&allowed.includes(v))result[k]=v;
  }
  return result;
}
export function appearance(p: Pref) {
  const root = document.documentElement,
    colors = themes[p.theme] ?? [p.bg, p.ink, p.accent];
  for (const [key, val] of Object.entries({
    paper: colors[0],
    ink: colors[1],
    muted: colors[2],
    body: JSON.stringify(p.body) + ", Inter, system-ui, sans-serif",
    mono: JSON.stringify(p.mono) + ", monospace",
    size: p.size + "px",
    leading: String(p.height),
    width: p.width + "px",
    math: p.scale + "em",
  }))
    root.style.setProperty("--" + key, val);
  root.style.colorScheme = parseInt(colors[0].slice(1, 3), 16) > 128 ? "light" : "dark";
  // Lets the dark logo artwork invert on light themes.
  root.dataset.scheme = root.style.colorScheme;
  root.dataset.caret = p.caret;
  root.dataset.blink = p.blink;
  root.classList.toggle("typewriter", p.typewriter);
  if (!p.fade) document.body.classList.remove("writing");
}

/** System font names, fetched once per session. */
let fontNames: Promise<string[]> | null = null;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};

export function settings(
  panel: HTMLElement,
  p: Pref,
  apply: (p: Partial<Pref>) => void,
  raw: () => void,
) {
  const root = el("div", "settings");
  const cap = el("div", "set-cap");
  const heading = el("h1", "", "Preferences");
  heading.id = "heading";
  const close = el("button", "keycap", "Esc");
  close.type = "button";
  close.setAttribute("aria-label", "Close preferences");
  close.onclick = () => panel.closest("dialog")!.close();
  cap.append(heading, close);
  const nav = el("div", "set-nav");
  nav.setAttribute("role", "navigation");
  nav.setAttribute("aria-label", "Sections");
  const body = el("div", "prefs");
  // Focus lands here on open, so no control shows a focus ring until the keyboard moves.
  body.tabIndex = -1;
  body.autofocus = true;
  const foot = el("footer");
  const rawBtn = el("button", "quiet", "Open config.json");
  const reset = el("button", "quiet", "Reset to defaults");
  foot.append(rawBtn, reset);
  root.append(cap, nav, body, foot);
  panel.replaceChildren(root);

  const sections: [HTMLElement, HTMLButtonElement][] = [];
  let group: HTMLElement,
    pinned = 0;
  function section(name: string) {
    const h = el("h2", "", name);
    group = el("div", "group");
    const sec = el("section");
    sec.append(h, group);
    body.append(sec);
    const link = el("button", "", name);
    link.type = "button";
    link.onclick = () => {
      // The scroll this causes must not move the highlight off the section that was clicked.
      pinned = performance.now() + 150;
      sec.scrollIntoView({ block: "start" });
      mark(link);
    };
    nav.append(link);
    sections.push([sec, link]);
  }
  function mark(active: HTMLButtonElement) {
    for (const [, b] of sections) b.toggleAttribute("aria-current", b === active);
  }
  /** One labelled row; the control goes on the right. */
  function row(label: string, hint?: string) {
    const r = el("div", "set-row");
    const text = el("div", "set-text");
    const name = el("label", "", label);
    text.append(name);
    if (hint) text.append(el("small", "", hint));
    r.append(text);
    group.append(r);
    return { r, name };
  }
  let ids = 0;
  const bind = (name: HTMLLabelElement, control: HTMLElement) => {
    control.id = "pref-" + ++ids;
    name.htmlFor = control.id;
  };
  function toggle(k: "fade" | "typewriter" | "raw" | "expand" | "previews" | "monitor" | "updates", label: string, hint?: string) {
    const { r, name } = row(label, hint);
    const box = el("input", "switch");
    box.type = "checkbox";
    box.checked = p[k];
    box.onchange = () => apply({ [k]: box.checked });
    bind(name, box);
    r.append(box);
  }
  function choice(k: "caret" | "blink", label: string, options: string[], hint?: string) {
    const { r, name } = row(label, hint);
    const seg = el("div", "seg");
    seg.setAttribute("role", "radiogroup");
    seg.setAttribute("aria-label", label);
    name.onclick = () => seg.querySelector<HTMLInputElement>(":checked")?.focus();
    for (const o of options) {
      const opt = el("label");
      const radio = el("input");
      radio.type = "radio";
      radio.name = "pref-" + k;
      radio.value = o;
      radio.checked = p[k] === o;
      radio.onchange = () => apply({ [k]: o });
      opt.append(radio, o);
      seg.append(opt);
    }
    r.append(seg);
  }
  function range(k: "size" | "height" | "width" | "scale" | "delay", label: string, [min, max, step]: number[], unit = "", hint?: string) {
    const { r, name } = row(label, hint);
    const wrap = el("div", "range");
    const slider = el("input");
    slider.type = "range";
    slider.setAttribute("aria-label", label);
    const number = el("input");
    number.type = "number";
    bind(name, number);
    wrap.append(slider, number);
    wrap.append(el("span", "unit", unit));
    for (const i of [slider, number]) {
      i.min = String(min);
      i.max = String(max);
      i.step = String(step);
      i.value = String(p[k]);
      i.oninput = () => {
        if (!i.value || !i.validity.valid) return;
        slider.value = number.value = i.value;
        apply({ [k]: +i.value });
      };
    }
    r.append(wrap);
  }
  function font(k: "body" | "mono", label: string, hint?: string) {
    const { r, name } = row(label, hint);
    const input = el("input", "text");
    input.type = "text";
    input.spellcheck = false;
    input.setAttribute("list", "fonts");
    input.value = p[k];
    input.style.fontFamily = JSON.stringify(p[k]);
    input.oninput = () => {
      apply({ [k]: input.value });
      input.style.fontFamily = JSON.stringify(input.value);
    };
    bind(name, input);
    r.append(input);
  }

  section("Appearance");
  // Themes are previews you click, not names in a list.
  const swatches = el("div", "swatches");
  swatches.setAttribute("role", "radiogroup");
  swatches.setAttribute("aria-label", "Theme");
  const custom = el("div", "custom");
  const preview = (colors: string[]) => {
    const page = el("span", "page");
    page.style.background = colors[0];
    page.style.color = colors[1];
    const aa = el("b", "", "Aa");
    const lines = el("i");
    lines.style.background = colors[2];
    page.append(aa, lines);
    return page;
  };
  for (const name of [...Object.keys(themes), "Custom"]) {
    const opt = el("label", "swatch");
    const radio = el("input");
    radio.type = "radio";
    radio.name = "pref-theme";
    radio.value = name;
    radio.checked = p.theme === name;
    radio.onchange = () => {
      apply({ theme: name });
      custom.hidden = name !== "Custom";
    };
    opt.append(radio, preview(themes[name] ?? [p.bg, p.ink, p.accent]), el("span", "", name));
    swatches.append(opt);
  }
  group!.append(swatches, custom);
  custom.hidden = p.theme !== "Custom";
  for (const [k, label] of [["bg", "Background"], ["ink", "Text"], ["accent", "Muted text"]] as const) {
    const pick = el("label");
    const input = el("input");
    input.type = "color";
    input.value = p[k];
    input.oninput = () => {
      apply({ [k]: input.value });
      const page = swatches.lastElementChild!.querySelector<HTMLElement>(".page")!;
      if (k === "bg") page.style.background = input.value;
      else if (k === "ink") page.style.color = input.value;
      else page.querySelector("i")!.style.background = input.value;
    };
    pick.append(input, label);
    custom.append(pick);
  }
  font("body", "Writing font");
  font("mono", "Code font", "Code, LaTeX and raw Markdown");
  const fonts = el("datalist");
  fonts.id = "fonts";
  body.append(fonts);
  if (isTauri()) {
    fontNames ??= invoke<string[]>("list_system_fonts").catch((e) => {
      fontNames = null;
      console.error(e);
      return [];
    });
    fontNames.then((names) => fonts.append(...names.map((n) => new Option(n))));
  }
  range("size", "Text size", [12, 32, 1], "px");
  range("height", "Line spacing", [1, 2.2, 0.05]);
  range("width", "Column width", [540, 1100, 10], "px");
  range("scale", "Math size", [0.85, 1.35, 0.05], "×");

  section("Editor");
  choice("caret", "Caret", ["Bar", "Block", "Underline"]);
  choice("blink", "Caret blink", ["Smooth", "Standard", "Solid"]);
  toggle("typewriter", "Typewriter scroll", "Keeps the current line centered");
  toggle("fade", "Hide title bar while typing", "Move the mouse to the top to show it");
  toggle("raw", "Show raw Markdown");
  toggle("expand", "Expand math keywords", "In math, alpha then Space becomes \\alpha");
  range("delay", "Autosave after", [100, 2000, 50], "ms", "Once you stop typing");

  section("Links");
  toggle("previews", "Link previews", "Loads cards for links on their own line, and web images");

  section("System");
  toggle("monitor", "Memory and CPU use", "Shown in the title bar");
  toggle("updates", "Check for updates automatically", "Once a day, in the background");

  mark(sections[0][1]);
  // Highlight the section in view; reads layout only on scroll, once per frame.
  let frame = 0;
  body.onscroll = () => {
    if (frame || performance.now() < pinned) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const top = body.getBoundingClientRect().top + 24;
      let current = sections[0][1];
      for (const [sec, link] of sections) if (sec.getBoundingClientRect().top <= top) current = link;
      if (body.scrollTop + body.clientHeight >= body.scrollHeight - 2) current = sections[sections.length - 1][1];
      mark(current);
    });
  };

  rawBtn.onclick = raw;
  reset.onclick = () => {
    apply(defaults);
    settings(panel, p, apply, raw);
    panel.querySelector<HTMLElement>(".prefs")!.focus();
  };
}
