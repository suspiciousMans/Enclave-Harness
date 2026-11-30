import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Harness } from "./harness.js";
import { fakeTemplate } from "./test-helpers.js";
import { cleanWorkflow, WORKFLOW_STARTERS } from "./workflows.js";
import { AGENT_STARTERS, cleanAgent } from "./agents.js";
import type { GenerateRequest, ModelTurn } from "./types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-agents-"));
const say = (text: string): ModelTurn => ({ message: { role: "assistant", content: [{ type: "text", text }] }, stopReason: "end_turn" });
const call = (name: string, input: Record<string, unknown>, id = "c1"): ModelTurn => ({ message: { role: "assistant", content: [{ type: "tool_call", id, name, input }] }, stopReason: "tool_use" });

test("agents: persona, narrowed tools, own memory, knowledge, version history and export", async () => {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ tools: { read_file: "allow", write_file: "ask", list_files: "allow", memory: "allow" } as never }), { policy: null, dataDir: dir, workspace: dir });
  const a = h.agents.create({
    name: "Ledger Lou",
    role: "keeps the books",
    persona: "Always answer in pounds.",
    style: "brief",
    // write_file asks in the template: "allow" here cannot loosen it. list_files is left out.
    tools: { mode: "only", policies: { read_file: "allow", write_file: "allow", memory: "allow", run_shell: "allow" } },
    thinking: "high",
  });
  assert.equal(a.id, "ledger-lou");
  assert.equal(a.avatar.glyph.length > 0, true);
  h.agents.addFile(a.id, "rates.md", Buffer.from("VAT is 20%."));
  let seen: GenerateRequest | undefined;
  h.providers.set("fake", { id: "fake", generate: async (req) => ((seen ??= req), say("ok")) });
  await h.run([h.userMessage("hi")], { emit: () => {}, approve: async () => true, agent: a.id });
  assert.match(seen!.system, /You are Ledger Lou, keeps the books/);
  assert.match(seen!.system, /Always answer in pounds/);
  assert.match(seen!.system, /Answer briefly/);
  assert.match(seen!.system, /<knowledge_file name="rates.md">\nVAT is 20%/);
  const names = seen!.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["agent_knowledge", "memory", "read_file", "write_file"], "only listed tools, and none the template lacks");

  // The agent's memory is its own.
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => (req.messages.length === 1 ? call("memory", { action: "add", text: "Client is Acme" }) : say("saved")),
  });
  const approvals: string[] = [];
  await h.run([h.userMessage("remember")], { emit: () => {}, approve: async (c) => (approvals.push(c.name), true), agent: a.id });
  assert.match(fs.readFileSync(h.agents.memoryFile(a.id), "utf8"), /Client is Acme/);
  assert.deepEqual(h.memory.items(), []);

  // write_file still asks.
  h.providers.set("fake", { id: "fake", generate: async (req) => (req.messages.length === 1 ? call("write_file", { path: "x.txt", content: "1" }) : say("done")) });
  await h.run([h.userMessage("write")], { emit: () => {}, approve: async (c) => (approvals.push(c.name), false), agent: a.id });
  assert.deepEqual(approvals, ["write_file"]);
  assert.ok(!fs.existsSync(path.join(dir, "x.txt")));

  const b = h.agents.update(a.id, { name: "Ledger Lou", persona: "Answer in euros." });
  assert.equal(b.version, 2);
  assert.equal(h.agents.history(a.id)[0].version, 1);
  assert.match(h.agents.restore(a.id, 1).persona, /pounds/);
  const bundle = h.agents.exportAgent(a.id);
  const copy = h.agents.importAgent(JSON.parse(JSON.stringify(bundle)));
  assert.notEqual(copy.id, a.id);
  assert.equal(h.agents.files(copy.id)[0].name, "rates.md");
  assert.throws(() => h.agents.create({ name: "" }), /needs a name/);
  assert.throws(() => h.agents.importAgent({ format: "x" }), /not an Enclave agent/);
  await h.close();
});

