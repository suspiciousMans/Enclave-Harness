import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanContextSettings, estimateTokens, safeCut } from "./context.js";
import { Harness } from "./harness.js";
import { fakeTemplate } from "./test-helpers.js";
import type { AgentEvent, GenerateRequest, Message, ModelTurn } from "./types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-compact-"));
const say = (text: string): ModelTurn => ({ message: { role: "assistant", content: [{ type: "text", text }] }, stopReason: "end_turn" });

function history(pairs: number, size = 600): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < pairs; i++) {
    out.push({ role: "user", content: [{ type: "text", text: `turn ${i} ${"u".repeat(size)}` }] });
    out.push({ role: "assistant", content: [{ type: "text", text: `answer ${i} ${"a".repeat(size)}` }] });
  }
  return out;
}

test("context: user settings are cleaned and merged over the template", async () => {
  assert.deepEqual(cleanContextSettings({ compactAt: 0.6, keepTurns: 2.4 }), { compactAt: 0.6, keepTurns: 2 });
  assert.deepEqual(cleanContextSettings({ compactAt: 3, keepTurns: -1, window: 10 }), undefined);
  assert.equal(cleanContextSettings(false), false);
  const h = await Harness.create(fakeTemplate({ context: { window: 5000, keepTurns: 3 } }), {
    policy: null,
    dataDir: tmp(),
    workspace: tmp(),
    context: { compactAt: 0.6 },
  });
  assert.deepEqual(h.contextSettings, { window: 5000, keepTurns: 3, compactAt: 0.6 });
  const off = await Harness.create(fakeTemplate({ context: { auto: true } }), { policy: null, dataDir: tmp(), workspace: tmp(), context: false });
  assert.equal(off.contextSettings, false);
});

test("context: the estimate counts messages, images, tool schemas, and grows with history", () => {
  const one = [{ role: "user" as const, content: [{ type: "text" as const, text: "x".repeat(400) }] }];
  assert.ok(estimateTokens(one) >= 100);
  assert.ok(estimateTokens(one, "", [{ name: "t", description: "d".repeat(4000), inputSchema: {} }]) > estimateTokens(one));
  const img: Message[] = [{ role: "user", content: [{ type: "image", path: "a.png", mediaType: "image/png" }] }];
  assert.ok(estimateTokens(img) >= 1500);
  assert.ok(estimateTokens(history(5)) > estimateTokens(history(2)));
});

test("context: safeCut lands on a user turn and never separates a tool call from its result", () => {
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "first" }] },
    { role: "assistant", content: [{ type: "tool_call", id: "1", name: "read_file", input: {} }] },
    { role: "user", content: [{ type: "tool_result", id: "1", content: "result" }] },
    { role: "assistant", content: [{ type: "text", text: "seen" }] },
    { role: "user", content: [{ type: "text", text: "second" }] },
    { role: "assistant", content: [{ type: "tool_call", id: "2", name: "read_file", input: {} }] },
    { role: "user", content: [{ type: "tool_result", id: "2", content: "result" }] },
    { role: "assistant", content: [{ type: "text", text: "seen" }] },
    { role: "user", content: [{ type: "text", text: "third" }] },
  ];
  const cut = safeCut(messages, 1);
  assert.equal(messages[cut].role, "user");
  assert.ok(messages[cut].content.some((p) => p.type === "text" && !p.hidden), "the cut is a typed user turn");
  assert.equal(messages[cut - 1].content.some((p) => p.type === "tool_result"), false, "no result is stranded before the cut");
  assert.equal(safeCut(messages.slice(0, 4), 4), 0, "short histories are not cut");
});

test("context: a hidden goal-check turn is a safe cut point", () => {
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "/goal finish" }] },
    { role: "assistant", content: [{ type: "tool_call", id: "1", name: "goal_report", input: {} }] },
    { role: "user", content: [{ type: "tool_result", id: "1", content: "reported" }] },
    { role: "user", content: [{ type: "text", text: "[goal check] not finished", hidden: true }] },
    { role: "assistant", content: [{ type: "text", text: "carrying on" }] },
  ];
  assert.equal(safeCut(messages, 1), 3);
});

test("context: hidden goal rounds are safe cut points, so a goal chat can compact", () => {
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "long goal" }] },
    { role: "assistant", content: [{ type: "text", text: "round 1" }] },
    { role: "user", content: [{ type: "text", text: "[goal] keep going", hidden: true }] },
    { role: "assistant", content: [{ type: "text", text: "round 2" }] },
    { role: "user", content: [{ type: "text", text: "[goal check] carry on", hidden: true }] },
    { role: "assistant", content: [{ type: "text", text: "round 3" }] },
  ];
  const cut = safeCut(messages, 2);
  assert.equal(cut, 2, "the cut is a goal continuation, not the first typed turn");
  assert.equal(messages[cut].content.some((p) => p.type === "text" && p.hidden), true);
});

