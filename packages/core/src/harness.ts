import path from "node:path";
import { AnthropicProvider } from "./providers/anthropic.js";
import { OpenAICompatProvider } from "./providers/openai-compat.js";
import { BUILTIN_TOOLS, skillTool, type Tool } from "./tools/builtin.js";
import { McpManager } from "./tools/mcp.js";
import { loadSkills, type HarnessTemplate, type ModelConfig, type Skill, type ToolPolicy } from "./template.js";
import type { AgentEvent, Message, Part, Provider, StopReason } from "./types.js";

export type ApprovalHandler = (call: { id: string; name: string; input: Record<string, unknown> }) => Promise<boolean>;

export interface HarnessOptions {
  /** Overrides the template's workspace folder. */
  workspace?: string;
  /** API keys by provider id or env var name, e.g. from the user's config file. */
  keys?: Record<string, string>;
}

interface RegisteredTool extends Tool {
  policy: ToolPolicy;
}

/** A loaded template, ready to run conversations. One per open template in the CLI or GUI. */
export class Harness {
  readonly providers = new Map<string, Provider>();
  readonly tools = new Map<string, RegisteredTool>();
  readonly skills: Skill[];
  readonly workspace: string;
  private mcp = new McpManager();

  private constructor(readonly template: HarnessTemplate, opts: HarnessOptions) {
    this.workspace = path.resolve(opts.workspace ?? template.workspace ?? process.cwd());
    this.skills = loadSkills(template.skills);
    for (const [id, cfg] of Object.entries(template.providers)) {
      const apiKey =
        opts.keys?.[id] ?? (cfg.apiKeyEnv ? opts.keys?.[cfg.apiKeyEnv] ?? process.env[cfg.apiKeyEnv] : undefined) ?? cfg.apiKey;
      this.providers.set(
        id,
        cfg.type === "anthropic"
          ? new AnthropicProvider(id, { apiKey, baseURL: cfg.baseURL, effort: cfg.effort, fallbacks: cfg.fallbacks })
          : new OpenAICompatProvider(id, { apiKey, baseURL: cfg.baseURL, headers: cfg.headers }),
      );
    }
    for (const [name, policy] of Object.entries(template.tools)) {
      const t = BUILTIN_TOOLS[name];
      if (t && policy !== "deny") this.tools.set(name, { ...t, policy });
    }
    if (this.skills.length) this.tools.set("load_skill", { ...skillTool(this.skills), policy: "allow" });
  }

  static async create(template: HarnessTemplate, opts: HarnessOptions = {}): Promise<Harness> {
    const h = new Harness(template, opts);
    for (const t of await h.mcp.connect(template.mcp)) if (t.policy !== "deny") h.tools.set(t.spec.name, t);
    return h;
  }

  get mcpErrors() {
    return this.mcp.errors;
  }

  async close() {
    await this.mcp.close();
  }

  model(id?: string): ModelConfig {
    const want = id ?? this.template.defaultModel;
    const m = this.template.models.find((x) => x.id === want || `${x.provider}/${x.id}` === want);
    if (m) return m;
    // Allow ad-hoc "provider/model" references not listed in the template.
    const slash = want.indexOf("/");
    if (slash > 0 && this.providers.has(want.slice(0, slash))) return { id: want.slice(slash + 1), provider: want.slice(0, slash) };
    throw new Error(`Unknown model: ${want}`);
  }

  systemPrompt(): string {
    let s = this.template.system.trim();
    s += `\n\nWorkspace folder: ${this.workspace}\nOperating system: ${process.platform}\nToday's date: ${new Date().toISOString().slice(0, 10)}`;
    if (this.skills.length) {
      s += "\n\nSkills available (call load_skill to read one before following it):\n";
      s += this.skills.map((k) => `- ${k.name}: ${k.description}`).join("\n");
    }
    return s;
  }

  /**
   * Run the agent loop from the given history until the model stops calling tools.
   * Appends new messages to `messages` in place and streams events to `emit`.
   */
  async run(
    messages: Message[],
    opts: { model?: string; emit: (e: AgentEvent) => void; approve: ApprovalHandler; signal?: AbortSignal },
  ): Promise<StopReason> {
    const mc = this.model(opts.model);
    const provider = this.providers.get(mc.provider);
    if (!provider) throw new Error(`Provider not configured: ${mc.provider}`);
    const specs = [...this.tools.values()].map((t) => t.spec);
    const system = this.systemPrompt();

    for (let turn = 0; turn < (this.template.maxTurns ?? 50); turn++) {
      opts.emit({ type: "turn_start" });
      const result = await provider.generate({
        model: mc.id,
        system,
        messages,
        tools: specs,
        maxTokens: mc.maxTokens,
        signal: opts.signal,
        onEvent: (e) => opts.emit(e),
      });
      messages.push(result.message);
      opts.emit({ type: "message", message: result.message });

      const calls = result.message.content.filter((p): p is Extract<Part, { type: "tool_call" }> => p.type === "tool_call");
      if (result.stopReason !== "tool_use" || !calls.length) {
        opts.emit({ type: "done", stopReason: result.stopReason });
        return result.stopReason;
      }

      // Run all calls from this turn, then return every result in one user message.
      const results = await Promise.all(
        calls.map(async (c): Promise<Part> => {
          opts.emit({ type: "tool_call", id: c.id, name: c.name, input: c.input });
          const tool = this.tools.get(c.name);
          let content: string;
          let isError = false;
          if (!tool) {
            content = `Unknown tool: ${c.name}`;
            isError = true;
          } else if (tool.policy === "ask" && !(await this.ask(c, opts))) {
            content = "The user declined this action.";
            isError = true;
          } else {
            try {
              content = await tool.run(c.input, { workspace: this.workspace, signal: opts.signal });
            } catch (e) {
              content = `Error: ${(e as Error).message}`;
              isError = true;
            }
          }
          opts.emit({ type: "tool_result", id: c.id, name: c.name, content, isError });
          return { type: "tool_result", id: c.id, content, isError };
        }),
      );
      const userMsg: Message = { role: "user", content: results };
      messages.push(userMsg);
      opts.emit({ type: "message", message: userMsg });
    }
    opts.emit({ type: "done", stopReason: "max_tokens" });
    return "max_tokens";
  }

  private ask(c: { id: string; name: string; input: Record<string, unknown> }, opts: { emit: (e: AgentEvent) => void; approve: ApprovalHandler }) {
    opts.emit({ type: "approval_required", id: c.id, name: c.name, input: c.input });
    return opts.approve(c);
  }
}
