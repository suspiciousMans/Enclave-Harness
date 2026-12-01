import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { confine } from "./tools/builtin.js";

/**
 * What the assistant changed, and the way back. Before every write to a file, a snapshot of the
 * file is kept per chat, tagged with the message index that made the change. That supports three
 * operations: undo everything a chat did, restore one file, and rewind to any earlier turn
 * (conversation, files and artifacts together). Blobs are content-addressed so identical saves
 * do not multiply storage.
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

/** One pre-mutation copy of a file. `msg` is the chat message index that made the change. */
export interface Snapshot {
  msg: number;
  at: string;
  existed: boolean;
  /** Content-addressed blob name; absent when the file was too large to keep. */
  blob?: string;
}

export interface Manifest {
  workspace: string;
  files: Record<string, Snapshot[]>;
  /** The state before this chat first touched each file. Kept separately so pruning versions never loses undo. */
  originals?: Record<string, Snapshot>;
  /** Snapshots or copies dropped by the per-file or per-chat cap, so the UI can say history was pruned. */
  pruned?: number;
}

export interface FileChange {
  path: string;
  status: "added" | "modified" | "deleted" | "unchanged";
  at: string;
  /** False when the original was too large to keep, so it cannot be put back. */
  restorable: boolean;
}

export const MAX_BACKUP = 50 * 1024 * 1024;
const MAX_VERSIONS = 50;
const MAX_CHAT_BYTES = 200 * 1024 * 1024;

const blobName = (data: Buffer) => `${crypto.createHash("sha256").update(data).digest("hex").slice(0, 32)}.bin`;

/** Per-chat snapshots of files before the assistant changed them. */
export class Checkpoints {
  constructor(readonly dir: string) {}

  private folder(session: string) {
    return path.join(this.dir, session.replace(/[^\w-]/g, "_"));
  }
  private manifestPath(session: string) {
    return path.join(this.folder(session), "manifest.json");
  }
  private blobPath(session: string, name: string) {
    const modern = path.join(this.folder(session), "blobs", name);
    return fs.existsSync(modern) ? modern : path.join(this.folder(session), name);
  }
  private write(session: string, m: Manifest) {
    fs.mkdirSync(this.folder(session), { recursive: true });
    fs.writeFileSync(this.manifestPath(session), JSON.stringify(m, null, 2));
  }

