import fs from "node:fs";
import { cleanHooks, type HookConfig } from "./hooks.js";
import { cleanSubagentSettings } from "./subagents.js";
import type { ContextSettings } from "./context.js";
import path from "node:path";
import YAML from "yaml";
export { loadSkills, type Skill } from "./skills.js";

/**
 * A template is a folder with a harness.yaml. It defines everything that differs
 * between client deployments: branding, prompt, models, tools, MCP connectors, skills.
 * Templates can `extends` another template and override only what changes.
 */

export type ToolPolicy = "allow" | "ask" | "deny";

export interface ProviderConfig {
  type: "anthropic" | "openai";
  baseURL?: string;
  apiKey?: string;
  /** Read the key from this env var (preferred: keys never live in templates). */
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  effort?: string;
  fallbacks?: boolean;
}

export interface ModelConfig {
  id: string;
  provider: string;
  label?: string;
  local?: boolean;
  maxTokens?: number;
  /** false for models that cannot read images; attached images then go as a note instead. */
  vision?: boolean;
  /** The model takes a thinking level (off to max). Claude models do by default. */
  thinking?: boolean;
  /** Dollars per million tokens, for the cost shown in the model picker. */
  price?: { input: number; output: number };
  /** Context window in tokens, when the template knows it. Defaults by provider. */
  context?: number;
}

export interface McpServerConfig {
  /** stdio server */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Streamable HTTP server */
  url?: string;
  headers?: Record<string, string>;
  policy?: ToolPolicy;
  /** Switched off: kept in the list but not connected. */
  disabled?: boolean;
  /** The catalog entry this was added from, for the icon and the fields shown when editing. */
  catalog?: string;
  /** Per-tool override, e.g. { delete_record: deny } */
  tools?: Record<string, ToolPolicy>;
}

export interface Brand {
  productName: string;
  tagline?: string;
  accent?: string;
  logo?: string;
  greeting?: string;
  suggestions?: string[];
}

export interface HarnessTemplate {
  id: string;
  name: string;
  description?: string;
  extends?: string;
  brand: Brand;
  /** Inline prompt, or a path to a .md file relative to the template folder. */
  system: string;
  providers: Record<string, ProviderConfig>;
  models: ModelConfig[];
  defaultModel: string;
  tools: Record<string, ToolPolicy>;
  mcp: Record<string, McpServerConfig>;
  /** Folder of skill .md files (frontmatter: name, description). */
  skills?: string;
  /** Folder the file and shell tools are confined to. Defaults to the current directory. */
  workspace?: string;
  maxTurns?: number;
  /** Seconds of silence from a model before it is cut off and asked again (before the first token, and mid-reply). */
  stallSeconds?: { first?: number; stream?: number };
  /** Subagents: switch off, or set limits for this client. */
  subagents?: import("./subagents.js").SubagentSettings;
  /** Where a client build looks for its updates (owner/repo on GitHub). */
  updates?: { repo?: string };
  /** Embedding model for search by meaning, e.g. { provider: ollama, model: nomic-embed-text }. Optional. */
  embeddings?: { provider: string; model: string };
  /** Shell sandbox: auto (default) uses the OS sandbox when there is one, required refuses without one, off runs commands as is. */
  sandbox?: "auto" | "required" | "off";
  /** Network inside sandboxed shell commands (default off). */
  sandboxNetwork?: boolean;
  /** Presets for the built-in connectors, e.g. the client's mail server. Passwords never go here. */
  connectors?: import("./connectors/index.js").ConnectorSettings;
  /** Browser control: program path and whether it runs without a window. */
  browser?: import("./browser.js").BrowserSettings;
  /** Voice input and read-aloud settings, e.g. a Whisper server on the client's network. */
  voice?: import("./voice.js").VoiceSettings;
  /** Lifecycle hooks: deterministic commands at fixed points in a run. */
  hooks?: HookConfig[];
  /** Context compaction: window override, threshold and turns to keep. */
  context?: ContextSettings | false;
  /** Absolute folder the template was loaded from (set by the loader). */
  dir: string;
}


