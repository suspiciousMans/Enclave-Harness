import fs from "node:fs/promises";
import path from "node:path";
import { strFromU8, unzipSync } from "fflate";

/**
 * Text extraction for the office files people actually keep: PDF, Word, Excel, PowerPoint and
 * OpenDocument. Everything runs in-process with pure-JS libraries, so it works in the single-file
 * binary on every OS and nothing leaves the machine.
 */
export const DOCUMENT_EXTENSIONS = [".pdf", ".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp"];

export const isDocument = (file: string) => DOCUMENT_EXTENSIONS.includes(path.extname(file).toLowerCase());

export async function extractText(file: string): Promise<string> {
  const ext = path.extname(file).toLowerCase();
  const data = new Uint8Array(await fs.readFile(file));
  switch (ext) {
    case ".pdf":
      return pdfText(data);
    case ".docx":
      return docxText(data);
    case ".xlsx":
      return xlsxText(data);
    case ".pptx":
      return pptxText(data);
    case ".odt":
    case ".ods":
    case ".odp":
      return odfText(data);
    default:
      throw new Error(`not a supported document type: ${ext}`);
  }
}

async function pdfText(data: Uint8Array): Promise<string> {
  const { extractText: pdf, getDocumentProxy } = await import("unpdf");
  const doc = await getDocumentProxy(data);
  const { totalPages, text } = await pdf(doc, { mergePages: false });
  const pages = (text as string[]).map((t, i) => `--- page ${i + 1} of ${totalPages} ---\n${t.trim()}`);
  const body = pages.join("\n\n");
  if (!body.replace(/--- page \d+ of \d+ ---/g, "").trim()) return `${body}\n\n(This PDF has no text layer; it is probably a scan. Text recognition is not available.)`;
  return body;
}

const unzip = (data: Uint8Array) => {
  try {
    return unzipSync(data);
  } catch {
    throw new Error("the file is not a valid Office document (could not unzip it)");
  }
};
const entry = (z: Record<string, Uint8Array>, name: string) => (z[name] ? strFromU8(z[name]) : "");

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
    e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : XML_ENTITIES[e] ?? m,
  );
}

/** Text of every <tag>…</tag> run inside `xml`, in order. */
const runs = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => decodeXml(m[1]));

