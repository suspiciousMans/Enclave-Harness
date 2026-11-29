import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { spawnSync } from "node:child_process";
import {
  AGENT_STARTERS,
  describeTrigger,
  isThinkingLevel,
  WORKFLOW_STARTERS,
  WorkflowRunner,
  WorkflowStore,
  type AgentDef,
  type Harness,
  type Workflow,
  type WorkflowRun,
} from "@enclave/core";
import * as ui from "./ui.js";

const { bold, mute, red, green, amber } = ui;

/** Opens JSON in $EDITOR (or VISUAL, or notepad/nano) and returns the edited object; undefined if unchanged. */
function editJson(value: unknown, name: string): Record<string, unknown> | undefined {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "enclave-edit-")), `${name}.json`);
  const before = JSON.stringify(value, null, 2);
  fs.writeFileSync(f, before);
  const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === "win32" ? "notepad" : "nano");
  const r = spawnSync(editor, [f], { stdio: "inherit", shell: process.platform === "win32" });
  if (r.error) throw new Error(`Could not open an editor (${editor}). Set EDITOR, or edit ${f} and import it.`);
  const after = fs.readFileSync(f, "utf8");
  fs.rmSync(path.dirname(f), { recursive: true, force: true });
  if (after === before) return undefined;
  try {
    return JSON.parse(after);
  } catch (e) {
    throw new Error(`That is not valid JSON: ${(e as Error).message}`);
  }
}

const agentLine = (a: AgentDef) => ` ${a.avatar.glyph} ${ui.pad(bold(a.name), 24)} ${ui.pad(mute(ui.short(a.role || "", 44)), 46)} ${mute(a.id)}`;

