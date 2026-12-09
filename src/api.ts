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
/** Workspace-relative folders, notes (.md) and Later boards (.later). */
export type Tree = { dirs: string[]; notes: string[]; boards: string[] };
export type Hit = { path: string; indices: number[]; mtime: number };
/** A folder the user has opened as a workspace; `available` is false when it's missing. */
export type Space = { path: string; name: string; lastOpened: number; available: boolean };
export type Session = {
  root: string | null;
  name: string | null;
  welcome: boolean;
  /** Known workspaces, most recent first. */
  workspaces: Space[];
  notesHome: string | null;
};
type Changed = { rel: string; tree: Tree; updated: number };
export type Usage = { memory: number; cpu: number; webviewMemory: number; webviewCpu: number; helpers: number };
export type LaterItem = { added: number; done: boolean } & (
  | { kind: "link"; url: string }
  /** `file` is the stored name in the images folder; `w`×`h` is 0×0 when unknown. */
  | { kind: "image"; file: string; w: number; h: number }
);
/** A link's URL or an image's file name: what the Later commands take. */
export const itemKey = (i: LaterItem) => (i.kind === "link" ? i.url : i.file);
/** The contents of a `.later` board file. */
export type Board = { version: number; items: LaterItem[] };
export const isBoard = (rel: string) => /\.later$/i.test(rel);
export type Found = { path: string; line: number; text: string; ranges: [number, number][] };
/**
 * One cell of a channel (a note file). `line` is where its body starts in the file;
 * `edited` is when Narra last changed the body, absent until it does.
 */
export type Cell = { id: string; created: string; edited?: string; body: string; line: number };
export type SavedCells = { buffer: Buffer; written: boolean; cells: Cell[] };
/** Something deleted in Narra, kept in `<workspace>/.narra/trash/` until restored or deleted for good. */
export type TrashItem = {
  id: string;
  kind: "note" | "board" | "folder" | "cell";
  /** The name, or a cell's first line. */
  name: string;
  /** Where it was; for a cell, its note. */
  origin: string;
  prev?: string;
  next?: string;
  /** Unix milliseconds. */
  deletedAt: number;
  size: number;
};
/** Where a restored item went: `rel` is the item, or the note a cell went back into. */
export type Restored = { kind: TrashItem["kind"]; rel: string; cell: string | null; tree: Tree };

export const api = {
  buffer: () => invoke<Buffer>("buffer"),
  session: () => invoke<Session>("session"),
  tree: () => invoke<Tree>("tree"),
  find: (query: string) => invoke<Hit[]>("find", { query }),
  search: (query: string) => invoke<Found[]>("search", { query }),
  backlinks: (rel: string) => invoke<Backlink[]>("backlinks", { rel }),
  headings: (rel: string) => invoke<string[]>("headings", { rel }),
  openNote: (rel: string | null) => invoke<Buffer>("open_note", { rel }),
  /** Splits the open note's text into cells. */
  parseCells: (text: string) => invoke<Cell[]>("parse_cells", { text }),
  /** Writes the open note's cells unless the file moved past `version`. */
  saveCells: (cells: Cell[], version: number) => invoke<SavedCells>("save_cells", { cells, version }),
  createNote: (rel: string) => invoke<Changed>("create_note", { rel }),
  createFolder: (rel: string) => invoke<Tree>("create_folder", { rel }),
  rename: (from: string, to: string) => invoke<Changed>("rename_entry", { from, to }),
  /** Moves a note, board or folder to the workspace's Trash. */
  trash: (rel: string) => invoke<{ item: TrashItem; tree: Tree }>("trash_entry", { rel }),
  /** What is in the Trash, newest first. */
  trashList: () => invoke<TrashItem[]>("trash_list"),
  /** Keeps a cell deleted from the note `rel`; `prev` and `next` are its neighbours' ids. */
  trashCell: (rel: string, cell: Cell, prev: string | null, next: string | null) =>
    invoke<TrashItem>("trash_cell", { rel, cell, prev, next }),
  trashRestore: (id: string) => invoke<Restored>("trash_restore", { id }),
  /** Deletes an item for good, or with no id everything in the Trash. Not undoable. */
  trashDelete: (id: string | null) => invoke<TrashItem[]>("trash_delete", { id }),
  reveal: (rel: string | null) => invoke<void>("reveal_entry", { rel }),
  /** Opens a folder (null: ~/Notes) in its own window, or focuses the one that has it. */
  openWorkspace: (path: string | null) => invoke<void>("open_workspace", { path }),
  /** Swaps this window's folder in place; null when another window has it and was focused. */
  switchWorkspace: (path: string | null) => invoke<Session | null>("switch_workspace", { path }),
  workspaces: () => invoke<Space[]>("workspaces"),
  forgetWorkspace: (path: string) => invoke<Space[]>("forget_workspace", { path }),
  createWorkspace: (parent: string, name: string) => invoke<string>("create_workspace", { parent, name }),
  linkPreview: (url: string) => invoke<Preview>("link_preview", { url }),
  cachedImage: (url: string) => invoke<string>("cached_image", { url }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  // Boards are named by their workspace-relative path; each call returns that board.
  createBoard: (rel: string) => invoke<Changed>("create_board", { rel }),
  boardRead: (rel: string) => invoke<Board>("board_read", { rel }),
  boardAdd: (board: string, url: string) => invoke<Board>("board_add", { board, url }),
  /** Moves an item to the board `to`; returns `board`, the one it left. */
  boardMove: (board: string, key: string, to: string) => invoke<Board>("board_move", { board, key, to }),
  boardSetDone: (board: string, key: string, done: boolean) =>
    invoke<Board>("board_set_done", { board, key, done }),
  boardRemove: (board: string, key: string) => invoke<Board>("board_remove", { board, key }),
  /** Sends the image's bytes as the raw request body; Rust checks the type and size. */
  boardAddImage: async (board: string, image: Blob) =>
    invoke<Board>("board_add_image", new Uint8Array(await image.arrayBuffer()), {
      headers: { "x-board": encodeURIComponent(board) },
    }),
  laterImages: () => invoke<string>("later_images"),
  /** Copies a saved image beside the open note and returns its Markdown path. */
  laterAttachImage: (file: string) => invoke<string>("later_attach_image", { file }),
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
