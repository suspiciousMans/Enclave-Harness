import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { extractText, isDocument } from "./documents.js";

/**
 * A local search index over the workspace: every text file and office document, cut into
 * overlapping passages. Ranking is BM25 (exact words) fused with embedding similarity (meaning)
 * when an embedding model is available, so "what did we agree with Northwind about payment?"
 * finds "net 30" even without the word "payment". The index lives in the app data folder and
 * updates incrementally: only files whose size or modified time changed are re-read.
 */

export type Embed = (texts: string[]) => Promise<number[][]>;

export interface SearchHit {
  file: string;
  where?: string;
  text: string;
  score: number;
  via: "words" | "meaning" | "both";
}

interface Chunk {
  text: string;
  where?: string;
  terms: Record<string, number>;
  len: number;
  vec?: string; // base64 Float32Array, normalised
}
interface FileEntry {
  mtime: number;
  size: number;
  chunks: Chunk[];
}
interface IndexFile {
  version: 1;
  embedModel?: string;
  files: Record<string, FileEntry>;
}

const TEXT_EXT = new Set([
  ".md", ".markdown", ".txt", ".csv", ".tsv", ".json", ".yaml", ".yml", ".html", ".htm", ".xml", ".rtf", ".log",
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".rb", ".go", ".rs", ".java", ".cs", ".php", ".sql", ".sh", ".ps1", ".toml", ".ini", ".eml",
]);
const IGNORE = new Set([".git", "node_modules", ".venv", "__pycache__", "target", "dist", ".next", ".enclave"]);
const MAX_FILE = 25 * 1024 * 1024;
const MAX_FILES = 5000;
const CHUNK = 1100;
const OVERLAP = 180;

const STOP = new Set(
  "a an and are as at be but by for from has have i if in into is it its of on or our so that the their them then there these they this to was we were what when where which who will with you your".split(" "),
);
/** Lower-case words with a light English stem, so "payments" and "payment" match. */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (raw.length < 2 || STOP.has(raw)) continue;
    let w = raw;
    if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
    else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
    else if (w.length > 4 && w.endsWith("es")) w = w.slice(0, -2);
    else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
    out.push(w);
  }
  return out;
}

