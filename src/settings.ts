import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import { open as chooseFile } from "@tauri-apps/plugin-dialog";
import { updateRow } from "./updates";
/** [paper, ink, muted, accent?]; accent falls back to the app's blue. */
export const themes: Record<string, string[]> = {
  "Warm Paper": ["#FAF8F5", "#24211D", "#9E9589"],
  "Pure Light": ["#FFFFFF", "#18181B", "#A1A1AA"],
  "True Dark": ["#0E0E10", "#E6E6E8", "#7C7C84"],
  "Nordic Slate": ["#11161D", "#DCE4EE", "#5C6B7E"],
  // Palettes as published by each project.
  "Catppuccin Latte": ["#eff1f5", "#4c4f69", "#8c8fa1", "#8839ef"],
  "Catppuccin Frappé": ["#303446", "#c6d0f5", "#838ba7", "#ca9ee6"],
  "Catppuccin Macchiato": ["#24273a", "#cad3f5", "#8087a2", "#c6a0f6"],
  "Catppuccin Mocha": ["#1e1e2e", "#cdd6f4", "#7f849c", "#cba6f7"],
  "Dracula": ["#282A36", "#F8F8F2", "#6272A4", "#BD93F9"],
  "Nord": ["#2e3440", "#d8dee9", "#616E88", "#88c0d0"],
  "Gruvbox Dark": ["#282828", "#ebdbb2", "#928374", "#fabd2f"],
  "Gruvbox Light": ["#fbf1c7", "#3c3836", "#928374", "#b57614"],
  "Solarized Light": ["#fdf6e3", "#657b83", "#93a1a1", "#268bd2"],
  "Solarized Dark": ["#002b36", "#839496", "#586e75", "#268bd2"],
  "Tokyo Night": ["#1a1b26", "#c0caf5", "#565f89", "#7aa2f7"],
  "Tokyo Night Day": ["#e1e2e7", "#3760bf", "#848cb5", "#2e7de9"],
  "Rosé Pine": ["#191724", "#e0def4", "#6e6a86", "#c4a7e7"],
  "Rosé Pine Dawn": ["#faf4ed", "#464261", "#9893a5", "#907aa9"],
  "One Dark": ["#282C34", "#ABB2BF", "#5C6370", "#61AFEF"],
  "Everforest Dark": ["#2d353b", "#d3c6aa", "#859289", "#a7c080"],
  "Kanagawa": ["#1F1F28", "#DCD7BA", "#727169", "#7E9CD8"],
};
/** Light papers have a bright red channel; everything else reads as dark. */
export const isLight = (paper: string) => parseInt(paper.slice(1, 3), 16) > 128;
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
  /** A stored image in ~/.narra/backgrounds behind the window, or "" for the theme's page. */
  background: "",
  dim: 30,
};
export type Pref = typeof defaults;
export function readPreferences(input:unknown):Pref {
  const result={...defaults};
  if(!input||typeof input!=="object")return result;
  const values=input as Record<string,unknown>;
  for(const k of ["size","height","width","scale","delay","dim"] as const){
    const bounds={size:[12,32],height:[1,2.2],width:[540,1100],scale:[.85,1.35],delay:[100,2000],dim:[0,80]};
    const value=values[k];
    if(typeof value==="number"&&Number.isFinite(value))result[k]=Math.max(bounds[k][0],Math.min(bounds[k][1],value));
  }
  for(const k of ["bg","ink","accent"] as const){
    const v=values[k];if(typeof v==="string"&&/^#[0-9a-f]{6}$/i.test(v))result[k]=v;
  }
  for(const k of ["body","mono"] as const){const v=values[k];if(typeof v==="string")result[k]=v}
  if(typeof values.background==="string"&&/^(|[0-9a-f]+(-\d+)?\.(png|jpg|gif|webp))$/.test(values.background))result.background=values.background;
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
    accent: colors[3] ?? "#5b8def",
    body: JSON.stringify(p.body) + ", Inter, system-ui, sans-serif",
    mono: JSON.stringify(p.mono) + ", monospace",
    size: p.size + "px",
    leading: String(p.height),
    width: p.width + "px",
    math: p.scale + "em",
  }))
    root.style.setProperty("--" + key, val);
  const light = isLight(colors[0]);
  root.style.colorScheme = light ? "light" : "dark";
  // Lets the dark logo artwork invert on light themes.
  root.dataset.scheme = root.style.colorScheme;
  // The page's gradient leans away from the ink: darker in dark themes, lighter in light ones.
  root.style.setProperty("--shade", light ? "#fff" : "#000");
  root.style.setProperty("--dim", p.dim + "%");
  backdrop(p.background);
  root.dataset.caret = p.caret;
  root.dataset.blink = p.blink;
  root.classList.toggle("typewriter", p.typewriter);
  if (!p.fade) document.body.classList.remove("writing");
}

