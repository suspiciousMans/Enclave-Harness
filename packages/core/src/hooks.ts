import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import YAML from "yaml";
import type { AdminPolicy } from "./policy.js";
import type { SandboxSettings } from "./sandbox.js";
import { sandboxCommand } from "./sandbox.js";

/**
 * Lifecycle hooks: configuration-owned code that runs at fixed points in a run, so behaviour
 * does not depend on what the model decides. Hooks are trusted at the same level as the
 * template: their commands never come from model output, and only pre_tool can block.
 */
export type HookEvent = "session_start" | "pre_tool" | "post_tool" | "post_edit" | "stop" | "pre_compact";
export const HOOK_EVENTS: HookEvent[] = ["session_start", "pre_tool", "post_tool", "post_edit", "stop", "pre_compact"];
export type HookType = "command" | "http" | "prompt";
export type HookDecision = "allow" | "deny" | "ask";

export interface HookConfig {
  event: HookEvent;
  /** Only these tools; default every tool. */
  tools?: string[];
  type?: HookType;
  command?: string;
  url?: string;
  /** Clamped to 100..30000 ms. */
  timeoutMs?: number;
}

export interface HookPayload {
  event: HookEvent;
  sessionId?: string;
  workspace: string;
  model: string;
  tool?: string;
  input?: Record<string, unknown>;
  path?: string;
  result?: string;
  summary?: string;
  stopReason?: string;
  at: string;
}

export interface HookOutcome {
  event: HookEvent;
  type: HookType;
  decision: HookDecision;
  reason?: string;
  ok: boolean;
  ms: number;
  /** Captured stdout/stderr or the prompt model's answer, truncated to 8 KB. */
  output?: string;
  error?: string;
}

const MAX_PER_EVENT = 20;
const MAX_OUTPUT = 8 * 1024;
const MAX_CAPTURE = 64 * 1024;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const clip = (s: string) => (s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) + "… [truncated]" : s);

