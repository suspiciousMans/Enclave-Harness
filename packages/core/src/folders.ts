import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { workspaceAllowed } from "./policy.js";
import type { AdminPolicy } from "./policy.js";
import { confine } from "./tools/builtin.js";

export interface FolderListing {
  path: string;
  parent?: string;
  /** Places to jump to: home, desktop, documents, and drive letters on Windows. */
  places: { name: string; path: string }[];
  folders: { name: string; path: string; allowed: boolean }[];
}

/** Folders on this computer, for the "choose a folder" dialog. Folders only; an admin policy limits what is allowed. */
export function listFolders(want: string | undefined, policy?: AdminPolicy): FolderListing {
  const home = os.homedir();
  let dir = path.resolve(want?.trim() ? want.trim().replace(/^~(?=$|[\\/])/, home) : home);
  while (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    const up = path.dirname(dir);
    if (up === dir) {
      dir = home;
      break;
    }
    dir = up;
  }
  const places = [{ name: "Home", path: home }]
    .concat(["Desktop", "Documents", "Downloads"].map((n) => ({ name: n, path: path.join(home, n) })))
    .filter((p) => fs.statSync(p.path, { throwIfNoEntry: false })?.isDirectory());
  if (process.platform === "win32") {
    for (const l of "CDEFGHIJKLMNOPQRSTUVWXYZ") {
      const root = `${l}:\\`;
      if (fs.existsSync(root)) places.push({ name: `${l}:`, path: root });
    }
  } else places.push({ name: "Computer", path: "/" });
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    /* unreadable: show it empty */
  }
  const folders = entries
    .filter((e) => (e.isDirectory() || (e.isSymbolicLink() && fs.statSync(path.join(dir, e.name), { throwIfNoEntry: false })?.isDirectory())) && !e.name.startsWith("."))
    .map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
    .slice(0, 1000)
    .map((f) => ({ ...f, allowed: workspaceAllowed(policy, f.path) }));
  const up = path.dirname(dir);
  return { path: dir, parent: up === dir ? undefined : up, places, folders };
}

export interface TreeEntry {
  name: string;
  /** Path relative to the workspace, with forward slashes. */
  path: string;
  dir: boolean;
  size?: number;
  mtime?: number;
}

const HIDDEN = new Set(["node_modules", "__pycache__", "target"]);

/** One level of the workspace, folders first. Hidden files and dependency folders are left out. */
export function listTree(workspace: string, rel = ""): { entries: TreeEntry[]; truncated: boolean } {
  const dir = rel ? confine(workspace, rel) : path.resolve(workspace);
  const out: TreeEntry[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".") || (e.isDirectory() && HIDDEN.has(e.name))) continue;
    const full = path.join(dir, e.name);
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    const dirLike = st.isDirectory();
    if (!dirLike && !st.isFile()) continue;
    out.push({ name: e.name, path: (rel ? `${rel.replace(/\/$/, "")}/` : "") + e.name, dir: dirLike, size: dirLike ? undefined : st.size, mtime: st.mtimeMs });
  }
  out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return { entries: out.slice(0, 500), truncated: out.length > 500 };
}
