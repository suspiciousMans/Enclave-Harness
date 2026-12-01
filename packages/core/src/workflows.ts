import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Harness } from "./harness.js";
import { levelPolicy } from "./permissions.js";
import { describeSchedule, nextRun, parseSchedule } from "./scheduler.js";
import { confine } from "./tools/builtin.js";
import type { Message } from "./types.js";

/**
 * Workflows: named pipelines of steps (agents, tools, branches, human approvals, saving files,
 * notices) that run by hand or on their own from a trigger. A run that needs a person (an
 * approval step, or a tool that asks) pauses and waits rather than guessing or failing.
 */
export type StepKind = "agent" | "tool" | "branch" | "approval" | "save" | "notify";

export interface WorkflowStep {
  id: string;
  kind: StepKind;
  name?: string;
  /** agent: a custom agent id, or empty for the default assistant. */
  agent?: string;
  /** agent: the instructions, with {{placeholders}}. */
  prompt?: string;
  model?: string;
  /** tool: the tool name and its input (string values may hold placeholders). */
  tool?: string;
  input?: Record<string, unknown>;
  /** branch: test a value, then go to a step id (or "next" / "end"). */
  when?: { value: string; op: "contains" | "not_contains" | "equals" | "matches" | "empty" | "not_empty"; arg?: string };
  then?: string;
  else?: string;
  /** approval and notify: what the person reads. */
  message?: string;
  /** save: a workspace path and what to write. */
  path?: string;
  content?: string;
  append?: boolean;
}

export type WorkflowTrigger =
  | { kind: "manual" }
  | { kind: "schedule"; schedule: string }
  | { kind: "folder"; path: string; pattern?: string }
  | { kind: "email"; folder?: string; from?: string; subject?: string }
  | { kind: "hook"; token: string };

export interface WorkflowInput {
  name: string;
  label?: string;
  default?: string;
  long?: boolean;
}