export async function agentsCommand(h: Harness, args: string[], flags: Record<string, string | boolean>) {
  const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);
  const [sub, ...rest] = args;
  const store = h.agents;
  const need = () => {
    const a = rest[0] ? store.find(rest[0]) : undefined;
    if (!a) throw new Error(`No agent named ${rest[0] ?? ""}. Run: enclave agents`);
    return a;
  };
  if (!sub || sub === "list" || sub === "ls") {
    console.log(ui.rule(bold("Agents")));
    const list = store.list();
    if (!list.length) console.log(mute(" None yet. enclave agents starters · enclave agents new --starter 1 · or make one in the app"));
    for (const a of list) console.log(agentLine(a));
    return;
  }
  if (sub === "starters") {
    console.log(ui.rule(bold("Starting points")));
    AGENT_STARTERS.forEach((a, i) => console.log(` ${bold(String(i + 1))}  ${a.avatar.glyph} ${ui.pad(bold(a.name), 18)} ${mute(a.role)}`));
    console.log(mute("\n enclave agents new --starter <n> [--name …]"));
    return;
  }
  if (sub === "new" || sub === "create") {
    const n = Number(str("starter"));
    const base = n ? AGENT_STARTERS[n - 1] : undefined;
    if (str("starter") && !base) throw new Error(`There is no starter ${str("starter")}. Run: enclave agents starters`);
    const raw: Record<string, unknown> = { ...(base ?? { tools: { mode: "inherit", policies: {} }, memory: "own" }) };
    const name = rest.join(" ") || str("name");
    if (name) raw.name = name;
    for (const k of ["role", "persona", "model", "greeting"]) if (str(k)) raw[k] = str(k);
    if (str("think")) {
      if (!isThinkingLevel(str("think"))) throw new Error("--think is off, low, medium, high or max");
      raw.thinking = str("think");
    }
    if (str("tools")) raw.tools = { mode: "only", policies: Object.fromEntries(str("tools")!.split(",").map((t) => t.split(":")).map(([t, p]) => [t.trim(), (p ?? "allow").trim()])) };
    if (str("calls")) raw.canCall = str("calls")!.split(",").map((x) => x.trim());
    if (str("budget")) raw.limits = { maxCostUsd: Number(str("budget")) };
    if (!raw.name) throw new Error('usage: enclave agents new "<name>" [--starter n] [--role …] [--persona …] [--model provider/model] [--think high] [--tools read_file,write_file:ask] [--calls other-agent] [--budget 0.50]');
    const a = store.create(raw);
    console.log(`${green("Made")} ${a.avatar.glyph} ${bold(a.name)} ${mute(`(${a.id})`)}\n${mute(`Talk to it: enclave --agent ${a.id} · change everything: enclave agents edit ${a.id}`)}`);
    return;
  }
  if (sub === "show") {
    const a = need();
    console.log(ui.rule(`${a.avatar.glyph} ${bold(a.name)} ${mute(`v${a.version}`)}`));
    const row = (k: string, v: string | undefined) => v && console.log(` ${ui.pad(ui.label(k), 14)} ${v}`);
    row("role", a.role);
    row("model", a.model ?? "the chat's model");
    row("fallbacks", a.fallbackModels?.join(", "));
    row("thinking", a.thinking);
    row("style", a.style);
    row("tools", a.tools.mode === "only" ? Object.entries(a.tools.policies).map(([t, p]) => `${t}:${p}`).join(", ") : `all allowed${Object.keys(a.tools.policies).length ? `, with ${Object.entries(a.tools.policies).map(([t, p]) => `${t}:${p}`).join(", ")}` : ""}`);
    row("connectors", a.connectors?.join(", "));
    row("memory", a.memory);
    row("calls", a.canCall?.join(", "));
    row("limits", a.limits ? [a.limits.maxTurns && `${a.limits.maxTurns} turns`, a.limits.maxCostUsd && `$${a.limits.maxCostUsd}`, a.limits.maxMinutes && `${a.limits.maxMinutes} min`].filter(Boolean).join(" · ") : undefined);
    row("knowledge", store.files(a.id).map((f) => f.name).join(", "));
    if (a.persona) console.log(`\n${a.persona}`);
    return;
  }
  if (sub === "edit") {
    const a = need();
    const { id: _i, createdAt: _c, updatedAt: _u, version: _v, ...def } = a;
    void _i, _c, _u, _v;
    const next = editJson(def, a.id);
    if (!next) return console.log(mute("No changes."));
    const b = store.update(a.id, next);
    console.log(`${green("Saved")} ${bold(b.name)} ${mute(`v${b.version}`)}`);
    return;
  }
  if (sub === "history") {
    const a = need();
    for (const v of store.history(a.id)) console.log(` ${bold(`v${v.version}`)} ${mute(v.updatedAt.slice(0, 16).replace("T", " "))} ${v.name}`);
    if (rest[1]) {
      const b = store.restore(a.id, Number(rest[1].replace(/^v/, "")));
      console.log(`${green("Restored")} v${rest[1]} as v${b.version}`);
    }
    return;
  }
  if (sub === "add") {
    const a = need();
    for (const f of rest.slice(1)) console.log(`${green("Added")} ${store.addFile(a.id, path.basename(f), fs.readFileSync(f))}`);
    return;
  }
  if (sub === "rm" || sub === "remove" || sub === "delete") {
    const a = need();
    store.remove(a.id);
    return console.log(`Removed ${a.name}`);
  }
  if (sub === "copy" || sub === "duplicate") return console.log(`${green("Copied")} ${store.duplicate(need().id).id}`);
  if (sub === "export") {
    const a = need();
    const out = rest[1] ?? `${a.id}.enclave-agent.json`;
    fs.writeFileSync(out, JSON.stringify(store.exportAgent(a.id), null, 2));
    return console.log(`${green("Saved")} ${out}`);
  }
  if (sub === "import") {
    if (!rest[0]) throw new Error("usage: enclave agents import <file.enclave-agent.json>");
    const a = store.importAgent(JSON.parse(fs.readFileSync(rest[0], "utf8")));
    return console.log(`${green("Imported")} ${a.avatar.glyph} ${bold(a.name)} ${mute(`(${a.id})`)}`);
  }
  throw new Error(`unknown "agents ${sub}". Use list, starters, new, show, edit, history, add, copy, export, import or rm.`);
}

const STATUS: Record<string, (s: string) => string> = { done: ui.ink, running: ui.amber, waiting: ui.amber, failed: ui.red, stopped: ui.mute, skipped: ui.mute, pending: ui.mute };
const mark = (s: string) => (STATUS[s] ?? ui.mute)(s === "done" ? "■" : s === "failed" ? "✕" : s === "waiting" ? "◇" : s === "running" ? "▶" : "□");

export function printRun(w: Workflow | undefined, r: WorkflowRun) {
  console.log(`${mark(r.status)} ${bold(r.name)} ${mute(`${r.id} · ${r.trigger.kind}${r.trigger.detail ? ` · ${ui.short(r.trigger.detail, 40)}` : ""}`)} ${(STATUS[r.status] ?? ui.mute)(r.status)}`);
  for (const s of r.steps) {
    const st = w?.steps.find((x) => x.id === s.id);
    console.log(`   ${mark(s.status)} ${ui.pad(st?.name ?? s.id, 24)} ${mute(st?.kind ?? "")} ${s.error ? red(ui.short(s.error, 60)) : mute(ui.short((s.output ?? "").replace(/\s+/g, " "), 60))}`);
  }
  if (r.error) console.log(`   ${red(r.error)}`);
}

