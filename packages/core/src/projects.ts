import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { extractText, isDocument } from "./documents.js";
import { SearchIndex } from "./search-index.js";
import { MemoryBook } from "./memory.js";
import type { Tool } from "./tools/builtin.js";

/**
 * A project groups chats around one piece of work: standing instructions, a shelf of files every chat
 * in it can read (briefs, style guides, price lists), an optional working folder the chats run in, and
 * its own memory (facts about this project only). It lives in the app data folder, apart from the
 * workspace, so the same project works whichever folder is open.
 */
export interface Project {
  id: string;
  name: string;
  instructions: string;
  /** The folder chats in this project work in. Opening the project switches to it. */
  folder?: string;
  /** Also use what the assistant remembers about the person everywhere (default true). Off keeps the project sealed. */
  globalMemory?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectFile {
  name: string;
  size: number;
  updatedAt: string;
}

/** Small text files go into every chat's prompt whole; the rest are read on request. */
const INLINE_BUDGET = 24_000;
const TEXT_EXT = /\.(md|markdown|txt|csv|tsv|json|ya?ml|html?|xml|ini|toml|log)$/i;

/** A working folder must exist; it is stored as an absolute path. */
function checkFolder(folder: string): string {
  const f = path.resolve(folder.trim());
  if (!fs.statSync(f, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`There is no folder at ${f}.`);
  return f;
}

const safeName = (name: string) => {
  const n = path.basename(String(name)).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim();
  if (!n || n === "." || n === "..") throw new Error("a file name is required");
  return n;
};

export class ProjectStore {
  constructor(readonly dir: string) {}

  private folder(id: string) {
    if (!/^[a-z0-9-]{1,64}$/.test(id)) throw new Error("bad project id");
    return path.join(this.dir, id);
  }
  filesDir(id: string) {
    return path.join(this.folder(id), "files");
  }

  list(): (Project & { files: number; memories: number; chats?: number })[] {
    if (!fs.existsSync(this.dir)) return [];
    return fs
      .readdirSync(this.dir)
      .map((id) => {
        try {
          return { ...this.get(id)!, files: this.files(id).length, memories: this.memory(id).list().length };
        } catch {
          return undefined;
        }
      })
      .filter((p): p is Project & { files: number; memories: number } => !!p?.id)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): Project | undefined {
    const f = path.join(this.folder(id), "project.json");
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as Project) : undefined;
  }

  create(p: { name: string; instructions?: string; folder?: string; globalMemory?: boolean }): Project {
    const name = String(p.name ?? "").trim().slice(0, 80);
    if (!name) throw new Error("a project needs a name");
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "project";
    let id = slug;
    while (fs.existsSync(this.folder(id))) id = `${slug}-${randomBytes(2).toString("hex")}`;
    const now = new Date().toISOString();
    const proj: Project = { id, name, instructions: String(p.instructions ?? ""), createdAt: now, updatedAt: now };
    if (typeof p.folder === "string" && p.folder.trim()) proj.folder = checkFolder(p.folder);
    if (p.globalMemory === false) proj.globalMemory = false;
    fs.mkdirSync(this.filesDir(id), { recursive: true });
    this.write(proj);
    return proj;
  }

  /** `folder: ""` (or null) removes the working folder. */
  update(id: string, patch: { name?: string; instructions?: string; folder?: string | null; globalMemory?: boolean }): Project {
    const p = this.get(id);
    if (!p) throw new Error("project not found");
    if (typeof patch.name === "string" && patch.name.trim()) p.name = patch.name.trim().slice(0, 80);
    if (typeof patch.instructions === "string") p.instructions = patch.instructions;
    if (patch.folder === null || patch.folder === "") delete p.folder;
    else if (typeof patch.folder === "string") p.folder = checkFolder(patch.folder);
    if (typeof patch.globalMemory === "boolean") p.globalMemory = patch.globalMemory ? undefined : false;
    this.write(p);
    return p;
  }

  remove(id: string) {
    fs.rmSync(this.folder(id), { recursive: true, force: true });
  }

  /** The project's own memory: facts that apply to this project only. All its entries are "global" within this book. */
  memory(id: string): MemoryBook {
    return new MemoryBook(path.join(this.folder(id), "memory.md"));
  }

  private write(p: Project) {
    p.updatedAt = new Date().toISOString();
    fs.mkdirSync(this.folder(p.id), { recursive: true });
    fs.writeFileSync(path.join(this.folder(p.id), "project.json"), JSON.stringify(p, null, 2));
  }

  files(id: string): ProjectFile[] {
    const d = this.filesDir(id);
    if (!fs.existsSync(d)) return [];
    return fs
      .readdirSync(d)
      .filter((f) => !f.startsWith("."))
      .map((name) => {
        const st = fs.statSync(path.join(d, name));
        return { name, size: st.size, updatedAt: st.mtime.toISOString() };
      })
      .filter((f) => f.size >= 0)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  addFile(id: string, name: string, data: Uint8Array): string {
    if (!this.get(id)) throw new Error("project not found");
    const n = safeName(name);
    fs.mkdirSync(this.filesDir(id), { recursive: true });
    fs.writeFileSync(path.join(this.filesDir(id), n), data);
    this.update(id, {});
    return n;
  }

  removeFile(id: string, name: string) {
    fs.rmSync(path.join(this.filesDir(id), safeName(name)), { force: true });
  }

  filePath(id: string, name: string): string {
    const f = path.join(this.filesDir(id), safeName(name));
    if (!fs.existsSync(f)) throw new Error(`No file named ${name} in this project. Files: ${this.files(id).map((x) => x.name).join(", ") || "none"}`);
    return f;
  }

  async readFile(id: string, name: string): Promise<string> {
    const f = this.filePath(id, name);
    if (isDocument(f)) return extractText(f);
    const buf = fs.readFileSync(f);
    if (buf.subarray(0, 8000).includes(0)) throw new Error(`${name} is a binary file`);
    return buf.toString("utf8");
  }

  /** The project's part of the system prompt: instructions, then the files (small text ones in full). */
  prompt(id: string): string {
    const p = this.get(id);
    if (!p) return "";
    let s = `\n\n<project name=${JSON.stringify(p.name)}>\nThis chat belongs to the project "${p.name}".`;
    if (p.instructions.trim()) s += `\n\n<project_instructions>\n${p.instructions.trim()}\n</project_instructions>`;
    const files = this.files(id);
    if (files.length) {
      let budget = INLINE_BUDGET;
      const inline: string[] = [];
      for (const f of files) {
        if (!TEXT_EXT.test(f.name) || f.size > budget) continue;
        const text = fs.readFileSync(path.join(this.filesDir(id), f.name), "utf8");
        budget -= text.length;
        inline.push(`<project_file name=${JSON.stringify(f.name)}>\n${text}\n</project_file>`);
      }
      s += `\n\nProject files (read any with the project_files tool):\n${files.map((f) => `- ${f.name} (${Math.max(1, Math.round(f.size / 1024))} KB)`).join("\n")}`;
      if (inline.length) s += `\n\n${inline.join("\n")}`;
    }
    const facts = this.memory(id).items();
    if (facts.length) s += `\n\n<project_memory>\nThings you remember about this project from earlier chats:\n${facts.map((f) => `- ${f}`).join("\n")}\n</project_memory>`;
    return s + "\n</project>";
  }

  private indexes = new Map<string, SearchIndex>();
  index(id: string, dataDir: string, embed?: (t: string[]) => Promise<number[][]>, model?: string): SearchIndex {
    let i = this.indexes.get(id);
    if (!i) this.indexes.set(id, (i = new SearchIndex(this.filesDir(id), path.join(this.folder(id), "index.json"), embed, model)));
    void dataDir;
    return i;
  }
}

/** The tool a chat in a project gets for the project's files. */
export function projectTool(store: ProjectStore, id: string, search: (q: string) => Promise<string>): Tool {
  return {
    spec: {
      name: "project_files",
      description: "The files shared across this project's chats. list them, read one (PDF, Word, Excel and PowerPoint become text), or search them by meaning and words.",
      inputSchema: {
        type: "object",
        properties: { action: { type: "string", enum: ["list", "read", "search"] }, name: { type: "string", description: "File name, for read" }, query: { type: "string", description: "For search" } },
        required: ["action"],
        additionalProperties: false,
      },
    },
    run: async (input) => {
      if (input.action === "read") {
        const t = await store.readFile(id, String(input.name ?? ""));
        return t.length > 100_000 ? t.slice(0, 100_000) + "\n… [truncated]" : t;
      }
      if (input.action === "search") return search(String(input.query ?? ""));
      return store.files(id).map((f) => `${f.name}  ${Math.max(1, Math.round(f.size / 1024))} KB  ${f.updatedAt.slice(0, 10)}`).join("\n") || "This project has no files yet.";
    },
  };
}
