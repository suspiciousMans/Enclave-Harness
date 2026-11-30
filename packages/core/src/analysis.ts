import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { extractText, xlsxSheets } from "./documents.js";
import { csvSheet } from "./preview.js";
import { sandboxCommand, type SandboxSettings } from "./sandbox.js";
import { confine } from "./tools/builtin.js";

/**
 * Spreadsheet analysis: the model writes a short JavaScript program over the user's tables and it
 * runs in a separate process, in an empty JavaScript world with no files, network, require or
 * process, under the OS sandbox where there is one, with a time limit. The data goes in on stdin
 * and only the printed output, the result and any charts come back.
 */
export type Table = Record<string, string | number | null>[];

const MAX_ROWS = 200_000;

/** "12", "1,234.5", "£1,200", "15%" become numbers; dates and text stay as written. */
export function cellValue(s: string): string | number | null {
  const t = s.trim();
  if (t === "") return null;
  const m = /^([-+]?)[£$€¥]?\s?([\d,]*\.?\d+)(%?)$/.exec(t.replace(/^\((.*)\)$/, "-$1"));
  if (m && (!m[2].includes(",") || /^\d{1,3}(,\d{3})*(\.\d+)?$/.test(m[2]))) {
    const n = Number(m[1] + m[2].replace(/,/g, ""));
    if (Number.isFinite(n)) return m[3] ? n / 100 : n;
  }
  return t;
}

/** Rows to objects keyed by the header row; blank or repeated headers get a column letter. */
export function toTable(rows: string[][]): Table {
  const head = rows[0] ?? [];
  const width = Math.max(0, ...rows.map((r) => r.length));
  const names: string[] = [];
  for (let i = 0; i < width; i++) {
    let n = (head[i] ?? "").trim() || `col${i + 1}`;
    while (names.includes(n)) n += "_";
    names.push(n);
  }
  return rows.slice(1, MAX_ROWS + 1).map((r) => Object.fromEntries(names.map((n, i) => [n, cellValue(r[i] ?? "")])));
}

/** Every table in a workspace file: one for a CSV, one per sheet for a workbook. */
export async function loadTables(workspace: string, rel: string): Promise<Record<string, Table>> {
  const full = confine(workspace, rel);
  const ext = path.extname(full).toLowerCase();
  const base = path.basename(full);
  if (ext === ".csv" || ext === ".tsv" || ext === ".txt") return { [base]: toTable(csvSheet(base, fs.readFileSync(full, "utf8").replace(/^﻿/, ""), ext === ".tsv" ? "\t" : ",", MAX_ROWS + 1).rows) };
  if (ext === ".xlsx") {
    const sheets = xlsxSheets(fs.readFileSync(full));
    return Object.fromEntries(sheets.map((s) => [sheets.length === 1 ? base : `${base}#${s.name}`, toTable(s.rows)]));
  }
  if (ext === ".ods") {
    const out: Record<string, Table> = {};
    let name = "Sheet1";
    let rows: string[][] = [];
    const flush = () => rows.length && (out[`${base}#${name}`] = toTable(rows));
    for (const line of (await extractText(full)).split("\n")) {
      const h = /^## Sheet: (.*)$/.exec(line);
      if (h) (flush(), (name = h[1]), (rows = []));
      else if (line.startsWith("|")) rows.push(line.replace(/^\| ?| ?\|$/g, "").split(" | "));
    }
    flush();
    return out;
  }
  if (ext === ".json") {
    const j = JSON.parse(fs.readFileSync(full, "utf8"));
    if (Array.isArray(j)) return { [base]: j };
    throw new Error(`${rel} is JSON but not a list of rows`);
  }
  throw new Error(`${rel}: analysis reads .csv, .tsv, .xlsx, .ods and .json files`);
}

