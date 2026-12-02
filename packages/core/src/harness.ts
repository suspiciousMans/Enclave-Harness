import { ASIDE_SYSTEM, asideMessages } from "./aside.js";
import { PermissionGate, levelPolicy } from "./permissions.js";
import { Guard, type GuardNote, type GuardSettings } from "./guard.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AnthropicProvider } from "./providers/anthropic.js";
import { OpenAICompatProvider } from "./providers/openai-compat.js";
import { AuditLog, redact, type AuditDecision } from "./audit.js";
import { MemoryBook, MemoryStore, projectNotes, type MemoryLike } from "./memory.js";
import { appDataDir } from "./paths.js";
import { collectSkills, createSkill, loadSkills, matchSkillCommand, readSkillResource, skillInstructions, type Skill } from "./skills.js";
import { BUILTIN_TOOLS, confine, type Tool } from "./tools/builtin.js";
import { McpManager } from "./tools/mcp.js";
import { SearchIndex, excerpt } from "./search-index.js";
import { ProjectStore, projectTool } from "./projects.js";
import { continueText, goalMessage, goalPrompt, goalToolPolicy, goalTools, hiddenTurn, type Goal, type GoalStatus } from "./goals.js";
import { BrowserController, browserTools, findBrowser, type BrowserSettings } from "./browser.js";
import { describeTables, loadTables, runAnalysis, type Table } from "./analysis.js";
import { ARTIFACT_TYPES, ArtifactStore, summary, type ArtifactType } from "./artifacts.js";
import { ModelStats, tokenCost } from "./models.js";
import { resolveTiers, routeTask, type RoutingSettings, type Tier } from "./router.js";
import { UsageLog } from "./usage.js";
import { AgentStore, agentToolPolicies, stricterPolicy, type AgentDef } from "./agents.js";
import type { Notice } from "./notices.js";
import { Checkpoints, proposedChange, type ProposedChange } from "./changes.js";
import { HookRunner, readUserHooks, resolveHooks, type HookConfig, type HookEvent, type HookOutcome, type HookPayload } from "./hooks.js";
import { approvedPlanPrompt, newPlan, planDenial, planPrompt, submitPlanTool, type ParsedPlan, type PlanDraft } from "./plans.js";
import {
  CONTEXT_DEFAULTS,
  SUMMARY_SYSTEM,
  estimateTokens,
  project as projectMessages,
  safeCut,
  summaryPrompt,
  windowFor,
  type ContextSettings,
} from "./context.js";
import { sandboxKind, stricterMode, type SandboxSettings } from "./sandbox.js";
import { applyPolicy, auditExporter, connectorAllowed, loadPolicy, modelAllowed, toolPolicy, workspaceAllowed, type LoadedPolicy } from "./policy.js";
import { BUILTIN_CONNECTORS, connectorConfigured, connectorTools, type BuiltinConnector, type ConnectorSettings } from "./connectors/index.js";
import { deepMerge, type HarnessTemplate, type McpServerConfig, type ModelConfig, type ToolPolicy } from "./template.js";
import {
  MAIN_ONLY_TOOLS,
  SUBAGENT_TYPES,
  acquireSlot,
  clipReport,
  newBudget,
  resolveSubagentSettings,
  spawnToolDescription,
  subagentGuidance,
  subagentType,
  type SubagentBudget,
  type SubagentSettings,
} from "./subagents.js";
import type { AgentEvent, Message, ModelTurn, Part, Provider, StopReason, SubagentStatus, ThinkingLevel } from "./types.js";

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

export type ApprovalHandler = (call: { id: string; name: string; input: Record<string, unknown> }) => Promise<boolean>;

export interface HarnessOptions {
  /** Overrides the template's workspace folder. */
  workspace?: string;
  /** API keys by provider id or env var name, e.g. from the user's config file. */
  keys?: Record<string, string>;
  /** App data folder for user skills, memory and the audit log. Defaults to the per-OS folder. */
  dataDir?: string;
  /** Skill names the user switched off. */
  disabledSkills?: string[];
  /** Folder of the starter skill library that ships with the app (the default template's skills). */
  starterSkills?: string;
  /** The user's own standing instructions, added to every chat. */
  instructions?: string;
  /** Connectors the user added in Settings, on top of the template's. The admin policy still applies. */
  mcp?: Record<string, McpServerConfig>;
  /** Built-in connectors (email, calendar, drive) the user set up, over the template's presets. */
  connectors?: ConnectorSettings;
  /** Browser control settings from the user (program path, headless). */
  browser?: BrowserSettings;
  /** The admin policy. Left out, the machine's policy file is read; null runs without one (tests). */
  policy?: LoadedPolicy | null;
  /** The loop and hallucination guard (on by default). */
  guard?: GuardSettings;
  /** Subagents: whether the assistant may start them, and the limits. */
  subagents?: SubagentSettings;
  /** Context compaction overrides; false turns automatic compaction off. */
  context?: ContextSettings | false;
  /** Let the assistant pick up lasting facts from chats by itself (default true). */
  memoryAuto?: boolean;
  /** Smart routing: which models handle easy and hard tasks. */
  routing?: RoutingSettings;
  /** The permission level and its password; one gate can be shared across reloads so the level survives them. */
  permissions?: PermissionGate;
}

interface RegisteredTool extends Tool {
  policy: ToolPolicy;
}

/** A loaded template, ready to run conversations. One per open template in the CLI or GUI. */
export class Harness {
  readonly providers = new Map<string, Provider>();
  readonly tools = new Map<string, RegisteredTool>();
  skills: Skill[] = [];
  readonly workspace: string;
  /** How much it may do without asking; checked at every tool call, so a change applies at once. */
  readonly permissions: PermissionGate;
  /** Loop and hallucination guard settings; can be changed between runs. */
  guardSettings: GuardSettings = {};
  /** Subagent switches and limits; can be changed between runs. */
  subagentSettings: SubagentSettings = {};
  /** Running subagents by the id of the call that started them, so one can be stopped alone. */
  private readonly subagents = new Map<string, AbortController>();
  readonly dataDir: string;
  readonly memory: MemoryBook;
  /** Learn lasting facts from finished chats (on by default; the person can switch it off). */
  memoryAuto = true;
  /** Smart routing between a small and a large model, and the log of what each turn used. */
  routing: RoutingSettings = {};
  readonly usage: UsageLog;
  readonly audit: AuditLog;
  /** Originals of files the assistant changed, per chat, for undo and rewind. */
  readonly checkpoints: Checkpoints;
  /** Lifecycle hooks in force: the template's, then the user's, narrowed by the admin policy. */
  readonly hooks: HookConfig[];
  /** Context compaction settings from the template. */
  readonly contextSettings?: ContextSettings | false;
  /** Summaries already computed, by session and cut point. */
  private summaryCache = new Map<string, string>();
  /** Projects: shared instructions and files for groups of chats. */
  readonly projects: ProjectStore;
  /** Artifacts per chat, with every version. */
  readonly artifacts: ArtifactStore;
  readonly stats: ModelStats;
  readonly agents: AgentStore;
  /** Cloud providers with no key set: their models cannot answer yet. */
  readonly keyMissing = new Set<string>();
  private reach = new Map<string, { ok: boolean; at: number }>();
  private disabledSkills: string[];
  private starterSkills?: string;
  private mcp = new McpManager();
  readonly template: HarnessTemplate;
  readonly instructions?: string;
  /** The admin policy in force, if any. */
  readonly policy?: LoadedPolicy;
  /** Built-in connectors in effect (template presets with the user's settings on top). */
  readonly connectorSettings: ConnectorSettings;
  /** Built-in connectors that are switched on, with how many tools each added. */
  readonly connectors: { name: BuiltinConnector; tools: string[] }[] = [];
  private keys: Record<string, string>;
  /** The assistant's browser, when one is installed and allowed. */
  readonly browser?: BrowserController;

  private constructor(template: HarnessTemplate, opts: HarnessOptions) {
    this.policy = opts.policy === undefined ? loadPolicy() : (opts.policy ?? undefined);
    this.template = template = applyPolicy(template, this.policy);
    this.workspace = path.resolve(opts.workspace ?? template.workspace ?? process.cwd());
    if (!workspaceAllowed(this.policy, this.workspace))
      throw new Error(`Your organisation's policy does not allow the workspace ${this.workspace}. Allowed: ${this.policy!.workspaceRoots!.join(", ")}`);
    this.dataDir = opts.dataDir ?? appDataDir();
    this.disabledSkills = opts.disabledSkills ?? [];
    this.starterSkills = opts.starterSkills;
    this.instructions = opts.instructions?.trim() || undefined;
    this.permissions = opts.permissions ?? new PermissionGate();
    this.guardSettings = opts.guard ?? {};
    this.subagentSettings = opts.subagents ?? {};
    this.memory = new MemoryBook(path.join(this.dataDir, "memory", `${template.id}.md`));
    this.memoryAuto = opts.memoryAuto !== false;
    this.routing = opts.routing ?? {};
    this.usage = new UsageLog(path.join(this.dataDir, "usage"));
    this.artifacts = new ArtifactStore(path.join(this.dataDir, "artifacts"));
    this.agents = new AgentStore(path.join(this.dataDir, "agents"));
    this.stats = new ModelStats(path.join(this.dataDir, "model-stats.json"));
    this.projects = new ProjectStore(path.join(this.dataDir, "projects"));
    this.checkpoints = new Checkpoints(path.join(this.dataDir, "checkpoints"));
    // An admin policy that turns hooks off also means a broken user hooks file must not stop the app.
    this.hooks = this.policy?.hooks === false ? [] : resolveHooks(template.hooks ?? [], readUserHooks(this.dataDir), this.policy);
    this.contextSettings =
      opts.context === false || template.context === false
        ? false
        : opts.context
          ? deepMerge(template.context ?? {}, opts.context)
          : template.context;
    this.audit = new AuditLog(path.join(this.dataDir, "audit"), auditExporter(this.policy, this.dataDir));
    this.reloadSkills();
    for (const [id, cfg] of Object.entries(template.providers)) {
      // ENCLAVE_<PROVIDER>_BASE_URL overrides the template, e.g. ENCLAVE_ENCLAVE_OS_BASE_URL.
      const envKey = (k: string) => process.env[`ENCLAVE_${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_${k}`] || undefined;
      const apiKey =
        opts.keys?.[id] ?? (cfg.apiKeyEnv ? opts.keys?.[cfg.apiKeyEnv] ?? process.env[cfg.apiKeyEnv] : undefined) ?? cfg.apiKey;
      if (cfg.apiKeyEnv && !apiKey) this.keyMissing.add(id);
      this.providers.set(
        id,
        cfg.type === "anthropic"
          ? new AnthropicProvider(id, { apiKey, baseURL: envKey("BASE_URL") ?? cfg.baseURL, effort: cfg.effort, fallbacks: cfg.fallbacks })
          : new OpenAICompatProvider(id, { apiKey, baseURL: envKey("BASE_URL") ?? cfg.baseURL, headers: providerHeaders(id, cfg.headers) }),
      );
    }
    for (const [name, policy] of Object.entries(template.tools)) {
      const t = BUILTIN_TOOLS[name];
      if (t && policy !== "deny") this.tools.set(name, { ...t, policy });
    }
    this.keys = opts.keys ?? {};
    this.connectorSettings = deepMerge(template.connectors ?? {}, opts.connectors ?? {}) as ConnectorSettings;
    for (const name of BUILTIN_CONNECTORS) {
      if (!connectorConfigured(name, this.connectorSettings) || !connectorAllowed(this.policy, name)) continue;
      const added: string[] = [];
      for (const t of connectorTools(name, this.connectorSettings, (k) => this.secret(k))) {
        const policy = toolPolicy(this.policy, t.spec.name, template.tools[t.spec.name] ?? t.policy);
        if (policy === "deny") continue;
        this.tools.set(t.spec.name, { ...t, policy });
        added.push(t.spec.name);
      }
      this.connectors.push({ name, tools: added });
    }
    const bs = { ...(template.browser ?? {}), ...(opts.browser ?? {}) };
    if (this.policy?.browser !== false && findBrowser(bs)) {
      this.browser = new BrowserController(path.join(this.dataDir, "browser-profile"), bs);
      for (const t of browserTools(this.browser)) {
        const policy = toolPolicy(this.policy, t.spec.name, template.tools[t.spec.name] ?? t.policy);
        if (policy !== "deny") this.tools.set(t.spec.name, { ...t, policy });
      }
    }
    for (const t of this.harnessTools()) {
      const policy = toolPolicy(this.policy, t.spec.name, template.tools[t.spec.name] ?? (t.spec.name === "save_skill" ? "ask" : "allow"));
      if (policy !== "deny") this.tools.set(t.spec.name, { ...t, policy });
    }
  }

