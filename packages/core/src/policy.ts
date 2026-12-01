import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import type { AuditEntry } from "./audit.js";
import type { HarnessTemplate, ModelConfig, ToolPolicy } from "./template.js";

/**
 * The admin policy: a file IT puts on the machine that users cannot change. It can only make a
 * template stricter: lock the template, narrow the models, tighten tool approvals, switch off
 * skill writing, require the shell sandbox, and copy the audit log somewhere central.
 */
export interface AdminPolicy {
  /** Only this template may run. */
  template?: string;
  /** Or: only these templates. */
  templates?: string[];
  /** Allowed models as "provider/model"; `*` matches anything, e.g. "enclave-os/*". */
  models?: string[];
  /** Allowed provider ids. */
  providers?: string[];
  /** Only models marked `local: true` (or local providers). */
  localOnly?: boolean;
  /** Per-tool floor; "*" applies to every tool, including MCP tools. Can only tighten. */
  tools?: Record<string, ToolPolicy>;
  /** Allowed MCP server names; `false` turns off every MCP server. */
  mcp?: string[] | false;
  /** false turns off browser control. */
  browser?: boolean;
  /** false turns off team sharing on the local network. */
  sharing?: boolean;
  /** false: never check for updates (IT ships them). */
  updates?: boolean;
  /** Allowed built-in connectors (email, calendar, drive); `false` turns them all off. */
  connectors?: string[] | false;
  skills?: {
    /** false stops users and the assistant from creating, editing or deleting skills. */
    create?: boolean;
    /** false ignores skills from the user's and workspace folders; only the template's run. */
    userSkills?: boolean;
  };
  /** The workspace must be inside one of these folders. */
  workspaceRoots?: string[];
  /** Shell sandbox: "required" refuses run_shell when no sandbox is available. */
  sandbox?: "auto" | "required" | "off";
  /** Network inside sandboxed shell commands. */
  sandboxNetwork?: boolean;
  /** false turns off lifecycle hooks; { allow } restricts which events may run. */
  hooks?: boolean | { allow?: import("./hooks.js").HookEvent[] };
  /** Run command hooks through the shell sandbox. */
  hooksSandbox?: boolean;
  audit?: {
    /** Also append every entry to <dir>/<host>-YYYY-MM-DD.jsonl (e.g. a share collected by the SIEM). */
    dir?: string;
    /** Also POST every entry as JSON. Failed sends are kept and retried. */
    webhook?: string;
    headers?: Record<string, string>;
  };
  /** Shown to the user beside locked settings. */
  message?: string;
}

export interface LoadedPolicy extends AdminPolicy {
  source: string;
}

/** Where the machine-wide policy lives on each OS. Only admins can write these folders. */
export function systemPolicyPath(): string {
  switch (process.platform) {
    case "darwin":
      return "/Library/Application Support/Enclave/policy.yaml";
    case "win32":
      return path.join(process.env.ProgramData ?? "C:\\ProgramData", "Enclave", "policy.yaml");
    default:
      return "/etc/enclave/policy.yaml";
  }
}

/**
 * The policy in force, or undefined. The system file always wins; ENCLAVE_POLICY is read only when
 * there is none, for testing, so a user cannot point it elsewhere to escape the real one.
 * A policy that cannot be read is an error: it fails closed instead of running unmanaged.
 */
export function loadPolicy(file?: string): LoadedPolicy | undefined {
  const sys = systemPolicyPath();
  const f = file ?? (fs.existsSync(sys) ? sys : process.env.ENCLAVE_POLICY);
  if (!f || !fs.existsSync(f)) return undefined;
  let raw: unknown;
  try {
    raw = YAML.parse(fs.readFileSync(f, "utf8")) ?? {};
  } catch (e) {
    throw new Error(`The admin policy at ${f} could not be read: ${(e as Error).message}`);
  }
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`The admin policy at ${f} must be a YAML mapping`);
  const p = raw as AdminPolicy;
  for (const [k, v] of Object.entries(p.tools ?? {})) if (!RANK[v]) throw new Error(`The admin policy at ${f} has an unknown policy "${v}" for ${k}`);
  return { ...p, source: f };
}

const RANK: Record<ToolPolicy, number> = { allow: 1, ask: 2, deny: 3 };
/** The stricter of two policies. */
export const stricter = (a: ToolPolicy, b?: ToolPolicy): ToolPolicy => (b && RANK[b] > RANK[a] ? b : a);

const glob = (pattern: string) => new RegExp("^" + pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "i");

export function templateAllowed(p: AdminPolicy | undefined, id: string): boolean {
  if (!p) return true;
  if (p.template) return p.template === id;
  return !p.templates || p.templates.includes(id);
}

export function modelAllowed(p: AdminPolicy | undefined, m: ModelConfig, template?: HarnessTemplate): boolean {
  if (!p) return true;
  if (p.providers && !p.providers.includes(m.provider)) return false;
  if (p.models && !p.models.some((g) => glob(g).test(`${m.provider}/${m.id}`))) return false;
  if (p.localOnly) {
    const listed = template?.models.find((x) => x.provider === m.provider && x.id === m.id);
    const localProvider = ["ollama", "lmstudio", "llamacpp", "enclave-os"].includes(m.provider);
    if (!(m.local || listed?.local || localProvider)) return false;
  }
  return true;
}

