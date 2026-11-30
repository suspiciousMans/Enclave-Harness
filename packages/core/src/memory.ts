import fs from "node:fs";
import path from "node:path";

/**
 * Two kinds of lasting context go into the system prompt:
 * - Memory: short facts the agent saves with the `memory` tool (or the user edits), one file per template.
 * - Project notes: an `ENCLAVE.md` the user keeps in the workspace (like a README for the assistant).
 */
export class MemoryStore {
  constructor(readonly file: string) {}

  read(): string {
    return fs.existsSync(this.file) ? fs.readFileSync(this.file, "utf8") : "";
  }

  write(text: string) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, text.trim() ? text.trim() + "\n" : "");
  }

  items(): string[] {
    return this.read()
      .split("\n")
      .map((l) => l.replace(/^\s*[-*]\s+/, "").trim())
      .filter(Boolean);
  }

  add(fact: string) {
    const f = fact.replace(/\s+/g, " ").trim();
    if (!f) throw new Error("text is required");
    const items = this.items();
    if (!items.includes(f)) items.push(f);
    this.write(items.map((i) => `- ${i}`).join("\n"));
  }

  remove(match: string) {
    const items = this.items();
    const next = items.filter((i) => !i.toLowerCase().includes(match.toLowerCase()));
    if (next.length === items.length) throw new Error(`no memory matches "${match}"`);
    this.write(next.map((i) => `- ${i}`).join("\n"));
    return items.length - next.length;
  }
}

export interface MemoryEntry {
  id: string;
  text: string;
  /** "global" applies in every chat; "folder" only when the assistant works in `folder`. */
  scope: "global" | "folder";
  folder?: string;
  /** Who wrote it: the person, the assistant's memory tool, or the end-of-chat learner. */
  source: "user" | "assistant" | "learned";
  at: string;
}

export interface MemoryLike {
  items(folder?: string): string[];
  add(fact: string, o?: { scope?: "global" | "folder"; folder?: string; source?: MemoryEntry["source"] }): void;
  remove(match: string): number;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const samePath = (a?: string, b?: string) => (!a && !b) || (!!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase());

/**
 * What the assistant remembers across chats, as entries it or the person can view and edit. Each is global
 * or tied to a folder (a project's facts stay with that project). Kept in one JSON file per template; an
 * older plain bullet list next to it is read in once and becomes global entries.
 */
export class MemoryBook implements MemoryLike {
  readonly file: string;
  private entries: MemoryEntry[] = [];
  constructor(file: string) {
    this.file = file.replace(/\.md$/, ".json");
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (Array.isArray(raw)) this.entries = raw.filter((e) => e && typeof e.text === "string" && typeof e.id === "string");
    } catch {
      const old = file.replace(/\.json$/, ".md");
      if (fs.existsSync(old)) {
        const legacy = new MemoryStore(old).items();
        this.entries = legacy.map((text) => ({ id: newId(), text, scope: "global", source: "user", at: new Date().toISOString() }));
        if (legacy.length) this.save();
      }
    }
  }

  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.entries, null, 2));
  }

  /** Every entry, or those that apply in `folder`: the global ones plus that folder's own. */
  list(folder?: string): MemoryEntry[] {
    return folder ? this.entries.filter((e) => e.scope === "global" || samePath(e.folder, folder)) : [...this.entries];
  }

  items(folder?: string): string[] {
    return this.list(folder).map((e) => e.text);
  }

  add(fact: string, o: { scope?: "global" | "folder"; folder?: string; source?: MemoryEntry["source"] } = {}): MemoryEntry {
    const text = norm(fact).slice(0, 500);
    if (!text) throw new Error("text is required");
    const scope = o.scope === "folder" && o.folder ? "folder" : "global";
    const folder = scope === "folder" ? path.resolve(o.folder!) : undefined;
    const dup = this.entries.find((e) => e.text.toLowerCase() === text.toLowerCase() && e.scope === scope && samePath(e.folder, folder));
    if (dup) return dup;
    const e: MemoryEntry = { id: newId(), text, scope, ...(folder ? { folder } : {}), source: o.source ?? "user", at: new Date().toISOString() };
    this.entries.push(e);
    this.save();
    return e;
  }

  update(id: string, patch: { text?: string; scope?: "global" | "folder"; folder?: string }): MemoryEntry {
    const e = this.entries.find((x) => x.id === id);
    if (!e) throw new Error("no such memory");
    if (patch.text !== undefined) {
      const t = norm(patch.text).slice(0, 500);
      if (!t) throw new Error("text is required");
      e.text = t;
    }
    if (patch.scope === "global") (e.scope = "global"), delete e.folder;
    else if (patch.scope === "folder" && (patch.folder || e.folder)) (e.scope = "folder"), (e.folder = path.resolve(patch.folder ?? e.folder!));
    if (e.source === "learned") e.source = "user"; // edited or confirmed by the person
    this.save();
    return e;
  }

  /** Removes by id, or every entry whose text contains `match`. Returns how many went. */
  remove(match: string): number {
    const byId = this.entries.filter((e) => e.id === match);
    const gone = byId.length ? byId : this.entries.filter((e) => e.text.toLowerCase().includes(match.toLowerCase()));
    if (!gone.length) throw new Error(`no memory matches "${match}"`);
    this.entries = this.entries.filter((e) => !gone.includes(e));
    this.save();
    return gone.length;
  }

  clear() {
    this.entries = [];
    this.save();
  }

  /** Plain text of global entries, one per line, for the "edit as text" box. */
  read(): string {
    return this.entries.filter((e) => e.scope === "global").map((e) => `- ${e.text}`).join("\n");
  }

  /** Replaces the global entries with these lines (folder entries stay); lines that were already there keep their details. */
  write(text: string) {
    const lines = text.split("\n").map((l) => norm(l.replace(/^\s*[-*]\s+/, ""))).filter(Boolean);
    const keep = this.entries.filter((e) => e.scope === "folder");
    const old = this.entries.filter((e) => e.scope === "global");
    const next = lines.map((t) => old.find((e) => e.text === t) ?? { id: newId(), text: t, scope: "global" as const, source: "user" as const, at: new Date().toISOString() });
    this.entries = [...next, ...keep];
    this.save();
  }
}

let counter = 0;
const newId = () => `m${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;

export function projectNotes(workspace: string): string {
  for (const name of ["ENCLAVE.md", ".enclave/ENCLAVE.md"]) {
    const f = path.join(workspace, name);
    if (fs.existsSync(f)) return fs.readFileSync(f, "utf8").slice(0, 20_000);
  }
  return "";
}
