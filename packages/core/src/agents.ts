import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { extractText, isDocument } from "./documents.js";
import type { ToolPolicy } from "./template.js";
import { isThinkingLevel, type ThinkingLevel } from "./types.js";

/**
 * A custom agent: a named assistant with its own look, persona, model, thinking level, tools and
 * permissions, memory, knowledge files, limits and the agents it may hand work to.
 *
 * Security holds whatever an agent says: its tool policies are applied on top of the template's
 * and the admin policy's, so an agent can only narrow what is allowed, never widen it. An agent
 * it calls gets the narrower of the two agents' permissions.
 */
export interface AgentDef {
  id: string;
  name: string;
  /** One line: what this agent is for. Shown on its card and to agents that may call it. */
  role: string;
  avatar: { glyph: string; color: string };
  /** Standing instructions: who it is, how it works, what it must never do. */
  persona: string;
  greeting?: string;
  /** Suggested first messages. */
  starters?: string[];
  /** provider/model; empty uses the chat's model. */
  model?: string;
  /** Models to try in order when the first is not reachable. */
  fallbackModels?: string[];
  thinking?: ThinkingLevel;
  /**
   * inherit: every tool the template allows, with these overrides (which can only tighten).
   * only: just the listed tools, each at the stricter of its listed and allowed policy.
   */
  tools: { mode: "inherit" | "only"; policies: Record<string, ToolPolicy> };
  /** Skill names it may load; undefined means all enabled skills. */
  skills?: string[];
  /** Built-in connectors (email, calendar, drive) and MCP servers it may use; undefined means all. */
  connectors?: string[];
  mcp?: string[];
  /** own: its own memory file; shared: the template's memory; off: no memory tool. */
  memory: "own" | "shared" | "off";
  /** A project whose files and instructions it always has. */
  project?: string;
  /** How it answers. */
  style?: "auto" | "brief" | "detailed" | "bullets" | "formal" | "friendly";
  limits?: {
    /** Model turns in one run. */
    maxTurns?: number;
    /** Stop a run once it has cost this much (cloud models), in dollars. */
    maxCostUsd?: number;
    /** Stop a run after this long. */
    maxMinutes?: number;
  };
  /** Agent ids it may hand work to with the call_agent tool. */
  canCall?: string[];
  /** Tags for finding it ("finance", "inbox"). */
  tags?: string[];
  createdAt: string;
  updatedAt: string;
  /** Goes up by one on every save; earlier versions are kept and can be restored. */
  version: number;
}

export const AGENT_STYLES: Record<NonNullable<AgentDef["style"]>, string> = {
  auto: "",
  brief: "Answer briefly: the result first, a few sentences at most, no preamble.",
  detailed: "Answer thoroughly: explain your reasoning, cover edge cases and give examples.",
  bullets: "Answer in short bullet points wherever you can.",
  formal: "Write in a formal, professional register.",
  friendly: "Write in a warm, friendly, plain-spoken way.",
};

const GLYPHS = ["◆", "■", "▲", "●", "◉", "✦", "⬢", "◧", "◩", "▣"];
const COLORS = ["#2f5bd3", "#b5651d", "#2e8b57", "#8a3ffc", "#c0392b", "#0f766e", "#6b7280", "#111111"];
const INLINE_BUDGET = 16_000;
const TEXT_EXT = /\.(md|markdown|txt|csv|tsv|json|ya?ml|html?|xml|ini|toml|log)$/i;
const MAX_HISTORY = 20;

const isText = (x: unknown): x is string => typeof x === "string";
const textList = (x: unknown, max = 50) => (Array.isArray(x) ? x.filter(isText).map((s) => s.trim()).filter(Boolean).slice(0, max) : undefined);
const POLICIES = new Set(["allow", "ask", "deny"]);

