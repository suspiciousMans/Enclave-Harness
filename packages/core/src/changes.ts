import fs from "node:fs";
import path from "node:path";
import { confine } from "./tools/builtin.js";

/**
 * What the assistant changed, and the way back. Before a chat's first write to a file, the original
 * is copied to <dataDir>/checkpoints/<chat>/, so any file can be put back as it was before the chat,
 * one at a time or all together. Also: line diffs for the permit, so an edit can be read before it runs.
 */

export type DiffLine = { op: " " | "-" | "+"; text: string } | { op: "…"; text: string };

/** Line diff with `context` unchanged lines around each change. */
export function lineDiff(before: string, after: string, context = 3): DiffLine[] {
  const a = before === "" ? [] : before.replace(/\r\n/g, "\n").split("\n");
  const b = after === "" ? [] : after.replace(/\r\n/g, "\n").split("\n");
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  const mid: DiffLine[] = [];
  if (A.length * B.length > 4_000_000) {
    // Too big to align line by line: show it as removed then added.
    for (const t of A) mid.push({ op: "-", text: t });
    for (const t of B) mid.push({ op: "+", text: t });
  } else {
    // LCS table, filled from the end so the walk below goes forward.
    const n = A.length;
    const m = B.length;
    const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && A[i] === B[j]) mid.push({ op: " ", text: A[i++] }), j++;
      else if (i < n && (j === m || L[i + 1][j] >= L[i][j + 1])) mid.push({ op: "-", text: A[i++] });
      else mid.push({ op: "+", text: B[j++] });
    }
  }
  const all: DiffLine[] = [...a.slice(0, pre).map((t) => ({ op: " " as const, text: t })), ...mid, ...a.slice(a.length - suf).map((t) => ({ op: " " as const, text: t }))];
  // Keep only changed lines and their context; mark the gaps.
  const keep = new Uint8Array(all.length);
  all.forEach((l, k) => {
    if (l.op !== " ") for (let x = Math.max(0, k - context); x <= Math.min(all.length - 1, k + context); x++) keep[x] = 1;
  });
  const out: DiffLine[] = [];
  let skipped = 0;
  all.forEach((l, k) => {
    if (keep[k]) {
      if (skipped) out.push({ op: "…", text: `${skipped} unchanged line${skipped > 1 ? "s" : ""}` });
      skipped = 0;
      out.push(l);
    } else skipped++;
  });
  if (skipped && out.length) out.push({ op: "…", text: `${skipped} unchanged line${skipped > 1 ? "s" : ""}` });
  return out;
}

export interface ProposedChange {
  path: string;
  isNew: boolean;
  added: number;
  removed: number;
  /** Capped at 400 lines. */
  diff: DiffLine[];
}

const TEXT_LIMIT = 2_000_000;

/** What write_file or edit_file would do to the file, for the approval card. Undefined for other tools or binary files. */
export function proposedChange(workspace: string, tool: string, input: Record<string, unknown>): ProposedChange | undefined {
  if (tool !== "write_file" && tool !== "edit_file") return undefined;
  let full: string;
  try {
    full = confine(workspace, input.path);
  } catch {
    return undefined;
  }
  const exists = fs.existsSync(full) && fs.statSync(full).isFile();
  if (exists && fs.statSync(full).size > TEXT_LIMIT) return undefined;
  const before = exists ? fs.readFileSync(full, "utf8") : "";
  if (before.includes("\0")) return undefined;
  let after: string;
  if (tool === "write_file") after = String(input.content ?? "");
  else {
    const o = String(input.old_string ?? "");
    const n = String(input.new_string ?? "");
    if (!o || !before.includes(o)) return undefined;
    after = input.replace_all ? before.split(o).join(n) : before.replace(o, () => n);
  }
  const diff = lineDiff(before, after);
  return {
    path: String(input.path),
    isNew: !exists,
    added: diff.filter((l) => l.op === "+").length,
    removed: diff.filter((l) => l.op === "-").length,
    diff: diff.slice(0, 400),
  };
}

interface Manifest {
  workspace: string;
  files: Record<string, { existed: boolean; blob?: string; at: string }>;
}

export interface FileChange {
  path: string;
  status: "added" | "modified" | "deleted" | "unchanged";
  at: string;
  /** False when the original was too large to keep, so it cannot be put back. */
  restorable: boolean;
}

const MAX_BACKUP = 50 * 1024 * 1024;

/** Per-chat copies of files as they were before the assistant first changed them. */
export class Checkpoints {
  constructor(readonly dir: string) {}

  private folder(session: string) {
    return path.join(this.dir, session.replace(/[^\w-]/g, "_"));
  }
  private read(session: string): Manifest | undefined {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.folder(session), "manifest.json"), "utf8"));
    } catch {
      return undefined;
    }
  }
  private write(session: string, m: Manifest) {
    fs.mkdirSync(this.folder(session), { recursive: true });
    fs.writeFileSync(path.join(this.folder(session), "manifest.json"), JSON.stringify(m, null, 2));
  }

  /** Call before a tool changes `rel`. Only the first call per file per chat keeps a copy. */
  record(session: string, workspace: string, rel: string) {
    const full = confine(workspace, rel);
    const key = path.relative(workspace, full).split(path.sep).join("/");
    const m = this.read(session) ?? { workspace, files: {} };
    if (m.files[key]) return;
    const existed = fs.existsSync(full) && fs.statSync(full).isFile();
    let blob: string | undefined;
    if (existed && fs.statSync(full).size <= MAX_BACKUP) {
      blob = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.bin`;
      fs.mkdirSync(this.folder(session), { recursive: true });
      fs.copyFileSync(full, path.join(this.folder(session), blob));
    }
    m.files[key] = { existed, blob, at: new Date().toISOString() };
    this.write(session, m);
  }

  list(session: string): FileChange[] {
    const m = this.read(session);
    if (!m) return [];
    return Object.entries(m.files).map(([rel, f]) => {
      const full = path.join(m.workspace, rel);
      const now = fs.existsSync(full);
      let status: FileChange["status"] = !f.existed ? (now ? "added" : "unchanged") : !now ? "deleted" : "modified";
      if (status === "modified" && f.blob) {
        const orig = fs.readFileSync(path.join(this.folder(session), f.blob));
        if (orig.equals(fs.readFileSync(full))) status = "unchanged";
      }
      return { path: rel, status, at: f.at, restorable: !f.existed || !!f.blob };
    });
  }

  /** The file as it was before the chat touched it ("" for a file the chat created). */
  original(session: string, rel: string): Buffer | undefined {
    const m = this.read(session);
    const f = m?.files[rel];
    if (!f) return undefined;
    if (!f.existed) return Buffer.alloc(0);
    return f.blob ? fs.readFileSync(path.join(this.folder(session), f.blob)) : undefined;
  }

  /** Put files back as they were before the chat: one path, or every file it changed. Returns the paths restored. */
  restore(session: string, rel?: string): string[] {
    const m = this.read(session);
    if (!m) return [];
    const done: string[] = [];
    for (const [key, f] of Object.entries(m.files)) {
      if (rel && key !== rel) continue;
      const full = confine(m.workspace, key);
      if (!f.existed) fs.rmSync(full, { force: true });
      else if (f.blob) {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.copyFileSync(path.join(this.folder(session), f.blob), full);
      } else continue;
      done.push(key);
      if (f.blob) fs.rmSync(path.join(this.folder(session), f.blob), { force: true });
      delete m.files[key];
    }
    this.write(session, m);
    return done;
  }
}