test("agents hand work to agents they may call, never with more access than the caller", async () => {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ tools: { read_file: "allow", write_file: "allow", list_files: "allow" } as never }), { policy: null, dataDir: dir, workspace: dir });
  const helper = h.agents.create({ name: "Helper", role: "does chores", tools: { mode: "inherit", policies: {} } });
  const boss = h.agents.create({ name: "Boss", tools: { mode: "only", policies: { read_file: "allow", write_file: "ask" } }, canCall: [helper.id, "missing"] });
  const seen: Record<string, string[]> = {};
  const events: string[] = [];
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      const who = /You are (\w+)/.exec(req.system)?.[1] ?? "?";
      seen[who] = req.tools.map((t) => t.name).sort();
      if (who === "Boss") return req.messages.length === 1 ? call("call_agent", { agent: helper.id, task: "write notes" }) : say("boss done");
      return req.messages.length === 1 ? call("write_file", { path: "n.txt", content: "x" }, "h1") : say("helper wrote it");
    },
  });
  const msgs = [h.userMessage("go")];
  const asked: string[] = [];
  await h.run(msgs, { emit: (e) => e.type === "agent_call" && events.push(`${e.name}:${e.phase}`), approve: async (c) => (asked.push(c.name), true), agent: boss.id });
  assert.deepEqual(seen.Boss, ["call_agent", "read_file", "write_file"]);
  assert.deepEqual(seen.Helper, ["read_file", "write_file"], "the helper loses list_files, which the boss lacks");
  assert.deepEqual(asked, ["write_file"], "write_file asks for the helper too, as it does for the boss");
  assert.deepEqual(events, ["Helper:start", "Helper:end"]);
  assert.match(JSON.stringify(msgs[2]), /Helper answered:\\nhelper wrote it/);
  await h.close();
});

test("agent limits: a budget stops a run, and an unreachable model falls back", async () => {
  const dir = tmp();
  const t = fakeTemplate({
    providers: {},
    models: [
      { id: "m", provider: "fake", local: true },
      { id: "pricey", provider: "fake", price: { input: 1000, output: 1000 } },
      { id: "down", provider: "down", local: true },
    ],
  });
  const h = await Harness.create(t, { policy: null, dataDir: dir, workspace: dir });
  const spender = h.agents.create({ name: "Spender", model: "fake/pricey", limits: { maxCostUsd: 0.5 } });
  let turns = 0;
  h.providers.set("fake", { id: "fake", generate: async () => (turns++, { ...call("read_file", { path: "nope" }, `c${turns}`), usage: { inputTokens: 1000, outputTokens: 1000 } }) });
  const errors: string[] = [];
  await h.run([h.userMessage("go")], { emit: (e) => e.type === "error" && errors.push(e.error), approve: async () => true, agent: spender.id });
  assert.equal(turns, 1);
  assert.match(errors[0], /budget of \$0.5/);

  h.providers.set("down", { id: "down", generate: async () => Promise.reject(new Error("connect ECONNREFUSED")) });
  h.providers.set("fake", { id: "fake", generate: async () => say("from backup") });
  const fb = h.agents.create({ name: "Fallback", model: "down/down", fallbackModels: ["fake/m"] });
  const notes: string[] = [];
  const msgs = [h.userMessage("hi")];
  await h.run(msgs, { emit: (e) => e.type === "notice" && notes.push(e.text), approve: async () => true, agent: fb.id });
  assert.match(notes[0], /did not answer .*Trying m/);
  assert.match(JSON.stringify(msgs[1]), /from backup/);
  await h.close();
});

