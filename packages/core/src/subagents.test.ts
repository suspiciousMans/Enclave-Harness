import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Harness } from "./harness.js";
import { fakeTemplate } from "./test-helpers.js";
import { cleanSubagentSettings, resolveSubagentSettings } from "./subagents.js";
import type { AgentEvent, GenerateRequest, ModelTurn } from "./types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-sub-"));
const say = (text: string): ModelTurn => ({ message: { role: "assistant", content: [{ type: "text", text }] }, stopReason: "end_turn" });
const calls = (...cs: [string, Record<string, unknown>, string][]): ModelTurn => ({
  message: { role: "assistant", content: cs.map(([name, input, id]) => ({ type: "tool_call" as const, id, name, input })) },
  stopReason: "tool_use",
});
const isSub = (r: GenerateRequest) => r.system.includes("<subagent ");
const spawn = (type: string, task: string, id: string): [string, Record<string, unknown>, string] => ["spawn_subagent", { type, task }, id];

async function setup(over: Parameters<typeof fakeTemplate>[0] = {}, opts: Record<string, unknown> = {}) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "a.txt"), "alpha");
  const h = await Harness.create(fakeTemplate({ tools: { read_file: "allow", write_file: "ask", list_dir: "allow", ...(over.tools ?? {}) } as never, ...over }), { policy: null, dataDir: dir, workspace: dir, ...opts });
  return { h, dir };
}

test("subagents: settings are clamped and cleaned", () => {
  assert.equal(resolveSubagentSettings().maxParallel, 3);
  assert.equal(resolveSubagentSettings({ maxParallel: 99, maxDepth: 9, maxTurns: 0 }).maxParallel, 8);
  assert.equal(resolveSubagentSettings({ maxDepth: 9 }).maxDepth, 2);
  assert.equal(resolveSubagentSettings({ enabled: false }).enabled, false);
  assert.deepEqual(cleanSubagentSettings({ enabled: "yes", maxPerRun: 5, junk: 1 }), { maxPerRun: 5 });
});

test("subagents: two run in parallel, read-only, their reports come back and the main chat stays clean", async () => {
  const { h } = await setup();
  const systems: string[] = [];
  const toolsSeen: string[][] = [];
  let active = 0;
  let peak = 0;
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      if (!isSub(req)) {
        systems.push(req.system);
        if (req.messages.length === 1) return calls(spawn("explore", "find alpha", "s1"), spawn("research", "find beta", "s2"));
        return say("Combined: both done.");
      }
      toolsSeen.push(req.tools.map((t) => t.name).sort());
      if (req.messages.length === 1) {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 30));
        active--;
        return calls(["read_file", { path: "a.txt" }, `r-${req.messages[0].content[0].type === "text" ? req.messages[0].content[0].text : ""}`]);
      }
      return say(`report: found ${(req.messages[0].content[0] as { text: string }).text}`);
    },
  });
  const events: AgentEvent[] = [];
  const msgs = [h.userMessage("look around")];
  await h.run(msgs, { emit: (e) => events.push(e), approve: async () => true });
  assert.match(systems[0], /<subagents>/);
  assert.match(systems[0], /broad search/i);
  assert.equal(peak, 2, "they ran at the same time");
  for (const t of toolsSeen) {
    assert.ok(t.includes("read_file"));
    for (const bad of ["write_file", "spawn_subagent", "memory", "run_shell", "call_agent"]) assert.ok(!t.includes(bad), `${bad} not offered to a read-only subagent`);
  }
  const sub = events.filter((e) => e.type === "subagent");
  assert.equal(sub.filter((e) => e.type === "subagent" && e.phase === "start").length, 2);
  assert.equal(sub.filter((e) => e.type === "subagent" && e.phase === "end" && e.status === "done").length, 2);
  const tagged = events.filter((e) => e.type === "tool_call" && e.sub);
  assert.equal(tagged.length, 2, "inner tool calls carry the subagent id");
  // The main chat holds the two spawn results, not the subagents' own messages.
  const results = msgs.flatMap((m) => m.content).filter((p) => p.type === "tool_result");
  assert.equal(results.length, 2);
  assert.match((results[0] as { content: string }).content, /finished after 2 turns/);
  assert.match((results[0] as { content: string }).content, /report: found find alpha/);
  assert.equal(msgs.filter((m) => m.role === "assistant").length, 2);
});