const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function deepMerge<T>(base: T, over: unknown): T {
  if (!isObj(base) || !isObj(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in out ? deepMerge(out[k], v) : v;
  return out as T;
}

function resolveTemplateDir(ref: string, searchPaths: string[], fromDirs: string[] = []): string {
  const candidates = [
    ...fromDirs.map((d) => path.resolve(d, ref)),
    path.resolve(ref),
    ...searchPaths.map((p) => path.join(p, ref)),
  ];
  for (const c of candidates) if (fs.existsSync(path.join(c, "harness.yaml"))) return c;
  throw new Error(`Template not found: ${ref} (looked in ${candidates.join(", ")})`);
}

function readRaw(dir: string, searchPaths: string[], seen = new Set<string>()): Record<string, unknown> {
  if (seen.has(dir)) throw new Error(`Template extends cycle at ${dir}`);
  seen.add(dir);
  const raw = YAML.parse(fs.readFileSync(path.join(dir, "harness.yaml"), "utf8")) ?? {};
  // Path-like fields resolve relative to the template that declared them.
  for (const key of ["system", "skills", "workspace"]) {
    const v = raw[key];
    if (typeof v === "string" && (key !== "system" || v.endsWith(".md"))) raw[key] = path.resolve(dir, v);
  }
  if (isObj(raw.brand) && typeof raw.brand.logo === "string") raw.brand.logo = path.resolve(dir, raw.brand.logo);
  if (typeof raw.extends === "string") {
    // `extends` resolves relative to the template folder, then its parent (sibling templates), then search paths.
    const parentDir = resolveTemplateDir(raw.extends, searchPaths, [dir, path.dirname(dir)]);
    const parent = readRaw(parentDir, searchPaths, seen);
    // Lists (models) replace rather than merge, so a child can narrow them.
    return deepMerge(parent, raw);
  }
  return raw;
}

export function loadTemplate(ref: string, searchPaths: string[] = []): HarnessTemplate {
  const dir = resolveTemplateDir(ref, searchPaths);
  const raw = readRaw(dir, searchPaths) as Partial<HarnessTemplate>;
  const t: HarnessTemplate = {
    id: raw.id ?? path.basename(dir),
    name: raw.name ?? path.basename(dir),
    description: raw.description,
    extends: raw.extends,
    brand: { productName: "Enclave", ...(raw.brand ?? {}) },
    system: raw.system ?? "",
    providers: raw.providers ?? {},
    models: raw.models ?? [],
    defaultModel: raw.defaultModel ?? raw.models?.[0]?.id ?? "",
    tools: raw.tools ?? {},
    mcp: raw.mcp ?? {},
    skills: raw.skills,
    workspace: raw.workspace,
    maxTurns: raw.maxTurns ?? 50,
    stallSeconds: raw.stallSeconds,
    subagents: raw.subagents ? cleanSubagentSettings(raw.subagents) : undefined,
    embeddings: raw.embeddings,
    hooks: raw.hooks === undefined ? undefined : cleanHooks(raw.hooks, "template hooks"),
    context: cleanContext(raw.context),
    sandbox: raw.sandbox,
    sandboxNetwork: raw.sandboxNetwork,
    connectors: raw.connectors,
    voice: raw.voice,
    browser: raw.browser,
    updates: raw.updates,
    dir,
  };
  if (t.system.endsWith(".md") && fs.existsSync(t.system)) t.system = fs.readFileSync(t.system, "utf8");
  return t;
}

function cleanContext(raw: unknown): ContextSettings | false | undefined {
  if (raw === false) return false;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
  const out: ContextSettings = {
    ...(num(r.window) !== undefined ? { window: Math.floor(num(r.window)!) } : {}),
    ...(num(r.compactAt) !== undefined ? { compactAt: Math.min(0.95, Math.max(0.5, num(r.compactAt)!)) } : {}),
    ...(num(r.keepTurns) !== undefined ? { keepTurns: Math.min(50, Math.max(1, Math.floor(num(r.keepTurns)!))) } : {}),
    ...(typeof r.auto === "boolean" ? { auto: r.auto } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

export function listTemplates(searchPaths: string[]): { id: string; name: string; description?: string; dir: string }[] {
  const out: { id: string; name: string; description?: string; dir: string }[] = [];
  const seen = new Set<string>();
  for (const sp of searchPaths) {
    if (!fs.existsSync(sp)) continue;
    for (const entry of fs.readdirSync(sp)) {
      const dir = path.join(sp, entry);
      const file = path.join(dir, "harness.yaml");
      if (!fs.existsSync(file) || seen.has(entry)) continue;
      seen.add(entry);
      const raw = YAML.parse(fs.readFileSync(file, "utf8")) ?? {};
      out.push({ id: raw.id ?? entry, name: raw.name ?? entry, description: raw.description, dir });
    }
  }
  return out;
}

/** Copy a template folder to start a new client solution that extends it. */
export function scaffoldTemplate(baseRef: string, newId: string, destRoot: string, searchPaths: string[]): string {
  const base = loadTemplate(baseRef, searchPaths);
  const dest = path.join(destRoot, newId);
  if (fs.existsSync(dest)) throw new Error(`${dest} already exists`);
  fs.mkdirSync(path.join(dest, "skills"), { recursive: true });
  fs.mkdirSync(path.join(dest, "prompts"), { recursive: true });
  const yaml = {
    id: newId,
    name: newId,
    description: `Client solution based on ${base.id}`,
    extends: path.relative(dest, base.dir).split(path.sep).join("/"),
    brand: { productName: newId },
    system: "prompts/system.md",
    skills: "skills",
  };
  fs.writeFileSync(path.join(dest, "harness.yaml"), YAML.stringify(yaml));
  fs.writeFileSync(path.join(dest, "prompts", "system.md"), base.system);
  fs.writeFileSync(
    path.join(dest, "skills", "example.md"),
    "---\nname: example\ndescription: Example skill. Replace with a client workflow.\n---\n\nSteps the assistant follows when this skill applies.\n",
  );
  return dest;
}