  /** A saved secret (connector password) by key name, or ENCLAVE_<KEY> from the environment. */
  secret(key: string): string | undefined {
    return this.keys[key] || process.env[`ENCLAVE_${key.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`] || undefined;
  }

  /** How run_shell is sandboxed: the template's choice, raised by the admin policy. */
  get sandbox(): SandboxSettings {
    return {
      mode: stricterMode(this.template.sandbox ?? "auto", this.policy?.sandbox),
      network: !!this.template.sandboxNetwork && this.policy?.sandboxNetwork !== false,
    };
  }

  /** Folder where skills the user (or the agent, via save_skill) creates are stored. */
  get userSkillsDir() {
    return path.join(this.dataDir, "skills");
  }

  reloadSkills(disabled?: string[]) {
    if (disabled) this.disabledSkills = disabled;
    const same = !!this.starterSkills && !!this.template.skills && path.resolve(this.starterSkills) === path.resolve(this.template.skills);
    this.skills = collectSkills({
      starter: this.starterSkills,
      template: same ? undefined : this.template.skills,
      user: this.policy?.skills?.userSkills === false ? undefined : this.userSkillsDir,
      workspace: this.policy?.skills?.userSkills === false ? undefined : path.join(this.workspace, ".enclave", "skills"),
      disabled: this.disabledSkills,
    });
  }

  /** Names of skills that ship with the app or the template (what "reset to original" restores). */
  get builtinSkillNames(): Set<string> {
    return new Set([...loadSkills(this.starterSkills), ...loadSkills(this.template.skills)].map((s) => s.name));
  }

  get activeSkills() {
    return this.skills.filter((s) => s.enabled);
  }

  /** Tools that need the harness itself: skills and memory. */
  private _index?: SearchIndex;
  /** The workspace search index, created on first use. Embeddings come from the template's embeddings model. */
  get index(): SearchIndex {
    if (!this._index) {
      const e = this.template.embeddings;
      const p = e ? this.providers.get(e.provider) : undefined;
      const embed = p && "embed" in p ? (texts: string[]) => (p as OpenAICompatProvider).embed(e!.model, texts) : undefined;
      this._index = new SearchIndex(this.workspace, SearchIndex.fileFor(this.dataDir, this.workspace), embed, e ? `${e.provider}/${e.model}` : undefined);
    }
    return this._index;
  }

  /** Search the workspace and format the hits for the model or a terminal. */
  async searchDocuments(query: string, limit = 6, index: SearchIndex = this.index): Promise<string> {
    const hits = await index.search(query, limit);
    const e = this.template.embeddings;
    const note = !e
      ? "\n(Search by meaning is not set up for this template; results match words only.)"
      : index.embedError
        ? `\n(Search by meaning is unavailable: ${/connection|ECONNREFUSED|fetch failed/i.test(index.embedError) ? `${e.provider} is not running` : index.embedError.slice(0, 160).replace(/\.$/, "")}. Results match words only. To turn it on with Ollama: ollama pull ${e.model})`
        : "";
    if (!hits.length) return `No passages matched "${query}".${note}`;
    return (
      hits
        .map((h, i) => `${i + 1}. ${h.file}${h.where ? ` · ${h.where}` : ""}  [${h.via === "both" ? "words + meaning" : h.via}]\n   ${excerpt(h.text, query)}`)
        .join("\n") + note
    );
  }

