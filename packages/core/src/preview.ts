import fs from "node:fs";
import path from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { decodeXml, extractText } from "./documents.js";
import { confine } from "./tools/builtin.js";

/**
 * Turns a workspace file into something the app's preview pane can draw, without any
 * conversion tools installed: web pages and images load as they are, Word becomes HTML,
 * slides become cards, spreadsheets become tables, and anything else shows as text.
 */
export type Preview =
  | { kind: "web"; path: string; mtime: number }
  | { kind: "image"; path: string; mtime: number }
  | { kind: "pdf"; path: string; mtime: number; pages: string[] }
  | { kind: "document"; path: string; mtime: number; html: string }
  | { kind: "slides"; path: string; mtime: number; slides: { title: string; body: string[]; notes?: string }[] }
  | { kind: "sheets"; path: string; mtime: number; sheets: { name: string; rows: string[][]; truncated: boolean }[] }
  | { kind: "markdown"; path: string; mtime: number; text: string }
  | { kind: "code"; path: string; mtime: number; text: string; language: string }
  | { kind: "none"; path: string; mtime: number; reason: string };

export const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".csv": "text/plain; charset=utf-8",
  ".xml": "application/xml",
};
export const mimeFor = (file: string) => MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";

const IMAGE = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".svg", ".ico"]);
const LANG: Record<string, string> = { ".ts": "typescript", ".tsx": "tsx", ".js": "javascript", ".jsx": "jsx", ".py": "python", ".rs": "rust", ".go": "go", ".json": "json", ".yaml": "yaml", ".yml": "yaml", ".css": "css", ".sh": "bash", ".sql": "sql", ".java": "java", ".cs": "csharp", ".rb": "ruby", ".php": "php", ".toml": "toml", ".xml": "xml" };
const MAX_ROWS = 500;

/** Files that are worth opening in the preview pane when the assistant writes them. */
export const isPreviewable = (file: string) => /\.(html?|svg|png|jpe?g|gif|webp|pdf|docx|pptx|xlsx|odt|ods|odp|csv|tsv|md|markdown)$/i.test(file);

export async function preview(workspace: string, rel: string): Promise<Preview> {
  const full = confine(workspace, rel);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return { kind: "none", path: rel, mtime: 0, reason: "This file does not exist (yet)." };
  const st = fs.statSync(full);
  const base = { path: rel, mtime: st.mtimeMs };
  const ext = path.extname(full).toLowerCase();
  if (ext === ".html" || ext === ".htm") return { kind: "web", ...base };
  if (IMAGE.has(ext)) return { kind: "image", ...base };
  try {
    if (ext === ".pdf") {
      const text = await extractText(full);
      return { kind: "pdf", ...base, pages: text.split(/^--- page \d+ of \d+ ---$/m).map((p) => p.trim()).filter((p, i) => i > 0 || p) };
    }
    if (ext === ".docx") return { kind: "document", ...base, html: docxHtml(fs.readFileSync(full)) };
    if (ext === ".pptx") return { kind: "slides", ...base, slides: pptxSlides(fs.readFileSync(full)) };
    if (ext === ".xlsx" || ext === ".ods") return { kind: "sheets", ...base, sheets: tablesFromText(await extractText(full)) };
    if (ext === ".odt" || ext === ".odp") return { kind: "markdown", ...base, text: await extractText(full) };
    if (ext === ".csv" || ext === ".tsv") return { kind: "sheets", ...base, sheets: [csvSheet(path.basename(full), fs.readFileSync(full, "utf8"), ext === ".tsv" ? "\t" : ",")] };
  } catch (e) {
    return { kind: "none", ...base, reason: `Could not read it: ${(e as Error).message}` };
  }
  if (st.size > 2_000_000) return { kind: "none", ...base, reason: "Too large to preview." };
  const buf = fs.readFileSync(full);
  if (buf.subarray(0, 8000).includes(0)) return { kind: "none", ...base, reason: "Binary file: no preview." };
  const text = buf.toString("utf8");
  if (ext === ".md" || ext === ".markdown") return { kind: "markdown", ...base, text };
  return { kind: "code", ...base, text, language: LANG[ext] ?? "text" };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Word to plain, safe HTML: headings, paragraphs, bold/italic/underline, lists and tables. No scripts, no styles. */
export function docxHtml(data: Uint8Array): string {
  const z = unzipSync(new Uint8Array(data));
  if (!z["word/document.xml"]) throw new Error("no word/document.xml in this file");
  const xml = strFromU8(z["word/document.xml"]);
  const para = (p: string) => {
    const runs = p.match(/<w:r[ >][\s\S]*?<\/w:r>/g) ?? [];
    return runs
      .map((r) => {
        let t = [...r.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)\/>|<w:drawing>/g)]
          .map((m) => (m[1] !== undefined ? esc(decodeXml(m[1])) : m[2] === "tab" ? "&emsp;" : m[2] ? "<br>" : '<span class="img">[image]</span>'))
          .join("");
        if (!t) return "";
        if (/<w:b(?:\s+w:val="(?:1|true)")?\/>/.test(r)) t = `<strong>${t}</strong>`;
        if (/<w:i(?:\s+w:val="(?:1|true)")?\/>/.test(r)) t = `<em>${t}</em>`;
        if (/<w:u w:val="(?!none)/.test(r)) t = `<u>${t}</u>`;
        if (/<w:strike\/>/.test(r)) t = `<s>${t}</s>`;
        return t;
      })
      .join("");
  };
  const out: string[] = [];
  let list: string | undefined;
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = undefined;
  };
  for (const b of xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>|<w:p[ >][\s\S]*?<\/w:p>|<w:p\/>/g) ?? []) {
    if (b.startsWith("<w:tbl>")) {
      closeList();
      const rows = (b.match(/<w:tr[ >][\s\S]*?<\/w:tr>/g) ?? []).map(
        (row, i) => `<tr>${(row.match(/<w:tc>[\s\S]*?<\/w:tc>/g) ?? []).map((c) => `<${i ? "td" : "th"}>${(c.match(/<w:p[ >][\s\S]*?<\/w:p>/g) ?? []).map(para).join("<br>")}</${i ? "td" : "th"}>`).join("")}</tr>`,
      );
      out.push(`<table>${rows.join("")}</table>`);
      continue;
    }
    const style = /<w:pStyle w:val="([^"]+)"/.exec(b)?.[1] ?? "";
    const text = para(b);
    const h = /^(?:Heading|heading)(\d)$/.exec(style);
    if (/<w:numPr>/.test(b) || /^List/.test(style)) {
      const kind = /Number/i.test(style) ? "ol" : "ul";
      if (list !== kind) closeList(), out.push(`<${kind}>`), (list = kind);
      out.push(`<li>${text}</li>`);
      continue;
    }
    closeList();
    if (style === "Title") out.push(`<h1 class="title">${text}</h1>`);
    else if (h) out.push(`<h${Math.min(4, Number(h[1]))}>${text}</h${Math.min(4, Number(h[1]))}>`);
    else if (style === "Quote" || style === "IntenseQuote") out.push(`<blockquote>${text}</blockquote>`);
    else out.push(text ? `<p>${text}</p>` : "<p class=\"empty\"></p>");
  }
  closeList();
  return out.join("\n");
}