/** Helpers defined inside the empty world, so nothing from the engine is reachable from the code. */
const PRELUDE = String.raw`
"use strict";
const __log = [];
const __charts = [];
const __fmt = (v) => typeof v === "string" ? v : JSON.stringify(v, (k, x) => typeof x === "number" && !Number.isInteger(x) ? Math.round(x * 1e6) / 1e6 : x, 2);
const console = { log: (...a) => __log.push(a.map(__fmt).join(" ")), table: (r, c) => __log.push(table(r, c)) };
console.info = console.warn = console.error = console.log;
const tables = JSON.parse(__input).tables;
const names = Object.keys(tables);
/** The table by name, or the only one. */
function rows(name) {
  if (name === undefined) { if (names.length === 1) return tables[names[0]]; throw new Error("several tables loaded; call rows(name) with one of: " + names.join(", ")); }
  const k = names.find((n) => n === name) ?? names.find((n) => n.toLowerCase().includes(String(name).toLowerCase()));
  if (!k) throw new Error("no table " + name + "; loaded: " + names.join(", "));
  return tables[k];
}
const num = (v) => typeof v === "number" ? v : v == null || v === "" ? NaN : Number(String(v).replace(/[,£$€%]/g, ""));
const nums = (a, f) => a.map((r) => num(typeof f === "function" ? f(r) : f === undefined ? r : r[f])).filter((x) => !Number.isNaN(x));
const sum = (a, f) => nums(a, f).reduce((s, x) => s + x, 0);
const count = (a, f) => f === undefined ? a.length : a.filter((r) => typeof f === "function" ? f(r) : r[f] != null && r[f] !== "").length;
const mean = (a, f) => { const x = nums(a, f); return x.length ? sum(x) / x.length : NaN; };
const min = (a, f) => Math.min(...nums(a, f));
const max = (a, f) => Math.max(...nums(a, f));
const median = (a, f) => { const x = nums(a, f).sort((p, q) => p - q); const m = x.length >> 1; return x.length ? (x.length % 2 ? x[m] : (x[m - 1] + x[m]) / 2) : NaN; };
const stdev = (a, f) => { const x = nums(a, f); const m = mean(x); return Math.sqrt(x.reduce((s, v) => s + (v - m) ** 2, 0) / Math.max(1, x.length - 1)); };
const unique = (a, f) => [...new Set(a.map((r) => typeof f === "function" ? f(r) : r[f]))];
const where = (a, f) => a.filter(f);
const sortBy = (a, f, desc) => [...a].sort((p, q) => { const x = typeof f === "function" ? f(p) : p[f], y = typeof f === "function" ? f(q) : q[f]; return (x > y ? 1 : x < y ? -1 : 0) * (desc ? -1 : 1); });
const top = (a, n, f) => sortBy(a, f, true).slice(0, n);
/** groupBy(rows, "region", { total: (g) => sum(g, "sales"), orders: (g) => g.length }) */
function groupBy(a, key, aggs) {
  const m = new Map();
  for (const r of a) { const k = typeof key === "function" ? key(r) : Array.isArray(key) ? key.map((x) => r[x]).join(" / ") : r[key]; if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
  const label = typeof key === "string" ? key : "group";
  return [...m].map(([k, g]) => { const o = { [label]: k }; if (!aggs) o.count = g.length; else for (const [n, f] of Object.entries(aggs)) o[n] = f(g); return o; });
}
/** pivot(rows, "region", "month", (g) => sum(g, "sales")) */
function pivot(a, rowKey, colKey, agg) {
  const cols = unique(a, colKey);
  return groupBy(a, rowKey).map((r) => { const g = a.filter((x) => x[rowKey] === r[rowKey]); const o = { [rowKey]: r[rowKey] }; for (const c of cols) o[c] = agg(g.filter((x) => x[colKey] === c)); return o; });
}
const round = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
const pct = (v, d = 1) => round(v * 100, d) + "%";
/** A Markdown table of rows (first 50), for the reply. */
function table(r, cols) {
  if (!r.length) return "(no rows)";
  const c = cols ?? Object.keys(r[0]);
  const cell = (v) => v == null ? "" : typeof v === "number" ? (Number.isInteger(v) ? String(v) : v.toFixed(2)) : String(v).replace(/\|/g, "\\|");
  return ["| " + c.join(" | ") + " |", "| " + c.map(() => "---").join(" | ") + " |", ...r.slice(0, 50).map((x) => "| " + c.map((k) => cell(x[k])).join(" | ") + " |"), ...(r.length > 50 ? ["(" + (r.length - 50) + " more rows)"] : [])].join("\n");
}
/** chart({ type: "bar" | "line", data, x: "month", y: "sales" | ["a","b"], title }) draws an SVG shown beside the chat. */
function chart(o) {
  const data = o.data ?? [], ys = [].concat(o.y), W = 640, H = 360, L = 64, R = 16, T = o.title ? 40 : 16, B = 56;
  const vals = data.flatMap((d) => ys.map((y) => num(d[y]))).filter((v) => !Number.isNaN(v));
  const hi = Math.max(0, ...vals), lo = Math.min(0, ...vals), span = hi - lo || 1;
  const sy = (v) => T + (H - T - B) * (1 - (v - lo) / span);
  const n = data.length || 1, bw = (W - L - R) / n;
  const ink = ["#111", "#3b5bdb", "#8a8a8a", "#c2410c", "#0f766e"];
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
  let g = "";
  for (let i = 0; i <= 4; i++) { const v = lo + (span * i) / 4, yy = sy(v); g += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + yy + '" y2="' + yy + '" stroke="#ddd"/><text x="' + (L - 6) + '" y="' + (yy + 4) + '" text-anchor="end">' + esc(Math.abs(v) >= 1000 ? round(v / 1000, 1) + "k" : round(v, 2)) + "</text>"; }
  data.forEach((d, i) => { if (n <= 24 || i % Math.ceil(n / 24) === 0) g += '<text x="' + (L + bw * (i + 0.5)) + '" y="' + (H - B + 16) + '" text-anchor="middle">' + esc(String(d[o.x]).slice(0, 12)) + "</text>"; });
  ys.forEach((y, k) => {
    if ((o.type ?? "bar") === "line") g += '<polyline fill="none" stroke-width="2" stroke="' + ink[k % 5] + '" points="' + data.map((d, i) => L + bw * (i + 0.5) + "," + sy(num(d[y]))).join(" ") + '"/>';
    else data.forEach((d, i) => { const v = num(d[y]), w = (bw * 0.8) / ys.length, x = L + bw * i + bw * 0.1 + w * k; g += '<rect x="' + x + '" y="' + Math.min(sy(v), sy(0)) + '" width="' + w + '" height="' + Math.abs(sy(v) - sy(0)) + '" fill="' + ink[k % 5] + '"/>'; });
  });
  if (ys.length > 1) ys.forEach((y, k) => { g += '<rect x="' + (L + k * 120) + '" y="' + (H - 22) + '" width="10" height="10" fill="' + ink[k % 5] + '"/><text x="' + (L + k * 120 + 14) + '" y="' + (H - 13) + '">' + esc(y) + "</text>"; });
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + W + " " + H + '" font-family="IBM Plex Mono, monospace" font-size="11" fill="#111"><rect width="100%" height="100%" fill="#fff"/>' + (o.title ? '<text x="' + L + '" y="24" font-size="14" font-weight="600">' + esc(o.title) + "</text>" : "") + '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + sy(0) + '" y2="' + sy(0) + '" stroke="#111"/>' + g + "</svg>";
  __charts.push({ title: o.title ?? "Chart", svg });
  return "(chart: " + (o.title ?? "Chart") + ")";
}
`;