  private harnessTools(): Tool[] {
    return [
      {
        spec: {
          name: "search_documents",
          description:
            "Search every document and text file in the workspace (PDF, Word, Excel, PowerPoint, Markdown, text) by meaning and by words. Returns the best-matching passages with file and page. Use it to find where something is discussed before reading whole files.",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string", description: "A question or a few key words" }, limit: { type: "number", description: "Passages to return, default 6" } },
            required: ["query"],
            additionalProperties: false,
          },
        },
        run: async (input) => this.searchDocuments(String(input.query ?? ""), Math.min(20, Number(input.limit) || 6)),
      },
      {
        spec: {
          name: "analyze_data",
          description:
            "Analyse spreadsheets and CSV files in the workspace by running JavaScript in a locked-down sandbox (no files, network or modules). Call it first with just `files` to see the tables and columns. Then pass `code`: a function body that reads rows() (or rows(name) when several tables are loaded; each row is an object keyed by column, numbers already parsed) and returns a result. Helpers: sum, mean, median, min, max, stdev, count, unique, where, sortBy, top, groupBy(rows, key, {name: g => sum(g, 'col')}), pivot(rows, rowKey, colKey, agg), round, pct, table(rows) for a Markdown table, console.log, and chart({type: 'bar'|'line', data, x, y, title}) to draw a chart shown beside the chat. Report the numbers it returns; do not guess them.",
          inputSchema: {
            type: "object",
            properties: {
              files: { type: "array", items: { type: "string" }, description: "Workspace paths of .csv, .tsv, .xlsx, .ods or .json files" },
              code: { type: "string", description: "JavaScript function body; return the result" },
            },
            required: ["files"],
            additionalProperties: false,
          },
        },
        run: async (input, ctx) => {
          const files = (Array.isArray(input.files) ? input.files : [input.files]).map(String).filter(Boolean);
          if (!files.length) throw new Error("files is required");
          const tables: Record<string, Table> = {};
          for (const f of files) Object.assign(tables, await loadTables(this.workspace, f));
          const code = typeof input.code === "string" ? input.code.trim() : "";
          if (!code) {
            const peek = Object.entries(tables)
              .map(([n, t]) => `${n}, first rows:\n${JSON.stringify(t.slice(0, 5))}`)
              .join("\n\n");
            return `Tables loaded:\n${describeTables(tables)}\n\n${peek}\n\nNow call analyze_data again with code.`;
          }
          const r = await runAnalysis(code, tables, { workspace: this.workspace, sandbox: this.sandbox, dataDir: this.dataDir, signal: ctx.signal });
          const made: string[] = [];
          for (const c of r.charts.slice(0, 6)) {
            const a = this.artifacts.create(ctx.sessionId ?? "scratch", { title: c.title, type: "svg", content: c.svg, msg: ctx.messageIndex });
            ctx.emit?.({ type: "artifact", artifact: summary(a) });
            made.push(`"${a.title}" (artifact ${a.id})`);
          }
          const parts = [
            r.output && `Printed:\n${r.output.slice(0, 20_000)}`,
            r.result !== undefined && `Result:\n${String(r.result).slice(0, 30_000)}`,
            made.length && `Charts shown to the user: ${made.join(", ")}`,
            `(ran in ${r.sandbox}, no network or file access)`,
          ].filter(Boolean);
          if (r.error) throw new Error(`${r.error}${r.output ? `\nPrinted before the error:\n${r.output.slice(0, 4000)}` : ""}\nTables: ${describeTables(tables)}`);
          return parts.join("\n\n");
        },
      },
      {
        spec: {
          name: "load_skill",
          description: "Load the full instructions of a skill listed in the system prompt, or one of its resource files.",
          inputSchema: {
            type: "object",
            properties: { name: { type: "string" }, file: { type: "string", description: "Optional resource file inside the skill" } },
            required: ["name"],
            additionalProperties: false,
          },
        },
        run: async (input) => {
          const s = this.activeSkills.find((x) => x.name === input.name);
          if (!s) throw new Error(`unknown skill: ${input.name}. Available: ${this.activeSkills.map((x) => x.name).join(", ") || "none"}`);
          return input.file ? readSkillResource(s, String(input.file)) : skillInstructions(s);
        },
      },
      {
        spec: {
          name: "save_skill",
          description:
            "Save a reusable skill (step-by-step instructions for a recurring task) so it is available in future chats. Use when the user asks to turn a workflow into a skill.",
          inputSchema: {
            type: "object",
            properties: {
              name: { type: "string", description: "kebab-case name" },
              description: { type: "string", description: "One sentence: when to use this skill" },
              body: { type: "string", description: "Markdown instructions" },
            },
            required: ["name", "description", "body"],
            additionalProperties: false,
          },
        },
        run: async (input) => {
          const file = createSkill(this.userSkillsDir, input as { name: string; description: string; body: string });
          this.reloadSkills();
          return `Saved skill to ${file}. It can be run as /${path.basename(path.dirname(file))}.`;
        },
      },
      {
        spec: {
          name: "artifact",
          description:
            "Make or revise an artifact: a self-contained piece of work shown beside the chat, such as a web page or small app (html, with inline CSS and JS and no external URLs), a diagram or chart (svg), a document or report (markdown), a code snippet (code), or a table (csv). Use it for substantial content the reader will look at, reuse or download; keep short answers in the chat. To revise, use action update with the same id: either the whole new content, or old_string and new_string for one exact replacement. Each update keeps the earlier versions.",
          inputSchema: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["create", "update"] },
              id: { type: "string", description: "For update: the id returned by create" },
              title: { type: "string" },
              type: { type: "string", enum: ARTIFACT_TYPES },
              language: { type: "string", description: "For code: the language, e.g. python" },
              content: { type: "string" },
              old_string: { type: "string" },
              new_string: { type: "string" },
            },
            required: ["action"],
            additionalProperties: false,
          },
        },
        run: async (input, ctx) => {
          const session = ctx.sessionId ?? "scratch";
          const a =
            input.action === "update"
              ? this.artifacts.update(session, String(input.id ?? ""), { ...(input as { content?: string; old_string?: string; new_string?: string; title?: string }), msg: ctx.messageIndex })
              : (() => {
                  if (!input.title || typeof input.content !== "string") throw new Error("create needs title, type and content");
                  const type = (ARTIFACT_TYPES.includes(input.type as ArtifactType) ? input.type : "markdown") as ArtifactType;
                  return this.artifacts.create(session, { title: String(input.title), type, content: input.content, language: input.language as string | undefined, msg: ctx.messageIndex });
                })();
          ctx.emit?.({ type: "artifact", artifact: summary(a) });
          return `${input.action === "update" ? "Updated" : "Created"} artifact "${a.title}" (id: ${a.id}, version ${a.versions.length}). It is shown to the user beside the chat.`;
        },
      },
      {
        spec: {
          name: "memory",
          description:
            "Save, remove or list short facts to remember across chats (preferences, names, recurring details). Use scope \"folder\" for facts about the current project or folder, \"global\" for facts about the person. Never store secrets.",
          inputSchema: {
            type: "object",
            properties: { action: { type: "string", enum: ["add", "remove", "list"] }, text: { type: "string" }, scope: { type: "string", enum: ["global", "folder"] } },
            required: ["action"],
            additionalProperties: false,
          },
        },
        run: memoryTool(this.memory, this.workspace).run,
      },
    ];
  }

  /**
   * Turn what the user typed into a user message. `/skill-name request` attaches the
   * skill's instructions as hidden text, so the transcript shows only what was typed.
   */
  /**
   * The user turn for `text`. A /skill command adds the skill's instructions as a hidden part;
   * attached files (workspace-relative paths) add a hidden note so the model knows to read them.
   */
  userMessage(text: string, files: string[] = []): Message {
    const cmd = matchSkillCommand(text, this.skills);
    const content: Message["content"] = [];
    if (cmd)
      content.push({
        type: "text",
        hidden: true,
        skill: cmd.skill.name,
        text: `The user ran the /${cmd.skill.name} skill. Follow these instructions:\n\n${skillInstructions(cmd.skill)}`,
      });
    const images = files.filter((f) => IMAGE_TYPES[path.extname(f).toLowerCase()]);
    const docs = files.filter((f) => !images.includes(f));
    if (files.length)
      content.push({
        type: "text",
        hidden: true,
        files,
        text: [
          docs.length ? `The user attached ${docs.length === 1 ? "this file" : "these files"} to the message. Read ${docs.length === 1 ? "it" : "them"} with read_file before answering:\n${docs.map((f) => `- ${f}`).join("\n")}` : "",
          images.length ? `The user attached ${images.length === 1 ? "an image" : `${images.length} images`}, included below: ${images.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      });
    for (const f of images) content.push({ type: "image", path: f, mediaType: IMAGE_TYPES[path.extname(f).toLowerCase()] });
    content.push({ type: "text", text: cmd && !cmd.request ? `${text}\n\n(No extra details given. Use sensible defaults and ask only if blocked.)` : text });
    return { role: "user", content };
  }

  /** Copy a file into the workspace's attachments/ folder (renaming on clash) and return its workspace path. */
  attach(name: string, data: Uint8Array): string {
    const dir = path.join(this.workspace, "attachments");
    fs.mkdirSync(dir, { recursive: true });
    const base = path.basename(name).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_") || "file";
    const ext = path.extname(base);
    const stem = base.slice(0, base.length - ext.length);
    let file = base;
    for (let i = 2; fs.existsSync(path.join(dir, file)); i++) file = `${stem} (${i})${ext}`;
    fs.writeFileSync(path.join(dir, file), data);
    return `attachments/${file}`;
  }


  static async create(template: HarnessTemplate, opts: HarnessOptions = {}): Promise<Harness> {
    if (opts.mcp && Object.keys(opts.mcp).length) template = { ...template, mcp: { ...template.mcp, ...opts.mcp } };
    const h = new Harness(template, opts);
    for (const t of await h.mcp.connect(h.template.mcp)) {
      t.policy = toolPolicy(h.policy, t.spec.name, t.policy);
      if (t.policy !== "deny") h.tools.set(t.spec.name, t);
    }
    return h;
  }

  /**
   * After a chat turn: ask the model whether the person said anything worth keeping for later chats
   * (a preference, a name, a recurring detail) and store it as a "learned" memory they can review.
   * Never throws, never saves secrets, saves at most 3 facts a time. Returns the facts it added.
   */
  async learn(messages: Message[], opts: { model?: string; signal?: AbortSignal; project?: string } = {}): Promise<string[]> {
    try {
      if (!this.memoryAuto || this.tools.get("memory")?.policy === "deny") return [];
      const text = (m: Message) => m.content.map((p) => (p.type === "text" && !p.hidden ? p.text : "")).join("\n").trim();
      const recent = messages.slice(-6).filter((m) => text(m));
      const last = [...recent].reverse().find((m) => m.role === "user");
      if (!last || text(last).length < 12) return [];
      // The assistant already saved something itself this turn: leave it at that.
      if (messages.slice(-6).some((m) => m.content.some((p) => p.type === "tool_call" && p.name === "memory"))) return [];
      const mc = this.model(opts.model);
      const provider = this.providers.get(mc.provider);
      if (!provider) return [];
      const proj = opts.project ? this.projects.get(opts.project) : undefined;
      const projMemory = proj ? this.projects.memory(proj.id) : undefined;
      const sealed = proj?.globalMemory === false;
      const known = [...(sealed ? [] : this.memory.items(this.workspace)), ...(projMemory?.items() ?? [])];
      const transcript = recent.map((m) => `${m.role === "user" ? "Person" : "Assistant"}: ${text(m).slice(0, 1500)}`).join("\n\n");
      const turn = await provider.generate({
        model: mc.id,
        system: "You decide what an assistant should remember between chats. Reply with JSON only.",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  `Known already:\n${known.map((k) => `- ${k}`).join("\n") || "(nothing)"}\n\nConversation:\n${transcript}\n\n` +
                  'List up to 3 NEW lasting facts the person revealed that would help in future chats: stable preferences, names, roles, recurring details, or facts about this folder or project. Skip one-off requests, anything temporary, anything already known, and anything secret (passwords, keys, card or ID numbers). Write each as a short sentence. Reply with a JSON array like [{"text":"Prefers short answers","scope":"global"}], scope being "global" (about the person) or "folder" (about this project). Reply [] when there is nothing.',
              },
            ],
          },
        ],
        tools: [],
        maxTokens: 400,
        signal: opts.signal,
      });
      const raw = turn.message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
      const m = raw.match(/\[[\s\S]*\]/);
      if (!m) return [];
      const list = JSON.parse(m[0]) as { text?: unknown; scope?: unknown }[];
      const secret = /(password|passwd|api[_ -]?key|secret|token|\b\d{13,19}\b|-----BEGIN)/i;
      const added: string[] = [];
      for (const f of Array.isArray(list) ? list.slice(0, 3) : []) {
        if (typeof f?.text !== "string" || f.text.length < 4 || f.text.length > 300 || secret.test(f.text)) continue;
        const scope = f.scope === "folder" ? "folder" : "global";
        // In a project, facts about "this project" and, when it is sealed, everything, stay in the project.
        const book = projMemory && (scope === "folder" || sealed) ? projMemory : this.memory;
        const before = book.list().length;
        if (book === projMemory) book.add(f.text, { source: "learned" });
        else book.add(f.text, { scope, folder: this.workspace, source: "learned" });
        if (book.list().length > before) added.push(f.text);
      }
      return added;
    } catch {
      return [];
    }
  }

  /**
   * A "btw" side question: answered from the chat so far by a separate, tool-less model call.
   * It never touches the chat's messages or the run in progress, so it is safe to call mid-run.
   */
  async aside(messages: Message[], question: string, o: { model?: string; signal?: AbortSignal; onText?: (t: string) => void } = {}): Promise<string> {
    if (!question.trim()) throw new Error("Ask a question after /btw.");
    const mc = o.model ? this.model(o.model) : this.routingOn ? this.tiers.small ?? this.model() : this.model();
    const provider = this.providers.get(mc.provider);
    if (!provider) throw new Error(`Provider not configured: ${mc.provider}`);
    const turn = await provider.generate({
      model: mc.id,
      system: ASIDE_SYSTEM,
      messages: asideMessages(messages, question),
      tools: [],
      maxTokens: 700,
      thinking: "off",
      signal: o.signal,
      onEvent: (e) => e.type === "text_delta" && o.onText?.(e.text),
    });
    if (turn.usage) {
      const cost = tokenCost(mc, turn.usage.inputTokens, turn.usage.outputTokens);
      this.usage.append({ ts: new Date().toISOString(), model: `${mc.provider}/${mc.id}`, local: !!mc.local, inputTokens: turn.usage.inputTokens ?? 0, outputTokens: turn.usage.outputTokens ?? 0, ...(cost !== undefined ? { cost } : {}), route: "manual" });
    }
    return turn.message.content.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
  }

  /** One plain question to a model, with no tools: the small model for quick jobs, the large one when quality matters. */
  async complete(system: string, prompt: string, o: { quality?: boolean; model?: string; maxTokens?: number; signal?: AbortSignal } = {}): Promise<string> {
    const tiers = this.routingOn ? this.tiers : undefined;
    const large = tiers?.large && this.mayUse(tiers.large) ? tiers.large : undefined;
    const mc = o.model ? this.model(o.model) : o.quality ? large ?? tiers?.small ?? this.model() : tiers?.small ?? this.model();
    const provider = this.providers.get(mc.provider);
    if (!provider) throw new Error(`Provider not configured: ${mc.provider}`);
    const turn = await provider.generate({ model: mc.id, system, messages: [{ role: "user", content: [{ type: "text", text: prompt }] }], tools: [], maxTokens: o.maxTokens ?? 800, signal: o.signal });
    if (turn.usage) {
      const cost = tokenCost(mc, turn.usage.inputTokens, turn.usage.outputTokens);
      this.usage.append({ ts: new Date().toISOString(), model: `${mc.provider}/${mc.id}`, local: !!mc.local, inputTokens: turn.usage.inputTokens ?? 0, outputTokens: turn.usage.outputTokens ?? 0, ...(cost !== undefined ? { cost } : {}), route: "manual" });
    }
    return turn.message.content.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
  }

  /** A short commit message for a diff. */
  async suggestCommitMessage(diff: string): Promise<string> {
    const text = await this.complete(
      "You write git commit messages. Reply with the message only: one summary line of at most 70 characters in the imperative mood (\"Add ...\", \"Fix ...\"), then, only if useful, a blank line and one or two short lines of detail. No quotes, no markdown.",
      `Write the commit message for this change:\n\n${diff.slice(0, 24_000)}`,
      { maxTokens: 200 },
    );
    return text.replace(/^["'`]+|["'`]+$/g, "").trim();
  }

  /** A read-through of a diff: what it does and what looks wrong, in plain language. */
  async reviewDiff(diff: string): Promise<string> {
    return this.complete(
      "You review changes before they are committed. Be concrete and brief. Start with one sentence on what the change does. Then list real problems (bugs, missing cases, risky or unrelated edits, secrets or credentials, leftover debugging) as short bullets, each naming the file. If it looks fine, say so. Do not invent problems and do not restate the diff.",
      `Review this change:\n\n${diff.slice(0, 40_000)}`,
      { quality: true, maxTokens: 900 },
    );
  }

  get mcpOffered() {
    return this.mcp.offered;
  }

  get mcpErrors() {
    return this.mcp.errors;
  }

  /**
   * Problems worth telling the person about now: the model they use has no key or its local
   * server is not running, a connector failed to start, the sandbox they rely on is missing.
   * Cheap: one short request to a local model server, cached for a minute.
   */
  async health(modelRef?: string): Promise<Notice[]> {
    const out: Notice[] = [];
    let mc: ModelConfig | undefined;
    try {
      mc = this.model(modelRef);
    } catch {
      /* a model the policy removed: the picker shows that */
    }
    if (mc && this.keyMissing.has(mc.provider))
      out.push({ id: `key:${mc.provider}`, level: "warn", sticky: true, title: `${mc.label ?? mc.id} needs an API key`, body: `Add a key for ${mc.provider} in Settings, or pick a local model.`, action: { label: "Add key", settings: "keys" } });
    else if (mc?.local) {
      const p = this.providers.get(mc.provider);
      const c = this.reach.get(mc.provider);
      let ok = c && Date.now() - c.at < 60_000 ? c.ok : undefined;
      if (ok === undefined && p?.listModels) {
        ok = await Promise.race([p.listModels().then(() => true, () => false), new Promise<boolean>((r) => setTimeout(() => r(false), 1500))]);
        this.reach.set(mc.provider, { ok, at: Date.now() });
      }
      if (ok === false)
        out.push({
          id: `reach:${mc.provider}`,
          level: "warn",
          sticky: true,
          title: `${mc.label ?? mc.id} is not running`,
          body: mc.provider === "ollama" ? "Start Ollama (or run `ollama serve`), then try again." : `Start the ${mc.provider} model server on this machine, then try again.`,
        });
    }
    for (const [name, err] of Object.entries(this.mcpErrors)) out.push({ id: `mcp:${name}:${err.slice(0, 40)}`, level: "warn", title: `The ${name} connector did not start`, body: err.slice(0, 300), action: { label: "Connectors", settings: "connectors" } });
    if (this.sandbox.mode === "required" && !sandboxKind())
      out.push({ id: "sandbox", level: "warn", sticky: true, title: "Shell commands are blocked", body: "Your organisation requires a sandbox for shell commands, and none is available on this machine." });
    return out;
  }

  async close() {
    this.stats.save();
    await this.browser?.close();
    await this.mcp.close();
  }

  /** Subagent limits in force: defaults, then the template's, then the person's. */
  get subagentLimits() {
    return resolveSubagentSettings(this.template.subagents, this.subagentSettings);
  }

  /** Stops one running subagent, leaving the run that started it going. */
  stopSubagent(id: string): boolean {
    const ac = this.subagents.get(id);
    if (!ac) return false;
    ac.abort();
    return true;
  }

  /** The models behind "auto" (smart routing), and whether routing is on. */
  get tiers() {
    return resolveTiers(this.template.models, this.template.defaultModel, this.routing, (ref) => {
      const slash = ref.indexOf("/");
      if (slash <= 0 || !this.providers.has(ref.slice(0, slash))) return undefined;
      const provider = ref.slice(0, slash);
      const adhoc: ModelConfig = { id: ref.slice(slash + 1), provider, ...(["ollama", "lmstudio", "llamacpp"].includes(provider) ? { local: true } : {}) };
      return modelAllowed(this.policy, adhoc, this.template) ? adhoc : undefined;
    });
  }

  /** Auto only uses a cloud model when the person turned that on; local models are always fine. */
  mayUse(m: ModelConfig): boolean {
    return !!m.local || !!this.routing.cloud;
  }

  get routingOn(): boolean {
    const t = this.tiers;
    return !!this.routing.enabled && !!t.small && !!t.large;
  }

  model(id?: string): ModelConfig {
    const want = id ?? this.template.defaultModel;
    if (want === "auto") {
      const t = this.tiers;
      const m = t.small ?? t.large;
      if (!m) throw new Error("Smart routing needs at least one model.");
      return m;
    }
    const m = this.template.models.find((x) => x.id === want || `${x.provider}/${x.id}` === want);
    if (m) return m;
    // Allow ad-hoc "provider/model" references not listed in the template.
    const slash = want.indexOf("/");
    if (slash > 0 && this.providers.has(want.slice(0, slash))) {
      const adhoc: ModelConfig = { id: want.slice(slash + 1), provider: want.slice(0, slash), ...(["ollama", "lmstudio", "llamacpp"].includes(want.slice(0, slash)) ? { local: true } : {}) };
      if (!modelAllowed(this.policy, adhoc, this.template)) throw new Error(`Your organisation's policy does not allow the model ${want}.`);
      return adhoc;
    }
    throw new Error(`Unknown model: ${want}`);
  }

  /** The search index of a project's files, with the template's embedding model. */
  projectIndex(id: string): SearchIndex {
    const e = this.template.embeddings;
    const p = e ? this.providers.get(e.provider) : undefined;
    const embed = p && "embed" in p ? (texts: string[]) => (p as OpenAICompatProvider).embed(e!.model, texts) : undefined;
    return this.projects.index(id, this.dataDir, embed, e ? `${e.provider}/${e.model}` : undefined);
  }

  systemPrompt(project?: string, o: { agent?: AgentDef; memory?: MemoryLike; callable?: AgentDef[]; hasSkills?: boolean; subagents?: boolean } = {}): string {
    let s = this.template.system.trim();
    s += `\n\nWorkspace folder: ${this.workspace}\nOperating system: ${process.platform}\nToday's date: ${new Date().toISOString().slice(0, 10)}`;
    if (this.instructions) s += `\n\n<user_instructions>\nThe user asks you to always keep to these:\n${this.instructions}\n</user_instructions>`;
    if (o.agent) s += this.agents.prompt(o.agent, o.callable);
    if (o.subagents) s += subagentGuidance(this.subagentLimits, this.agents.list().filter((a) => a.id !== o.agent?.id).map((a) => ({ id: a.id, name: a.name, role: a.role })));
    if (project) s += this.projects.prompt(project);
    const notes = projectNotes(this.workspace);
    if (notes) s += `\n\n<project_notes file="ENCLAVE.md">\n${notes.trim()}\n</project_notes>`;
    const book = o.memory ?? this.memory;
    const entries = o.agent?.memory === "off" ? [] : book instanceof MemoryBook ? book.list(this.workspace) : book.items().map((text) => ({ text, scope: "global" as const }));
    const about = entries.filter((e) => e.scope === "global").map((e) => e.text);
    const here = entries.filter((e) => e.scope === "folder").map((e) => e.text);
    if (about.length) s += `\n\n<memory>\nThings you remember about the person from earlier chats:\n${about.map((m) => `- ${m}`).join("\n")}\n</memory>`;
    if (here.length) s += `\n\n<folder_memory folder="${this.workspace}">\nThings you remember about this folder:\n${here.map((m) => `- ${m}`).join("\n")}\n</folder_memory>`;
    const skills = this.activeSkills.filter((k) => !o.agent?.skills || o.agent.skills.includes(k.name));
    if (skills.length && (o.hasSkills ?? this.tools.has("load_skill"))) {
      s += "\n\nSkills available. When a task matches one, call load_skill first and follow it:\n";
      s += skills.map((k) => `- ${k.name}: ${k.description}`).join("\n");
    }
    return s;
  }

  /** The call_agent tool: hands a task to another agent, which runs with no more access than this one. */
  private callAgentTool(callable: AgentDef[], callerTools: () => Map<string, { policy: ToolPolicy }>, parent: RunOptions, depth: number): Tool {
    return {
      spec: {
        name: "call_agent",
        description: `Hand a self-contained task to another agent and get its answer back. It cannot see this chat, so include everything it needs. Agents: ${callable.map((c) => `${c.id} (${c.name}${c.role ? `: ${c.role}` : ""})`).join("; ")}`,
        inputSchema: {
          type: "object",
          properties: { agent: { type: "string", enum: callable.map((c) => c.id) }, task: { type: "string", description: "The full task, with any facts or files it needs" } },
          required: ["agent", "task"],
          additionalProperties: false,
        },
      },
      run: async (input) => {
        const target = callable.find((c) => c.id === input.agent);
        if (!target) throw new Error(`You cannot call ${input.agent}. You can call: ${callable.map((c) => c.id).join(", ")}`);
        const ceiling = new Map([...callerTools()].filter(([k]) => k !== "call_agent").map(([k, t]) => [k, t.policy]));
        const msgs: Message[] = [this.userMessage(String(input.task ?? ""))];
        parent.emit({ type: "agent_call", agent: target.id, name: target.name, phase: "start" });
        try {
          await this.run(msgs, {
            approve: parent.approve,
            signal: parent.signal,
            sessionId: parent.sessionId,
            agent: target.id,
            depth: depth + 1,
            ceiling,
            // Approvals and tool activity show in the caller's chat; the callee's text does not.
            emit: (e) => {
              if (e.type === "usage") parent.emit({ ...e, sub: target.id });
              else if (e.type === "approval_required" || e.type === "tool_call" || e.type === "tool_result" || e.type === "artifact" || e.type === "agent_call") parent.emit(e);
            },
          });
        } finally {
          parent.emit({ type: "agent_call", agent: target.id, name: target.name, phase: "end" });
        }
        const last = [...msgs].reverse().find((m) => m.role === "assistant");
        const text = last?.content.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim();
        return `${target.name} answered:\n${text || "(no answer)"}`;
      },
    };
  }

  /**
   * The spawn_subagent tool: starts a helper with its own context, the narrowest tools that fit the job and
   * its own limits. It never has more than the run that starts it, and the guard and every permit still apply.
   */
  private spawnSubagentTool(callerTools: () => Map<string, { policy: ToolPolicy }>, parent: RunOptions, depth: number, budget: SubagentBudget, agentId?: string): Tool {
    const lim = this.subagentLimits;
    const custom = this.agents.list().filter((a) => a.id !== agentId);
    const types = [...SUBAGENT_TYPES.map((t) => t.id as string), ...custom.map((a) => `agent:${a.id}`)];
    return {
      spec: {
        name: "spawn_subagent",
        description: spawnToolDescription(lim) + (custom.length ? ` Your saved agents can be used as "agent:<id>": ${custom.map((a) => `${a.id} (${a.name}${a.role ? `: ${a.role}` : ""})`).join("; ")}.` : ""),
        inputSchema: {
          type: "object",
          properties: {
            type: { type: "string", enum: types, description: "explore, research and review are read-only; general has your tools" },
            task: { type: "string", description: "The complete brief: goal, where to look, what you know, and what to return. The subagent cannot see this chat." },
            label: { type: "string", description: "A few words for what it does, shown to the person" },
          },
          required: ["type", "task"],
          additionalProperties: false,
        },
      },
      run: async (input, ctx) => {
        const callId = ctx.callId ?? `sub-${budget.started}`;
        const task = String(input.task ?? "").trim();
        if (!task) throw new Error("task is required: tell the subagent what to do.");
        const typeId = String(input.type ?? "general");
        const custom1 = typeId.startsWith("agent:") ? this.agents.get(typeId.slice(6)) : undefined;
        const kind = custom1 ? undefined : subagentType(typeId);
        if (!custom1 && !kind) throw new Error(`Unknown subagent type "${typeId}". Types: ${types.join(", ")}`);
        if (budget.started >= lim.maxPerRun) return `Not started: this request has already used its ${lim.maxPerRun} subagents. Do the rest yourself, or work from the reports you have.`;
        if (budget.spent >= lim.maxTotalCostUsd) return `Not started: this request's subagents have already cost $${budget.spent.toFixed(2)}, over the limit of $${lim.maxTotalCostUsd}. Work from the reports you have.`;
        budget.started++;
        const label = String(input.label ?? "").trim().slice(0, 60) || (custom1 ? custom1.name : kind!.label);
        const kindName = custom1 ? `agent:${custom1.id}` : kind!.id;
        const ac = new AbortController();
        this.subagents.set(callId, ac);
        const onParentAbort = () => ac.abort();
        parent.signal?.addEventListener("abort", onParentAbort, { once: true });
        if (parent.signal?.aborted) ac.abort();
        const t0 = Date.now();
        let turns = 0;
        let status = "done" as SubagentStatus;
        const note = (e: Omit<Extract<AgentEvent, { type: "subagent" }>, "type" | "id">) => parent.emit({ type: "subagent", id: callId, ...e });
        note({ phase: "start", kind: kindName, label, task, queued: budget.active >= lim.maxParallel });
        let release: (() => void) | undefined;
        const msgs: Message[] = [this.userMessage(task)];
        try {
          release = await acquireSlot(budget, lim.maxParallel, ac.signal);
          note({ phase: "progress", turns: 0, queued: false });
          // Never more than the caller has: its tools at its policies, narrowed to what this type needs.
          const ceiling = new Map([...callerTools()].filter(([k]) => k !== "spawn_subagent").map(([k, t]) => [k, t.policy]));
          const allow = kind?.tools ? new Set(kind.tools) : undefined;
          const exclude = new Set([...MAIN_ONLY_TOOLS].filter((n) => n !== "spawn_subagent"));
          // "Explore" is cheap work: use the small model when smart routing has one.
          const small = this.routingOn ? this.tiers.small : undefined;
          const model = kind?.id === "explore" && small ? `${small.provider}/${small.id}` : parent.model === "auto" ? undefined : parent.model;
          await this.run(msgs, {
            model: model ?? (kind?.id === "explore" ? undefined : parent.model),
            approve: parent.approve,
            signal: ac.signal,
            sessionId: parent.sessionId,
            project: parent.project,
            agent: custom1?.id,
            depth: depth + 1,
            ceiling,
            allow,
            exclude: custom1 ? undefined : exclude,
            budget,
            limits: { maxTurns: lim.maxTurns, maxMinutes: lim.maxMinutes, maxCostUsd: lim.maxCostUsd },
            subagent: { label, kind: kindName, brief: kind?.brief ?? "" },
            emit: (e) => {
              // The person sees its tool activity and permits inside its card; its text stays with it.
              if (e.type === "tool_call" || e.type === "tool_result" || e.type === "approval_required") parent.emit({ ...e, sub: callId });
              else if (e.type === "usage") parent.emit({ ...e, sub: callId });
              else if (e.type === "artifact") parent.emit(e);
              else if (e.type === "turn_start") note({ phase: "progress", turns: ++turns });
              else if (e.type === "error") {
                if (/time limit|budget|turns/.test(e.error)) status = "limit";
              }
            },
          });
        } catch (e) {
          status = ac.signal.aborted ? "stopped" : "error";
          if (status === "error") msgs.push({ role: "assistant", content: [{ type: "text", text: `The subagent failed: ${(e as Error).message}` }] });
        } finally {
          release?.();
          this.subagents.delete(callId);
          parent.signal?.removeEventListener("abort", onParentAbort);
        }
        if (ac.signal.aborted && status === "done") status = "stopped";
        const ms = Date.now() - t0;
        note({ phase: "end", status, ms, turns });
        const last = [...msgs].reverse().find((m) => m.role === "assistant");
        const text = last?.content.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim();
        const head = `Subagent "${label}" (${kindName}) ${status === "done" ? "finished" : status === "stopped" ? "was stopped by the person" : status === "limit" ? "hit its limit and stopped" : "failed"} after ${turns} turn${turns === 1 ? "" : "s"}, ${Math.max(1, Math.round(ms / 1000))}s.`;
        if (status === "stopped") return `${head} ${text ? `What it had so far:\n${clipReport(text)}` : "It had no report yet. Do this part yourself or tell the person it is missing."}`;
        return `${head}\n\n${text ? clipReport(text) : "(no report)"}`;
      },
    };
  }

  /** Run the configured hooks for one event, emit their trace lines and audit each run. */
  private async fireHooks(
    event: HookEvent,
    payload: Omit<HookPayload, "event" | "workspace" | "model" | "at">,
    opts: { emit?: (e: AgentEvent) => void; sessionId?: string; model?: string; signal?: AbortSignal } = {},
  ): Promise<HookOutcome[]> {
    const matching = this.hooks.some(
      (h) => h.event === event && (!h.tools?.length || (!!payload.tool && h.tools.includes(payload.tool))) && (event !== "post_edit" || !!payload.path),
    );
    if (!matching) return [];
    opts.emit?.({ type: "hook", event, phase: "start", ...(payload.tool ? { tool: payload.tool } : {}) });
    const runner = new HookRunner(this.hooks, {
      workspace: this.workspace,
      sessionId: opts.sessionId,
      model: opts.model ?? this.template.defaultModel,
      dataDir: this.dataDir,
      policy: this.policy,
      sandbox: this.policy?.hooksSandbox ? this.sandbox : undefined,
      signal: opts.signal,
      complete: (system, prompt, signal) => this.complete(system, prompt, { maxTokens: 300, signal }),
    });
    const outcomes = await runner.run(event, payload);
    for (const o of outcomes) {
      this.audit.append({
        ts: new Date().toISOString(),
        session: opts.sessionId,
        template: this.template.id,
        model: opts.model ?? this.template.defaultModel,
        tool: `hook:${event}`,
        input: redact({ hook: o.type, tool: payload.tool, event }),
        decision: "auto",
        ok: o.ok,
        ms: o.ms,
        summary: (o.reason ?? o.error ?? o.output ?? o.decision).slice(0, 300),
      });
      opts.emit?.({
        type: "hook",
        event,
        phase: "end",
        ok: o.ok,
        decision: o.decision,
        ...(o.reason ? { reason: o.reason } : o.error ? { reason: o.error } : {}),
        ms: o.ms,
        ...(payload.tool ? { tool: payload.tool } : {}),
      });
    }
    return outcomes;
  }

  /** Summarize the turns before `cut`; a failure falls back to a short note instead of blocking the run. */
  private async summarize(messages: Message[], cut: number, signal?: AbortSignal): Promise<string> {
    const fallback = `Earlier in this chat, ${cut} messages were omitted to fit the model's context window. Continue from the recent turns below; if an earlier detail matters, ask the person.`;
    try {
      const summary = (await this.complete(SUMMARY_SYSTEM, summaryPrompt(messages, cut), { quality: true, maxTokens: 900, signal })).trim();
      return summary ? summary.slice(0, 6000) : fallback;
    } catch {
      return fallback;
    }
  }

  /** A cache key that includes what is being summarized: after a rewind or edit, the same cut has different content. */
  private summaryKey(messages: Message[], cut: number, sessionId?: string): string {
    const hash = crypto.createHash("sha1").update(JSON.stringify(messages.slice(0, cut))).digest("hex");
    return `${sessionId ?? "scratch"}:${cut}:${hash}`;
  }

  /** Compact before a provider call when the estimate passes the threshold. Never fatal. */
  private async maybeCompact(
    messages: Message[],
    mc: ModelConfig,
    specs: import("./types.js").ToolSpec[],
    system: string,
    current: { cut: number; summary: string } | undefined,
    opts: RunOptions,
    reported = 0,
  ): Promise<{ cut: number; summary: string } | undefined> {
    try {
      if (this.contextSettings === false) return current;
      const settings = this.contextSettings ?? {};
      if (settings.auto === false) return current;
      const window = windowFor(mc.provider, mc.context, settings.window);
      const threshold = settings.compactAt ?? CONTEXT_DEFAULTS.compactAt;
      const keepTurns = settings.keepTurns ?? CONTEXT_DEFAULTS.keepTurns;
      const projected = current ? projectMessages(messages, current.cut, current.summary) : messages;
      // A provider count is measured, not estimated: use the larger so a tokenizer mismatch cannot hide a full prompt.
      const before = Math.max(estimateTokens(projected, system, specs), reported);
      if (before <= window * threshold) return current;
      const cut = safeCut(messages, keepTurns);
      if (cut < 2 || cut <= (current?.cut ?? 0)) return current;
      await this.fireHooks("pre_compact", { summary: `summarize ${cut} earlier messages` }, { emit: opts.emit, sessionId: opts.sessionId, model: `${mc.provider}/${mc.id}` });
      const key = this.summaryKey(messages, cut, opts.sessionId);
      const summary = this.summaryCache.get(key) ?? (await this.summarize(messages, cut, opts.signal));
      this.summaryCache.set(key, summary);
      if (this.summaryCache.size > 50) this.summaryCache.delete(this.summaryCache.keys().next().value!);
      const after = estimateTokens(projectMessages(messages, cut, summary), system, specs);
      opts.emit({ type: "compaction", from: cut, to: messages.length, tokensBefore: before, tokensAfter: after, summary });
      return { cut, summary };
    } catch {
      return current;
    }
  }

  /** Compact a chat on request. The transcript is unchanged; only the model's view of it is projected. */
  async compact(
    messages: Message[],
    opts: {
      sessionId?: string;
      keepTurns?: number;
      signal?: AbortSignal;
      emit?: (e: AgentEvent) => void;
      /** The projection the last provider call saw, when the chat is already compacted. */
      current?: { cut: number; summary: string };
      /** The last prompt size the provider reported, which includes the fixed system and tool overhead. */
      reported?: number;
    } = {},
  ): Promise<{ cut: number; summary: string; tokensBefore: number; tokensAfter: number }> {
    const keepTurns = opts.keepTurns ?? (typeof this.contextSettings === "object" ? this.contextSettings.keepTurns : undefined) ?? CONTEXT_DEFAULTS.keepTurns;
    const cut = safeCut(messages, Math.max(1, keepTurns));
    if (!cut) throw new Error("This chat needs more turns before it can be compacted.");
    const mc = this.model();
    // Report the prompt the next run will send: the transcript plus the system/tool overhead,
    // which only a measured count (or the previous compaction's after count) tells us.
    const sent = opts.current && opts.current.cut < messages.length ? projectMessages(messages, opts.current.cut, opts.current.summary) : messages;
    const overhead = Math.max(0, (opts.reported ?? 0) - estimateTokens(sent));
    const before = estimateTokens(sent) + overhead;
    await this.fireHooks("pre_compact", { summary: `manual compaction of ${cut} messages` }, { emit: opts.emit, sessionId: opts.sessionId, model: `${mc.provider}/${mc.id}` });
    const key = this.summaryKey(messages, cut, opts.sessionId);
    const summary = this.summaryCache.get(key) ?? (await this.summarize(messages, cut, opts.signal));
    this.summaryCache.set(key, summary);
    if (this.summaryCache.size > 50) this.summaryCache.delete(this.summaryCache.keys().next().value!);
    return { cut, summary, tokensBefore: before, tokensAfter: estimateTokens(projectMessages(messages, cut, summary)) + overhead };
  }

  /**
   * Run the agent loop from the given history until the model stops calling tools.
   * Appends new messages to `messages` in place and streams events to `emit`.
   */
  async run(messages: Message[], opts: RunOptions): Promise<StopReason> {
    const agent = opts.agent ? this.agents.get(opts.agent) : undefined;
    if (opts.agent && !agent) throw new Error(`No agent named ${opts.agent}.`);
    const depth = opts.depth ?? 0;
    const budget = opts.budget ?? newBudget();
    // The models to try, in order: the one asked for (or the agent's), then the agent's fallbacks.
    const candidates = [opts.model ?? agent?.model, ...(agent?.fallbackModels ?? [])].filter((m, i, a) => i === 0 || (m && a.indexOf(m) === i));
    let ci = 0;
    // "auto": the small or the large model, by how hard the request looks. The small one is dropped for the large one if it flounders.
    let route: "manual" | Tier = "manual";
    let escalateTo: ModelConfig | undefined;
    let mc: ModelConfig;
    if (candidates[0] === "auto") {
      const tiers = this.tiers;
      if (!tiers.small || !tiers.large) throw new Error("Smart routing needs a small and a large model.");
      const last = [...messages].reverse().find((m) => m.role === "user" && m.content.some((p) => p.type === "text" && !p.hidden));
      const lastText = last?.content.map((p) => (p.type === "text" && !p.hidden ? p.text : "")).join("\n") ?? "";
      const attachments = last?.content.filter((p) => p.type === "image" || (p.type === "text" && p.files?.length)).length ?? 0;
      const pick = routeTask(lastText, { attachments, history: messages.length });
      // Local-only (the default): a hard request stays on the small model unless the person allowed the cloud for Auto.
      const kept = pick.tier === "large" && !this.mayUse(tiers.large);
      route = kept ? "small" : pick.tier;
      mc = route === "small" ? tiers.small : tiers.large;
      if (route === "small" && this.mayUse(tiers.large)) escalateTo = tiers.large;
      opts.emit({ type: "notice", text: `Auto: ${mc.label ?? mc.id} (${pick.reason}${kept ? "; kept on this machine, cloud is off for Auto" : ""}).` });
    } else mc = this.model(candidates[0]);
    let provider = this.providers.get(mc.provider);
    if (!provider) throw new Error(`Provider not configured: ${mc.provider}`);
    const thinking = opts.thinking ?? agent?.thinking;
    // A chat in a project (or with an agent tied to one) also gets the project's files tool.
    const projectId = opts.project ?? agent?.project;
    const project = projectId && this.projects.get(projectId) ? projectId : undefined;

    // Tools: what the harness allows, narrowed by the agent, then by whoever called it.
    let tools = new Map(this.tools);
    if (project) tools.set("project_files", { ...projectTool(this.projects, project, (q) => this.searchDocuments(q, 6, this.projectIndex(project))), policy: toolPolicy(this.policy, "project_files", "allow") });
    let memory: MemoryLike = agent?.memory === "own" ? new MemoryStore(this.agents.memoryFile(agent.id)) : this.memory;
    // A chat in a project also has the project's own memory; a sealed project does not see the person's.
    const proj = project ? this.projects.get(project) : undefined;
    const projMemory = proj ? this.projects.memory(proj.id) : undefined;
    const sealed = proj?.globalMemory === false;
    if (sealed && memory === this.memory) memory = { items: () => [], add: () => {}, remove: () => 0 };
    if (agent) {
      const allowed = agentToolPolicies(agent, new Map([...tools].map(([k, t]) => [k, t.policy])), {
        connectorOf: (n) => this.connectors.find((c) => c.tools.includes(n))?.name,
        mcpOf: (n) => (n.includes("__") ? n.split("__")[0] : undefined),
      });
      tools = new Map([...tools].filter(([k]) => allowed.has(k)).map(([k, t]) => [k, { ...t, policy: allowed.get(k)! }]));
      if (tools.has("memory") && memory !== this.memory && !sealed) tools.set("memory", { ...tools.get("memory")!, ...memoryTool(memory, this.workspace) });
      if (agent.skills && tools.has("load_skill")) {
        const base = tools.get("load_skill")!;
        tools.set("load_skill", { ...base, run: (input, ctx) => (agent.skills!.includes(String(input.name)) ? base.run(input, ctx) : Promise.reject(new Error(`${agent.name} cannot use the skill ${input.name}.`))) });
      }
      if (this.agents.files(agent.id).length) tools.set("agent_knowledge", { ...knowledgeTool(this.agents, agent.id), policy: "allow" });
    }
    if (projMemory && tools.has("memory")) tools.set("memory", { ...tools.get("memory")!, ...projectMemoryTool(memory, projMemory, sealed, this.workspace) });
    const callable = agent && depth < 3 ? (agent.canCall ?? []).map((id) => this.agents.get(id)).filter((a): a is AgentDef => !!a && a.id !== agent.id) : [];
    if (callable.length) tools.set("call_agent", { ...this.callAgentTool(callable, () => tools, opts, depth), policy: "allow" });
    // Subagents: offered while there is depth left, unless the admin or the agent switched the tool off.
    const subs = this.subagentLimits;
    const spawnPolicy = stricterPolicy(toolPolicy(this.policy, "spawn_subagent", this.template.tools.spawn_subagent ?? "allow"), agent?.tools.policies.spawn_subagent);
    if (subs.enabled && depth < subs.maxDepth && spawnPolicy !== "deny" && (!agent || agent.tools.mode === "inherit" || agent.tools.policies.spawn_subagent) && !opts.subagent?.noSpawn)
      tools.set("spawn_subagent", { ...this.spawnSubagentTool(() => tools, opts, depth, budget, agent?.id), policy: spawnPolicy });
    if (opts.ceiling) {
      // A called agent never gets a tool its caller lacked, nor a looser policy for it.
      const ceiling = opts.ceiling;
      tools = new Map([...tools].filter(([k]) => ceiling.has(k) || k === "agent_knowledge" || k === "call_agent" || k === "spawn_subagent").map(([k, t]) => [k, { ...t, policy: stricterPolicy(t.policy, ceiling.get(k)) }]));
    }
    // A subagent of a narrow type gets only the tools that type needs.
    if (opts.allow) tools = new Map([...tools].filter(([k]) => opts.allow!.has(k)));
    if (opts.exclude) tools = new Map([...tools].filter(([k]) => !opts.exclude!.has(k)));
    if (opts.goal) {
      // Goal mode: the goal's own tools, and anything that acts on the outside world asks first.
      tools = new Map([...tools].map(([k, t]) => [k, { ...t, policy: goalToolPolicy(k, t.policy) }]));
      for (const t of goalTools(opts.goal, () => opts.emit({ type: "goal", goal: structuredClone(opts.goal!) }))) tools.set(t.spec.name, { ...t, policy: "allow" });
      if (!tools.has("update_plan") && this.tools.has("update_plan")) tools.set("update_plan", { ...this.tools.get("update_plan")!, policy: "allow" });
    }
    // Plan mode: read-only until approved, with one extra tool that submits the plan for review.
    const planActive = !!opts.plan && opts.plan.status !== "approved";
    let submittedPlan: ParsedPlan | undefined;
    if (opts.plan && planActive) {
      tools.set("submit_plan", {
        ...submitPlanTool((p) => {
          const plan = opts.plan!;
          plan.markdown = p.markdown;
          plan.steps = p.steps;
          plan.status = "review";
          if (opts.sessionId) {
            const existing = plan.artifactId ? this.artifacts.get(opts.sessionId, plan.artifactId) : undefined;
            const a = existing
              ? this.artifacts.update(opts.sessionId, existing.id, { content: p.markdown, title: "Plan", msg: messages.length - 1 })
              : this.artifacts.create(opts.sessionId, { title: "Plan", type: "markdown", content: p.markdown, id: "plan", msg: messages.length - 1 });
            plan.artifactId = a.id;
            opts.emit({ type: "artifact", artifact: summary(a) });
          }
          submittedPlan = p;
          opts.emit({ type: "plan_ready", plan: structuredClone(plan) });
          return "Plan submitted and shown to the person for review. This run ends now; do not call more tools.";
        }),
        policy: "allow",
      });
    }
    const specs = [...tools.values()].filter((t) => t.policy !== "deny").map((t) => t.spec);
    const guard = new Guard(this.workspace, specs, this.guardSettings);
    let nudges = 0;
    const caught = (n: GuardNote | undefined) => {
      if (!n) return;
      nudges++;
      opts.emit({ type: "guard", kind: n.kind, text: n.text });
    };
    /** Corrections go to the model as a note it can see but the chat does not show. */
    const tell = (hint: string) => {
      const m: Message = { role: "user", content: [{ type: "text", text: `[guard] ${hint}`, hidden: true }] };
      messages.push(m);
      opts.emit({ type: "message", message: m });
    };
    const system =
      this.systemPrompt(project, { agent, memory, callable, hasSkills: tools.has("load_skill"), subagents: tools.has("spawn_subagent") }) +
      (opts.subagent ? `\n\n<subagent label=${JSON.stringify(opts.subagent.label)}>\nYou are a subagent: another assistant started you for one task and cannot talk to the person for you. You cannot see their conversation, and the person will not read your messages, only the report you finish with.\n${opts.subagent.brief}\nDo not ask questions; if something is missing or unclear, make the best assumption and say so in the report. Finish with the report itself: the answer or result first, then the evidence, kept short.\n</subagent>` : "") +
      (opts.goal ? goalPrompt(opts.goal) : "") +
      (opts.plan ? (opts.plan.status === "approved" ? approvedPlanPrompt(opts.plan) : planPrompt(opts.plan.goal)) : "");

    let stopped = false;
    const finish = async (reason: StopReason): Promise<StopReason> => {
      if (!stopped) {
        stopped = true;
        await this.fireHooks("stop", { stopReason: reason }, { emit: opts.emit, sessionId: opts.sessionId, model: `${mc.provider}/${mc.id}` });
      }
      return reason;
    };
    await this.fireHooks("session_start", {}, { emit: opts.emit, sessionId: opts.sessionId, model: `${mc.provider}/${mc.id}`, signal: opts.signal });

    const lim = {
      maxTurns: Math.min(agent?.limits?.maxTurns ?? Infinity, opts.limits?.maxTurns ?? Infinity),
      maxMinutes: Math.min(agent?.limits?.maxMinutes ?? Infinity, opts.limits?.maxMinutes ?? Infinity),
      maxCostUsd: Math.min(agent?.limits?.maxCostUsd ?? Infinity, opts.limits?.maxCostUsd ?? Infinity),
    };
    const who = agent?.name ?? (opts.subagent ? `The subagent "${opts.subagent.label}"` : "This run");
    const maxTurns = Math.min(this.template.maxTurns ?? 50, lim.maxTurns);
    const deadline = isFinite(lim.maxMinutes) ? Date.now() + lim.maxMinutes * 60_000 : Infinity;
    let spent = 0;
    /** Stop means stop: checked between every step, because a signal that already fired never fires its listeners again. */
    const stopIfAsked = () => {
      if (opts.signal?.aborted) throw Object.assign(new Error("Stopped"), { name: "AbortError" });
    };
    let projection: { cut: number; summary: string } | undefined =
      opts.compaction?.summary && opts.compaction.cut < messages.length ? { cut: opts.compaction.cut, summary: opts.compaction.summary } : undefined;
    // The last prompt size the provider reported, when the caller kept it across runs.
    let reported = opts.contextUsed && opts.contextUsed > 0 ? opts.contextUsed : 0;
    try {
    for (let turn = 0; turn < maxTurns; turn++) {
      stopIfAsked();
      if (Date.now() > deadline) {
        opts.emit({ type: "error", error: `${who} reached its time limit of ${lim.maxMinutes} min and stopped.` });
        opts.emit({ type: "done", stopReason: "max_tokens" });
        return finish("max_tokens");
      }
      if (escalateTo && nudges >= 2 && route === "small") {
        const bigger = this.providers.get(escalateTo.provider);
        if (bigger) {
          opts.emit({ type: "notice", text: `${mc.label ?? mc.id} is struggling. Switching to ${escalateTo.label ?? escalateTo.id}.` });
          mc = escalateTo;
          provider = bigger;
          route = "large";
        }
      }
      opts.emit({ type: "turn_start" });
      guard.resetTurn();
      projection = await this.maybeCompact(messages, mc, specs, system, projection, opts, reported);
      // A turn of its own, so the guard can cut off a reply that is stuck repeating itself.
      let turnCtl = new AbortController();
      const onAbort = () => turnCtl.abort();
      opts.signal?.addEventListener("abort", onAbort);
      if (opts.signal?.aborted) turnCtl.abort();
      let runaway: GuardNote | undefined;
      const wrapUp = guard.wrapUp;
      const t0 = Date.now();
      let first = -1;
      let result!: ModelTurn;
      let quiet = 0;
      let lastSign = Date.now();
      let silent = false;
      // A model that goes silent mid-turn (a hung connection, a crashed local server) never errors by itself:
      // cut it off after a while and ask again, rather than leaving the chat looking stuck.
      const quietLimit = () => (first < 0 ? this.template.stallSeconds?.first ?? 300 : this.template.stallSeconds?.stream ?? 90) * 1000;
      const watch = setInterval(() => {
        if (Date.now() - lastSign > quietLimit() && !turnCtl.signal.aborted) {
          silent = true;
          turnCtl.abort();
        }
      }, Math.min(5000, Math.max(50, quietLimit() / 4)));
      try {
      for (;;) {
        try {
          lastSign = Date.now();
          silent = false;
          result = await provider.generate({
            model: mc.id,
            system,
            messages: this.withImages(projection ? projectMessages(messages, projection.cut, projection.summary) : messages, mc),
            tools: wrapUp ? [] : specs,
            maxTokens: mc.maxTokens,
            thinking: thinking && (mc.thinking ?? this.template.providers[mc.provider]?.type === "anthropic") ? thinking : undefined,
            signal: turnCtl.signal,
            onEvent: (e) => {
              lastSign = Date.now();
              if (first < 0) first = Date.now();
              if (runaway) return;
              opts.emit(e);
              if (e.type === "text_delta" || e.type === "thinking_delta") {
                const n = guard.feed(e.text);
                if (n) {
                  runaway = n;
                  turnCtl.abort();
                }
              }
            },
          });
          break;
        } catch (e) {
          if (silent && !opts.signal?.aborted) {
            if (++quiet > 2) {
              throw new Error(`${mc.label ?? mc.id} stopped responding. Check that the model is running, then send your message again.`);
            }
            opts.emit({ type: "notice", text: `${mc.label ?? mc.id} went quiet for ${Math.round(quietLimit() / 1000)}s. Asking again (${quiet} of 2).` });
            turnCtl = new AbortController();
            continue;
          }
          if (runaway && !opts.signal?.aborted) {
            // Keep what was useful before the loop, and carry on with a correction.
            const kept = guard.takeText().trim();
            result = { message: { role: "assistant", content: [{ type: "text", text: kept || "…" }] }, stopReason: "end_turn" };
            break;
          }
          // Auto picked the large model but it cannot be used (no key set): answer with the small one instead of failing.
          const small = this.tiers.small;
          if (route === "large" && first < 0 && !opts.signal?.aborted && small && small !== mc && /authentication|api key|apikey|401|unauthori[sz]ed/i.test(String((e as Error).message))) {
            opts.emit({ type: "notice", text: `${mc.label ?? mc.id} is not set up (${(e as Error).message.slice(0, 80)}). Using ${small.label ?? small.id} instead.` });
            mc = small;
            provider = this.providers.get(small.provider) ?? provider;
            route = "small";
            escalateTo = undefined;
            continue;
          }
          // Before anything streamed, an unreachable model falls back to the agent's next one.
          if (opts.signal?.aborted || first >= 0 || ci + 1 >= candidates.length) throw e;
          let nmc: ModelConfig;
          try {
            nmc = this.model(candidates[++ci]);
          } catch {
            throw e;
          }
          const np = this.providers.get(nmc.provider);
          if (!np) throw e;
          opts.emit({ type: "notice", text: `${mc.label ?? mc.id} did not answer (${(e as Error).message.slice(0, 120)}). Trying ${nmc.label ?? nmc.id}.` });
          mc = nmc;
          provider = np;
        }
      }
      } finally {
        clearInterval(watch);
      }
      opts.signal?.removeEventListener("abort", onAbort);
      stopIfAsked();
      if (first >= 0 && !runaway) this.stats.record(`${mc.provider}/${mc.id}`, first - t0, result.usage?.outputTokens, Date.now() - first);
      messages.push(result.message);
      if (result.usage) {
        opts.emit({ type: "usage", ...result.usage });
        if (result.usage.inputTokens && result.usage.inputTokens > 0) reported = result.usage.inputTokens;
      }
      opts.emit({ type: "message", message: result.message });
      const turnCostUsd = tokenCost(mc, result.usage?.inputTokens, result.usage?.outputTokens) ?? 0;
      spent += turnCostUsd;
      // Subagents' spending counts against the request that started them.
      if (opts.budget || depth > 0) budget.spent += turnCostUsd;
      if (result.usage) {
        const inT = result.usage.inputTokens ?? 0;
        const outT = result.usage.outputTokens ?? 0;
        const big = this.tiers.large;
        const bigCost = route === "small" && big ? tokenCost(big, inT, outT) : undefined;
        const cost = tokenCost(mc, inT, outT);
        this.usage.append({
          ts: new Date().toISOString(),
          model: `${mc.provider}/${mc.id}`,
          local: !!mc.local,
          inputTokens: inT,
          outputTokens: outT,
          ...(cost !== undefined ? { cost } : {}),
          session: opts.sessionId,
          agent: opts.agent,
          route,
          ...(bigCost !== undefined && cost !== undefined ? { saved: Math.max(0, bigCost - cost) } : {}),
        });
      }

      if (runaway) {
        caught(runaway);
        tell(runaway.hint);
        continue;
      }
      const calls = result.message.content.filter((p): p is Extract<Part, { type: "tool_call" }> => p.type === "tool_call");
      if (result.stopReason !== "tool_use" || !calls.length) {
        // Before accepting the answer: does it claim files were saved that never were?
        const answer = result.message.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
        const claim = result.stopReason === "end_turn" && turn + 1 < maxTurns ? guard.checkAnswer(answer) : undefined;
        if (claim) {
          caught(claim);
          tell(claim.hint);
          continue;
        }
        opts.emit({ type: "done", stopReason: result.stopReason });
        return finish(result.stopReason);
      }
      if (isFinite(lim.maxCostUsd) && spent >= lim.maxCostUsd) {
        opts.emit({ type: "error", error: `${who} reached its budget of $${lim.maxCostUsd} for one run and stopped.` });
        opts.emit({ type: "done", stopReason: "max_tokens" });
        return finish("max_tokens");
      }

      // Run all calls from this turn, then return every result in one user message.
      const results = await Promise.all(
        calls.map(async (c): Promise<Part> => {
          opts.emit({ type: "tool_call", id: c.id, name: c.name, input: c.input });
          const tool = tools.get(c.name);
          const change = tool ? proposedChange(this.workspace, c.name, c.input) : undefined;
          const started = Date.now();
          let content: string;
          let isError = false;
          let decision: AuditDecision = "auto";
          let ran = false;
          const blocked: GuardNote | undefined = wrapUp ? { kind: "wrap_up", text: `Skipped ${c.name}: asked for a final answer.`, hint: Guard.wrapUpHint } : guard.beforeCall(c.name, c.input);
          if (blocked) {
            caught(blocked);
            content = blocked.hint;
            isError = true;
            decision = "denied";
          } else if (opts.signal?.aborted) {
            content = "Stopped by the user before this ran.";
            isError = true;
            decision = "denied";
          } else if (!tool) {
            content = `Unknown tool: ${c.name}`;
            isError = true;
            decision = "denied";
          } else {
            // Hooks run before the permission gate, so a pre_tool hook can deny what the template allows.
            const pre = await this.fireHooks("pre_tool", { tool: c.name, input: c.input }, { emit: opts.emit, sessionId: opts.sessionId, model: `${mc.provider}/${mc.id}`, signal: opts.signal });
            const hookDeny = pre.find((h) => h.decision === "deny");
            const hookAsk = pre.some((h) => h.decision === "ask");
            const planDenied = planActive ? planDenial(c.name, tool.policy) : undefined;
            if (hookDeny) {
              content = `Blocked by a pre_tool hook: ${hookDeny.reason ?? "denied"}`;
              isError = true;
              decision = "denied";
            } else if (planDenied) {
              content = planDenied;
              isError = true;
              decision = "denied";
            } else if (levelPolicy(this.permissions.level, c.name, tool.policy) === "deny") {
              content = `Not allowed: ${c.name} would change something, and permissions are set to read only. Say what you would have done instead.`;
              isError = true;
              decision = "denied";
            } else if ((levelPolicy(this.permissions.level, c.name, tool.policy) === "ask" || hookAsk) && !(await this.ask(c, opts, change))) {
              content = "The user declined this action.";
              isError = true;
              decision = "declined";
            } else {
              ran = true;
              if (tool.policy === "ask" && levelPolicy(this.permissions.level, c.name, tool.policy) === "ask") decision = "approved";
              try {
                if (opts.sessionId && (c.name === "write_file" || c.name === "edit_file") && typeof c.input.path === "string") {
                  try {
                    this.checkpoints.record(opts.sessionId, this.workspace, c.input.path, messages.length - 1);
                  } catch {
                    /* the tool reports a bad path itself */
                  }
                }
                content = await tool.run(c.input, { workspace: this.workspace, signal: opts.signal, emit: opts.emit, sandbox: this.sandbox, dataDir: this.dataDir, sessionId: opts.sessionId, callId: c.id, messageIndex: messages.length - 1 });
              } catch (e) {
                content = `Error: ${(e as Error).message}`;
                isError = true;
              }
              // The plan shown in the rail and the approved plan's progress are one source.
              if (!isError && c.name === "update_plan" && opts.plan && Array.isArray(c.input.steps)) {
                const steps = c.input.steps
                  .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
                  .map((s) => ({ step: String(s.step ?? "").trim(), status: s.status === "done" || s.status === "in_progress" ? s.status : "pending" }) as const)
                  .filter((s) => s.step);
                if (steps.length) opts.plan.steps = steps;
              }
            }
          }
          if (ran) {
            // Post hooks are observers: their decisions are recorded but cannot rewrite the result.
            const after = { tool: c.name, input: c.input, result: content, summary: content.slice(0, 300) };
            await this.fireHooks("post_tool", after, { emit: opts.emit, sessionId: opts.sessionId, model: `${mc.provider}/${mc.id}`, signal: opts.signal });
            // Only a write that actually succeeded, to a path inside the workspace, is a post_edit.
            if (!isError && (c.name === "write_file" || c.name === "edit_file") && typeof c.input.path === "string") {
              try {
                const rel = path.relative(this.workspace, confine(this.workspace, c.input.path)).split(path.sep).join("/");
                await this.fireHooks("post_edit", { ...after, path: rel }, { emit: opts.emit, sessionId: opts.sessionId, model: `${mc.provider}/${mc.id}`, signal: opts.signal });
              } catch {
                /* a refused path never reaches the hook */
              }
            }
          }
          this.audit.append({
            ts: new Date().toISOString(),
            session: opts.sessionId,
            template: this.template.id,
            model: `${mc.provider}/${mc.id}`,
            tool: c.name,
            input: redact(c.input),
            decision,
            ok: !isError,
            ms: Date.now() - started,
            summary: content.slice(0, 300),
          });
          if (!blocked) {
            const checked = guard.afterResult(c.name, c.input, content, isError);
            caught(checked.note);
            content = checked.content;
          }
          opts.emit({ type: "tool_result", id: c.id, name: c.name, content, isError });
          return { type: "tool_result", id: c.id, content, isError };
        }),
      );
      if (opts.signal?.aborted) {
        // Keep the transcript valid (every call has a result), then end the run.
        messages.push({ role: "user", content: results });
        opts.emit({ type: "message", message: messages[messages.length - 1] });
        stopIfAsked();
      }
      const stalled = guard.afterTurn();
      caught(stalled);
      if (guard.wrapUp && !wrapUp) {
        opts.emit({ type: "guard", kind: "wrap_up", text: "Too many corrections; asking for a final answer without tools." });
      }
      const extra = [stalled?.hint, guard.wrapUp && !wrapUp ? Guard.wrapUpHint : undefined].filter(Boolean).join("\n\n");
      const userMsg: Message = { role: "user", content: extra ? [...results, { type: "text", text: `[guard] ${extra}`, hidden: true }] : results };
      messages.push(userMsg);
      opts.emit({ type: "message", message: userMsg });
      if (submittedPlan) {
        opts.emit({ type: "done", stopReason: "end_turn" });
        return finish("end_turn");
      }
    }
    } catch (e) {
      await finish("error");
      throw e;
    }
    opts.emit({ type: "done", stopReason: "max_tokens" });
    return finish("max_tokens");
  }

  /** Start a goal: the user turn that carries it. */
  goalMessage(goal: Goal): Message {
    return goalMessage(goal);
  }

  /**
   * Goal mode driver. Calls the agent loop once per round until the assistant reports the goal complete (after a
   * check of its work), reports it is blocked, goes quiet (it is probably asking something), or runs out of
   * rounds or time. Approvals, the guard and the audit log apply in every round as usual. `messages` is the chat
   * so far, ending with the goal message (or the person's reply when a blocked goal resumes).
   */
  async runGoal(messages: Message[], goal: Goal, opts: Omit<RunOptions, "goal">): Promise<Goal> {
    const out = opts.emit;
    const touch = () => {
      goal.updatedAt = new Date().toISOString();
      out({ type: "goal", goal: structuredClone(goal) });
    };
    // Context state has to survive across rounds: each run() starts from these values.
    const context = { used: opts.contextUsed, compaction: opts.compaction };
    // One "done" for the whole goal, not one per round.
    const emit = (e: AgentEvent) => {
      if (e.type === "done") return;
      if (e.type === "plan") goal.steps = e.steps;
      if (e.type === "usage" && !e.sub && e.inputTokens && e.inputTokens > 0) context.used = e.inputTokens;
      if (e.type === "compaction") context.compaction = { cut: e.from, summary: e.summary ?? "", tokensAfter: e.tokensAfter };
      out(e);
      if (e.type === "plan") touch();
    };
    const push = (m: Message) => {
      messages.push(m);
      out({ type: "message", message: m });
    };
    goal.status = "active";
    goal.blocker = undefined;
    goal.endedAt = undefined;
    goal.report = undefined;
    const started = Date.now();
    let quiet = 0;
    let rejected = 0;
    touch();
    while ((goal.status as GoalStatus) === "active") {
      if (goal.round >= goal.maxRounds || Date.now() - started > goal.maxMinutes * 60_000) {
        goal.status = "limit";
        goal.blocker = goal.round >= goal.maxRounds ? `Stopped after ${goal.round} rounds. Reply to let it carry on.` : `Stopped after ${goal.maxMinutes} minutes. Reply to let it carry on.`;
        break;
      }
      goal.round++;
      touch();
      const before = messages.length;
      try {
        await this.run(messages, { ...opts, emit, goal, contextUsed: context.used, compaction: context.compaction });
      } catch (e) {
        if (opts.signal?.aborted) goal.status = "stopped";
        else {
          goal.status = "blocked";
          goal.blocker = (e as Error).message;
          out({ type: "error", error: goal.blocker });
        }
        break;
      }
      if (opts.signal?.aborted) {
        goal.status = "stopped";
        break;
      }
      const report = goal.report as Goal["report"];
      goal.report = undefined;
      if (report?.status === "blocked") {
        goal.status = "blocked";
        goal.blocker = report.summary || "It needs something from you.";
        break;
      }
      if (report) {
        const check = await this.checkGoal(goal, messages, report.summary, opts.signal);
        goal.checks.push(check);
        if (check.ok || rejected >= 2) {
          goal.status = "done";
          goal.summary = report.summary;
          if (!check.ok) goal.checks.push({ at: new Date().toISOString(), ok: false, text: "Closed with open issues after two checks." });
          break;
        }
        rejected++;
        out({ type: "notice", text: `Goal check: not finished yet. ${check.text}` });
        push(hiddenTurn(`[goal check] Your report was checked and the goal is not finished yet: ${check.text}\nFix this, then call goal_report again.`));
        touch();
        continue;
      }
      // The assistant stopped without reporting. Did it do anything this round, or is it waiting on the person?
      const worked = messages.slice(before).some((m) => m.content.some((p) => p.type === "tool_call" && p.name !== "update_plan" && !p.name.startsWith("goal_")));
      quiet = worked ? 0 : quiet + 1;
      const lastText = [...messages].reverse().find((m) => m.role === "assistant")?.content.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim() ?? "";
      // A round with no tool use that ends in a question is the assistant asking the person; two quiet rounds in a row mean it is stuck.
      if (!worked && (lastText.endsWith("?") || quiet >= 2)) {
        goal.status = "blocked";
        goal.blocker = lastText.slice(0, 600) || "It stopped without finishing.";
        break;
      }
      push(hiddenTurn(continueText(goal)));
    }
    goal.endedAt = (goal.status as GoalStatus) === "active" ? undefined : new Date().toISOString();
    touch();
    out({ type: "done", stopReason: "end_turn" });
    return goal;
  }

  /**
   * Check a "complete" report before believing it. Cheap, mostly mechanical: open plan steps, files the summary
   * says it wrote (the guard's claim check), then one short model call comparing the summary to the criteria.
   * A failed model call never blocks a goal; the mechanical checks still apply.
   */
  async checkGoal(goal: Goal, messages: Message[], summary: string, signal?: AbortSignal): Promise<{ at: string; ok: boolean; text: string }> {
    const at = new Date().toISOString();
    const fail = (text: string) => ({ at, ok: false, text });
    if (!summary.trim()) return fail("The report has no summary. Say what was done and where the results are.");
    const open = goal.steps.filter((s) => s.status !== "done");
    if (open.length) return fail(`These plan steps are not done: ${open.map((s) => s.step).join("; ")}. Finish them, or update the plan if they are no longer needed.`);
    const claim = new Guard(this.workspace, [], this.guardSettings).checkAnswer(summary);
    if (claim) return fail(claim.hint);
    if (!goal.criteria.length) return { at, ok: true, text: "No criteria were set; plan and files checked." };
    try {
      const text = (m: Message) => m.content.map((p) => (p.type === "text" && !p.hidden ? p.text : p.type === "tool_call" ? `[called ${p.name} ${JSON.stringify(p.input).slice(0, 160)}]` : p.type === "tool_result" ? `[result ${p.content.slice(0, 200)}]` : "")).join(" ").trim();
      const recent = messages.slice(-14).map((m) => `${m.role === "user" ? "Tool/user" : "Assistant"}: ${text(m)}`).join("\n").slice(-6000);
      const raw = await this.complete(
        "You check whether an assistant really finished a task. Be strict but fair: judge only from the evidence shown. Reply with JSON only.",
        `Goal: ${goal.text}\n\nCriteria:\n${goal.criteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}\n\nThe assistant's closing summary:\n${summary}\n\nRecent activity:\n${recent}\n\nIs every criterion met, according to the activity and not just the summary's claims? Reply {"met":true} or {"met":false,"missing":["what is not shown to be done", ...]}.`,
        { quality: true, maxTokens: 400, signal },
      );
      const m = raw.match(/\{[\s\S]*\}/);
      const v = m ? (JSON.parse(m[0]) as { met?: unknown; missing?: unknown }) : undefined;
      if (v && v.met === false) {
        const missing = (Array.isArray(v.missing) ? v.missing : []).map(String).filter(Boolean);
        return fail(missing.length ? `Not shown to be done: ${missing.join("; ")}.` : "Some criteria are not shown to be met.");
      }
    } catch {
      /* the checker is a second opinion, never a gate */
    }
    return { at, ok: true, text: "Every criterion checked." };
  }

  /** Images go to the model as data, read fresh from the workspace; a model without vision gets a note instead. */
  private withImages(messages: Message[], mc: ModelConfig): Message[] {
    if (!messages.some((m) => m.content.some((p) => p.type === "image"))) return messages;
    return messages.map((m) =>
      m.content.some((p) => p.type === "image")
        ? {
            ...m,
            content: m.content.map((p): Part => {
              if (p.type !== "image") return p;
              if (mc.vision === false) return { type: "text", text: `[image ${p.path} attached; this model cannot see images]` };
              try {
                const full = path.resolve(this.workspace, p.path);
                if (!full.startsWith(path.resolve(this.workspace) + path.sep) || fs.statSync(full).size > 5 * 1024 * 1024) throw new Error("too large");
                return { ...p, data: fs.readFileSync(full).toString("base64") };
              } catch {
                return { type: "text", text: `[image ${p.path} could not be read]` };
              }
            }),
          }
        : m,
    );
  }

  private ask(c: { id: string; name: string; input: Record<string, unknown> }, opts: { emit: (e: AgentEvent) => void; approve: ApprovalHandler; signal?: AbortSignal }, change?: ProposedChange) {
    if (opts.signal?.aborted) return Promise.resolve(false);
    opts.emit({ type: "approval_required", id: c.id, name: c.name, input: c.input, change });
    return opts.approve(c).then((ok) => ok && !opts.signal?.aborted);
  }
}

/** Headers for a provider; the Enclave OS gateway's agent name and data class can be set per run from the environment. */
export function providerHeaders(id: string, base?: Record<string, string>): Record<string, string> | undefined {
  if (id !== "enclave-os") return base;
  const h = { ...base };
  if (process.env.ENCLAVE_AGENT) h["X-Enclave-Agent"] = process.env.ENCLAVE_AGENT;
  if (process.env.ENCLAVE_DATA_CLASS) h["X-Enclave-Data-Class"] = process.env.ENCLAVE_DATA_CLASS;
  return h;
}

export interface RunOptions {
  model?: string;
  emit: (e: AgentEvent) => void;
  approve: ApprovalHandler;
  signal?: AbortSignal;
  sessionId?: string;
  project?: string;
  thinking?: ThinkingLevel;
  /** A custom agent to run as. */
  agent?: string;
  /** Goal mode: this run is one round of working toward the goal. */
  goal?: Goal;
  /** Plan mode: read-only while drafting or in review, then normal permissions once approved. */
  plan?: PlanDraft;
  /** A summary the chat already has, so a manual compaction also applies to later runs. */
  compaction?: { cut: number; summary: string; tokensAfter?: number };
  /** The provider's input count for this chat's last request; automatic compaction uses it as a floor. */
  contextUsed?: number;
  /** How deep in a chain of agents calling agents this run is (max 3). */
  depth?: number;
  /** Tools and policies of the agent that called this one: a ceiling it cannot rise above. */
  ceiling?: Map<string, ToolPolicy>;
  /** Subagent runs: only these tools, never these tools, tighter limits, and what the request's subagents share. */
  allow?: Set<string>;
  exclude?: Set<string>;
  limits?: { maxTurns?: number; maxMinutes?: number; maxCostUsd?: number };
  budget?: SubagentBudget;
  /** This run is a subagent: its label, type and instructions. */
  subagent?: { label: string; kind: string; brief: string; noSpawn?: boolean };
}

/** The memory tool's behaviour over a given memory file (shared, or an agent's own). */
function memoryTool(memory: MemoryLike, folder: string): Pick<Tool, "run"> {
  return {
    run: async (input) => {
      if (input.action === "add") {
        const scope = input.scope === "folder" ? "folder" : "global";
        return memory.add(String(input.text ?? ""), { scope, folder, source: "assistant" }), scope === "folder" ? "Saved to memory for this folder." : "Saved to memory.";
      }
      if (input.action === "remove") return `Removed ${memory.remove(String(input.text ?? ""))} item(s).`;
      return memory.items(folder).map((i) => `- ${i}`).join("\n") || "Memory is empty.";
    },
  };
}

/**
 * The memory tool inside a project: facts about "the project or folder" go to the project's own memory (all of
 * them when the project is sealed), facts about the person go to the person's memory. Reads and removals see both.
 */
function projectMemoryTool(person: MemoryLike, project: MemoryLike, sealed: boolean, folder: string): Pick<Tool, "run"> {
  return {
    run: async (input) => {
      const text = String(input.text ?? "");
      if (input.action === "add") {
        if (input.scope === "folder" || sealed) return project.add(text, { source: "assistant" }), "Saved to this project's memory.";
        return person.add(text, { scope: "global", folder, source: "assistant" }), "Saved to memory.";
      }
      if (input.action === "remove") {
        let n = 0;
        for (const m of sealed ? [project] : [project, person])
          try {
            n += m.remove(text);
          } catch {
            /* not in this one */
          }
        if (!n) throw new Error(`no memory matches "${text}"`);
        return `Removed ${n} item(s).`;
      }
      const lines = [...project.items().map((i) => `- ${i} (this project)`), ...(sealed ? [] : person.items(folder).map((i) => `- ${i}`))];
      return lines.join("\n") || "Memory is empty.";
    },
  };
}

function knowledgeTool(store: AgentStore, id: string): Tool {
  return {
    spec: {
      name: "agent_knowledge",
      description: "Your own knowledge files: list them or read one (PDF, Word, Excel and PowerPoint become text).",
      inputSchema: { type: "object", properties: { action: { type: "string", enum: ["list", "read"] }, name: { type: "string" } }, required: ["action"], additionalProperties: false },
    },
    run: async (input) => {
      if (input.action === "read") {
        const t = await store.readFile(id, String(input.name ?? ""));
        return t.length > 100_000 ? t.slice(0, 100_000) + "\n… [truncated]" : t;
      }
      return store.files(id).map((f) => `${f.name}  ${Math.max(1, Math.round(f.size / 1024))} KB`).join("\n") || "No knowledge files.";
    },
  };
}