test("workflows: agent steps, branches, approvals, saving, a paused tool, folder triggers and reruns", async () => {
  const { WorkflowStore, WorkflowRunner, WorkflowTriggers, fill, matchPattern } = await import("./workflows.js");
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ tools: { read_file: "allow", write_file: "ask" } as never }), { policy: null, dataDir: dir, workspace: dir });
  const writer = h.agents.create({ name: "Scribe" });
  h.providers.set("fake", { id: "fake", generate: async (req) => say(`${/You are (\w+)/.exec(req.system)?.[1] ?? "Assistant"} says: ${JSON.stringify(req.messages[0].content[0]).includes("urgent") ? "URGENT" : "calm"}`) });
  const store = new WorkflowStore(path.join(dir, "workflows"));
  const updates: string[] = [];
  const runner = new WorkflowRunner(store, () => h, { onUpdate: (r) => updates.push(r.status) });
  assert.throws(() => store.create({ name: "x", steps: [{ kind: "branch", when: { op: "empty" }, then: "nowhere" }] }), /not a step/);
  const w = store.create({
    name: "Triage",
    inputs: [{ name: "note", default: "hello" }],
    steps: [
      { id: "think", kind: "agent", agent: writer.id, prompt: "Read: {{input.note}}" },
      { id: "is-urgent", kind: "branch", when: { value: "{{last}}", op: "contains", arg: "urgent" }, then: "ask", else: "end" },
      { id: "ask", kind: "approval", message: "Escalate? {{steps.think.output}}" },
      { id: "save", kind: "save", path: "out/{{date}}.md", content: "Escalated: {{steps.think.output}}" },
    ],
  });
  // Calm: the branch ends the run before the approval.
  let r = await runner.start(w.id).done;
  assert.equal(r.status, "done");
  assert.deepEqual(r.steps.map((s) => s.status), ["done", "done", "skipped", "skipped"]);
  assert.equal(r.steps[0].output, "Scribe says: calm");
  // Urgent: waits at the approval, then saves.
  const started = runner.start(w.id, { inputs: { note: "urgent fire" } });
  while (store.run(w.id, started.run.id)?.status !== "waiting") await new Promise((res) => setTimeout(res, 10));
  assert.match(store.run(w.id, started.run.id)!.pending!.message, /Escalate\? Scribe says: URGENT/);
  assert.ok(runner.answer(started.run.id, true));
  r = await started.done;
  assert.equal(r.status, "done");
  const saved = fs.readdirSync(path.join(dir, "out"));
  assert.match(fs.readFileSync(path.join(dir, "out", saved[0]), "utf8"), /Escalated: Scribe says: URGENT/);
  // Rerun keeps the inputs.
  const again = runner.rerun(w.id, r.id);
  while (store.run(w.id, again.run.id)?.status !== "waiting") await new Promise((res) => setTimeout(res, 10));
  runner.answer(again.run.id, false);
  assert.equal((await again.done).status, "failed");
  assert.equal(store.runs(w.id).length, 3);

  // A tool that asks pauses the run.
  const t = store.create({ name: "Writer", steps: [{ id: "w", kind: "tool", tool: "write_file", input: { path: "t.txt", content: "{{input.x}}" } }], inputs: [{ name: "x", default: "hi" }] });
  const tr = runner.start(t.id);
  while (store.run(t.id, tr.run.id)?.status !== "waiting") await new Promise((res) => setTimeout(res, 10));
  runner.answer(tr.run.id, true);
  assert.equal((await tr.done).status, "done");
  assert.equal(fs.readFileSync(path.join(dir, "t.txt"), "utf8"), "hi");

  // A loop is stopped.
  const loop = store.create({ name: "Loop", steps: [{ id: "a", kind: "branch", when: { value: "x", op: "not_empty" }, then: "a" }] });
  assert.match((await runner.start(loop.id).done).error!, /loops/);

  // Folder trigger: existing files are ignored, new ones start a run.
  fs.mkdirSync(path.join(dir, "in"));
  fs.writeFileSync(path.join(dir, "in", "old.pdf"), "x");
  const fw = store.create({ name: "On file", trigger: { kind: "folder", path: "in", pattern: "*.pdf" }, steps: [{ id: "n", kind: "notify", message: "got {{trigger.name}}" }] });
  const trig = new WorkflowTriggers(runner, path.join(dir, "trig.json"), async () => ({ lastUid: 0, messages: [] }));
  await trig.tick();
  fs.writeFileSync(path.join(dir, "in", "new.pdf"), "y");
  fs.writeFileSync(path.join(dir, "in", "skip.txt"), "y");
  await trig.tick(new Date(Date.now() + 10_000));
  await new Promise((res) => setTimeout(res, 50));
  const runs = store.runs(fw.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].steps[0].output, "got new.pdf");
  assert.ok(matchPattern("Report.PDF", "*.pdf") && !matchPattern("a.txt", "*.pdf"));
  assert.equal(fill("{{a}} {{b}}", { a: "1" }), "1 {{b}}");
  assert.ok(updates.includes("waiting"));
  await h.close();
});

