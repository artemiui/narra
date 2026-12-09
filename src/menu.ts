/** A small icon button shown on a menu row's hover or focus, with a key that runs it. */
export type MenuAction = { label: string; icon: string; key: "Shift+Enter" | "Delete"; run: () => unknown };
export type MenuItem =
  | {
      label: string;
      keys?: string;
      run: () => unknown;
      /** A check slot is drawn for every row once any row sets this. */
      checked?: boolean;
      /** Muted text after the label, such as "Unavailable". */
      note?: string;
      /** Shown in mono at the bottom of the menu while the row has focus, and as its tooltip. */
      detail?: string;
      actions?: MenuAction[];
    }
  | "-";

let open: { el: HTMLElement; restore: Element | null; anchor: HTMLElement | null } | null = null;

/** Whether the menu opened from `anchor` is showing, so a second click can close it. */
export const menuOpenFrom = (anchor: HTMLElement) => open?.anchor === anchor;

export function closeMenu() {
  if (!open) return;
  const { el, restore, anchor } = open;
  open = null;
  el.remove();
  anchor?.setAttribute("aria-expanded", "false");
  if (restore instanceof HTMLElement && restore.isConnected) restore.focus();
}

/** Shortens a long path in the middle, keeping the drive and the folder names that matter. */
export const elide = (s: string, n = 48) => (s.length <= n ? s : s.slice(0, 10) + "…" + s.slice(s.length - (n - 11)));
const check = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>';

/** Shows a keyboard-navigable menu at viewport coordinates. */
export function showMenu(
  x: number,
  y: number,
  items: MenuItem[],
  onError: (e: unknown) => void,
  { className = "", anchor = null as HTMLElement | null } = {},
) {
  closeMenu();
  const el = document.createElement("div");
  el.className = ("menu " + className).trim();
  el.setAttribute("role", "menu");
  const buttons: HTMLButtonElement[] = [];
  const rows = new Map<HTMLButtonElement, Exclude<MenuItem, "-">>();
  const checks = items.some((i) => i !== "-" && i.checked !== undefined);
  const details = items.some((i) => i !== "-" && i.detail);
  const foot = document.createElement("div");
  foot.className = "menu-foot";
  const act = (run: () => unknown) => {
    closeMenu();
    Promise.resolve(run()).catch(onError);
  };
  for (const item of items) {
    if (item === "-") {
      const sep = document.createElement("div");
      sep.setAttribute("role", "separator");
      el.append(sep);
      continue;
    }
    const b = document.createElement("button");
    b.type = "button";
    b.tabIndex = -1;
    b.setAttribute("role", checks ? "menuitemradio" : "menuitem");
    if (checks) {
      b.setAttribute("aria-checked", String(!!item.checked));
      const mark = document.createElement("span");
      mark.className = "check";
      if (item.checked) mark.innerHTML = check;
      b.append(mark);
    }
    const label = document.createElement("span");
    label.className = "label";
    label.textContent = item.label;
    b.append(label);
    if (item.note) {
      const n = document.createElement("small");
      n.textContent = item.note;
      b.append(n);
    }
    if (item.keys) {
      const k = document.createElement("kbd");
      k.textContent = item.keys;
      b.append(k);
    }
    if (item.detail) b.title = item.detail;
    b.onclick = () => act(item.run);
    b.onmouseenter = () => b.focus();
    b.onfocus = () => (foot.textContent = elide(item.detail ?? ""));
    buttons.push(b);
    rows.set(b, item);
    if (!item.actions?.length) {
      el.append(b);
      continue;
    }
    // Buttons can't nest, so a row with actions is a group around the main button.
    const group = document.createElement("div");
    group.className = "menu-row";
    const tools = document.createElement("span");
    tools.className = "menu-acts";
    for (const a of item.actions) {
      const t = document.createElement("button");
      t.type = "button";
      t.tabIndex = -1;
      t.className = "icon";
      t.setAttribute("aria-label", a.label);
      t.title = `${a.label} (${a.key === "Delete" ? "Del" : a.key})`;
      t.innerHTML = a.icon;
      t.onclick = (e) => {
        e.stopPropagation();
        act(a.run);
      };
      tools.append(t);
    }
    group.append(b, tools);
    group.onmouseenter = () => b.focus();
    el.append(group);
  }
  if (details) el.append(foot);
  el.onkeydown = (e) => {
    const current = document.activeElement as HTMLButtonElement;
    const i = buttons.indexOf(current);
    const key = (e.shiftKey ? "Shift+" : "") + e.key;
    const action = rows.get(current)?.actions?.find((a) => a.key === key);
    if (action) {
      e.preventDefault();
      e.stopPropagation();
      act(action.run);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      buttons[(i + step + buttons.length) % buttons.length].focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      buttons[e.key === "Home" ? 0 : buttons.length - 1].focus();
    } else if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
    }
  };
  open = { el, restore: document.activeElement, anchor };
  anchor?.setAttribute("aria-expanded", "true");
  document.body.append(el);
  const { width, height } = el.getBoundingClientRect();
  el.style.left = Math.max(8, Math.min(x, innerWidth - width - 8)) + "px";
  el.style.top = Math.max(8, Math.min(y, innerHeight - height - 8)) + "px";
  (buttons.find((b) => rows.get(b)?.checked) ?? buttons[0])?.focus();
}

addEventListener("pointerdown", (e) => {
  const t = e.target as Node;
  if (open && !open.el.contains(t) && !open.anchor?.contains(t)) closeMenu();
}, true);
addEventListener("blur", () => closeMenu());
addEventListener("resize", () => closeMenu());