/** Checks and normalises an agent from the app, a file or an import. Throws on what cannot be fixed. */
export function cleanAgent(raw: Record<string, unknown>, prev?: AgentDef): Omit<AgentDef, "id" | "createdAt" | "updatedAt" | "version"> {
  const r = { ...(prev ?? {}), ...raw } as Record<string, any>;
  const name = String(r.name ?? "").trim().slice(0, 60);
  if (!name) throw new Error("an agent needs a name");
  const tools = r.tools && typeof r.tools === "object" ? r.tools : {};
  const policies = Object.fromEntries(
    Object.entries((tools.policies ?? {}) as Record<string, unknown>)
      .filter(([k, v]) => /^[\w.-]{1,80}$/.test(k) && POLICIES.has(String(v)))
      .slice(0, 300),
  ) as Record<string, ToolPolicy>;
  const lim = r.limits && typeof r.limits === "object" ? r.limits : {};
  const num = (x: unknown, lo: number, hi: number) => (typeof x === "number" && isFinite(x) && x >= lo ? Math.min(hi, x) : undefined);
  const limits = { maxTurns: num(lim.maxTurns, 1, 200), maxCostUsd: num(lim.maxCostUsd, 0.001, 10_000), maxMinutes: num(lim.maxMinutes, 0.1, 24 * 60) };
  const glyph = String(r.avatar?.glyph ?? "").trim();
  const color = String(r.avatar?.color ?? "");
  return {
    name,
    role: String(r.role ?? "").trim().slice(0, 200),
    avatar: {
      glyph: [...glyph].slice(0, 2).join("") || GLYPHS[Math.abs(hash(name)) % GLYPHS.length],
      color: /^#[0-9a-f]{6}$/i.test(color) ? color : COLORS[Math.abs(hash(name)) % COLORS.length],
    },
    persona: String(r.persona ?? "").slice(0, 40_000),
    greeting: isText(r.greeting) && r.greeting.trim() ? r.greeting.trim().slice(0, 500) : undefined,
    starters: textList(r.starters, 6)?.map((s) => s.slice(0, 200)),
    model: isText(r.model) && r.model.includes("/") ? r.model : undefined,
    fallbackModels: textList(r.fallbackModels, 5)?.filter((m) => m.includes("/")),
    thinking: isThinkingLevel(r.thinking) ? r.thinking : undefined,
    tools: { mode: tools.mode === "only" ? "only" : "inherit", policies },
    skills: textList(r.skills),
    connectors: textList(r.connectors),
    mcp: textList(r.mcp),
    memory: r.memory === "shared" || r.memory === "off" ? r.memory : "own",
    project: isText(r.project) && /^[a-z0-9-]{1,64}$/.test(r.project) ? r.project : undefined,
    style: (r.style in AGENT_STYLES ? r.style : "auto") as AgentDef["style"],
    limits: Object.values(limits).some((v) => v !== undefined) ? limits : undefined,
    canCall: textList(r.canCall, 20)?.filter((x) => /^[a-z0-9-]{1,64}$/.test(x)),
    tags: textList(r.tags, 10)?.map((t) => t.toLowerCase().slice(0, 30)),
  };
}

function hash(s: string) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
  return h;
}

const safeName = (name: string) => {
  const n = path.basename(String(name)).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim();
  if (!n || n === "." || n === "..") throw new Error("a file name is required");
  return n;
};

/** Agents live in the app data folder: <dir>/<id>/{agent.json, history/, knowledge/, memory.md}. */
export class AgentStore {
  constructor(readonly dir: string) {}

  folder(id: string) {
    if (!/^[a-z0-9-]{1,64}$/.test(id)) throw new Error("bad agent id");
    return path.join(this.dir, id);
  }
  knowledgeDir(id: string) {
    return path.join(this.folder(id), "knowledge");
  }
  memoryFile(id: string) {
    return path.join(this.folder(id), "memory.md");
  }

