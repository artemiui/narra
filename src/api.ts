import { invoke, isTauri } from "@tauri-apps/api/core";
import type { Backlink } from "./links";
import type { Preview } from "./media";

export const native = isTauri();

export type Buffer = {
  path: string | null;
  text: string;
  version: number;
  /** Workspace-relative path, with forward slashes, when the note is in the workspace. */
  rel: string | null;
};
export type Tree = { dirs: string[]; notes: string[] };
export type Hit = { path: string; indices: number[]; mtime: number };
export type Session = {
  root: string | null;
  name: string | null;
  welcome: boolean;
  recent: string[];
  notesHome: string | null;
};
type Changed = { rel: string; tree: Tree; updated: number };
export type Usage = { memory: number; cpu: number; webviewMemory: number; webviewCpu: number; helpers: number };
export type LaterItem = { url: string; added: number; done: boolean };
export type Board = { id: string; name: string; items: LaterItem[] };
export type Boards = { boards: Board[] };
export type Found = { path: string; line: number; text: string; ranges: [number, number][] };

export const api = {
  buffer: () => invoke<Buffer>("buffer"),
  session: () => invoke<Session>("session"),
  tree: () => invoke<Tree>("tree"),
  find: (query: string) => invoke<Hit[]>("find", { query }),
  search: (query: string) => invoke<Found[]>("search", { query }),
  backlinks: (rel: string) => invoke<Backlink[]>("backlinks", { rel }),
  headings: (rel: string) => invoke<string[]>("headings", { rel }),
  openNote: (rel: string | null) => invoke<Buffer>("open_note", { rel }),
  createNote: (rel: string) => invoke<Changed>("create_note", { rel }),
  createFolder: (rel: string) => invoke<Tree>("create_folder", { rel }),
  rename: (from: string, to: string) => invoke<Changed>("rename_entry", { from, to }),
  trash: (rel: string) => invoke<Tree>("trash_entry", { rel }),
  reveal: (rel: string | null) => invoke<void>("reveal_entry", { rel }),
  openWorkspace: (path: string | null, here: boolean) =>
    invoke<boolean>("open_workspace", { path, here }),
  linkPreview: (url: string) => invoke<Preview>("link_preview", { url }),
  cachedImage: (url: string) => invoke<string>("cached_image", { url }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  laterList: () => invoke<Boards>("later_list"),
  laterCreateBoard: (name: string) => invoke<Boards>("later_create_board", { name }),
  laterRenameBoard: (id: string, name: string) => invoke<Boards>("later_rename_board", { id, name }),
  laterDeleteBoard: (id: string) => invoke<Boards>("later_delete_board", { id }),
  laterAdd: (board: string, url: string) => invoke<Boards>("later_add", { board, url }),
  laterMove: (url: string, board: string) => invoke<Boards>("later_move", { url, board }),
  laterSetDone: (url: string, done: boolean) => invoke<Boards>("later_set_done", { url, done }),
  laterRemove: (url: string) => invoke<Boards>("later_remove", { url }),
  usage: () => invoke<Usage>("usage"),
  /** Sends the image's bytes as the raw request body; the name travels in a header. */
  saveAttachment: async (file: File) =>
    invoke<string>("save_attachment", new Uint8Array(await file.arrayBuffer()), {
      headers: { "x-name": encodeURIComponent(file.name) },
    }),
};

/** "physics/lecture-04.md" → { folder: "physics", name: "lecture-04" } */
export function split(rel: string) {
  const slash = rel.lastIndexOf("/");
  const file = rel.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  return {
    folder: slash < 0 ? "" : rel.slice(0, slash),
    name: dot > 0 ? file.slice(0, dot) : file,
    file,
  };
}

export const trashName = /Windows/i.test(navigator.userAgent) ? "Recycle Bin" : "Trash";