test("subagents: their usage is tagged and is not the parent chat's context count", async () => {
  const { h } = await setup();
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      if (!isSub(req)) return req.messages.length === 1 ? { ...calls(spawn("explore", "find alpha", "s1")), usage: { inputTokens: 500, outputTokens: 10 } } : { ...say("done"), usage: { inputTokens: 100, outputTokens: 5 } };
      return { ...say("report: found alpha"), usage: { inputTokens: 9000, outputTokens: 20 } };
    },
  });
  const events: AgentEvent[] = [];
  await h.run([h.userMessage("look")], { emit: (e) => events.push(e), approve: async () => true });
  const usage = events.filter((e): e is Extract<AgentEvent, { type: "usage" }> => e.type === "usage");
  assert.equal(usage.find((e) => e.sub)?.sub, "s1");
  assert.equal(usage.find((e) => e.sub)?.inputTokens, 9000);
  assert.equal(usage.filter((e) => !e.sub).length, 2, "only the parent's own calls are untagged");
});

test("subagents: they cannot start subagents, and only the depth allowed", async () => {
  const { h } = await setup();
  const seen: boolean[] = [];
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      if (isSub(req)) return seen.push(req.tools.some((t) => t.name === "spawn_subagent")), say("ok");
      return req.messages.length === 1 ? calls(spawn("general", "do it", "g1")) : say("done");
    },
  });
  await h.run([h.userMessage("x")], { emit: () => {}, approve: async () => true });
  assert.deepEqual(seen, [false]);
  // With depth 2 a general subagent may start one more level, which then cannot.
  h.subagentSettings = { maxDepth: 2 };
  const depthSeen: boolean[] = [];
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      const lvl = (req.system.match(/<subagent /g) ?? []).length;
      if (lvl === 0) return req.messages.length === 1 ? calls(spawn("general", "level one", "g1")) : say("done");
      depthSeen.push(req.tools.some((t) => t.name === "spawn_subagent"));
      if (lvl === 1 && req.messages.length === 1) return calls(spawn("general", "level two", "g2"));
      return say("ok");
    },
  });
  await h.run([h.userMessage("x")], { emit: () => {}, approve: async () => true });
  assert.equal(depthSeen[0], true);
  assert.equal(depthSeen[1], false, "the second level is at the depth limit");
});

test("subagents: permits inside a subagent still ask, with the subagent id; declined means nothing is written", async () => {
  const { h, dir } = await setup();
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      if (!isSub(req)) return req.messages.length === 1 ? calls(spawn("general", "write x.txt", "g1")) : say("done");
      return req.messages.length === 1 ? calls(["write_file", { path: "x.txt", content: "1" }, "w1"]) : say("could not write");
    },
  });
  const asked: AgentEvent[] = [];
  await h.run([h.userMessage("x")], { emit: (e) => e.type === "approval_required" && asked.push(e), approve: async () => false });
  assert.equal(asked.length, 1);
  assert.equal((asked[0] as { sub?: string }).sub, "g1");
  assert.ok(!fs.existsSync(path.join(dir, "x.txt")));
  await h.run([h.userMessage("x")], { emit: () => {}, approve: async () => true });
  assert.ok(fs.existsSync(path.join(dir, "x.txt")), "approved, it is written");
});

test("subagents: a subagent never gets a tool its caller lacks", async () => {
  const { h } = await setup({ tools: { read_file: "allow", write_file: "allow", list_dir: "allow" } as never });
  const a = h.agents.create({ name: "Reader", persona: "", tools: { mode: "inherit", policies: { write_file: "deny" } } });
  const seen: string[][] = [];
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      if (isSub(req)) return seen.push(req.tools.map((t) => t.name)), say("ok");
      return req.messages.length === 1 ? calls(spawn("general", "try", "g1")) : say("done");
    },
  });
  await h.run([h.userMessage("x")], { emit: () => {}, approve: async () => true, agent: a.id });
  assert.ok(seen[0].includes("read_file"));
  assert.ok(!seen[0].includes("write_file"));
});