/** Slides in order: the first text box is the title, the rest are body lines; notes when present. */
export function pptxSlides(data: Uint8Array) {
  const z = unzipSync(new Uint8Array(data));
  const files = Object.keys(z)
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)![1]) - Number(/(\d+)\.xml$/.exec(b)![1]));
  const paras = (xml: string) => (xml.match(/<a:p>[\s\S]*?<\/a:p>/g) ?? []).map((p) => [...p.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decodeXml(m[1])).join("")).filter((t) => t.trim());
  return files.map((f) => {
    const xml = strFromU8(z[f]);
    const shapes = xml.match(/<p:sp>[\s\S]*?<\/p:sp>/g) ?? [];
    const titleShape = shapes.find((s) => /<p:ph type="(?:title|ctrTitle)"/.test(s));
    const title = titleShape ? paras(titleShape).join(" ") : "";
    const body = shapes.filter((s) => s !== titleShape).flatMap(paras);
    const notesFile = f.replace("slides/slide", "notesSlides/notesSlide");
    const notes = z[notesFile] ? paras(strFromU8(z[notesFile])).filter((t) => !/^\d+$/.test(t.trim())).join(" ") : "";
    return { title: title || body.shift() || "", body, notes: notes || undefined };
  });
}

/** Sheets from extractText's "## Sheet: name" + "| a | b |" layout. */
function tablesFromText(text: string) {
  const sheets: { name: string; rows: string[][]; truncated: boolean }[] = [];
  for (const line of text.split("\n")) {
    const h = /^## Sheet: (.*)$/.exec(line);
    if (h) sheets.push({ name: h[1], rows: [], truncated: false });
    else if (line.startsWith("|")) {
      const s = sheets.at(-1) ?? (sheets.push({ name: "Sheet1", rows: [], truncated: false }), sheets[0]);
      if (s.rows.length >= MAX_ROWS) s.truncated = true;
      else s.rows.push(line.replace(/^\| ?| ?\|$/g, "").split(" | "));
    }
  }
  return sheets;
}

/** CSV with quoted fields. */
export function csvSheet(name: string, text: string, sep = ",", maxRows = MAX_ROWS) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  let truncated = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) row.push(cell), (cell = "");
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (rows.length >= maxRows) {
        truncated = i < text.length - 1;
        break;
      }
    } else cell += ch;
  }
  if (!truncated && (cell || row.length)) row.push(cell), rows.push(row);
  return { name, rows, truncated };
}
