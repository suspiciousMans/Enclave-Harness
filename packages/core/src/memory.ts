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

export function projectNotes(workspace: string): string {
  for (const name of ["ENCLAVE.md", ".enclave/ENCLAVE.md"]) {
    const f = path.join(workspace, name);
    if (fs.existsSync(f)) return fs.readFileSync(f, "utf8").slice(0, 20_000);
  }
  return "";
}
