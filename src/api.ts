import { invoke, isTauri } from "@tauri-apps/api/core";
import type { Backlink } from "./links";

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