  list(): AgentDef[] {
    if (!fs.existsSync(this.dir)) return [];
    return fs
      .readdirSync(this.dir)
      .map((id) => {
        try {
          return this.get(id);
        } catch {
          return undefined;
        }
      })
      .filter((a): a is AgentDef => !!a)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id: string): AgentDef | undefined {
    const f = path.join(this.folder(id), "agent.json");
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as AgentDef) : undefined;
  }

  /** Finds by id or by name, case-insensitively (for the CLI's --agent). */
  find(ref: string): AgentDef | undefined {
    const r = ref.trim().toLowerCase();
    try {
      const byId = this.get(r);
      if (byId) return byId;
    } catch {
      /* not an id */
    }
    return this.list().find((a) => a.name.toLowerCase() === r);
  }

  create(raw: Record<string, unknown>): AgentDef {
    const clean = cleanAgent(raw);
    const slug = clean.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "agent";
    let id = slug;
    while (fs.existsSync(this.folder(id))) id = `${slug}-${randomBytes(2).toString("hex")}`;
    const now = new Date().toISOString();
    const a: AgentDef = { id, ...clean, createdAt: now, updatedAt: now, version: 1 };
    fs.mkdirSync(this.knowledgeDir(id), { recursive: true });
    this.write(a);
    return a;
  }

  update(id: string, patch: Record<string, unknown>): AgentDef {
    const prev = this.get(id);
    if (!prev) throw new Error("agent not found");
    // Keep the version being replaced, so a change can be undone.
    const hist = path.join(this.folder(id), "history");
    fs.mkdirSync(hist, { recursive: true });
    fs.writeFileSync(path.join(hist, `${prev.version}.json`), JSON.stringify(prev, null, 2));
    const old = fs.readdirSync(hist).map((f) => parseInt(f)).filter((n) => n > 0).sort((a, b) => a - b);
    for (const n of old.slice(0, Math.max(0, old.length - MAX_HISTORY))) fs.rmSync(path.join(hist, `${n}.json`), { force: true });
    const next: AgentDef = { ...prev, ...cleanAgent(patch, prev), id, createdAt: prev.createdAt, updatedAt: new Date().toISOString(), version: prev.version + 1 };
    this.write(next);
    return next;
  }

  history(id: string): { version: number; updatedAt: string; name: string }[] {
    const hist = path.join(this.folder(id), "history");
    if (!fs.existsSync(hist)) return [];
    return fs
      .readdirSync(hist)
      .map((f) => {
        try {
          const a = JSON.parse(fs.readFileSync(path.join(hist, f), "utf8")) as AgentDef;
          return { version: a.version, updatedAt: a.updatedAt, name: a.name };
        } catch {
          return undefined;
        }
      })
      .filter((x): x is { version: number; updatedAt: string; name: string } => !!x)
      .sort((a, b) => b.version - a.version);
  }

  /** Brings back an earlier version as a new save (so the restore itself can be undone). */
  restore(id: string, version: number): AgentDef {
    const f = path.join(this.folder(id), "history", `${Math.floor(version)}.json`);
    if (!fs.existsSync(f)) throw new Error(`version ${version} is not kept`);
    const old = JSON.parse(fs.readFileSync(f, "utf8")) as AgentDef;
    return this.update(id, old as unknown as Record<string, unknown>);
  }

  duplicate(id: string): AgentDef {
    const a = this.get(id);
    if (!a) throw new Error("agent not found");
    const copy = this.create({ ...a, name: `${a.name} copy` });
    for (const f of this.files(id)) fs.copyFileSync(path.join(this.knowledgeDir(id), f.name), path.join(this.knowledgeDir(copy.id), f.name));
    return copy;
  }

  remove(id: string) {
    fs.rmSync(this.folder(id), { recursive: true, force: true });
  }

  private write(a: AgentDef) {
    fs.mkdirSync(this.folder(a.id), { recursive: true });
    fs.writeFileSync(path.join(this.folder(a.id), "agent.json"), JSON.stringify(a, null, 2));
  }

  files(id: string): { name: string; size: number; updatedAt: string }[] {
    const d = this.knowledgeDir(id);
    if (!fs.existsSync(d)) return [];
    return fs
      .readdirSync(d)
      .filter((f) => !f.startsWith("."))
      .map((name) => {
        const st = fs.statSync(path.join(d, name));
        return { name, size: st.size, updatedAt: st.mtime.toISOString() };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  addFile(id: string, name: string, data: Uint8Array): string {
    if (!this.get(id)) throw new Error("agent not found");
    const n = safeName(name);
    fs.mkdirSync(this.knowledgeDir(id), { recursive: true });
    fs.writeFileSync(path.join(this.knowledgeDir(id), n), data);
    return n;
  }

  removeFile(id: string, name: string) {
    fs.rmSync(path.join(this.knowledgeDir(id), safeName(name)), { force: true });
  }

  async readFile(id: string, name: string): Promise<string> {
    const f = path.join(this.knowledgeDir(id), safeName(name));
    if (!fs.existsSync(f)) throw new Error(`No knowledge file named ${name}. Files: ${this.files(id).map((x) => x.name).join(", ") || "none"}`);
    if (isDocument(f)) return extractText(f);
    const buf = fs.readFileSync(f);
    if (buf.subarray(0, 8000).includes(0)) throw new Error(`${name} is a binary file`);
    return buf.toString("utf8");
  }

  /** The agent's part of the system prompt. */
  prompt(a: AgentDef, callable: AgentDef[] = []): string {
    let s = `\n\n<agent name=${JSON.stringify(a.name)}>\nYou are ${a.name}${a.role ? `, ${a.role.replace(/\.$/, "")}` : ""}. Speak as ${a.name}.`;
    if (a.persona.trim()) s += `\n\n<agent_instructions>\n${a.persona.trim()}\n</agent_instructions>`;
    const style = AGENT_STYLES[a.style ?? "auto"];
    if (style) s += `\n\n${style}`;
    const files = this.files(a.id);
    if (files.length) {
      let budget = INLINE_BUDGET;
      const inline: string[] = [];
      for (const f of files) {
        if (!TEXT_EXT.test(f.name) || f.size > budget) continue;
        const text = fs.readFileSync(path.join(this.knowledgeDir(a.id), f.name), "utf8");
        budget -= text.length;
        inline.push(`<knowledge_file name=${JSON.stringify(f.name)}>\n${text}\n</knowledge_file>`);
      }
      s += `\n\nYour knowledge files (read any with the agent_knowledge tool):\n${files.map((f) => `- ${f.name}`).join("\n")}`;
      if (inline.length) s += `\n\n${inline.join("\n")}`;
    }
    if (callable.length)
      s += `\n\nYou can hand a self-contained task to these agents with call_agent; give them everything they need, since they cannot see this chat:\n${callable.map((c) => `- ${c.id}: ${c.name}${c.role ? `, ${c.role}` : ""}`).join("\n")}`;
    return s + "\n</agent>";
  }

  /** A portable copy: the definition plus small knowledge files, for a file or a teammate. */
  exportAgent(id: string): AgentBundle {
    const a = this.get(id);
    if (!a) throw new Error("agent not found");
    const files: AgentBundle["files"] = [];
    let total = 0;
    for (const f of this.files(id)) {
      if (total + f.size > 20_000_000) break;
      total += f.size;
      files.push({ name: f.name, data: fs.readFileSync(path.join(this.knowledgeDir(id), f.name)).toString("base64") });
    }
    const { id: _id, createdAt: _c, updatedAt: _u, version: _v, ...def } = a;
    void _id, _c, _u, _v;
    return { format: "enclave-agent", formatVersion: 1, agent: def, files };
  }

  importAgent(bundle: unknown): AgentDef {
    const b = bundle as AgentBundle;
    if (!b || b.format !== "enclave-agent" || typeof b.agent !== "object") throw new Error("this is not an Enclave agent file");
    // Agents it calls may not exist here; keep only the ones that do.
    const a = this.create({ ...b.agent, canCall: (b.agent.canCall ?? []).filter((x) => !!this.get(x)) });
    for (const f of b.files ?? []) {
      try {
        this.addFile(a.id, f.name, Buffer.from(f.data, "base64"));
      } catch {
        /* a bad file name is skipped */
      }
    }
    return a;
  }
}

export interface AgentBundle {
  format: "enclave-agent";
  formatVersion: 1;
  agent: Omit<AgentDef, "id" | "createdAt" | "updatedAt" | "version">;
  files: { name: string; data: string }[];
}

const RANK: Record<ToolPolicy, number> = { allow: 0, ask: 1, deny: 2 };
export const stricterPolicy = (a: ToolPolicy, b?: ToolPolicy): ToolPolicy => (b && RANK[b] > RANK[a] ? b : a);

/** Which tools an agent gets, given what the harness allows: never more, often less. */
export function agentToolPolicies(
  a: Pick<AgentDef, "tools" | "connectors" | "mcp" | "memory">,
  allowed: Map<string, ToolPolicy>,
  sources: { connectorOf: (tool: string) => string | undefined; mcpOf: (tool: string) => string | undefined },
): Map<string, ToolPolicy> {
  const out = new Map<string, ToolPolicy>();
  for (const [name, base] of allowed) {
    if (base === "deny") continue;
    const c = sources.connectorOf(name);
    if (c && a.connectors && !a.connectors.includes(c)) continue;
    const m = sources.mcpOf(name);
    if (m && a.mcp && !a.mcp.includes(m)) continue;
    if (name === "memory" && a.memory === "off") continue;
    const own = a.tools.policies[name];
    if (a.tools.mode === "only" && !own) continue;
    const p = stricterPolicy(base, own);
    if (p !== "deny") out.set(name, p);
  }
  return out;
}

/** Starting points for new agents, shown in the gallery. Every one is editable once made. */
export const AGENT_STARTERS: Array<Omit<AgentDef, "id" | "createdAt" | "updatedAt" | "version">> = [
  {
    name: "Researcher",
    role: "finds, reads and summarises sources, citing where each fact came from",
    avatar: { glyph: "◉", color: "#111111" },
    persona: "Work from the documents in the workspace and any sources the user gives. Quote or cite the file and page for every fact. Say plainly when something is not in the sources. Finish with a short summary and open questions.",
    starters: ["Summarise the documents in this folder", "What do these files say about pricing?"],
    tools: { mode: "inherit", policies: { run_shell: "deny", write_file: "ask", edit_file: "ask" } },
    memory: "own",
    style: "detailed",
  },
  {
    name: "Inbox assistant",
    role: "triages email, drafts replies and finds time on the calendar",
    avatar: { glyph: "✦", color: "#111111" },
    persona: "Help the user stay on top of email. Sort messages by what needs action, draft replies in the user's voice, and suggest meeting times from the calendar. Never send an email without asking; prefer drafts.",
    starters: ["What needs my reply today?", "Draft a reply to the last email from Sam"],
    tools: { mode: "inherit", policies: { email_send: "ask", run_shell: "deny" } },
    connectors: ["email", "calendar"],
    memory: "own",
    style: "brief",
  },
  {
    name: "Analyst",
    role: "answers questions from spreadsheets and CSV files with checked numbers and charts",
    avatar: { glyph: "▣", color: "#111111" },
    persona: "Answer with numbers computed by analyze_data, never estimated. Show the method in one line, the result as a small table, and a chart when it helps. Flag missing or odd data.",
    starters: ["Which region grew fastest last quarter?", "Chart monthly sales from sales.xlsx"],
    tools: { mode: "inherit", policies: { run_shell: "deny" } },
    memory: "own",
    style: "auto",
  },
  {
    name: "Writer",
    role: "drafts and edits documents in a clear, consistent house style",
    avatar: { glyph: "◆", color: "#111111" },
    persona: "Write clearly and concretely. Keep the user's terminology. When editing, change only what improves the text and explain larger changes in one line each.",
    starters: ["Tighten this paragraph", "Draft a one-page proposal from my notes"],
    tools: { mode: "inherit", policies: { run_shell: "deny" } },
    memory: "own",
    style: "auto",
  },
  {
    name: "Web helper",
    role: "looks things up and fills in forms in the browser, asking before any click that changes something",
    avatar: { glyph: "⬢", color: "#111111" },
    persona: "Use the browser tools to read pages and complete simple tasks. Before any click or typing that submits, buys, books or sends, describe it and wait for approval. Never enter passwords or payment details.",
    starters: ["Find the opening hours of the nearest library"],
    tools: { mode: "inherit", policies: { browser_click: "ask", browser_type: "ask", run_shell: "deny" } },
    memory: "own",
    style: "brief",
  },
];