/** The backgrounds folder, asked for once. */
let backgroundsDir: Promise<string> | null = null;
let shownBackground = "";
/** Puts the stored image behind the window, or takes it away. */
function backdrop(name: string) {
  const root = document.documentElement;
  if (!isTauri()) name = "";
  if (name === shownBackground) return;
  shownBackground = name;
  if (!name) {
    root.classList.remove("pictured");
    root.style.removeProperty("--picture");
    root.style.removeProperty("--frost");
    return;
  }
  (backgroundsDir ??= invoke<string>("backgrounds"))
    .then((dir) => {
      if (shownBackground !== name) return;
      const src = convertFileSrc(dir + (dir.includes("\\") ? "\\" : "/") + name);
      root.style.setProperty("--picture", `url(${JSON.stringify(src)})`);
      root.classList.add("pictured");
      root.style.removeProperty("--frost");
      frost(src, name);
    })
    .catch((e) => {
      backgroundsDir = null;
      console.error(e);
    });
}

/** A small blurred copy of the picture. Cells sit under a mask that stops backdrop-filter,
 *  so they paint this behind their tint instead, fixed to the window like the page. */
function frost(src: string, name: string) {
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => {
    if (shownBackground !== name) return;
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = Math.max(1, Math.round((320 * img.height) / img.width));
    const paint = canvas.getContext("2d")!;
    paint.filter = "blur(6px) saturate(150%)";
    // Overdrawn so the blur has no transparent rim.
    paint.drawImage(img, -16, -16, canvas.width + 32, canvas.height + 32);
    document.documentElement.style.setProperty("--frost", `url(${canvas.toDataURL("image/jpeg", 0.85)})`);
  };
  img.src = src;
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
  function range(k: "size" | "height" | "width" | "scale" | "delay" | "dim", label: string, [min, max, step]: number[], unit = "", hint?: string) {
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
    return r;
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
  // Themes live in Light / Dark / Custom tabs with spacious 3-column preview cards.
  const themeBlock = el("div", "theme-picker");
  const themeHead = el("div", "theme-head");
  const themeSummary = el("div", "theme-summary");
  const themeTitle = el("span", "theme-title", "Theme");
  const activeName = el("span", "theme-active-name", p.theme);
  const activeDots = el("span", "theme-active-dots");
  themeSummary.append(themeTitle, activeDots, activeName);

  const tabs = el("div", "seg theme-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Theme filter");

  const themeNames = Object.keys(themes);
  const lightThemes = themeNames.filter((n) => isLight(themes[n][0]));
  const darkThemes = themeNames.filter((n) => !isLight(themes[n][0]));
  type ThemeTab = "Light" | "Dark" | "Custom";
  const tabOf = (name: string): ThemeTab =>
    name === "Custom" ? "Custom" : themes[name] && isLight(themes[name][0]) ? "Light" : "Dark";
  let currentTab: ThemeTab = tabOf(p.theme);

  const swatches = el("div", "swatches");
  swatches.setAttribute("role", "radiogroup");
  swatches.setAttribute("aria-label", "Theme");
  const custom = el("div", "custom-panel");

  const swatchColors = (name: string) =>
    themes[name] ?? [p.bg, p.ink, p.accent, "#5b8def"];
  const renderDots = (target: HTMLElement, colors: string[]) => {
    target.replaceChildren();
    for (const c of [colors[0], colors[1], colors[2], colors[3] ?? "#5b8def"]) {
      const dot = el("i");
      dot.style.background = c;
      target.append(dot);
    }
  };
  const preview = (colors: string[]) => {
    const page = el("span", "page");
    page.style.background = colors[0];
    page.style.color = colors[1];
    const top = el("span", "page-top");
    top.append(el("b", "", "Aa"));
    const accentDot = el("em");
    accentDot.style.background = colors[3] ?? "#5b8def";
    top.append(accentDot);
    const lines = el("span", "page-lines");
    const l1 = el("i");
    l1.style.background = colors[2];
    const l2 = el("i");
    l2.style.background = colors[2];
    lines.append(l1, l2);
    page.append(top, lines);
    return page;
  };
  const updateSummary = (name: string) => {
    activeName.textContent = name;
    renderDots(activeDots, swatchColors(name));
  };

  const cards: { el: HTMLElement; tab: ThemeTab; radio: HTMLInputElement; name: string }[] = [];
  for (const [tab, list] of [["Light", lightThemes], ["Dark", darkThemes]] as const) {
    for (const name of list) {
      const opt = el("label", "swatch");
      opt.title = name;
      const radio = el("input");
      radio.type = "radio";
      radio.name = "pref-theme";
      radio.value = name;
      radio.checked = p.theme === name;
      radio.onchange = () => {
        apply({ theme: name });
        updateSummary(name);
      };
      const c = swatchColors(name);
      const meta = el("span", "swatch-meta");
      const label = el("span", "swatch-name", name);
      meta.append(label);
      opt.append(radio, preview(c), meta);
      swatches.append(opt);
      cards.push({ el: opt, tab, radio, name });
    }
  }

  // Custom theme editor with live preview card and hex readouts.
  const customPreview = preview([p.bg, p.ink, p.accent, "#5b8def"]);
  customPreview.classList.add("custom-preview");
  const customFields = el("div", "custom-fields");
  for (const [k, label] of [["bg", "Background"], ["ink", "Text"], ["accent", "Muted text"]] as const) {
    const pick = el("label", "custom-field");
    const input = el("input");
    input.type = "color";
    input.value = p[k];
    const text = el("span", "custom-label", label);
    const hex = el("code", "custom-hex", p[k].toLowerCase());
    input.oninput = () => {
      hex.textContent = input.value.toLowerCase();
      p = { ...p, theme: "Custom", [k]: input.value };
      apply({ theme: "Custom", [k]: input.value });
      if (k === "bg") customPreview.style.background = input.value;
      else if (k === "ink") customPreview.style.color = input.value;
      else customPreview.querySelectorAll<HTMLElement>(".page-lines i").forEach((i) => (i.style.background = input.value));
      for (const c of cards) c.radio.checked = false;
      updateSummary("Custom");
    };
    pick.append(input, text, hex);
    customFields.append(pick);
  }
  custom.append(customPreview, customFields);

  const tabButtons = new Map<ThemeTab, HTMLButtonElement>();
  const showTab = (tab: ThemeTab) => {
    currentTab = tab;
    for (const [t, btn] of tabButtons) btn.setAttribute("aria-selected", String(t === tab));
    swatches.hidden = tab === "Custom";
    custom.hidden = tab !== "Custom";
    for (const c of cards) c.el.hidden = c.tab !== tab;
  };
  for (const [tab, count] of [["Light", lightThemes.length], ["Dark", darkThemes.length], ["Custom", 0]] as const) {
    const btn = el("button", "theme-tab");
    btn.type = "button";
    btn.setAttribute("role", "tab");
    btn.textContent = count ? `${tab} ${count}` : tab;
    btn.onclick = () => showTab(tab);
    tabs.append(btn);
    tabButtons.set(tab, btn);
  }

  themeHead.append(themeSummary, tabs);
  themeBlock.append(themeHead, swatches, custom);
  group!.append(themeBlock);
  updateSummary(p.theme);
  showTab(currentTab);
  if (isTauri()) background();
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

  /** The window's background: the theme's page, or an image behind glass panels. */
  function background() {
    const { r, name } = row("Background", "An image behind the notes, blurred under the sidebar and composer");
    const seg = el("div", "seg");
    seg.setAttribute("role", "radiogroup");
    seg.setAttribute("aria-label", "Background");
    name.onclick = () => seg.querySelector<HTMLInputElement>(":checked")?.focus();
    const radios: Record<string, HTMLInputElement> = {};
    for (const o of ["Theme", "Image"]) {
      const opt = el("label");
      const radio = (radios[o] = el("input"));
      radio.type = "radio";
      radio.name = "pref-background";
      radio.value = o;
      opt.append(radio, o);
      seg.append(opt);
    }
    const change = el("button", "quiet", "Choose…");
    change.type = "button";
    const controls = el("div", "set-pair");
    controls.append(change, seg);
    r.append(controls);
    const dim = range("dim", "Dim background", [0, 80, 5], "%", "Keeps text legible over busy images");
    const show = () => {
      radios.Theme.checked = !p.background;
      radios.Image.checked = !!p.background;
      change.hidden = dim.hidden = !p.background;
    };
    async function pick() {
      try {
        const file = await chooseFile({
          title: "Choose a background image",
          filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "gif"] }],
        });
        if (typeof file === "string") apply({ background: await invoke<string>("set_background", { path: file }) });
      } catch (e) {
        console.error(e);
      }
      show();
    }
    radios.Theme.onchange = () => {
      apply({ background: "" });
      show();
    };
    radios.Image.onchange = pick;
    change.onclick = pick;
    show();
  }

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
  if (isTauri()) {
    const { r } = row("Updates", " ");
    updateRow(r, r.querySelector("small")!);
  }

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
