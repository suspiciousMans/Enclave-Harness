import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Harness } from "./harness.js";
import { routeTask, resolveTiers } from "./router.js";
import { UsageLog } from "./usage.js";
import { fakeTemplate } from "./test-helpers.js";
import type { AgentEvent, ModelTurn } from "./types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-route-"));
const say = (text: string, inputTokens = 1000, outputTokens = 500): ModelTurn => ({ message: { role: "assistant", content: [{ type: "text", text }] }, stopReason: "end_turn", usage: { inputTokens, outputTokens } });

test("router: short questions go small, analysis, code and attachments go large", () => {
  assert.equal(routeTask("What's the capital of France?").tier, "small");
  assert.equal(routeTask("thanks!").tier, "small");
  assert.equal(routeTask("Analyse our Q3 numbers and compare them with last year").tier, "large");
  assert.equal(routeTask("fix this\n```js\nconst a = 1\n```").tier, "large");
  assert.equal(routeTask("what is in this", { attachments: 1 }).tier, "large");
  assert.equal(routeTask("x".repeat(900)).tier, "large");
  const t = resolveTiers(fakeTemplate({ models: [{ id: "big", provider: "p", price: { input: 3, output: 15 } }, { id: "tiny", provider: "o", local: true }] }).models, "big");
  assert.deepEqual([t.small?.id, t.large?.id], ["tiny", "big"]);
  assert.equal(resolveTiers(fakeTemplate({ models: [{ id: "a", provider: "p", local: true }, { id: "b", provider: "p", local: true }] }).models, "a", { small: "b", large: "a" }).small?.id, "b");
});

test("auto routing: picks by request and logs usage and what it saved", async () => {
  const dir = tmp();
  const tpl = fakeTemplate({ models: [{ id: "tiny", provider: "small", local: true }, { id: "big", provider: "large", price: { input: 2, output: 10 } }], defaultModel: "tiny" });
  const h = await Harness.create(tpl, { policy: null, dataDir: dir, workspace: dir, routing: { enabled: true, cloud: true } });
  assert.equal(h.routingOn, true);
  const used: string[] = [];
  h.providers.set("small", { id: "small", generate: async () => (used.push("small"), say("4")) });
  h.providers.set("large", { id: "large", generate: async () => (used.push("large"), say("done")) });
  const notes: string[] = [];
  const emit = (e: AgentEvent) => e.type === "notice" && notes.push(e.text);
  await h.run([h.userMessage("what is 2+2?")], { emit, approve: async () => true, model: "auto", sessionId: "s1" });
  await h.run([h.userMessage("Analyse this contract and list the risks")], { emit, approve: async () => true, model: "auto", sessionId: "s1" });
  assert.deepEqual(used, ["small", "large"]);
  assert.match(notes[0], /Auto: tiny/);
  const sum = h.usage.summary(7);
  assert.equal(sum.totals.calls, 2);
  assert.deepEqual(sum.routed, { small: 1, large: 1, manual: 0 });
  // 1000 in + 500 out on the large model = $0.007; the small turn would have cost that, so it saved it.
  assert.ok(Math.abs(sum.totals.saved - 0.007) < 1e-9, String(sum.totals.saved));
  assert.ok(Math.abs(sum.totals.cost - 0.007) < 1e-9);
  assert.equal(sum.byModel.length, 2);
  assert.equal(sum.byDay.length, 7);
  // A manual choice is logged as manual.
  await h.run([h.userMessage("hello there")], { emit, approve: async () => true, model: "large/big" });
  assert.equal(h.usage.summary(7).routed.manual, 1);
  assert.equal(h.model("auto").id, "tiny");
  await h.close();
});

test("auto routing: off or half-configured routing refuses auto cleanly; usage log survives torn lines", async () => {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate(), { policy: null, dataDir: dir, workspace: dir, routing: { enabled: true, cloud: true } });
  assert.equal(h.routingOn, false, "one model cannot be routed");
  await assert.rejects(h.run([h.userMessage("hi")], { emit: () => {}, approve: async () => true, model: "auto" }), /small and a large/);
  const log = new UsageLog(path.join(dir, "u"));
  log.append({ ts: new Date().toISOString(), model: "a/b", local: true, inputTokens: 1, outputTokens: 2, cost: 0, route: "manual" });
  fs.appendFileSync(path.join(dir, "u", fs.readdirSync(path.join(dir, "u"))[0]), "{torn\n");
  assert.equal(log.read(1).length, 1);
});

test("auto routing: a small model the template does not list still counts, and a large one with no key falls back to it", async () => {
  const t = resolveTiers(fakeTemplate({ models: [{ id: "big", provider: "p", price: { input: 3, output: 15 } }] }).models, "big", { small: "ollama/mine:7b" }, (ref) => (ref.startsWith("ollama/") ? { id: ref.slice(7), provider: "ollama", local: true } : undefined));
  assert.equal(t.small?.id, "mine:7b");

  const dir = tmp();
  const tpl = fakeTemplate({ models: [{ id: "tiny", provider: "small", local: true }, { id: "big", provider: "large", price: { input: 2, output: 10 } }], defaultModel: "tiny" });
  const h = await Harness.create(tpl, { policy: null, dataDir: dir, workspace: dir, routing: { enabled: true, cloud: true } });
  h.providers.set("small", { id: "small", generate: async () => say("local answer") });
  h.providers.set("large", { id: "large", generate: async () => { throw new Error("Could not resolve authentication method."); } });
  const notes: string[] = [];
  await h.run([h.userMessage("Analyse this contract and list the risks")], { emit: (e) => e.type === "notice" && notes.push(e.text), approve: async () => true, model: "auto", sessionId: "s2" });
  assert.ok(notes.some((n) => /not set up.*Using tiny/.test(n)), notes.join(" | "));
});

test("auto routing: local-only by default, hard requests never reach the cloud model", async () => {
  const dir = tmp();
  const tpl = fakeTemplate({ models: [{ id: "tiny", provider: "small", local: true }, { id: "big", provider: "large", price: { input: 2, output: 10 } }], defaultModel: "tiny" });
  const h = await Harness.create(tpl, { policy: null, dataDir: dir, workspace: dir, routing: { enabled: true } });
  const used: string[] = [];
  h.providers.set("small", { id: "small", generate: async () => (used.push("small"), say("ok")) });
  h.providers.set("large", { id: "large", generate: async () => (used.push("large"), say("cloud")) });
  const notes: string[] = [];
  await h.run([h.userMessage("Analyse this contract and list the risks")], { emit: (e) => e.type === "notice" && notes.push(e.text), approve: async () => true, model: "auto", sessionId: "s3" });
  assert.deepEqual(used, ["small"]);
  assert.match(notes[0], /kept on this machine/);
});