test("subagents: one can be stopped alone and the main run carries on", async () => {
  const { h } = await setup();
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      if (!isSub(req)) return req.messages.length === 1 ? calls(spawn("explore", "slow", "s1"), spawn("explore", "fast", "s2")) : say("main finished");
      const task = (req.messages[0].content[0] as { text: string }).text;
      if (task === "fast") return say("fast report");
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 5000);
        req.signal?.addEventListener("abort", () => (clearTimeout(t), reject(new Error("aborted"))));
      });
      return say("never");
    },
  });
  const events: AgentEvent[] = [];
  const msgs = [h.userMessage("x")];
  const run = h.run(msgs, { emit: (e) => (events.push(e), e.type === "subagent" && e.id === "s1" && e.phase === "progress" && e.turns === 1 && h.stopSubagent("s1")), approve: async () => true });
  assert.equal(await run, "end_turn");
  const end = events.find((e) => e.type === "subagent" && e.id === "s1" && e.phase === "end");
  assert.equal((end as { status: string }).status, "stopped");
  const results = msgs.flatMap((m) => m.content).filter((p) => p.type === "tool_result") as { content: string }[];
  assert.match(results.find((r) => /slow|stopped/.test(r.content))!.content, /stopped by the person/);
  assert.match(results.find((r) => /fast/.test(r.content))!.content, /fast report/);
  assert.equal(h.stopSubagent("s1"), false, "nothing left to stop");
});

test("subagents: count, parallel and switch-off limits", async () => {
  const { h } = await setup({}, { subagents: { maxPerRun: 2, maxParallel: 1 } });
  let active = 0;
  let peak = 0;
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      if (!isSub(req)) return req.messages.length === 1 ? calls(spawn("explore", "a", "s1"), spawn("explore", "b", "s2"), spawn("explore", "c", "s3")) : say("done");
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return say("r");
    },
  });
  const msgs = [h.userMessage("x")];
  await h.run(msgs, { emit: () => {}, approve: async () => true });
  assert.equal(peak, 1, "one at a time");
  const results = msgs.flatMap((m) => m.content).filter((p) => p.type === "tool_result") as { content: string }[];
  assert.equal(results.filter((r) => /Not started/.test(r.content)).length, 1, "the third is refused");

  h.subagentSettings = { enabled: false };
  let tools: string[] = [];
  h.providers.set("fake", { id: "fake", generate: async (req) => ((tools = req.tools.map((t) => t.name)), (seenSystem = req.system), say("ok")) });
  let seenSystem = "";
  await h.run([h.userMessage("x")], { emit: () => {}, approve: async () => true });
  assert.ok(!tools.includes("spawn_subagent"));
  assert.doesNotMatch(seenSystem, /<subagents>/);
});

test("subagents: an admin can deny the tool, and a saved agent can be a subagent", async () => {
  const { h } = await setup({ tools: { read_file: "allow", spawn_subagent: "deny" } as never });
  let tools: string[] = [];
  h.providers.set("fake", { id: "fake", generate: async (req) => ((tools = req.tools.map((t) => t.name)), say("ok")) });
  await h.run([h.userMessage("x")], { emit: () => {}, approve: async () => true });
  assert.ok(!tools.includes("spawn_subagent"));

  const { h: h2 } = await setup();
  h2.agents.create({ name: "Auditor", role: "checks numbers", persona: "Be exact." });
  const sys: string[] = [];
  h2.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      sys.push(req.system);
      return isSub(req) || req.system.includes("<agent name") ? say("audited") : req.messages.length === 1 ? calls(spawn("agent:auditor", "check", "a1")) : say("done");
    },
  });
  const msgs = [h2.userMessage("x")];
  await h2.run(msgs, { emit: () => {}, approve: async () => true });
  assert.match(sys[0], /agent:<id>|agent:auditor/);
  assert.ok(sys.some((s) => /You are Auditor/.test(s)));
  assert.match(JSON.stringify(msgs), /audited/);
});