/** The policy a tool ends up with: the template's, raised to the admin floor. */
export function toolPolicy(p: AdminPolicy | undefined, name: string, base: ToolPolicy): ToolPolicy {
  if (!p) return base;
  let out = stricter(base, p.tools?.["*"]);
  out = stricter(out, p.tools?.[name]);
  if (name === "save_skill" && p.skills?.create === false) out = "deny";
  if (name === "run_shell" && p.sandbox === "required" && process.platform === "win32") out = "deny";
  return out;
}

/** A copy of the template narrowed to what the policy allows. Throws when nothing usable is left. */
export function applyPolicy(t: HarnessTemplate, p: AdminPolicy | undefined): HarnessTemplate {
  if (!p) return t;
  if (!templateAllowed(p, t.id)) throw new Error(`Your organisation's policy does not allow the "${t.id}" template${p.template ? `; use "${p.template}"` : ""}.`);
  const models = t.models.filter((m) => modelAllowed(p, m, t));
  if (!models.length) throw new Error(`Your organisation's policy allows none of the models in the "${t.id}" template.`);
  const def = models.find((m) => m.id === t.defaultModel || `${m.provider}/${m.id}` === t.defaultModel) ?? models[0];
  const tools: Record<string, ToolPolicy> = {};
  for (const [k, v] of Object.entries(t.tools)) tools[k] = toolPolicy(p, k, v);
  const mcp = p.mcp === false ? {} : Object.fromEntries(Object.entries(t.mcp).filter(([k]) => !p.mcp || p.mcp.includes(k)));
  return { ...t, models, defaultModel: def.id, tools, mcp };
}

export function connectorAllowed(p: AdminPolicy | undefined, name: string): boolean {
  if (!p || p.connectors === undefined) return true;
  return p.connectors !== false && p.connectors.includes(name);
}

/** Checks the workspace against workspaceRoots. */
export function workspaceAllowed(p: AdminPolicy | undefined, workspace: string): boolean {
  if (!p?.workspaceRoots?.length) return true;
  const w = path.resolve(workspace);
  return p.workspaceRoots.some((r) => {
    const root = path.resolve(r.replace(/^~(?=$|[\\/])/, os.homedir()));
    const rel = path.relative(root, w);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

/** What the settings screen shows as locked. */
export function policySummary(p: LoadedPolicy | undefined) {
  if (!p) return undefined;
  return {
    source: p.source,
    message: p.message,
    template: p.template ?? (p.templates ? p.templates.join(", ") : undefined),
    models: p.models?.join(", ") ?? p.providers?.join(", "),
    localOnly: !!p.localOnly,
    tools: p.tools,
    mcp: p.mcp === false ? "off" : p.mcp?.join(", "),
    sharing: p.sharing === false ? "off" : undefined,
    updates: p.updates === false ? "off" : undefined,
    browser: p.browser === false ? "off" : undefined,
    connectors: p.connectors === false ? "off" : p.connectors?.join(", "),
    skillsLocked: p.skills?.create === false,
    userSkills: p.skills?.userSkills !== false,
    workspaceRoots: p.workspaceRoots,
    sandbox: p.sandbox,
    hooks: p.hooks === false ? "off" : p.hooks && typeof p.hooks === "object" ? `only ${p.hooks.allow?.join(", ") ?? "none"}` : undefined,
    hooksSandbox: p.hooksSandbox ? "on" : undefined,
    auditExport: [p.audit?.dir && `folder ${p.audit.dir}`, p.audit?.webhook && `webhook ${new URL(p.audit.webhook).host}`].filter(Boolean).join(" and ") || undefined,
  };
}

/**
 * Copies audit entries to the places the policy names. A folder gets the same JSON lines; a webhook
 * gets one POST per entry. Webhook sends that fail are kept in <dataDir>/audit/outbox.jsonl and
 * sent before the next entry.
 */
export function auditExporter(p: AdminPolicy | undefined, dataDir: string): ((e: AuditEntry) => void) | undefined {
  const a = p?.audit;
  if (!a?.dir && !a?.webhook) return undefined;
  const host = os.hostname();
  let user = "";
  try {
    user = os.userInfo().username;
  } catch {
    /* no passwd entry */
  }
  const outbox = path.join(dataDir, "audit", "outbox.jsonl");
  let sending = Promise.resolve();
  const post = async (lines: string[]) => {
    for (let i = 0; i < lines.length; i++) {
      try {
        const r = await fetch(a.webhook!, { method: "POST", headers: { "content-type": "application/json", ...(a.headers ?? {}) }, body: lines[i], signal: AbortSignal.timeout(10000) });
        if (!r.ok) throw new Error(String(r.status));
      } catch {
        fs.mkdirSync(path.dirname(outbox), { recursive: true });
        fs.appendFileSync(outbox, lines.slice(i).join("\n") + "\n");
        return;
      }
    }
  };
  return (e) => {
    const line = JSON.stringify({ ...e, host, user });
    if (a.dir) {
      try {
        fs.mkdirSync(a.dir, { recursive: true });
        fs.appendFileSync(path.join(a.dir, `${host}-${e.ts.slice(0, 10)}.jsonl`), line + "\n");
      } catch {
        /* the share may be offline; the local log still has it */
      }
    }
    if (a.webhook) {
      sending = sending.then(() => {
        let queued: string[] = [];
        try {
          queued = fs.readFileSync(outbox, "utf8").split("\n").filter(Boolean);
          fs.rmSync(outbox);
        } catch {
          /* empty outbox */
        }
        return post([...queued, line]);
      });
    }
  };
}
