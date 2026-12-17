import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";

/** A newer release; `ready` once its package is downloaded. */
type Available = { version: string; ready: boolean };
type Progress = { downloaded: number; total: number | null };
type Host = {
  /** Saves this window's note; throws when it cannot. */
  flush: () => Promise<void>;
  toast: (text: string, error?: boolean) => void;
};

/** What the updater is doing; views subscribe and render from it. */
export type UpdateState = {
  found: Available | null;
  /** Set while checking, downloading or restarting. */
  busy: "checking" | "downloading" | "restarting" | null;
  /** Download progress, 0–99, when the size is known. */
  percent: number | null;
  /** The last failure, shown until the next attempt. */
  error: string | null;
};

let host: Host | undefined;
const state: UpdateState = { found: null, busy: null, percent: null, error: null };
const views = new Set<(s: UpdateState) => void>();

/** Calls `fn` now and on every change; returns the unsubscribe. */
export function onUpdate(fn: (s: UpdateState) => void) {
  views.add(fn);
  fn(state);
  return () => void views.delete(fn);
}
function set(patch: Partial<UpdateState>) {
  Object.assign(state, patch);
  for (const fn of [...views]) fn(state);
}
function offer(a: Available | null) {
  if (state.busy === "downloading" || state.busy === "restarting") return;
  set({ found: a });
}
function fail(text: string) {
  set({ busy: null, percent: null, error: text });
  host?.toast(text, true);
}

/** Downloads the found update, or restarts into a downloaded one. */
export async function act() {
  const found = state.found;
  if (state.busy || !found) return;
  if (found.ready) {
    set({ busy: "restarting", error: null });
    try {
      await invoke("update_install");
      // Windows exits into the installer; elsewhere the new version starts on restart.
      await invoke("plugin:process|restart");
    } catch (e) {
      fail(String(e));
    }
    return;
  }
  set({ busy: "downloading", percent: null, error: null });
  try {
    await invoke("update_download");
    set({ busy: null, percent: null, found: { version: found.version, ready: true } });
  } catch (e) {
    fail(`Couldn't download the update: ${e}`);
  }
}

/** Checks the release feed now and says what it found. */
export async function checkForUpdates() {
  if (state.busy) return;
  set({ busy: "checking", error: null });
  host?.toast("Checking for updates…");
  try {
    const a = await invoke<Available | null>("update_check", { mode: "now" });
    set({ busy: null });
    offer(a);
    host?.toast(a ? `Narra ${a.version} is available` : `Narra ${await getVersion()} is up to date`);
  } catch {
    fail("Couldn't check for updates");
  }
}

/** Wires update events; `auto` runs the quiet daily check. */
export async function updates(h: Host, auto: boolean) {
  host = h;
  await listen<Available>("update-available", (e) => offer(e.payload));
  await listen<string>("update-ready", (e) => offer({ version: e.payload, ready: true }));
  await listen<Progress>("update-progress", ({ payload: { downloaded, total } }) => {
    if (state.busy !== "downloading") return;
    set({ percent: total ? Math.min(99, Math.floor((downloaded / total) * 100)) : null });
  });
  // Before installing, every window saves its note and reports back.
  await listen("update-save", async () => {
    let ok = true;
    try {
      await h.flush();
    } catch {
      ok = false;
    }
    await invoke("update_saved", { ok });
  });
  // Startup stays fast: the check waits, runs in the background and fails silently offline.
  window.setTimeout(() => {
    invoke<Available | null>("update_check", { mode: auto ? "daily" : "known" })
      .then(offer)
      .catch(() => {});
  }, 4000);
}

/** The Preferences row: version, Check now, and download / restart. */
export function updateRow(r: HTMLElement, hint: HTMLElement) {
  const check = document.createElement("button");
  check.type = "button";
  check.className = "quiet";
  check.textContent = "Check now";
  check.onclick = () => void checkForUpdates();
  const action = document.createElement("button");
  action.type = "button";
  action.className = "update-act";
  action.onclick = () => void act();
  const box = document.createElement("div");
  box.className = "update-ctl";
  box.append(check, action);
  r.append(box);
  let version = "";
  getVersion()
    .then((v) => {
      version = v;
      paint(state);
    })
    .catch(() => {});
  const paint = (s: UpdateState) => {
    // Preferences rebuilds its panel; a detached row stops listening.
    if (!r.isConnected && stop) return stop();
    const f = s.found;
    hint.classList.toggle("error", !!s.error);
    hint.textContent =
      s.error ??
      (f ? `Narra ${f.version} is ${f.ready ? "ready to install" : "available"}` : version ? `Narra ${version}` : "");
    check.disabled = !!s.busy;
    check.textContent = s.busy === "checking" ? "Checking…" : "Check now";
    action.hidden = !f;
    action.disabled = s.busy === "downloading" || s.busy === "restarting" || s.busy === "checking";
    action.textContent =
      s.busy === "downloading"
        ? s.percent == null
          ? "Downloading"
          : `Downloading ${s.percent}%`
        : s.busy === "restarting"
          ? "Restarting"
          : f?.ready
            ? "Restart to update"
            : `Download ${f?.version ?? ""}`;
    action.title = f?.ready ? `Saves your notes and restarts into Narra ${f.version}` : "";
  };
  let stop: (() => void) | undefined;
  stop = onUpdate(paint);
}