/** Word: paragraphs become lines, tables become " | " rows, tabs and breaks are kept. */
export function docxXmlToText(xml: string): string {
  const body = xml.replace(/<w:tab\/>/g, "<w:t>\t</w:t>").replace(/<w:(br|cr)\/>/g, "<w:t>\n</w:t>");
  const out: string[] = [];
  // Walk top-level blocks: tables and paragraphs.
  const blocks = body.match(/<w:tbl>[\s\S]*?<\/w:tbl>|<w:p[ >][\s\S]*?<\/w:p>/g) ?? [];
  for (const b of blocks) {
    if (b.startsWith("<w:tbl>")) {
      for (const row of b.match(/<w:tr[ >][\s\S]*?<\/w:tr>/g) ?? []) {
        const cells = (row.match(/<w:tc>[\s\S]*?<\/w:tc>/g) ?? []).map((c) => runs(c, "w:t").join("").trim());
        out.push(`| ${cells.join(" | ")} |`);
      }
      out.push("");
    } else {
      const heading = /<w:pStyle w:val="(Heading|Title)(\d?)"/.exec(b);
      const list = /<w:numPr>/.test(b);
      const text = runs(b, "w:t").join("");
      out.push(heading ? `${"#".repeat(Math.min(3, Number(heading[2] || 1)))} ${text}` : list ? `- ${text}` : text);
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function docxText(data: Uint8Array): string {
  const z = unzip(data);
  const main = entry(z, "word/document.xml");
  if (!main) throw new Error("no word/document.xml in this file");
  return docxXmlToText(main);
}

/** Excel: every sheet as a header line plus tab-free " | " rows; shared strings and inline strings resolved. */
/** Excel workbook as sheets of cell text, in order, keeping column positions. */
export function xlsxSheets(data: Uint8Array): { name: string; rows: string[][] }[] {
  const z = unzip(data);
  const shared = (entry(z, "xl/sharedStrings.xml").match(/<si>[\s\S]*?<\/si>/g) ?? []).map((si) => runs(si, "t").join(""));
  const wb = entry(z, "xl/workbook.xml");
  const names = [...wb.matchAll(/<sheet [^>]*name="([^"]*)"[^>]*r:id="([^"]*)"/g)].map((m) => ({ name: decodeXml(m[1]), rid: m[2] }));
  const rels = entry(z, "xl/_rels/workbook.xml.rels");
  const target = (rid: string) => {
    const m = new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"`).exec(rels) ?? new RegExp(`Target="([^"]+)"[^>]*Id="${rid}"`).exec(rels);
    return m ? "xl/" + m[1].replace(/^\/?xl\//, "") : "";
  };
  const sheets = names.length ? names.map((n) => ({ name: n.name, file: target(n.rid) })) : Object.keys(z).filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).map((f, i) => ({ name: `Sheet${i + 1}`, file: f }));
  const out: { name: string; rows: string[][] }[] = [];
  for (const s of sheets) {
    const xml = entry(z, s.file);
    if (!xml) continue;
    const rows: string[][] = [];
    for (const row of xml.match(/<row[ >][\s\S]*?<\/row>/g) ?? []) {
      const cells: string[] = [];
      for (const c of row.match(/<c [^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) ?? []) {
        const ref = /r="([A-Z]+)\d+"/.exec(c)?.[1];
        const col = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : cells.length;
        const type = /t="(\w+)"/.exec(c)?.[1];
        const v = /<v>([\s\S]*?)<\/v>/.exec(c)?.[1];
        const val = type === "s" ? shared[Number(v)] ?? "" : type === "inlineStr" ? runs(c, "t").join("") : v !== undefined ? decodeXml(v) : "";
        while (cells.length < col) cells.push("");
        cells[col] = val;
      }
      if (cells.some((x) => x !== "")) rows.push(cells);
    }
    out.push({ name: s.name, rows });
  }
  return out;
}

function xlsxText(data: Uint8Array): string {
  const out: string[] = [];
  for (const s of xlsxSheets(data)) {
    out.push(`## Sheet: ${s.name}`);
    for (const cells of s.rows) out.push(`| ${cells.join(" | ")} |`);
    out.push("");
  }
  return out.join("\n").trim();
}

/** PowerPoint: one section per slide, in slide order, with speaker notes when present. */
function pptxText(data: Uint8Array): string {
  const z = unzip(data);
  const slides = Object.keys(z)
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)![1]) - Number(/(\d+)\.xml$/.exec(b)![1]));
  const out: string[] = [];
  slides.forEach((f, i) => {
    const xml = entry(z, f);
    const paras = (xml.match(/<a:p>[\s\S]*?<\/a:p>/g) ?? []).map((p) => runs(p, "a:t").join("")).filter((t) => t.trim());
    out.push(`--- slide ${i + 1} ---`, ...paras);
    const notes = entry(z, f.replace("slides/slide", "notesSlides/notesSlide"));
    const n = (notes.match(/<a:p>[\s\S]*?<\/a:p>/g) ?? []).map((p) => runs(p, "a:t").join("")).filter((t) => t.trim() && !/^\d+$/.test(t.trim()));
    if (n.length) out.push(`Notes: ${n.join(" ")}`);
    out.push("");
  });
  return out.join("\n").trim();
}

/** OpenDocument (LibreOffice): paragraphs, headings and table cells from content.xml. */
function odfText(data: Uint8Array): string {
  const z = unzip(data);
  const xml = entry(z, "content.xml").replace(/<text:tab\/>/g, "\t").replace(/<text:line-break\/>/g, "\n").replace(/<text:s(?: text:c="(\d+)")?\/>/g, (_, n) => " ".repeat(Number(n || 1)));
  const out: string[] = [];
  for (const m of xml.matchAll(/<table:table-row[^>]*>([\s\S]*?)<\/table:table-row>|<text:(h|p)[^>]*>([\s\S]*?)<\/text:\2>/g)) {
    if (m[1] !== undefined) {
      const cells = (m[1].match(/<table:table-cell[\s\S]*?(?:\/>|<\/table:table-cell>)/g) ?? []).map((c) => decodeXml(c.replace(/<[^>]+>/g, "")).trim());
      if (cells.some(Boolean)) out.push(`| ${cells.join(" | ")} |`);
    } else out.push((m[2] === "h" ? "## " : "") + decodeXml(m[3].replace(/<[^>]+>/g, "")));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