/** Cut text into ~CHUNK-character passages on paragraph boundaries, remembering the page/slide/sheet each starts in. */
export function chunkText(text: string): { text: string; where?: string }[] {
  const out: { text: string; where?: string }[] = [];
  const paras = text.split(/\n\s*\n|\n(?=--- (?:page|slide) )|\n(?=## Sheet: )/);
  let cur = "";
  let fresh = false; // cur holds text not yet in any chunk (beyond the carried-over overlap)
  let where: string | undefined;
  let curWhere: string | undefined;
  const marker = (p: string) => /^--- (page \d+|slide \d+)/.exec(p)?.[1] ?? /^## Sheet: (.+)/.exec(p)?.[1]?.replace(/^/, "sheet ");
  const flush = (carry: boolean) => {
    if (fresh && cur.trim()) out.push({ text: cur.trim(), where: curWhere });
    cur = carry && cur.length > OVERLAP ? cur.slice(-OVERLAP) : carry ? cur : "";
    fresh = false;
    curWhere = where;
  };
  for (const p of paras) {
    const m = marker(p.trim());
    if (m) {
      flush(false);
      where = m;
      curWhere = m;
    }
    if (cur.length + p.length > CHUNK && fresh) flush(true);
    if (p.length > CHUNK * 1.5) {
      for (let i = 0; i < p.length; i += CHUNK - OVERLAP) {
        cur += (cur ? " " : "") + p.slice(i, i + CHUNK);
        fresh = true;
        flush(true);
      }
    } else {
      cur += (cur ? "\n\n" : "") + p;
      fresh = true;
    }
  }
  flush(false);
  return out;
}

const toB64 = (v: number[]) => {
  const n = Math.hypot(...v) || 1;
  return Buffer.from(new Float32Array(v.map((x) => x / n)).buffer).toString("base64");
};
const fromB64 = (s: string) => {
  const b = Buffer.from(s, "base64");
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
};
const dot = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  for (let i = 0; i < a.length && i < b.length; i++) s += a[i] * b[i];
  return s;
};

export class SearchIndex {
  private data: IndexFile = { version: 1, files: {} };
  private loaded = false;
  /** Set when the embedding model failed; search then ranks by words only and says so. */
  embedError?: string;

  constructor(
    readonly workspace: string,
    readonly file: string,
    private embed?: Embed,
    private embedModel?: string,
  ) {}

  static fileFor(dataDir: string, workspace: string) {
    const h = crypto.createHash("sha1").update(path.resolve(workspace)).digest("hex").slice(0, 16);
    return path.join(dataDir, "index", `${h}.json`);
  }

  private load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const d = JSON.parse(fs.readFileSync(this.file, "utf8")) as IndexFile;
      if (d.version === 1) this.data = d;
    } catch {
      /* new index */
    }
    // A different embedding model makes stored vectors meaningless.
    if (this.data.embedModel !== this.embedModel) {
      for (const f of Object.values(this.data.files)) for (const c of f.chunks) delete c.vec;
      this.data.embedModel = this.embedModel;
    }
  }

  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }

  private async listFiles(): Promise<{ rel: string; mtime: number; size: number }[]> {
    const out: { rel: string; mtime: number; size: number }[] = [];
    const walk = async (rel: string) => {
      if (out.length >= MAX_FILES) return;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(path.join(this.workspace, rel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (out.length >= MAX_FILES) return;
        if (IGNORE.has(e.name) || e.name.startsWith(".")) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(r);
        else if (e.isFile()) {
          const ext = path.extname(e.name).toLowerCase();
          if (!TEXT_EXT.has(ext) && !isDocument(e.name)) continue;
          const st = await fsp.stat(path.join(this.workspace, r)).catch(() => undefined);
          if (st && st.size <= MAX_FILE) out.push({ rel: r, mtime: Math.floor(st.mtimeMs), size: st.size });
        }
      }
    };
    await walk("");
    return out;
  }

  /** Bring the index up to date with the workspace. Returns what changed. */
  async update(): Promise<{ files: number; added: number; removed: number; passages: number }> {
    this.load();
    const list = await this.listFiles();
    const seen = new Set(list.map((f) => f.rel));
    let removed = 0;
    for (const k of Object.keys(this.data.files))
      if (!seen.has(k)) {
        delete this.data.files[k];
        removed++;
      }
    let added = 0;
    for (const f of list) {
      const old = this.data.files[f.rel];
      if (old && old.mtime === f.mtime && old.size === f.size) continue;
      let text = "";
      try {
        const full = path.join(this.workspace, f.rel);
        if (isDocument(f.rel)) text = await extractText(full);
        else {
          const buf = await fsp.readFile(full);
          if (buf.subarray(0, 8000).includes(0)) continue;
          text = buf.toString("utf8");
        }
      } catch {
        text = "";
      }
      this.data.files[f.rel] = {
        mtime: f.mtime,
        size: f.size,
        chunks: chunkText(text).map((c) => {
          const t = terms(`${f.rel.replace(/[/_.-]/g, " ")} ${c.text}`);
          const tf: Record<string, number> = {};
          for (const w of t) tf[w] = (tf[w] ?? 0) + 1;
          return { text: c.text, where: c.where, terms: tf, len: t.length };
        }),
      };
      added++;
    }
    await this.embedMissing();
    if (added || removed) this.save();
    const passages = Object.values(this.data.files).reduce((n, f) => n + f.chunks.length, 0);
    return { files: Object.keys(this.data.files).length, added, removed, passages };
  }

  private async embedMissing() {
    if (!this.embed || this.embedError) return;
    const todo: Chunk[] = [];
    for (const f of Object.values(this.data.files)) for (const c of f.chunks) if (!c.vec) todo.push(c);
    try {
      for (let i = 0; i < todo.length; i += 32) {
        const batch = todo.slice(i, i + 32);
        const vecs = await this.embed(batch.map((c) => c.text.slice(0, 2000)));
        batch.forEach((c, j) => vecs[j] && (c.vec = toB64(vecs[j])));
        if (i && i % 320 === 0) this.save();
      }
      if (todo.length) this.save();
    } catch (e) {
      this.embedError = (e as Error).message;
      if (todo.some((c) => c.vec)) this.save();
    }
  }

  /** Rank passages for a query. Words (BM25) and meaning (cosine) are fused by reciprocal rank. */
  async search(query: string, limit = 8): Promise<SearchHit[]> {
    await this.update();
    const all: { file: string; c: Chunk }[] = [];
    for (const [file, f] of Object.entries(this.data.files)) for (const c of f.chunks) all.push({ file, c });
    if (!all.length) return [];

    // BM25
    const q = [...new Set(terms(query))];
    const N = all.length;
    const avg = all.reduce((n, x) => n + x.c.len, 0) / N || 1;
    const df: Record<string, number> = {};
    for (const w of q) df[w] = all.reduce((n, x) => n + (x.c.terms[w] ? 1 : 0), 0);
    const bm = all.map((x, i) => {
      let s = 0;
      for (const w of q) {
        const tf = x.c.terms[w] ?? 0;
        if (!tf) continue;
        const idf = Math.log(1 + (N - df[w] + 0.5) / (df[w] + 0.5));
        s += (idf * tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (x.c.len / avg)));
      }
      return { i, s };
    });
    const byWords = bm.filter((x) => x.s > 0).sort((a, b) => b.s - a.s);

    // Embeddings
    let byMeaning: { i: number; s: number }[] = [];
    if (this.embed && !this.embedError && all.some((x) => x.c.vec)) {
      try {
        const [qv] = await this.embed([query]);
        const qn = Math.hypot(...qv) || 1;
        const qf = new Float32Array(qv.map((x) => x / qn));
        byMeaning = all
          .map((x, i) => ({ i, s: x.c.vec ? dot(qf, fromB64(x.c.vec)) : -1 }))
          .filter((x) => x.s > 0.2)
          .sort((a, b) => b.s - a.s)
          .slice(0, 50);
      } catch (e) {
        this.embedError = (e as Error).message;
      }
    }

    const K = 60;
    const fused = new Map<number, { s: number; w: boolean; m: boolean }>();
    byWords.slice(0, 50).forEach((x, r) => fused.set(x.i, { s: 1 / (K + r), w: true, m: false }));
    byMeaning.forEach((x, r) => {
      const f = fused.get(x.i);
      if (f) (f.s += 1 / (K + r)), (f.m = true);
      else fused.set(x.i, { s: 1 / (K + r), w: false, m: true });
    });
    return [...fused.entries()]
      .sort((a, b) => b[1].s - a[1].s)
      .slice(0, limit)
      .map(([i, f]) => ({
        file: all[i].file,
        where: all[i].c.where,
        text: all[i].c.text,
        score: Math.round(f.s * 10000) / 10000,
        via: f.w && f.m ? "both" : f.m ? "meaning" : "words",
      }));
  }

  stats() {
    this.load();
    const files = Object.values(this.data.files);
    return {
      files: files.length,
      passages: files.reduce((n, f) => n + f.chunks.length, 0),
      withMeaning: files.reduce((n, f) => n + f.chunks.filter((c) => c.vec).length, 0),
      embedModel: this.embedModel,
      embedError: this.embedError,
    };
  }
}

/** A short excerpt of `text` around the first query word it contains. */
export function excerpt(text: string, query: string, max = 320): string {
  const flat = text.replace(/^--- (?:page|slide) [^\n]*---$|^## Sheet: .*$/gm, "").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const words = terms(query);
  const low = flat.toLowerCase();
  let at = -1;
  for (const w of words) {
    at = low.indexOf(w);
    if (at >= 0) break;
  }
  const start = Math.max(0, Math.min(flat.length - max, at < 0 ? 0 : at - Math.floor(max / 3)));
  return (start ? "…" : "") + flat.slice(start, start + max).trim() + (start + max < flat.length ? "…" : "");
}