test("engine API: agents from starters, notices, workflows with a local hook guarded by its own token", async () => {
  const { startServer } = await import("./server.js");
  const { fileURLToPath } = await import("node:url");
  const templates = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../templates");
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ workspace: dir, updates: { check: false } }));
  const srv = await startServer({ port: 0, templatePaths: [templates], dataDir: dir, noScheduler: true, token: "app-token" });
  const call = async (method: string, p: string, b?: unknown, auth = "Bearer app-token") => {
    const r = await fetch(`http://127.0.0.1:${srv.port}${p}`, { method, headers: { "content-type": "application/json", authorization: auth }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, data: (await r.json()) as any };
  };
  try {
    const starters = (await call("GET", "/api/agents/starters")).data;
    assert.ok(starters.length >= 4);
    const made = (await call("POST", "/api/agents", { starter: 0, name: "My researcher" })).data;
    assert.equal(made.name, "My researcher");
    assert.equal(made.tools.policies.run_shell, "deny");
    const sess = (await call("POST", "/api/sessions", { agent: made.id })).data;
    assert.equal(sess.agent, made.id, `session reply: ${JSON.stringify(sess)}`);
    assert.equal((await call("POST", "/api/agents", { name: "" })).status, 400);
    const n = (await call("GET", "/api/notices")).data;
    assert.equal(typeof n.version, "string");
    assert.ok(Array.isArray(n.notices));

    const w = (await call("POST", "/api/workflows", { name: "Hooked", trigger: { kind: "hook" }, steps: [{ id: "s", kind: "save", path: "hook.txt", content: "{{trigger.msg}}" }] })).data;
    assert.match(w.trigger.token, /^[\w-]{16,}$/);
    assert.equal(w.when, "When called on this computer's local hook");
    const hook = (t: string) => fetch(`http://127.0.0.1:${srv.port}/hooks/${w.id}`, { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: JSON.stringify({ msg: "ping" }) });
    assert.equal((await hook("app-token")).status, 404, "the app's token does not open a hook");
    assert.equal((await hook(w.trigger.token)).status, 202);
    for (let i = 0; i < 50 && !fs.existsSync(path.join(dir, "hook.txt")); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.readFileSync(path.join(dir, "hook.txt"), "utf8"), "ping");
    const runs = (await call("GET", `/api/workflows/${w.id}/runs`)).data;
    assert.equal(runs[0].trigger.kind, "hook");
    const exp = (await call("GET", `/api/workflows/${w.id}/export`)).data;
    assert.equal(exp.workflow.trigger.token, undefined, "exports never carry the hook token");
    const imp = (await call("POST", "/api/workflows/import", exp)).data;
    assert.equal(imp.enabled, false);
    assert.notEqual(imp.trigger.token, w.trigger.token);
    assert.equal((await call("GET", "/api/agents", undefined, "Bearer nope")).status, 401);
  } finally {
    await srv.close();
  }
});

test("every starter agent and workflow is valid as shipped", () => {
  for (const w of WORKFLOW_STARTERS) assert.doesNotThrow(() => cleanWorkflow(w as never), w.name);
  for (const a of AGENT_STARTERS) assert.doesNotThrow(() => cleanAgent(a as never), a.name);
});
