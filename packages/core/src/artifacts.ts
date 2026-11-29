import fs from "node:fs";
import path from "node:path";

/**
 * Artifacts: self-contained things the assistant makes for the reader rather than for the
 * workspace (a web page, a diagram, a document, a snippet). Each lives with its chat and keeps
 * every version, so the reader can step back through them. Nothing is written to the workspace
 * unless the reader saves it there.
 */
export type ArtifactType = "html" | "svg" | "markdown" | "code" | "csv";
export const ARTIFACT_TYPES: ArtifactType[] = ["html", "svg", "markdown", "code", "csv"];

export interface ArtifactVersion {
  content: string;
  at: string;
  /** Index of the chat message that made this version, so an edit or retry can take it back. */
  msg?: number;
}
export interface Artifact {
  id: string;
  title: string;
  type: ArtifactType;
  language?: string;
  versions: ArtifactVersion[];
}
export type ArtifactSummary = Omit<Artifact, "versions"> & { version: number; updatedAt: string };

const EXT: Record<ArtifactType, string> = { html: ".html", svg: ".svg", markdown: ".md", code: ".txt", csv: ".csv" };
const LANG_EXT: Record<string, string> = { python: ".py", javascript: ".js", typescript: ".ts", tsx: ".tsx", jsx: ".jsx", rust: ".rs", go: ".go", bash: ".sh", sql: ".sql", json: ".json", yaml: ".yaml", css: ".css", java: ".java", csharp: ".cs", ruby: ".rb", php: ".php" };
export const artifactExt = (a: Pick<Artifact, "type" | "language">) => (a.type === "code" && a.language ? LANG_EXT[a.language.toLowerCase()] ?? ".txt" : EXT[a.type]);

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || "artifact";

export class ArtifactStore {
  constructor(readonly dir: string) {}

  private folder(session: string) {
    if (!/^[\w-]+$/.test(session)) throw new Error("bad session id");
    return path.join(this.dir, session);
  }
  private file(session: string, id: string) {
    if (!/^[\w-]+$/.test(id)) throw new Error("bad artifact id");
    return path.join(this.folder(session), `${id}.json`);
  }

  get(session: string, id: string): Artifact | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.file(session, id), "utf8"));
    } catch {
      return undefined;
    }
  }

  list(session: string): ArtifactSummary[] {
    const dir = this.folder(session);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => this.get(session, f.slice(0, -5)))
      .filter((a): a is Artifact => !!a)
      .map(summary)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  }

  private save(session: string, a: Artifact) {
    fs.mkdirSync(this.folder(session), { recursive: true });
    fs.writeFileSync(this.file(session, a.id), JSON.stringify(a));
  }

  /** New artifact. The id comes from the title; a clash gets a number. */
  create(session: string, o: { title: string; type: ArtifactType; content: string; language?: string; id?: string; msg?: number }): Artifact {
    let id = o.id && /^[\w-]+$/.test(o.id) ? o.id : slug(o.title);
    for (let i = 2; this.get(session, id); i++) id = `${slug(o.title)}-${i}`;
    const a: Artifact = { id, title: o.title, type: o.type, language: o.language, versions: [{ content: o.content, at: new Date().toISOString(), msg: o.msg }] };
    this.save(session, a);
    return a;
  }

  /** New version: the whole content, or one exact replacement in the latest version. */
  update(session: string, id: string, o: { content?: string; old_string?: string; new_string?: string; title?: string; msg?: number }): Artifact {
    const a = this.get(session, id);
    if (!a) throw new Error(`No artifact "${id}" in this chat. Use action "create".`);
    const last = a.versions[a.versions.length - 1].content;
    let next: string;
    if (typeof o.content === "string") next = o.content;
    else if (typeof o.old_string === "string" && o.old_string) {
      const n = last.split(o.old_string).length - 1;
      if (n === 0) throw new Error("old_string was not found in the latest version");
      if (n > 1) throw new Error(`old_string matches ${n} times; add more context`);
      next = last.replace(o.old_string, () => o.new_string ?? "");
    } else throw new Error("give content, or old_string and new_string");
    if (o.title) a.title = o.title;
    a.versions.push({ content: next, at: new Date().toISOString(), msg: o.msg });
    this.save(session, a);
    return a;
  }

  /** After an edit or retry drops messages from `keep` on: drops the versions they made, and artifacts left with none. */
  rollback(session: string, keep: number) {
    for (const { id } of this.list(session)) {
      const a = this.get(session, id)!;
      const versions = a.versions.filter((v) => v.msg === undefined || v.msg < keep);
      if (versions.length === a.versions.length) continue;
      if (!versions.length) fs.rmSync(this.file(session, id), { force: true });
      else this.save(session, { ...a, versions });
    }
  }

  /** Writes a version into the workspace under artifacts/ and returns the workspace path. */
  saveToWorkspace(session: string, id: string, workspace: string, version?: number): string {
    const a = this.get(session, id);
    if (!a) throw new Error("artifact not found");
    const v = a.versions[(version ?? a.versions.length) - 1];
    if (!v) throw new Error("no such version");
    const dir = path.join(workspace, "artifacts");
    fs.mkdirSync(dir, { recursive: true });
    const ext = artifactExt(a);
    let name = `${slug(a.title)}${ext}`;
    for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `${slug(a.title)}-${i}${ext}`;
    fs.writeFileSync(path.join(dir, name), v.content);
    return `artifacts/${name}`;
  }
}

export const summary = (a: Artifact): ArtifactSummary => ({
  id: a.id,
  title: a.title,
  type: a.type,
  language: a.language,
  version: a.versions.length,
  updatedAt: a.versions[a.versions.length - 1].at,
});