  /** Read a manifest, accepting the old single-object format as one snapshot at message 0. */
  read(session: string): Manifest | undefined {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.manifestPath(session), "utf8"));
    } catch {
      return undefined;
    }
    if (!raw || typeof raw !== "object") return undefined;
    const r = raw as Record<string, unknown>;
    const parse = (v: unknown): Snapshot | undefined => {
      if (!v || typeof v !== "object") return undefined;
      const s = v as Record<string, unknown>;
      return {
        msg: typeof s.msg === "number" ? s.msg : 0,
        at: typeof s.at === "string" ? s.at : new Date(0).toISOString(),
        existed: !!s.existed,
        ...(typeof s.blob === "string" ? { blob: s.blob } : {}),
      };
    };
    const files: Record<string, Snapshot[]> = {};
    for (const [rel, v] of Object.entries((r.files as Record<string, unknown>) ?? {})) {
      if (Array.isArray(v)) {
        const list = v.map(parse).filter((s): s is Snapshot => !!s);
        if (list.length) files[rel] = list;
      } else {
        const one = parse(v);
        if (one) files[rel] = [one];
      }
    }
    const originals: Record<string, Snapshot> = {};
    for (const [rel, v] of Object.entries((r.originals as Record<string, unknown>) ?? {})) {
      const one = parse(v);
      if (one) originals[rel] = one;
    }
    // Manifests written before originals existed: the first version is the original.
    for (const [rel, list] of Object.entries(files)) if (!originals[rel] && list.length) originals[rel] = { ...list[0] };
    return {
      workspace: String(r.workspace ?? ""),
      files,
      ...(Object.keys(originals).length ? { originals } : {}),
      ...(typeof r.pruned === "number" ? { pruned: r.pruned } : {}),
    };
  }

  /** Every snapshot for a chat, for a timeline. */
  timeline(session: string): Record<string, Snapshot[]> {
    return this.read(session)?.files ?? {};
  }

  /**
   * Call before a tool changes `rel`. Keeps a snapshot every time, not only the first, so a
   * rewind can answer "what did this file look like at turn 3". Content-addressed blobs mean
   * repeated saves of the same content cost nothing.
   */
  record(session: string, workspace: string, rel: string, msg = 0) {
    const full = confine(workspace, rel);
    const key = path.relative(workspace, full).split(path.sep).join("/");
    const m = this.read(session) ?? { workspace, files: {} };
    if (m.workspace && path.resolve(m.workspace) !== path.resolve(workspace)) {
      // The chat moved to another folder: old snapshots cannot be restored here.
      m.workspace = workspace;
      m.files = {};
      m.originals = {};
    }
    const list = m.files[key] ?? [];
    const existed = fs.existsSync(full) && fs.statSync(full).isFile();
    let blob: string | undefined;
    if (existed && fs.statSync(full).size <= MAX_BACKUP) {
      const data = fs.readFileSync(full);
      blob = blobName(data);
      const dest = path.join(this.folder(session), "blobs", blob);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (!fs.existsSync(dest)) fs.writeFileSync(dest, data);
    }
    const snap: Snapshot = { msg, at: new Date().toISOString(), existed, ...(blob ? { blob } : {}) };
    m.originals ??= {};
    if (!m.originals[key]) m.originals[key] = { ...snap };
    list.push(snap);
    m.files[key] = list;
    const before = m.pruned ?? 0;
    this.prune(session, m);
    this.write(session, m);
    if ((m.pruned ?? 0) > before) this.gc(session, m);
  }

  /** Per-file and per-chat caps; oldest snapshots go first. */
  private prune(session: string, m: Manifest) {
    let pruned = m.pruned ?? 0;
    for (const [rel, list] of Object.entries(m.files)) {
      while (list.length > MAX_VERSIONS) {
        list.shift();
        pruned++;
      }
      if (!list.length) delete m.files[rel];
    }
    const sizes = new Map<string, number>();
    const sizeOf = (name: string) => {
      if (sizes.has(name)) return sizes.get(name)!;
      let n = 0;
      try {
        n = fs.statSync(this.blobPath(session, name)).size;
      } catch {
        /* missing blob */
      }
      sizes.set(name, n);
      return n;
    };
    const total = () => {
      const seen = new Set<string>();
      let bytes = 0;
      for (const s of [...Object.values(m.files).flat(), ...Object.values(m.originals ?? {})])
        if (s.blob && !seen.has(s.blob)) seen.add(s.blob), (bytes += sizeOf(s.blob));
      return bytes;
    };
    while (total() > MAX_CHAT_BYTES) {
      // First drop the oldest version that is not the only one for its file. The original is separate, so undo survives.
      let best: { rel: string; at: string } | undefined;
      for (const [rel, list] of Object.entries(m.files)) {
        if (list.length <= 1) continue;
        if (!best || list[0].at < best.at) best = { rel, at: list[0].at };
      }
      if (best) {
        m.files[best.rel].shift();
        pruned++;
        if (!m.files[best.rel].length) delete m.files[best.rel];
        continue;
      }
      // Only originals left and still over the cap: forget the largest copy. The change still shows, without undo.
      const withBlob = [...Object.values(m.files).flat(), ...Object.values(m.originals ?? {})].filter((s) => !!s.blob);
      if (!withBlob.length) break;
      withBlob.sort((a, b) => sizeOf(b.blob!) - sizeOf(a.blob!));
      delete withBlob[0].blob;
      pruned++;
    }
    if (pruned) m.pruned = pruned;
  }

  /** Remove blobs no snapshot references. */
  private gc(session: string, m: Manifest) {
    const used = new Set<string>();
    for (const list of Object.values(m.files)) for (const s of list) if (s.blob) used.add(s.blob);
    for (const s of Object.values(m.originals ?? {})) if (s.blob) used.add(s.blob);
    const dir = path.join(this.folder(session), "blobs");
    if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) if (!used.has(f)) fs.rmSync(path.join(dir, f), { force: true });
  }

  list(session: string): FileChange[] {
    const m = this.read(session);
    if (!m) return [];
    return Object.entries(m.files).map(([rel, snaps]) => {
      const first = m.originals?.[rel] ?? snaps[0];
      const full = path.join(m.workspace, rel);
      const now = fs.existsSync(full);
      let status: FileChange["status"] = !first.existed ? (now ? "added" : "unchanged") : !now ? "deleted" : "modified";
      if (status === "modified" && first.blob) {
        try {
          const orig = fs.readFileSync(this.blobPath(session, first.blob));
          if (orig.equals(fs.readFileSync(full))) status = "unchanged";
        } catch {
          /* a missing blob leaves it modified */
        }
      }
      return { path: rel, status, at: first.at, restorable: !first.existed || !!first.blob };
    });
  }

  /** The file as it was before the chat touched it ("" for a file the chat created). */
  original(session: string, rel: string): Buffer | undefined {
    const m = this.read(session);
    const first = m?.originals?.[rel] ?? m?.files[rel]?.[0];
    if (!first) return undefined;
    if (!first.existed) return Buffer.alloc(0);
    try {
      return first.blob ? fs.readFileSync(this.blobPath(session, first.blob)) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Put files back as they were before the chat: one path, or every file it changed. Returns the paths restored. */
  restore(session: string, rel?: string): string[] {
    const m = this.read(session);
    if (!m) return [];
    const done: string[] = [];
    for (const [key, snaps] of Object.entries(m.files)) {
      if (rel && key !== rel) continue;
      const first = m.originals?.[key] ?? snaps[0];
      const full = confine(m.workspace, key);
      if (!first.existed) fs.rmSync(full, { force: true });
      else if (first.blob) {
        try {
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.copyFileSync(this.blobPath(session, first.blob), full);
        } catch {
          continue;
        }
      } else continue;
      done.push(key);
      delete m.files[key];
      if (m.originals) delete m.originals[key];
    }
    this.write(session, m);
    this.gc(session, m);
    return done;
  }

  /** Rewind files to `keep`: restore the earliest snapshot at or after the dropped messages. */
  rewindTo(session: string, keep: number, workspace?: string): { files: string[]; warnings: string[] } {
    const m = this.read(session);
    if (!m) return { files: [], warnings: [] };
    if (workspace && path.resolve(workspace) !== path.resolve(m.workspace))
      throw new Error("This chat's snapshots belong to a different workspace, so they cannot be restored here.");
    const files: string[] = [];
    const warnings: string[] = [];
    for (const [rel, snaps] of Object.entries(m.files)) {
      const before = snaps.filter((s) => s.msg < keep);
      const target = snaps.find((s) => s.msg >= keep);
      if (!target) continue;
      const original = m.originals?.[rel];
      // A snapshot before the cut, or one exactly at it, is the state before the kept turn.
      // If pruning removed everything before a later snapshot, that state is gone: say so and
      // leave the file alone rather than restoring a newer version over it.
      const source = before.length || target.msg === keep ? target : original && original.msg >= keep ? original : undefined;
      if (!source) {
        warnings.push(`${rel}: earlier versions were pruned, so the version from that turn is gone and the file was left as it is`);
        continue;
      }
      const full = confine(m.workspace, rel);
      if (!source.existed) {
        fs.rmSync(full, { force: true });
        files.push(rel);
      } else if (source.blob) {
        try {
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.copyFileSync(this.blobPath(session, source.blob), full);
          files.push(rel);
        } catch {
          warnings.push(`${rel}: the version from that turn is no longer available`);
          continue;
        }
      } else {
        warnings.push(`${rel}: too large to keep a copy, so it was left as it is`);
        continue;
      }
      const earlier = snaps.filter((s) => s.msg < keep);
      if (earlier.length) m.files[rel] = earlier;
      else {
        delete m.files[rel];
        if (m.originals) delete m.originals[rel];
      }
    }
    this.write(session, m);
    this.gc(session, m);
    return { files, warnings };
  }

  /** Drop snapshots made at or after `keep` without touching files (used by edit/retry and rewind-without-files). */
  dropAfter(session: string, keep: number): number {
    const m = this.read(session);
    if (!m) return 0;
    let dropped = 0;
    for (const [rel, snaps] of Object.entries(m.files)) {
      const earlier = snaps.filter((s) => s.msg < keep);
      dropped += snaps.length - earlier.length;
      if (earlier.length) m.files[rel] = earlier;
      else {
        // The file is left changed; keep the original so undo can still put it back.
        const original = m.originals?.[rel];
        if (original) m.files[rel] = [{ ...original }];
        else delete m.files[rel];
      }
    }
    if (dropped) {
      this.write(session, m);
      this.gc(session, m);
    }
    return dropped;
  }
}