export interface Workflow {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  trigger: WorkflowTrigger;
  inputs: WorkflowInput[];
  steps: WorkflowStep[];
  /** Canvas positions by step id. */
  layout?: Record<string, { x: number; y: number }>;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export type StepStatus = "pending" | "running" | "done" | "failed" | "skipped" | "waiting";
export interface StepRun {
  id: string;
  status: StepStatus;
  output?: string;
  error?: string;
  startedAt?: string;
  endedAt?: string;
  /** The chat an agent step ran in, to open it. */
  session?: string;
}
export interface WorkflowRun {
  id: string;
  workflow: string;
  name: string;
  version: number;
  status: "running" | "waiting" | "done" | "failed" | "stopped";
  trigger: { kind: string; detail?: string };
  inputs: Record<string, string>;
  vars: Record<string, string>;
  steps: StepRun[];
  /** What the run waits on. */
  pending?: { step: string; kind: "approval" | "tool"; message: string; tool?: string; input?: Record<string, unknown> };
  startedAt: string;
  endedAt?: string;
  error?: string;
}

const STEP_KINDS = new Set<StepKind>(["agent", "tool", "branch", "approval", "save", "notify"]);
const OPS = new Set(["contains", "not_contains", "equals", "matches", "empty", "not_empty"]);
const isText = (x: unknown): x is string => typeof x === "string";
const KEEP_RUNS = 50;
const MAX_STEPS_PER_RUN = 200;

export function cleanWorkflow(raw: Record<string, any>, prev?: Workflow): Omit<Workflow, "id" | "createdAt" | "updatedAt" | "version"> {
  const r = { ...(prev ?? {}), ...raw };
  const name = String(r.name ?? "").trim().slice(0, 80);
  if (!name) throw new Error("a workflow needs a name");
  const seen = new Set<string>();
  const steps: WorkflowStep[] = (Array.isArray(r.steps) ? r.steps : []).slice(0, 100).map((s: any, i: number) => {
    if (!s || !STEP_KINDS.has(s.kind)) throw new Error(`step ${i + 1} has no valid kind (agent, tool, branch, approval, save or notify)`);
    let id = String(s.id ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 40) || `step${i + 1}`;
    while (seen.has(id)) id = `${id}-${i + 1}`;
    seen.add(id);
    const step: WorkflowStep = { id, kind: s.kind, name: isText(s.name) ? s.name.slice(0, 80) : undefined };
    if (s.kind === "agent") Object.assign(step, { agent: isText(s.agent) && s.agent ? s.agent : undefined, prompt: String(s.prompt ?? ""), model: isText(s.model) && s.model.includes("/") ? s.model : undefined });
    if (s.kind === "tool") {
      if (!isText(s.tool) || !s.tool) throw new Error(`step ${id} needs a tool`);
      Object.assign(step, { tool: s.tool, input: s.input && typeof s.input === "object" ? s.input : {} });
    }
    if (s.kind === "branch") {
      const w = s.when ?? {};
      if (!OPS.has(w.op)) throw new Error(`step ${id} needs a test (contains, equals, matches, empty…)`);
      Object.assign(step, { when: { value: String(w.value ?? "{{last}}"), op: w.op, arg: w.arg === undefined ? undefined : String(w.arg) }, then: String(s.then ?? "next"), else: String(s.else ?? "next") });
    }
    if (s.kind === "approval" || s.kind === "notify") step.message = String(s.message ?? "");
    if (s.kind === "save") {
      if (!isText(s.path) || !s.path.trim()) throw new Error(`step ${id} needs a file path`);
      Object.assign(step, { path: s.path, content: String(s.content ?? "{{last}}"), append: !!s.append });
    }
    return step;
  });
  for (const s of steps)
    for (const t of [s.then, s.else]) if (t && t !== "next" && t !== "end" && !seen.has(t)) throw new Error(`step ${s.id} goes to ${t}, which is not a step`);
  const t = r.trigger ?? { kind: "manual" };
  let trigger: WorkflowTrigger;
  if (t.kind === "schedule") {
    parseSchedule(String(t.schedule ?? "")); // throws with a readable message
    trigger = { kind: "schedule", schedule: String(t.schedule) };
  } else if (t.kind === "folder") {
    if (!isText(t.path) || !t.path.trim()) throw new Error("a folder trigger needs a folder");
    trigger = { kind: "folder", path: t.path.trim(), pattern: isText(t.pattern) && t.pattern.trim() ? t.pattern.trim() : undefined };
  } else if (t.kind === "email") trigger = { kind: "email", folder: isText(t.folder) && t.folder ? t.folder : undefined, from: isText(t.from) && t.from ? t.from : undefined, subject: isText(t.subject) && t.subject ? t.subject : undefined };
  else if (t.kind === "hook") trigger = { kind: "hook", token: isText(t.token) && /^[A-Za-z0-9_-]{16,}$/.test(t.token) ? t.token : randomBytes(18).toString("base64url") };
  else trigger = { kind: "manual" };
  const inputs: WorkflowInput[] = (Array.isArray(r.inputs) ? r.inputs : [])
    .filter((x: any) => x && isText(x.name) && /^[a-zA-Z_]\w{0,39}$/.test(x.name))
    .slice(0, 20)
    .map((x: any) => ({ name: x.name, label: isText(x.label) ? x.label.slice(0, 80) : undefined, default: isText(x.default) ? x.default : undefined, long: !!x.long }));
  const layout = r.layout && typeof r.layout === "object" ? Object.fromEntries(Object.entries(r.layout as Record<string, any>).filter(([k, v]) => seen.has(k) && v && isFinite(v.x) && isFinite(v.y)).map(([k, v]) => [k, { x: Math.round(v.x), y: Math.round(v.y) }])) : undefined;
  return { name, description: isText(r.description) ? r.description.slice(0, 500) : undefined, enabled: r.enabled !== false, trigger, inputs, steps, layout };
}

/** Fills {{input.x}}, {{steps.id.output}}, {{last}}, {{trigger.*}}, {{date}} and {{time}}. Unknown names stay as written. */
export function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (m, k: string) => {
    if (k === "date") return new Date().toISOString().slice(0, 10);
    if (k === "time") return new Date().toTimeString().slice(0, 5);
    return k in vars ? vars[k] : m;
  });
}