export interface AnalysisResult {
  output: string;
  result?: string;
  charts: { title: string; svg: string }[];
  error?: string;
}

/**
 * Runs inside the worker process: JSON {code, tables, timeoutMs} on stdin, JSON result on stdout.
 * The code runs as the body of a function; its return value is the result.
 */
export async function analysisWorkerMain(): Promise<void> {
  let raw = "";
  for await (const c of process.stdin) raw += c;
  const { code, timeoutMs } = JSON.parse(raw) as { code: string; timeoutMs: number };
  const ctx = vm.createContext({ __input: raw }, { codeGeneration: { strings: false, wasm: false } });
  let out: AnalysisResult;
  try {
    const json = vm.runInContext(
      `${PRELUDE}\nlet __result;\ntry { __result = (function () {\n${code}\n})(); } catch (e) { __log.push(""); throw e; }\nJSON.stringify({ output: __log.join("\\n"), result: __result === undefined ? undefined : (typeof __result === "string" ? __result : Array.isArray(__result) && __result.length && typeof __result[0] === "object" ? table(__result) : __fmt(__result)), charts: __charts })`,
      ctx,
      { timeout: timeoutMs, filename: "analysis.js" },
    ) as string;
    out = JSON.parse(json);
  } catch (e) {
    const log = (() => {
      try {
        return (vm.runInContext("__log.join('\\n')", ctx) as string) || "";
      } catch {
        return "";
      }
    })();
    const msg = String((e as Error)?.message ?? e);
    out = { output: log, charts: [], error: /timed out/i.test(msg) ? `The code ran longer than ${timeoutMs / 1000} s and was stopped.` : msg };
  }
  process.stdout.write(JSON.stringify(out));
}

