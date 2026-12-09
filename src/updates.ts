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

const pill = document.querySelector<HTMLButtonElement>("#update")!;
let host: Host,
  found: Available | null = null,
  busy = false;

function show(text: string, version?: string, disabled = false) {
  pill.hidden = false;
  pill.disabled = disabled;
  pill.replaceChildren(text);
  if (version) {
    const v = document.createElement("span");
    v.className = "version";
    v.textContent = version;
    pill.append(" ", v);
  }
}
function render() {
  if (!found) return void (pill.hidden = true);
  pill.classList.toggle("ready", found.ready);
  if (found.ready) {
    show("Restart to update");
    pill.title = `Saves your notes and restarts into Narra ${found.version}`;
  } else {
    show("Update to", found.version);
    pill.title = `Download Narra ${found.version}`;
  }
}
function offer(a: Available | null) {
  if (busy) return;
  found = a;
  render();
}

async function download() {
  busy = true;
  show("Downloading", undefined, true);
  pill.title = "";
  try {
    await invoke("update_download");
    busy = false;
    offer({ version: found!.version, ready: true });
  } catch (e) {
    busy = false;
    render();
    host.toast(`Couldn't download the update: ${e}`, true);
  }
}
async function install() {
  busy = true;
  show("Restarting", undefined, true);
  try {
    await invoke("update_install");
    // Windows exits into the installer; elsewhere the new version starts on restart.
    await invoke("plugin:process|restart");
  } catch (e) {
    busy = false;
    render();
    host.toast(String(e), true);
  }
}

/** Checks the release feed now and says what it found. */
export async function checkForUpdates() {
  host.toast("Checking for updates…");
  try {
    const a = await invoke<Available | null>("update_check", { mode: "now" });
    offer(a);
    host.toast(a ? `Narra ${a.version} is available` : `Narra ${await getVersion()} is up to date`);
  } catch {
    host.toast("Couldn't reach the update server", true);
  }
}

/** Wires the title-bar notice; `auto` runs the quiet daily check. */
export async function updates(h: Host, auto: boolean) {
  host = h;
  pill.onclick = () => {
    if (busy || !found) return;
    if (found.ready) install();
    else download();
  };
  await listen<Available>("update-available", (e) => offer(e.payload));
  await listen<string>("update-ready", (e) => offer({ version: e.payload, ready: true }));
  await listen<Progress>("update-progress", ({ payload: { downloaded, total } }) => {
    if (!busy) return;
    show(total ? `Downloading ${Math.min(99, Math.floor((downloaded / total) * 100))}%` : "Downloading", undefined, true);
  });
  // Before installing, every window saves its note and reports back.
  await listen("update-save", async () => {
    let ok = true;
    try {
      await host.flush();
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