export function testBranch(when: NonNullable<WorkflowStep["when"]>, vars: Record<string, string>): boolean {
  const v = fill(when.value, vars);
  const arg = when.arg === undefined ? "" : fill(when.arg, vars);
  switch (when.op) {
    case "contains":
      return v.toLowerCase().includes(arg.toLowerCase());
    case "not_contains":
      return !v.toLowerCase().includes(arg.toLowerCase());
    case "equals":
      return v.trim().toLowerCase() === arg.trim().toLowerCase();
    case "matches":
      try {
        return new RegExp(arg, "i").test(v);
      } catch {
        return false;
      }
    case "empty":
      return !v.trim();
    case "not_empty":
      return !!v.trim();
  }
}

export function describeTrigger(t: WorkflowTrigger): string {
  switch (t.kind) {
    case "manual":
      return "Run by hand";
    case "schedule":
      return describeSchedule(t.schedule);
    case "folder":
      return `When a file${t.pattern ? ` matching ${t.pattern}` : ""} lands in ${t.path}${path.isAbsolute(t.path) ? "" : " (in the workspace)"}`;
    case "email":
      return `When email arrives${t.from ? ` from ${t.from}` : ""}${t.subject ? ` about "${t.subject}"` : ""}`;
    case "hook":
      return "When called on this computer's local hook";
  }
}

