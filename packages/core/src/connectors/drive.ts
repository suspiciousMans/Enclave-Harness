import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractText, isDocument } from "../documents.js";
import type { ConnectorTool } from "./types.js";

/**
 * Drive: the cloud folders the desktop sync apps keep on this machine (Google Drive for desktop,
 * OneDrive, Dropbox, iCloud Drive). Reading them needs no sign-in and nothing leaves the machine;
 * the sync app has already downloaded the files.
 */
export interface DriveSettings {
  enabled?: boolean;
  /** Folders to use. Left empty, the sync folders found on this machine are used. */
  folders?: string[];
}

export interface DriveRoot {
  name: string;
  path: string;
  kind: "google" | "onedrive" | "dropbox" | "icloud" | "folder";
}

const exists = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Sync folders on this machine, best first. */
export function detectDriveFolders(home = os.homedir()): DriveRoot[] {
  const out: DriveRoot[] = [];
  const add = (p: string, kind: DriveRoot["kind"], name: string) => {
    if (exists(p) && !out.some((r) => path.resolve(r.path) === path.resolve(p))) out.push({ name, path: p, kind });
  };
  const cloud = path.join(home, "Library", "CloudStorage");
  if (exists(cloud)) {
    for (const e of fs.readdirSync(cloud)) {
      const p = path.join(cloud, e);
      if (e.startsWith("GoogleDrive-")) {
        add(exists(path.join(p, "My Drive")) ? path.join(p, "My Drive") : p, "google", "Google Drive");
        if (exists(path.join(p, "Shared drives"))) add(path.join(p, "Shared drives"), "google", "Shared drives");
      } else if (e.startsWith("OneDrive")) add(p, "onedrive", e.includes("-") && !e.endsWith("-Personal") ? `OneDrive (${e.split("-").slice(1).join("-")})` : "OneDrive");
      else if (e.startsWith("Dropbox")) add(p, "dropbox", "Dropbox");
    }
  }
  if (process.platform === "win32") {
    // Google Drive for desktop mounts a drive letter (G: by default).
    for (const l of "GHIJKLMNOPQRSTUVWXYZ") {
      const p = `${l}:\\My Drive`;
      if (exists(p)) add(p, "google", "Google Drive");
    }
    for (const v of ["OneDriveCommercial", "OneDriveConsumer", "OneDrive"]) if (process.env[v]) add(process.env[v]!, "onedrive", v === "OneDriveCommercial" ? "OneDrive (work)" : "OneDrive");
  }
  add(path.join(home, "Google Drive", "My Drive"), "google", "Google Drive");
  add(path.join(home, "Google Drive"), "google", "Google Drive");
  add(path.join(home, "GoogleDrive"), "google", "Google Drive");
  add(path.join(home, "OneDrive"), "onedrive", "OneDrive");
  add(path.join(home, "Dropbox"), "dropbox", "Dropbox");
  add(path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs"), "icloud", "iCloud Drive");
  return out;
}

export function driveRoots(s: DriveSettings | undefined): DriveRoot[] {
  const list = s?.folders?.length
    ? s.folders.map((f) => ({ name: path.basename(f) || f, path: f.replace(/^~(?=$|[\\/])/, os.homedir()), kind: "folder" as const }))
    : detectDriveFolders();
  // Unique names, so "Dropbox/Report.pdf" always means one file.
  const seen = new Map<string, number>();
  return list
    .filter((r) => exists(r.path))
    .map((r) => {
      const n = (seen.get(r.name) ?? 0) + 1;
      seen.set(r.name, n);
      return n > 1 ? { ...r, name: `${r.name} ${n}` } : r;
    });
}

/** "Google Drive/Reports/q3.pdf" → the file on disk. Refuses paths that leave the root. */
export function resolveDrivePath(roots: DriveRoot[], p: unknown): { root: DriveRoot; full: string; rel: string } {
  if (typeof p !== "string" || !p.trim()) throw new Error("path is required, e.g. \"Google Drive/Reports/q3.pdf\"");
  const norm = p.replace(/\\/g, "/").replace(/^\/+/, "");
  const root = [...roots].sort((a, b) => b.name.length - a.name.length).find((r) => norm === r.name || norm.startsWith(r.name + "/"));
  if (!root) throw new Error(`Not in a connected drive: ${p}. Drives: ${roots.map((r) => r.name).join(", ") || "none"}`);
  const rel = norm.slice(root.name.length + 1);
  const full = path.resolve(root.path, rel);
  const back = path.relative(path.resolve(root.path), full);
  if (back.startsWith("..") || path.isAbsolute(back)) throw new Error(`path leaves the drive: ${p}`);
  return { root, full, rel };
}

const SKIP = new Set(["node_modules", ".git", ".Trash", "$RECYCLE.BIN", ".tmp.drivedownload", ".dropbox.cache"]);

/** Files and folders whose names contain every word of `query`. Bounded so a huge drive stays quick. */
export function searchDrive(roots: DriveRoot[], query: string, limit = 30, budgetMs = 4000): { hits: string[]; partial: boolean } {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return { hits: [], partial: false };
  const hits: string[] = [];
  const stop = Date.now() + budgetMs;
  let seen = 0;
  for (const root of roots) {
    const queue: string[] = [""];
    while (queue.length) {
      if (hits.length >= limit) return { hits, partial: true };
      if (Date.now() > stop || seen > 60_000) return { hits, partial: true };
      const rel = queue.shift()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(path.join(root.path, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        seen++;
        if (e.name.startsWith(".") || SKIP.has(e.name)) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        const lower = e.name.toLowerCase();
        if (words.every((w) => lower.includes(w))) hits.push(`${root.name}/${r}${e.isDirectory() ? "/" : ""}`);
        if (e.isDirectory()) queue.push(r);
      }
    }
  }
  return { hits, partial: false };
}

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

/** Google Docs, Sheets and Slides are links in the synced folder, not files. */
function googleShortcut(full: string): string | undefined {
  const ext = path.extname(full).toLowerCase();
  const kinds: Record<string, string> = { ".gdoc": "document", ".gsheet": "spreadsheets", ".gslides": "presentation" };
  if (!kinds[ext]) return undefined;
  let id = "";
  try {
    const j = JSON.parse(fs.readFileSync(full, "utf8"));
    id = j.doc_id ?? j.resource_id?.split(":").pop() ?? "";
  } catch {
    /* Drive for desktop streams these; the link may not be readable */
  }
  return (
    `${path.basename(full)} is a Google ${ext === ".gdoc" ? "Doc" : ext === ".gsheet" ? "Sheet" : "Slides"} file, which lives online and has no local copy to read.` +
    (id ? ` It opens at https://docs.google.com/${kinds[ext]}/d/${id}.` : "") +
    ` To read it here, ask the user to download it into the drive as ${ext === ".gdoc" ? ".docx" : ext === ".gsheet" ? ".xlsx" : ".pptx"} (File > Download).`
  );
}

export function driveTools(settings: DriveSettings | undefined): ConnectorTool[] {
  const roots = () => {
    const r = driveRoots(settings);
    if (!r.length) throw new Error("No drive folders found. Install Google Drive for desktop, OneDrive or Dropbox, or add a folder in Settings > Connectors.");
    return r;
  };
  return [
    {
      policy: "allow",
      spec: {
        name: "drive_list",
        description: 'List a folder in the user\'s synced drives (Google Drive, OneDrive, Dropbox, iCloud Drive). Leave path empty to see the drives. Paths look like "Google Drive/Reports".',
        inputSchema: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false },
      },
      run: async (input) => {
        const rs = roots();
        if (!input.path || input.path === "/" || input.path === ".") return rs.map((r) => `${r.name}/  (${r.path})`).join("\n");
        const { full, root, rel } = resolveDrivePath(rs, input.path);
        const entries = fs.readdirSync(full, { withFileTypes: true }).filter((e) => !e.name.startsWith("."));
        const lines = entries.slice(0, 300).map((e) => {
          if (e.isDirectory()) return `${e.name}/`;
          try {
            const st = fs.statSync(path.join(full, e.name));
            return `${e.name}  ${size(st.size)}  ${st.mtime.toISOString().slice(0, 10)}`;
          } catch {
            return e.name;
          }
        });
        return `${root.name}/${rel}\n${lines.join("\n") || "(empty)"}${entries.length > 300 ? `\n… ${entries.length - 300} more` : ""}`;
      },
    },
    {
      policy: "allow",
      spec: {
        name: "drive_search",
        description: "Find files and folders in the user's synced drives whose names contain all the given words.",
        inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } }, required: ["query"], additionalProperties: false },
      },
      run: async (input) => {
        const { hits, partial } = searchDrive(roots(), String(input.query ?? ""), Math.min(100, Number(input.limit) || 30));
        if (!hits.length) return `No file names match "${input.query}".${partial ? " (Searched part of the drive; try more specific words.)" : ""}`;
        return hits.join("\n") + (partial ? "\n(More may exist; narrow the words to see them.)" : "");
      },
    },
    {
      policy: "allow",
      spec: {
        name: "drive_read",
        description: "Read a file from the user's synced drives. PDF, Word, Excel, PowerPoint and OpenDocument files are converted to text.",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
      },
      run: async (input) => {
        const { full } = resolveDrivePath(roots(), input.path);
        const g = googleShortcut(full);
        if (g) return g;
        const st = fs.statSync(full);
        if (st.isDirectory()) throw new Error(`${input.path} is a folder; use drive_list`);
        const text = isDocument(full) ? await extractText(full) : (() => {
          if (st.size > 5_000_000) throw new Error(`${input.path} is ${size(st.size)}; too large to read as text`);
          const buf = fs.readFileSync(full);
          if (buf.subarray(0, 8000).includes(0)) throw new Error(`${input.path} is a binary file`);
          return buf.toString("utf8");
        })();
        return text.length > 100_000 ? text.slice(0, 100_000) + `\n… [truncated ${text.length - 100_000} chars]` : text;
      },
    },
    {
      policy: "allow",
      spec: {
        name: "drive_copy_to_workspace",
        description: "Copy a file from the user's drives into the workspace's attachments/ folder, so the other tools (search, spreadsheet analysis, edits) can use it. Returns the workspace path.",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
      },
      run: async (input, ctx) => {
        const { full } = resolveDrivePath(roots(), input.path);
        if (googleShortcut(full)) return googleShortcut(full)!;
        const dir = path.join(ctx.workspace, "attachments");
        fs.mkdirSync(dir, { recursive: true });
        const ext = path.extname(full);
        const stem = path.basename(full, ext);
        let name = path.basename(full);
        for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `${stem} (${i})${ext}`;
        fs.copyFileSync(full, path.join(dir, name));
        return `Copied to attachments/${name}`;
      },
    },
  ];
}
