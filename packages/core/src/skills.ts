import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

/**
 * Skills are markdown instructions the agent loads on demand. A skill is either a single
 * `name.md` file or a folder with `SKILL.md` plus resource files (checklists, examples, scripts).
 * Frontmatter: name, description. Three sources, later ones override earlier ones by name:
 * the template (ships with a client build), the user's own skills, and the workspace's `.enclave/skills`.
 */
export type SkillSource = "template" | "user" | "workspace";

export interface Skill {
  name: string;
  description: string;
  body: string;
  file: string;
  /** Folder for folder-style skills; resources are read relative to it. */
  dir?: string;
  resources: string[];
  source: SkillSource;
  enabled: boolean;
}

const SKIP = new Set(["SKILL.md", ".DS_Store"]);

function listResources(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listResources(dir, r));
    else if (!SKIP.has(e.name)) out.push(r);
  }
  return out;
}

export function parseSkill(text: string, fallbackName: string) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const meta = m ? (YAML.parse(m[1]) ?? {}) : {};
  return { name: String(meta.name ?? fallbackName), description: String(meta.description ?? ""), body: (m ? m[2] : text).trim() };
}

export function loadSkills(dir?: string, source: SkillSource = "template"): Skill[] {
  if (!dir || !fs.existsSync(dir)) return [];
  const skills: Skill[] = [];
  for (const entry of fs.readdirSync(dir).sort()) {
    let file = path.join(dir, entry);
    let skillDir: string | undefined;
    if (fs.statSync(file).isDirectory()) {
      skillDir = file;
      file = path.join(file, "SKILL.md");
    }
    if (!file.endsWith(".md") || !fs.existsSync(file)) continue;
    const parsed = parseSkill(fs.readFileSync(file, "utf8"), path.basename(entry, ".md"));
    skills.push({ ...parsed, file, dir: skillDir, resources: skillDir ? listResources(skillDir) : [], source, enabled: true });
  }
  return skills;
}

export interface SkillDirs {
  template?: string;
  user?: string;
  workspace?: string;
  disabled?: string[];
}

export function collectSkills(dirs: SkillDirs): Skill[] {
  const byName = new Map<string, Skill>();
  const sources: [string | undefined, SkillSource][] = [
    [dirs.template, "template"],
    [dirs.user, "user"],
    [dirs.workspace, "workspace"],
  ];
  for (const [dir, source] of sources) for (const s of loadSkills(dir, source)) byName.set(s.name, s);
  const disabled = new Set(dirs.disabled ?? []);
  return [...byName.values()].map((s) => ({ ...s, enabled: !disabled.has(s.name) }));
}

export const skillSlug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);

/** Write a new folder-style skill. Returns the SKILL.md path. */
export function createSkill(root: string, s: { name: string; description: string; body: string }, overwrite = false): string {
  const slug = skillSlug(s.name);
  if (!slug) throw new Error("skill name is required");
  if (!s.description?.trim()) throw new Error("skill description is required");
  const dir = path.join(root, slug);
  const file = path.join(dir, "SKILL.md");
  if (fs.existsSync(file) && !overwrite) throw new Error(`skill already exists: ${slug}`);
  fs.mkdirSync(dir, { recursive: true });
  const front = YAML.stringify({ name: slug, description: s.description.trim() }).trim();
  fs.writeFileSync(file, `---\n${front}\n---\n\n${s.body.trim()}\n`);
  return file;
}

export function deleteSkill(skill: Skill) {
  if (skill.source === "template") throw new Error("template skills are part of the build and cannot be deleted here");
  if (skill.dir) fs.rmSync(skill.dir, { recursive: true, force: true });
  else fs.rmSync(skill.file, { force: true });
}

/** Read a resource file that belongs to a folder skill, refusing paths that escape it. */
export function readSkillResource(skill: Skill, rel: string): string {
  if (!skill.dir) throw new Error(`${skill.name} has no resource files`);
  const full = path.resolve(skill.dir, rel);
  const r = path.relative(skill.dir, full);
  if (r.startsWith("..") || path.isAbsolute(r)) throw new Error("path is outside the skill folder");
  return fs.readFileSync(full, "utf8");
}

/** The text the model sees when a skill is invoked or loaded. */
export function skillInstructions(s: Skill): string {
  let out = `# Skill: ${s.name}\n${s.description}\n\n${s.body}`;
  if (s.resources.length) out += `\n\nResource files (read with load_skill and \`file\`):\n${s.resources.map((r) => `- ${r}`).join("\n")}`;
  return out;
}

/**
 * `/skill-name rest of request` runs a skill directly. Returns the skill and the remaining
 * request, or undefined when the text is not a skill command.
 */
export function matchSkillCommand(text: string, skills: Skill[]): { skill: Skill; request: string } | undefined {
  const m = text.trim().match(/^\/([a-z0-9][a-z0-9-]*)(?:\s+([\s\S]*))?$/i);
  if (!m) return undefined;
  const skill = skills.find((s) => s.enabled && s.name.toLowerCase() === m[1].toLowerCase());
  return skill ? { skill, request: (m[2] ?? "").trim() } : undefined;
}