/** Workflows and their runs on disk: <dir>/<id>.json and <dir>/runs/<id>/<run>.json. */
export class WorkflowStore {
  constructor(readonly dir: string) {}
  private file(id: string) {
    if (!/^[a-z0-9-]{1,64}$/.test(id)) throw new Error("bad workflow id");
    return path.join(this.dir, `${id}.json`);
  }
  list(): Workflow[] {
    if (!fs.existsSync(this.dir)) return [];
    return fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(this.dir, f), "utf8")) as Workflow;
        } catch {
          return undefined;
        }
      })
      .filter((w): w is Workflow => !!w?.id)
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  get(id: string): Workflow | undefined {
    const f = this.file(id);
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as Workflow) : undefined;
  }
  find(ref: string): Workflow | undefined {
    const r = ref.trim().toLowerCase();
    try {
      const w = this.get(r);
      if (w) return w;
    } catch {
      /* not an id */
    }
    return this.list().find((w) => w.name.toLowerCase() === r);
  }
  create(raw: Record<string, unknown>): Workflow {
    const clean = cleanWorkflow(raw);
    const slug = clean.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "workflow";
    let id = slug;
    while (fs.existsSync(this.file(id))) id = `${slug}-${randomBytes(2).toString("hex")}`;
    const now = new Date().toISOString();
    const w: Workflow = { id, ...clean, createdAt: now, updatedAt: now, version: 1 };
    this.write(w);
    return w;
  }
  update(id: string, patch: Record<string, unknown>): Workflow {
    const prev = this.get(id);
    if (!prev) throw new Error("workflow not found");
    const w: Workflow = { ...prev, ...cleanWorkflow(patch, prev), id, createdAt: prev.createdAt, updatedAt: new Date().toISOString(), version: prev.version + 1 };
    this.write(w);
    return w;
  }
  remove(id: string) {
    fs.rmSync(this.file(id), { force: true });
    fs.rmSync(path.join(this.dir, "runs", id), { recursive: true, force: true });
  }
  private write(w: Workflow) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file(w.id), JSON.stringify(w, null, 2));
  }

  private runsDir(id: string) {
    this.file(id);
    return path.join(this.dir, "runs", id);
  }
  saveRun(r: WorkflowRun) {
    const d = this.runsDir(r.workflow);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${r.id}.json`), JSON.stringify(r));
  }
  runs(id: string, limit = KEEP_RUNS): WorkflowRun[] {
    const d = this.runsDir(id);
    if (!fs.existsSync(d)) return [];
    return fs
      .readdirSync(d)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .reverse()
      .slice(0, limit)
      .map((f) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(d, f), "utf8")) as WorkflowRun;
        } catch {
          return undefined;
        }
      })
      .filter((r): r is WorkflowRun => !!r);
  }
  run(workflow: string, runId: string): WorkflowRun | undefined {
    if (!/^[\w-]{1,80}$/.test(runId)) return undefined;
    const f = path.join(this.runsDir(workflow), `${runId}.json`);
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as WorkflowRun) : undefined;
  }
  prune(id: string) {
    const d = this.runsDir(id);
    if (!fs.existsSync(d)) return;
    const all = fs.readdirSync(d).filter((f) => f.endsWith(".json")).sort();
    for (const f of all.slice(0, Math.max(0, all.length - KEEP_RUNS))) fs.rmSync(path.join(d, f), { force: true });
  }
  /** Runs left running or waiting by an engine that stopped cannot resume; mark them so. */
  markInterrupted() {
    for (const w of this.list())
      for (const r of this.runs(w.id, 10))
        if (r.status === "running" || r.status === "waiting") this.saveRun({ ...r, status: "stopped", pending: undefined, error: "The app closed while this run was going.", endedAt: new Date().toISOString() });
  }
}

export interface RunnerHooks {
  /** Each change to a run, for the app's live view. */
  onUpdate?: (r: WorkflowRun) => void;
  /** Make a chat for an agent step, so the person can open what it did. */
  newSession?: (title: string, model: string | undefined, agent: string | undefined, workflow: string) => { id: string; messages: Message[]; save: () => void };
  notify?: (title: string, body: string) => void;
}

/** Runs workflows. Holds the promises of runs waiting for a person. */
export class WorkflowRunner {
  private waiting = new Map<string, (ok: boolean) => void>();
  private controllers = new Map<string, AbortController>();
  constructor(
    readonly store: WorkflowStore,
    readonly harness: () => Harness,
    private hooks: RunnerHooks = {},
  ) {}

  /** Resolves a waiting run's approval. */
  answer(runId: string, ok: boolean): boolean {
    const f = this.waiting.get(runId);
    if (!f) return false;
    this.waiting.delete(runId);
    f(ok);
    return true;
  }

  stop(runId: string): boolean {
    const c = this.controllers.get(runId);
    if (!c) return false;
    c.abort();
    this.answer(runId, false);
    return true;
  }

  running(): string[] {
    return [...this.controllers.keys()];
  }

  /** Starts a run and returns it at once; `done` settles when it ends. */
  start(id: string, o: { inputs?: Record<string, string>; trigger?: { kind: string; detail?: string }; vars?: Record<string, string> } = {}): { run: WorkflowRun; done: Promise<WorkflowRun> } {
    const w = this.store.get(id);
    if (!w) throw new Error("workflow not found");
    if (!w.steps.length) throw new Error("this workflow has no steps yet");
    const inputs: Record<string, string> = {};
    for (const i of w.inputs) inputs[i.name] = String(o.inputs?.[i.name] ?? i.default ?? "");
    const vars: Record<string, string> = { ...(o.vars ?? {}), last: "" };
    for (const [k, v] of Object.entries(inputs)) vars[`input.${k}`] = v;
    const run: WorkflowRun = {
      id: `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`,
      workflow: w.id,
      name: w.name,
      version: w.version,
      status: "running",
      trigger: o.trigger ?? { kind: "manual" },
      inputs,
      vars,
      steps: w.steps.map((s) => ({ id: s.id, status: "pending" })),
      startedAt: new Date().toISOString(),
    };
    const ac = new AbortController();
    this.controllers.set(run.id, ac);
    this.save(run);
    const done = this.execute(w, run, ac.signal).finally(() => {
      this.controllers.delete(run.id);
      this.waiting.delete(run.id);
      this.store.prune(w.id);
    });
    return { run, done };
  }

  /** Runs again with the same inputs and trigger details. */
  rerun(workflow: string, runId: string) {
    const r = this.store.run(workflow, runId);
    if (!r) throw new Error("run not found");
    const vars = Object.fromEntries(Object.entries(r.vars).filter(([k]) => k.startsWith("trigger.")));
    return this.start(workflow, { inputs: r.inputs, trigger: { ...r.trigger, detail: `again: ${r.trigger.detail ?? r.trigger.kind}` }, vars });
  }

  private save(r: WorkflowRun) {
    this.store.saveRun(r);
    this.hooks.onUpdate?.(r);
  }

  private wait(run: WorkflowRun, pending: NonNullable<WorkflowRun["pending"]>, signal: AbortSignal): Promise<boolean> {
    run.status = "waiting";
    run.pending = pending;
    this.save(run);
    this.hooks.notify?.(`${run.name} is waiting for you`, pending.message);
    return new Promise<boolean>((resolve) => {
      this.waiting.set(run.id, (ok) => {
        run.status = "running";
        run.pending = undefined;
        this.save(run);
        resolve(ok);
      });
      signal.addEventListener("abort", () => resolve(false), { once: true });
    });
  }

  private async execute(w: Workflow, run: WorkflowRun, signal: AbortSignal): Promise<WorkflowRun> {
    let i = 0;
    let count = 0;
    const h = this.harness();
    try {
      while (i < w.steps.length) {
        if (signal.aborted) throw new Error("Stopped");
        if (++count > MAX_STEPS_PER_RUN) throw new Error(`Stopped after ${MAX_STEPS_PER_RUN} steps: a branch probably loops.`);
        const step = w.steps[i];
        const sr = run.steps.find((s) => s.id === step.id)!;
        Object.assign(sr, { status: "running", startedAt: new Date().toISOString(), error: undefined });
        this.save(run);
        let next = i + 1;
        try {
          const out = await this.step(h, w, step, run, sr, signal);
          if (step.kind === "branch") {
            const target = out === "yes" ? step.then : step.else;
            if (target === "end") next = w.steps.length;
            else if (target && target !== "next") next = w.steps.findIndex((s) => s.id === target);
          } else {
            run.vars.last = out;
            run.vars[`steps.${step.id}.output`] = out;
          }
          Object.assign(sr, { status: "done", output: out.slice(0, 50_000), endedAt: new Date().toISOString() });
        } catch (e) {
          Object.assign(sr, { status: "failed", error: (e as Error).message, endedAt: new Date().toISOString() });
          throw e;
        }
        this.save(run);
        // Steps a branch jumped over show as skipped.
        for (const s of w.steps.slice(i + 1, next)) {
          const x = run.steps.find((y) => y.id === s.id)!;
          if (x.status === "pending") x.status = "skipped";
        }
        i = next;
      }
      for (const s of run.steps) if (s.status === "pending") s.status = "skipped";
      run.status = "done";
    } catch (e) {
      run.status = signal.aborted ? "stopped" : "failed";
      run.error = signal.aborted ? "Stopped" : (e as Error).message;
      for (const s of run.steps) if (s.status === "pending") s.status = "skipped";
    }
    run.endedAt = new Date().toISOString();
    this.save(run);
    if (run.status !== "done" && run.trigger.kind !== "manual") this.hooks.notify?.(`${run.name} ${run.status}`, run.error ?? "");
    return run;
  }

  private async step(h: Harness, w: Workflow, step: WorkflowStep, run: WorkflowRun, sr: StepRun, signal: AbortSignal): Promise<string> {
    const v = run.vars;
    switch (step.kind) {
      case "agent": {
        const prompt = fill(step.prompt ?? "", v).trim();
        if (!prompt) throw new Error("this step has no instructions");
        const agent = step.agent ? h.agents.get(step.agent) : undefined;
        if (step.agent && !agent) throw new Error(`the agent ${step.agent} no longer exists`);
        const title = `${w.name} · ${step.name ?? step.id}`;
        const session = this.hooks.newSession?.(title, step.model ?? agent?.model, agent?.id, w.id);
        const messages: Message[] = session?.messages ?? [];
        messages.push(h.userMessage(prompt));
        session?.save();
        if (session) sr.session = session.id;
        await h.run(messages, {
          model: step.model,
          agent: agent?.id,
          signal,
          sessionId: session?.id,
          emit: (e) => {
            if (e.type === "message") session?.save();
          },
          // Nobody is watching: a tool that asks pauses the run until a person answers.
          approve: (c) => this.wait(run, { step: step.id, kind: "tool", message: `${agent?.name ?? "The assistant"} wants to use ${c.name}.`, tool: c.name, input: c.input }, signal),
        });
        session?.save();
        const last = [...messages].reverse().find((m) => m.role === "assistant" && m.content.some((p) => p.type === "text" && p.text.trim()));
        return last?.content.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim() ?? "";
      }
      case "tool": {
        const tool = h.tools.get(step.tool!);
        if (!tool || tool.policy === "deny") throw new Error(`the tool ${step.tool} is not available`);
        const input = fillDeep(step.input ?? {}, v) as Record<string, unknown>;
        const eff = levelPolicy(h.permissions.level, step.tool!, tool.policy);
        if (eff === "deny") throw new Error(`${step.tool} is not allowed: permissions are read only`);
        if (eff === "ask" && !(await this.wait(run, { step: step.id, kind: "tool", message: `Run ${step.tool}?`, tool: step.tool, input }, signal))) throw new Error(`${step.tool} was declined`);
        return await tool.run(input, { workspace: h.workspace, signal, sandbox: h.sandbox, dataDir: h.dataDir });
      }
      case "branch":
        return testBranch(step.when!, v) ? "yes" : "no";
      case "approval": {
        const msg = fill(step.message || "Continue?", v);
        if (!(await this.wait(run, { step: step.id, kind: "approval", message: msg }, signal))) throw new Error("Declined at an approval step");
        return v.last;
      }
      case "save": {
        const rel = fill(step.path!, v);
        const full = confine(h.workspace, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        const text = fill(step.content ?? "{{last}}", v);
        if (step.append) fs.appendFileSync(full, text.endsWith("\n") ? text : text + "\n");
        else fs.writeFileSync(full, text);
        return `Saved ${rel}`;
      }
      case "notify": {
        const msg = fill(step.message ?? "", v);
        this.hooks.notify?.(w.name, msg);
        return msg;
      }
    }
  }
}

const fillDeep = (x: unknown, vars: Record<string, string>): unknown =>
  typeof x === "string" ? fill(x, vars) : Array.isArray(x) ? x.map((y) => fillDeep(y, vars)) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, fillDeep(y, vars)])) : x;

/** A simple file pattern: * and ? wildcards, case-insensitive; empty matches everything. */
export const matchPattern = (name: string, pattern?: string) =>
  !pattern || new RegExp(`^${pattern.split("*").map((p) => p.split("?").map((q) => q.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join(".")).join(".*")}$`, "i").test(name);

/**
 * Starts workflows on their own: schedules, files landing in a folder, new email, and the local
 * hook (handled by the server). Polls gently: folders every 15 s, email every 2 min.
 */
export class WorkflowTriggers {
  private timer?: ReturnType<typeof setInterval>;
  private state: { next: Record<string, string>; files: Record<string, Record<string, number>>; mail: Record<string, number>; mailAt: Record<string, number> };
  private busy = false;
  constructor(
    private runner: WorkflowRunner,
    private stateFile: string,
    private mail: (folder: string, afterUid?: number) => Promise<{ lastUid: number; messages: { uid: number; from: string; subject: string; date: string; text: string }[] }>,
    private log: (msg: string) => void = () => {},
  ) {
    try {
      this.state = { next: {}, files: {}, mail: {}, mailAt: {}, ...JSON.parse(fs.readFileSync(stateFile, "utf8")) };
    } catch {
      this.state = { next: {}, files: {}, mail: {}, mailAt: {} };
    }
  }
  start(everyMs = 15_000) {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), everyMs);
    this.timer.unref?.();
  }
  stop() {
    clearInterval(this.timer);
  }
  private save() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify(this.state));
    } catch {
      /* best effort */
    }
  }

  async tick(now = new Date()) {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const w of this.runner.store.list()) {
        if (!w.enabled) continue;
        try {
          await this.check(w, now);
        } catch (e) {
          this.log(`workflow ${w.id}: ${(e as Error).message}`);
        }
      }
      this.save();
    } finally {
      this.busy = false;
    }
  }

  private async check(w: Workflow, now: Date) {
    const t = w.trigger;
    if (t.kind === "schedule") {
      const key = `${w.id}:${t.schedule}`;
      const due = this.state.next[key];
      if (!due) this.state.next[key] = nextRun(t.schedule, now).toISOString();
      else if (Date.parse(due) <= now.getTime()) {
        this.state.next[key] = nextRun(t.schedule, now, now).toISOString();
        this.runner.start(w.id, { trigger: { kind: "schedule", detail: describeSchedule(t.schedule) } });
      }
    }
    if (t.kind === "folder") {
      // A relative folder is inside the workspace.
      const dir = path.resolve(this.runner.harness().workspace, t.path);
      if (!fs.existsSync(dir)) return;
      const key = `${w.id}:${dir}`;
      const seen = this.state.files[key];
      const now2: Record<string, number> = {};
      for (const f of fs.readdirSync(dir)) {
        if (f.startsWith(".") || !matchPattern(f, t.pattern)) continue;
        const st = fs.statSync(path.join(dir, f), { throwIfNoEntry: false });
        if (st?.isFile()) now2[f] = st.mtimeMs;
      }
      this.state.files[key] = now2;
      // The first look only records what is there; files that appear or change after it run.
      if (!seen) return;
      for (const [f, m] of Object.entries(now2)) {
        if (seen[f] === m) continue;
        // Wait until a file stops growing before starting on it.
        if (now.getTime() - m < 3000) {
          this.state.files[key][f] = seen[f] ?? -1;
          continue;
        }
        const full = path.join(dir, f);
        this.runner.start(w.id, { trigger: { kind: "folder", detail: f }, vars: { "trigger.file": full, "trigger.name": f } });
      }
    }
    if (t.kind === "email") {
      const key = `${w.id}:${t.folder ?? "INBOX"}`;
      if (now.getTime() - (this.state.mailAt[key] ?? 0) < 115_000) return;
      this.state.mailAt[key] = now.getTime();
      const r = await this.mail(t.folder ?? "INBOX", this.state.mail[key]);
      const first = this.state.mail[key] === undefined;
      this.state.mail[key] = r.lastUid;
      if (first) return;
      for (const m of r.messages) {
        if (t.from && !m.from.toLowerCase().includes(t.from.toLowerCase())) continue;
        if (t.subject && !m.subject.toLowerCase().includes(t.subject.toLowerCase())) continue;
        this.runner.start(w.id, {
          trigger: { kind: "email", detail: `${m.from}: ${m.subject}` },
          vars: { "trigger.from": m.from, "trigger.subject": m.subject, "trigger.date": m.date, "trigger.body": m.text, "trigger.uid": String(m.uid) },
        });
      }
    }
  }
}

/** Ready-made workflows for the gallery. */
export const WORKFLOW_STARTERS: Array<Omit<Workflow, "id" | "createdAt" | "updatedAt" | "version">> = [
  {
    name: "Summarise new files",
    description: "When a document lands in a folder, summarise it and save the summary beside the others.",
    enabled: false,
    trigger: { kind: "folder", path: "incoming", pattern: "*.pdf" },
    inputs: [],
    steps: [
      { id: "read", kind: "agent", name: "Summarise", prompt: "Read {{trigger.file}} and write a one-page summary with the key numbers, dates and actions." },
      { id: "save", kind: "save", name: "Save summary", path: "summaries/{{trigger.name}}.md", content: "{{steps.read.output}}" },
    ],
  },
  {
    name: "Morning inbox brief",
    description: "Every weekday at 8am, list what needs a reply and draft answers for approval.",
    enabled: false,
    trigger: { kind: "schedule", schedule: "weekdays 8:00" },
    inputs: [],
    steps: [
      { id: "triage", kind: "agent", name: "Triage", prompt: "Look at email from the last day. List what needs my reply, most urgent first, with one line each." },
      { id: "check", kind: "branch", name: "Anything to answer?", when: { value: "{{last}}", op: "not_empty" }, then: "next", else: "end" },
      { id: "ok", kind: "approval", name: "Draft replies?", message: "{{steps.triage.output}}\n\nDraft replies to these?" },
      { id: "draft", kind: "agent", name: "Draft", prompt: "Draft replies (as drafts, not sent) to these:\n{{steps.triage.output}}" },
    ],
  },
  {
    name: "Research brief",
    description: "Give it a topic; it researches the workspace documents and writes a brief.",
    enabled: true,
    trigger: { kind: "manual" },
    inputs: [{ name: "topic", label: "Topic" }],
    steps: [
      { id: "find", kind: "agent", name: "Research", prompt: "Search the workspace documents for everything about {{input.topic}}. List facts with their sources." },
      { id: "write", kind: "agent", name: "Write the brief", prompt: "Write a one-page brief on {{input.topic}} from these notes, citing sources:\n{{steps.find.output}}" },
      { id: "save", kind: "save", name: "Save", path: "briefs/{{input.topic}}.md", content: "{{last}}" },
    ],
  },
];