test("compaction: a long chat calls the summarizer once and the provider sees the summary plus recent turns", async () => {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ context: { window: 1500, compactAt: 0.5, keepTurns: 1 } }), {
    policy: null,
    dataDir: tmp(),
    workspace: dir,
  });
  const reqs: GenerateRequest[] = [];
  let summaries = 0;
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      reqs.push(req);
      if (req.system.includes("compact long conversations")) {
        summaries++;
        return say("SUMMARY: the person asked to keep the original instructions and finish the task.");
      }
      return say("still working");
    },
  });
  const messages = history(8);
  const before = messages.length;
  const events: AgentEvent[] = [];
  await h.run(messages, { emit: (e) => events.push(e), approve: async () => true, sessionId: "s" });
  assert.equal(summaries, 1, "exactly one summary call");
  assert.equal(messages.length, before + 1, "only the new answer was added to the full transcript");
  const sent = reqs.filter((r) => !r.system.includes("compact long conversations")).at(-1)!;
  assert.match((sent.messages[0].content[0] as { text: string }).text, /^\[earlier conversation, summarized\]/);
  assert.match((sent.messages[0].content[0] as { text: string }).text, /original instructions/);
  assert.ok(sent.messages.length < messages.length, "the model sees fewer messages than the transcript");
  const c = events.find((e) => e.type === "compaction") as Extract<AgentEvent, { type: "compaction" }>;
  assert.ok(c);
  assert.ok(c.tokensBefore > c.tokensAfter);
});

test("compaction: summarizer failure falls back to a note and the run still answers", async () => {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ context: { window: 1200, compactAt: 0.5, keepTurns: 1 } }), {
    policy: null,
    dataDir: tmp(),
    workspace: dir,
  });
  let seen = 0;
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      if (req.system.includes("compact long conversations")) throw new Error("summarizer down");
      seen++;
      return say("answer anyway");
    },
  });
  const messages = history(8);
  await h.run(messages, { emit: () => {}, approve: async () => true });
  assert.equal(seen, 1);
  assert.equal(messages.at(-1)!.content[0].type, "text");
});

test("compaction: manual compaction is explicit, refuses a short chat, and leaves the transcript unchanged", async () => {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ context: { window: 2000, keepTurns: 2 } }), { policy: null, dataDir: tmp(), workspace: dir });
  h.providers.set("fake", { id: "fake", generate: async () => say("summary text") });
  await assert.rejects(h.compact(history(1)), /more turns/);
  const messages = history(6);
  const before = messages.length;
  const r = await h.compact(messages);
  assert.ok(r.cut > 0);
  assert.equal(r.summary, "summary text");
  assert.equal(messages.length, before, "manual compaction does not truncate");
  assert.ok(r.tokensAfter < r.tokensBefore);
});

test("compaction: manual compaction reports the measured prompt, including system and tool overhead", async () => {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ context: { window: 100000, keepTurns: 2 } }), { policy: null, dataDir: tmp(), workspace: dir });
  h.providers.set("fake", { id: "fake", generate: async () => say("summary text") });
  const messages = history(6);
  const transcript = estimateTokens(messages);
  const overhead = 9000;
  const r = await h.compact(messages, { reported: transcript + overhead });
  assert.ok(r.tokensBefore >= transcript + overhead, "before keeps the measured prompt");
  assert.ok(r.tokensAfter > overhead, "after keeps the fixed system/tool overhead");
  assert.ok(r.tokensAfter < r.tokensBefore);
});

test("compaction: a manual summary is what the next run sends, without summarizing again", async () => {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ context: { window: 100000, keepTurns: 2 } }), { policy: null, dataDir: tmp(), workspace: dir });
  const reqs: GenerateRequest[] = [];
  let summaries = 0;
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      reqs.push(req);
      if (req.system.includes("compact long conversations")) {
        summaries++;
        return say("MANUAL SUMMARY: keep the planted details.");
      }
      return say("done");
    },
  });
  const messages = history(6);
  const r = await h.compact(messages, { sessionId: "manual" });
  assert.equal(summaries, 1);
  await h.run(messages, {
    emit: () => {},
    approve: async () => true,
    sessionId: "manual",
    compaction: { cut: r.cut, summary: r.summary, tokensAfter: r.tokensAfter },
  });
  const sent = reqs.filter((q) => !q.system.includes("compact long conversations")).at(-1)!;
  assert.match((sent.messages[0].content[0] as { text: string }).text, /^\[earlier conversation, summarized\]/);
  assert.match((sent.messages[0].content[0] as { text: string }).text, /MANUAL SUMMARY/);
  assert.ok(sent.messages.length < messages.length);
  assert.equal(summaries, 1, "the cached manual summary is reused");
});

test("compaction: a provider-reported count is a floor above the local estimate", async () => {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ context: { window: 20000, compactAt: 0.5, keepTurns: 1 } }), {
    policy: null,
    dataDir: tmp(),
    workspace: dir,
  });
  const reqs: GenerateRequest[] = [];
  let summaries = 0;
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      reqs.push(req);
      if (req.system.includes("compact long conversations")) {
        summaries++;
        return say("SUMMARY: the provider count says this prompt is full.");
      }
      return say("done");
    },
  });
  const messages = history(4, 50);
  await h.run(messages, { emit: () => {}, approve: async () => true, contextUsed: 15000 });
  assert.equal(summaries, 1, "the measured prompt size triggers compaction even when the estimate is smaller");
  const sent = reqs.filter((r) => !r.system.includes("compact long conversations")).at(-1)!;
  assert.match((sent.messages[0].content[0] as { text: string }).text, /^\[earlier conversation, summarized\]/);
});

test("compaction: below the threshold no summary call is made", async () => {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ context: { window: 100000, compactAt: 0.75, keepTurns: 4 } }), { policy: null, dataDir: tmp(), workspace: dir });
  let called = 0;
  h.providers.set("fake", { id: "fake", generate: async () => (called++, say("ok")) });
  await h.run(history(2, 50), { emit: () => {}, approve: async () => true });
  assert.equal(called, 1, "only the answer call");
});
