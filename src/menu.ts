export type MenuItem = { label: string; keys?: string; run: () => unknown } | "-";

let open: { el: HTMLElement; restore: Element | null } | null = null;

export function closeMenu() {
  if (!open) return;
  const { el, restore } = open;
  open = null;
  el.remove();
  if (restore instanceof HTMLElement && restore.isConnected) restore.focus();
}

/** Shows a keyboard-navigable context menu at viewport coordinates. */
export function showMenu(x: number, y: number, items: MenuItem[], onError: (e: unknown) => void) {
  closeMenu();
  const el = document.createElement("div");
  el.className = "menu";
  el.setAttribute("role", "menu");
  const buttons: HTMLButtonElement[] = [];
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
    b.setAttribute("role", "menuitem");
    const label = document.createElement("span");
    label.textContent = item.label;
    b.append(label);
    if (item.keys) {
      const k = document.createElement("kbd");
      k.textContent = item.keys;
      b.append(k);
    }
    b.onclick = () => {
      closeMenu();
      Promise.resolve(item.run()).catch(onError);
    };
    b.onmouseenter = () => b.focus();
    buttons.push(b);
    el.append(b);
  }
  el.onkeydown = (e) => {
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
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
  open = { el, restore: document.activeElement };
  document.body.append(el);
  const { width, height } = el.getBoundingClientRect();
  el.style.left = Math.min(x, innerWidth - width - 8) + "px";
  el.style.top = Math.min(y, innerHeight - height - 8) + "px";
  buttons[0]?.focus();
}

addEventListener("pointerdown", (e) => {
  if (open && !open.el.contains(e.target as Node)) closeMenu();
}, true);
addEventListener("blur", () => closeMenu());
addEventListener("resize", () => closeMenu());