/** How to start the worker: the CLI binary sets this to itself with `__analyze`. */
let workerCommand: { file: string; args: string[] } = {
  file: process.execPath,
  // Node resolves the real path of its script by checking every folder above it, which a sandbox
  // may hide (the Windows AppContainer cannot see the drive root); the paths here are already real.
  args: ["--preserve-symlinks", "--preserve-symlinks-main", path.join(path.dirname(fileURLToPath(import.meta.url)), "analysis-worker.js")],
};
/**
 * The folders the worker's own code lives in, which the sandbox must still let it read even when
 * they sit under the hidden home folder: the runtime, and for a script its package and modules.
 */
function workerCode(): string[] {
  const out = [path.dirname(workerCommand.file)];
  const script = workerCommand.args.find((a) => /\.[cm]?js$/.test(a));
  if (script) {
    // Up to the topmost folder with node_modules (a workspace root), so imports resolve.
    let dir = path.dirname(path.resolve(script));
    let top = dir;
    for (let d = dir; ; d = path.dirname(d)) {
      if (fs.existsSync(path.join(d, "node_modules"))) top = d;
      if (path.dirname(d) === d) break;
    }
    out.push(top);
  }
  // A runtime installed in the home folder (nvm, volta) needs its whole install, not just bin.
  if (path.basename(path.dirname(workerCommand.file)) === "bin") out.push(path.dirname(path.dirname(workerCommand.file)));
  // Never the whole home folder, which the sandbox exists to hide.
  return [...new Set(out)].filter((d) => d !== path.parse(d).root && path.resolve(d) !== path.resolve(os.homedir()));
}

export function setAnalysisWorker(file: string, args: string[]) {
  workerCommand = { file, args };
}

/** The line that names the error (Node prints it under the stack), else the last lines. */
function errSummary(err: string) {
  const lines = err.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const named = lines.find((l) => /^(\w*Error|Error)\b|^error\b|EPERM|EACCES|ENOENT/.test(l));
  return (named ? [named, ...lines.slice(-2)] : lines.slice(-3)).join(" ").slice(0, 600);
}

export async function runAnalysis(
  code: string,
  tables: Record<string, Table>,
  o: { workspace: string; sandbox?: SandboxSettings; dataDir?: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<AnalysisResult & { sandbox: string }> {
  const timeoutMs = Math.min(120_000, o.timeoutMs ?? 30_000);
  const input = JSON.stringify({ code, tables, timeoutMs });
  // The OS sandbox with no network, as for shell commands; never with the network on.
  const sb = o.sandbox
    ? sandboxCommand(workerCommand.file, workerCommand.args, {
        workspace: o.workspace,
        settings: { mode: o.sandbox.mode === "off" ? "auto" : o.sandbox.mode, network: false },
        dataDir: o.dataDir,
        readOnly: workerCode(),
      })
    : undefined;
  const file = sb?.file ?? workerCommand.file;
  const args = sb?.args ?? workerCommand.args;
  return new Promise((resolve, reject) => {
    const p = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "", ENCLAVE_ANALYZE: "1" } });
    let out = "";
    let err = "";
    const kill = setTimeout(() => p.kill("SIGKILL"), timeoutMs + 5000);
    o.signal?.addEventListener("abort", () => p.kill("SIGKILL"), { once: true });
    p.stdout.on("data", (d) => {
      out += d;
      if (out.length > 20_000_000) p.kill("SIGKILL");
    });
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => (clearTimeout(kill), sb?.cleanup?.(), reject(e)));
    p.on("close", (codeNum) => {
      clearTimeout(kill);
      sb?.cleanup?.();
      try {
        resolve({ ...(JSON.parse(out) as AnalysisResult), sandbox: sb?.label ?? "separate process" });
      } catch {
        reject(new Error(o.signal?.aborted ? "Stopped" : `The analysis process ended without a result (${codeNum ?? "killed"}). ${errSummary(err)}`.trim()));
      }
    });
    p.stdin.end(input);
  });
}

export function describeTables(tables: Record<string, Table>): string {
  return Object.entries(tables)
    .map(([n, t]) => {
      const cols = t.length ? Object.keys(t[0]) : [];
      const kinds = cols.map((c) => {
        const vs = t.slice(0, 200).map((r) => r[c]).filter((v) => v !== null);
        return `${c} (${vs.length && vs.every((v) => typeof v === "number") ? "number" : "text"})`;
      });
      return `- ${n}: ${t.length} rows; columns ${kinds.join(", ") || "none"}`;
    })
    .join("\n");
}