/** Validate hooks from a template or the user's hooks.yaml. Unknown events or types throw with the index. */
export function cleanHooks(raw: unknown, source = "hooks"): HookConfig[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`${source} must be a list of hooks`);
  const out: HookConfig[] = [];
  const perEvent = new Map<HookEvent, number>();
  raw.forEach((h, i) => {
    if (!isObj(h)) throw new Error(`${source}[${i}] must be a mapping`);
    const event = h.event;
    if (!HOOK_EVENTS.includes(event as HookEvent)) throw new Error(`${source}[${i}] has unknown event "${String(event)}"; use ${HOOK_EVENTS.join(", ")}`);
    const n = (perEvent.get(event as HookEvent) ?? 0) + 1;
    if (n > MAX_PER_EVENT) throw new Error(`${source} has more than ${MAX_PER_EVENT} ${String(event)} hooks`);
    perEvent.set(event as HookEvent, n);
    const type = (h.type ?? "command") as HookType;
    if (!["command", "http", "prompt"].includes(type)) throw new Error(`${source}[${i}] has unknown type "${String(h.type)}"; use command, http or prompt`);
    if (type === "command" && (typeof h.command !== "string" || !h.command.trim()))
      throw new Error(`${source}[${i}] (${String(event)}) needs a command`);
    if (type === "http") {
      if (typeof h.url !== "string") throw new Error(`${source}[${i}] (${String(event)}) needs a url`);
      let u: URL;
      try {
        u = new URL(h.url);
      } catch {
        throw new Error(`${source}[${i}] has an invalid url: ${h.url}`);
      }
      if (!/^https?:$/.test(u.protocol)) throw new Error(`${source}[${i}] url must be http(s)`);
    }
    if (h.tools !== undefined && (!Array.isArray(h.tools) || h.tools.some((t) => typeof t !== "string")))
      throw new Error(`${source}[${i}].tools must be a list of tool names`);
    const timeoutMs = typeof h.timeoutMs === "number" && Number.isFinite(h.timeoutMs) ? Math.min(30000, Math.max(100, Math.round(h.timeoutMs))) : undefined;
    out.push({
      event: event as HookEvent,
      ...(Array.isArray(h.tools) && h.tools.length ? { tools: h.tools.map(String) } : {}),
      type,
      ...(type === "command" ? { command: String(h.command) } : {}),
      ...(type === "http" ? { url: String(h.url) } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  });
  return out;
}

/** User-level hooks: `<data>/hooks.yaml`, merged after the template's hooks. */
export function readUserHooks(dataDir: string): HookConfig[] {
  const file = path.join(dataDir, "hooks.yaml");
  if (!fs.existsSync(file)) return [];
  let raw: unknown;
  try {
    raw = YAML.parse(fs.readFileSync(file, "utf8")) ?? [];
  } catch (e) {
    throw new Error(`Your hooks file at ${file} could not be read: ${(e as Error).message}`);
  }
  // Accept either a bare list or `hooks:` in the file.
  return cleanHooks(isObj(raw) && "hooks" in raw ? raw.hooks : raw, file);
}

/** Whether the admin policy allows an event at all. */
export function hookAllowed(policy: AdminPolicy | undefined, event: HookEvent): boolean {
  const h = policy?.hooks;
  if (h === false) return false;
  if (h && typeof h === "object" && Array.isArray(h.allow)) return h.allow.includes(event);
  return true;
}

/** Hooks in effect for a run: the template's, then the user's, narrowed by the admin policy. */
export function resolveHooks(templateHooks: HookConfig[], userHooks: HookConfig[], policy: AdminPolicy | undefined): HookConfig[] {
  return [...templateHooks, ...userHooks].filter((h) => hookAllowed(policy, h.event));
}

interface RunnerOptions {
  workspace: string;
  sessionId?: string;
  model: string;
  dataDir?: string;
  policy?: AdminPolicy;
  sandbox?: SandboxSettings;
  signal?: AbortSignal;
  /** Used by prompt hooks: one plain question to the routed small model. */
  complete?: (system: string, prompt: string, signal?: AbortSignal) => Promise<string>;
}

const isHookDecision = (x: unknown): x is HookDecision => x === "allow" || x === "deny" || x === "ask";

/** Run the configured hooks for one event. Never throws: a broken hook is a warning, not a stopped run. */
export class HookRunner {
  constructor(private readonly hooks: HookConfig[], private readonly opts: RunnerOptions) {}

  async run(event: HookEvent, payload: Omit<HookPayload, "event" | "workspace" | "model" | "at">): Promise<HookOutcome[]> {
    if (!hookAllowed(this.opts.policy, event)) return [];
    const matching = this.hooks.filter((h) => h.event === event && (!h.tools?.length || (!!payload.tool && h.tools.includes(payload.tool))));
    if (event === "post_edit" && !payload.path) return [];
    const full: HookPayload = { ...payload, event, workspace: this.opts.workspace, model: this.opts.model, at: new Date().toISOString() };
    const out: HookOutcome[] = [];
    for (const h of matching) out.push(await this.one(h, full));
    return out;
  }

  private async one(h: HookConfig, payload: HookPayload): Promise<HookOutcome> {
    const type = h.type ?? "command";
    const t0 = Date.now();
    const timeout = h.timeoutMs ?? 10000;
    const raw = (decision: HookDecision, ok: boolean, o: { reason?: string; output?: string; error?: string } = {}): HookOutcome => ({
      event: h.event,
      type,
      decision,
      ok,
      ms: Date.now() - t0,
      ...(o.reason ? { reason: clip(o.reason) } : {}),
      ...(o.output ? { output: clip(o.output) } : {}),
      ...(o.error ? { error: clip(o.error) } : {}),
    });
    if (type === "http") return this.http(h, payload, timeout, raw);
    if (type === "prompt") return this.prompt(h, payload, timeout, raw);
    return this.command(h, payload, timeout, raw);
  }

  private async command(
    h: HookConfig,
    payload: HookPayload,
    timeout: number,
    done: (decision: HookDecision, ok: boolean, o?: { reason?: string; output?: string; error?: string }) => HookOutcome,
  ): Promise<HookOutcome> {
    const command = h.command!;
    const sandboxed = !!this.opts.sandbox && this.opts.sandbox.mode !== "off";
    const shell = process.platform === "win32" ? "powershell.exe" : process.env.SHELL || "/bin/bash";
    // PowerShell exits 0 for a native command unless the script forwards its status.
    const script = process.platform === "win32" ? `${command}\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }` : command;
    const args =
      process.platform === "win32"
        ? ["-NoProfile", "-NonInteractive", "-Command", script]
        : [sandboxed ? "-c" : "-lc", command];
    let sb: ReturnType<typeof sandboxCommand> | undefined;
    try {
      sb = sandboxed
        ? sandboxCommand(shell, args, { workspace: this.opts.workspace, settings: this.opts.sandbox!, dataDir: this.opts.dataDir })
        : undefined;
    } catch (e) {
      return done("allow", false, { error: `sandbox refused the hook: ${(e as Error).message}` });
    }
    return await new Promise<HookOutcome>((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      const finish = (decision: HookDecision, ok: boolean, o?: { reason?: string; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.opts.signal?.removeEventListener("abort", onAbort);
        sb?.cleanup?.();
        const out = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
        resolve(done(decision, ok, { ...o, output: out || undefined }));
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(sb?.file ?? shell, sb?.args ?? args, {
          cwd: this.opts.workspace,
          env: {
            ...process.env,
            ENCLAVE_EVENT: payload.event,
            ...(this.opts.sessionId ? { ENCLAVE_SESSION: this.opts.sessionId } : {}),
            ENCLAVE_WORKSPACE: this.opts.workspace,
            ...(payload.tool ? { ENCLAVE_TOOL: payload.tool } : {}),
            ...(payload.path ? { ENCLAVE_FILE: payload.path } : {}),
          },
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (e) {
        return resolve(done("allow", false, { error: (e as Error).message }));
      }
      const onAbort = () => child.kill("SIGKILL");
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeout);
      if (this.opts.signal?.aborted) onAbort();
      else this.opts.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout?.on("data", (d) => {
        if (stdout.length < MAX_CAPTURE) stdout += String(d);
      });
      child.stderr?.on("data", (d) => {
        if (stderr.length < MAX_CAPTURE) stderr += String(d);
      });
      child.on("error", (e) => finish("allow", false, { error: e.message }));
      child.on("close", (code) => {
        if (timedOut) return finish("allow", false, { error: `timed out after ${timeout}ms` });
        const parsed = parseDecision(stdout);
        if (parsed) return finish(parsed.decision, true, { reason: parsed.reason });
        if (code === 2) return finish("deny", true, { reason: stderr.trim() || "denied by a pre_tool hook" });
        if (code === 0) return finish("allow", true);
        finish("allow", false, { error: `exited with code ${code ?? "unknown"}${stderr.trim() ? `: ${stderr.trim()}` : ""}` });
      });
      try {
        child.stdin?.end(JSON.stringify(payload));
      } catch {
        /* the command may not read stdin */
      }
    });
  }

  private async http(
    h: HookConfig,
    payload: HookPayload,
    timeout: number,
    done: (decision: HookDecision, ok: boolean, o?: { reason?: string; output?: string; error?: string }) => HookOutcome,
  ): Promise<HookOutcome> {
    try {
      const res = await fetch(h.url!, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(this.opts.signal ? [this.opts.signal] : [])]),
      });
      const text = await res.text();
      const parsed = parseDecision(text);
      if (!res.ok) return done("allow", false, { error: `HTTP ${res.status}`, output: text });
      if (parsed) return done(parsed.decision, true, { reason: parsed.reason, output: text });
      return done("allow", true, { output: text });
    } catch (e) {
      return done("allow", false, { error: (e as Error).message });
    }
  }

  private async prompt(
    h: HookConfig,
    payload: HookPayload,
    timeout: number,
    done: (decision: HookDecision, ok: boolean, o?: { reason?: string; output?: string; error?: string }) => HookOutcome,
  ): Promise<HookOutcome> {
    if (!this.opts.complete) return done("allow", false, { error: "no model is available for prompt hooks" });
    const system =
      'You are a hook that reviews one step of an agent run. Reply with JSON only: {"decision":"allow"|"deny"|"ask","reason":"short reason"}. Deny only when the event clearly breaks a rule you were given.';
    const prompt = `Event: ${payload.event}\nTool: ${payload.tool ?? "(none)"}\nInput: ${JSON.stringify(payload.input ?? {})}\nPath: ${payload.path ?? "(none)"}\nResult: ${(payload.result ?? "").slice(0, 4000)}\n\nDecide.`;
    try {
      const answer = await Promise.race([
        this.opts.complete(system, prompt, this.opts.signal),
        new Promise<string>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${timeout}ms`)), timeout)),
      ]);
      const parsed = parseDecision(answer);
      if (!parsed) return done("allow", true, { output: answer, error: "the model did not return a JSON decision" });
      return done(parsed.decision, true, { reason: parsed.reason, output: answer });
    } catch (e) {
      return done("allow", false, { error: (e as Error).message });
    }
  }
}

function parseDecision(text: string): { decision: HookDecision; reason?: string } | undefined {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return undefined;
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).map((l) => l.trim()).reverse()];
  for (const c of candidates) {
    if (!c.startsWith("{")) continue;
    try {
      const v = JSON.parse(c) as Record<string, unknown>;
      if (isHookDecision(v.decision)) return { decision: v.decision, ...(typeof v.reason === "string" ? { reason: v.reason } : {}) };
    } catch {
      /* try the next line */
    }
  }
  return undefined;
}