export async function workflowsCommand(h: Harness, args: string[], flags: Record<string, string | boolean>) {
  const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);
  const store = new WorkflowStore(path.join(h.dataDir, "workflows"));
  const [sub, ...rest] = args;
  const need = () => {
    const w = rest[0] ? store.find(rest[0]) : undefined;
    if (!w) throw new Error(`No workflow named ${rest[0] ?? ""}. Run: enclave workflows`);
    return w;
  };
  if (!sub || sub === "list" || sub === "ls") {
    console.log(ui.rule(bold("Workflows")));
    const list = store.list();
    if (!list.length) console.log(mute(" None yet. enclave workflows starters · enclave workflows new --starter 3 · or build one in the app"));
    for (const w of list) {
      const last = store.runs(w.id, 1)[0];
      console.log(` ${w.enabled ? ui.ink("■") : mute("□")} ${ui.pad(bold(w.name), 26)} ${ui.pad(mute(describeTrigger(w.trigger)), 40)} ${mute(`${w.steps.length} steps`)}  ${last ? `${mark(last.status)} ${mute(last.startedAt.slice(5, 16).replace("T", " "))}` : ""}  ${mute(w.id)}`);
    }
    return;
  }
  if (sub === "starters") {
    console.log(ui.rule(bold("Starting points")));
    WORKFLOW_STARTERS.forEach((w, i) => console.log(` ${bold(String(i + 1))}  ${ui.pad(bold(w.name), 22)} ${mute(w.description ?? "")}`));
    return console.log(mute("\n enclave workflows new --starter <n>"));
  }
  if (sub === "new") {
    const n = Number(str("starter"));
    const base = n ? WORKFLOW_STARTERS[n - 1] : undefined;
    let def: Record<string, unknown> | undefined = base ? { ...base } : str("file") ? JSON.parse(fs.readFileSync(str("file")!, "utf8")) : undefined;
    if (!def) def = editJson({ name: rest.join(" ") || "New workflow", trigger: { kind: "manual" }, inputs: [], steps: [{ id: "first", kind: "agent", prompt: "" }] }, "workflow");
    if (!def) return console.log(mute("Nothing made."));
    if (rest.length && base) def.name = rest.join(" ");
    const w = store.create((def as { format?: string; workflow?: Record<string, unknown> }).format === "enclave-workflow" ? (def as { workflow: Record<string, unknown> }).workflow : def);
    return console.log(`${green("Made")} ${bold(w.name)} ${mute(`(${w.id}) · ${describeTrigger(w.trigger)}`)}${w.trigger.kind === "hook" ? `\n${mute(`Hook token: ${w.trigger.token}`)}` : ""}`);
  }
  if (sub === "show") {
    const w = need();
    console.log(ui.rule(`${bold(w.name)} ${mute(`v${w.version} · ${w.enabled ? "on" : "off"} · ${describeTrigger(w.trigger)}`)}`));
    if (w.description) console.log(` ${mute(w.description)}`);
    if (w.inputs.length) console.log(` ${ui.label("inputs")} ${w.inputs.map((i) => `${i.name}${i.default ? `=${i.default}` : ""}`).join("  ")}`);
    w.steps.forEach((s, i) => {
      const what =
        s.kind === "agent" ? `${s.agent ? (h.agents.get(s.agent)?.name ?? s.agent) : "assistant"}: ${ui.short((s.prompt ?? "").replace(/\s+/g, " "), 60)}`
        : s.kind === "tool" ? `${s.tool} ${ui.short(JSON.stringify(s.input), 50)}`
        : s.kind === "branch" ? `if ${s.when!.value} ${s.when!.op.replace("_", " ")} ${s.when!.arg ?? ""} → ${s.then} else → ${s.else}`
        : s.kind === "save" ? `${s.append ? "append to" : "write"} ${s.path}`
        : ui.short(s.message ?? "", 60);
      console.log(` ${bold(String(i + 1).padStart(2))} ${ui.pad(s.name ?? s.id, 20)} ${ui.pad(amber(s.kind), 9)} ${mute(what)}`);
    });
    if (w.trigger.kind === "hook") console.log(mute(`\n POST http://127.0.0.1:4317/hooks/${w.id} with "Authorization: Bearer ${w.trigger.token}" while the app or enclave serve runs`));
    return;
  }
  if (sub === "edit") {
    const w = need();
    const { id: _i, createdAt: _c, updatedAt: _u, version: _v, ...def } = w;
    void _i, _c, _u, _v;
    const next = editJson(def, w.id);
    if (!next) return console.log(mute("No changes."));
    return console.log(`${green("Saved")} ${bold(store.update(w.id, next).name)}`);
  }
  if (sub === "on" || sub === "off" || sub === "enable" || sub === "disable") {
    const w = store.update(need().id, { enabled: sub === "on" || sub === "enable" });
    return console.log(`${w.name} ${w.enabled ? green("on") : mute("off")}${w.enabled && w.trigger.kind !== "manual" ? mute(" · starts on its own while the app or enclave serve runs") : ""}`);
  }
  if (sub === "rm" || sub === "remove" || sub === "delete") return store.remove(need().id), console.log(`Removed ${rest[0]}`);
  if (sub === "export") {
    const w = need();
    const { id: _i, createdAt: _c, updatedAt: _u, version: _v, ...def } = w;
    void _i, _c, _u, _v;
    const out = rest[1] ?? `${w.id}.enclave-workflow.json`;
    fs.writeFileSync(out, JSON.stringify({ format: "enclave-workflow", formatVersion: 1, workflow: { ...def, trigger: def.trigger.kind === "hook" ? { kind: "hook" } : def.trigger } }, null, 2));
    return console.log(`${green("Saved")} ${out}`);
  }
  if (sub === "import") {
    const raw = JSON.parse(fs.readFileSync(rest[0] ?? "", "utf8"));
    const def = raw.format === "enclave-workflow" ? raw.workflow : raw;
    const w = store.create({ ...def, enabled: false, trigger: def?.trigger?.kind === "hook" ? { kind: "hook" } : def?.trigger });
    return console.log(`${green("Imported")} ${bold(w.name)} ${mute("(switched off until you check it: enclave workflows on " + w.id + ")")}`);
  }
  if (sub === "runs") {
    const w = need();
    const runs = store.runs(w.id, Number(str("limit")) || 10);
    if (!runs.length) return console.log(mute("No runs yet."));
    for (const r of runs) printRun(w, r);
    return;
  }
  if (sub === "run" || sub === "rerun") {
    const w = need();
    const inputs: Record<string, string> = {};
    const raw = flags.input;
    for (const kv of (Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []) as string[]) {
      const i = kv.indexOf("=");
      if (i > 0) inputs[kv.slice(0, i)] = kv.slice(i + 1);
    }
    for (const kv of rest.slice(1)) {
      const i = kv.indexOf("=");
      if (i > 0) inputs[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const rl = process.stdin.isTTY ? readline.createInterface({ input: process.stdin, output: process.stdout }) : undefined;
    // Ask for any input with no value and no default.
    for (const inp of w.inputs) if (!(inp.name in inputs) && !inp.default && rl) inputs[inp.name] = (await rl.question(`${ui.label(inp.label ?? inp.name)} › `)).trim();
    let shown = new Set<string>();
    const runner = new WorkflowRunner(store, () => h, {
      onUpdate: (r) => {
        for (const s of r.steps)
          if ((s.status === "done" || s.status === "failed") && !shown.has(s.id)) {
            shown.add(s.id);
            const st = w.steps.find((x) => x.id === s.id);
            console.log(` ${mark(s.status)} ${bold(st?.name ?? s.id)} ${s.error ? red(s.error) : mute(ui.short((s.output ?? "").replace(/\s+/g, " "), 90))}`);
          }
        if (r.status === "waiting" && r.pending) {
          void (async () => {
            console.log(`\n${ui.approvalBox(r.pending!.tool ?? "approval", r.pending!.input ?? { message: r.pending!.message })}`);
            const ok = flags.yes ? true : rl ? ["y", "yes"].includes((await rl.question(`${amber("┃")} ${bold("y")} continue  ${bold("n")} stop ${amber("›")} `)).trim().toLowerCase()) : false;
            runner.answer(r.id, ok);
          })();
        }
      },
      notify: (title, text) => console.log(`${ui.blue("■")} ${bold(title)} ${mute(text)}`),
    });
    console.log(ui.rule(`${bold(w.name)} ${mute(describeTrigger(w.trigger))}`));
    const last = sub === "rerun" ? store.runs(w.id, 1)[0] : undefined;
    if (sub === "rerun" && !last) throw new Error("This workflow has not run yet.");
    const started = last ? runner.rerun(w.id, last.id) : runner.start(w.id, { inputs, trigger: { kind: "manual", detail: "command line" } });
    shown = new Set();
    const r = await started.done;
    rl?.close();
    console.log(`\n${mark(r.status)} ${(STATUS[r.status] ?? ui.mute)(r.status)}${r.error ? ` ${red(r.error)}` : ""}`);
    if (r.status !== "done") process.exitCode = 1;
    return;
  }
  throw new Error(`unknown "workflows ${sub}". Use list, starters, new, show, edit, on, off, run, rerun, runs, export, import or rm.`);
}
