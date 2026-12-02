import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Harness } from "./harness.js";
import { goalProgress, goalToolPolicy, newGoal } from "./goals.js";
import { fakeTemplate } from "./test-helpers.js";
import type { AgentEvent, GenerateRequest, Message, ModelTurn } from "./types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-goal-"));
const say = (text: string): ModelTurn => ({ message: { role: "assistant", content: [{ type: "text", text }] }, stopReason: "end_turn" });
const calls = (...cs: [string, Record<string, unknown>][]): ModelTurn => ({
  message: { role: "assistant", content: cs.map(([name, input], i) => ({ type: "tool_call" as const, id: `c${Math.random()}${i}`, name, input })) },
  stopReason: "tool_use",
});
const PLAN = (a: string, b: string) => ({ steps: [{ step: "Write the file", status: a }, { step: "Check it", status: b }] });

/** A scripted model: each call takes the next turn; the verifier (a tool-less call) gets `verdict`. */
async function setup(script: ModelTurn[], verdict = '{"met":true}', over: Parameters<typeof fakeTemplate>[0] = {}) {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ tools: { read_file: "allow", write_file: "ask", update_plan: "allow", ...over.tools } }), { policy: null, dataDir: tmp(), workspace: dir });
  let i = 0;
  const reqs: GenerateRequest[] = [];
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      reqs.push({ ...req, messages: [...req.messages] });
      if (req.system.includes("check whether an assistant")) return say(verdict);
      return script[Math.min(i++, script.length - 1)];
    },
  });
  return { h, dir, reqs };
}

const run = async (h: Harness, text: string, approve: (name: string) => boolean = () => true, o: { maxRounds?: number } = {}) => {
  const goal = newGoal(text, o);
  const messages: Message[] = [h.goalMessage(goal)];
  const events: AgentEvent[] = [];
  const asked: string[] = [];
  await h.runGoal(messages, goal, { emit: (e) => events.push(e), approve: async (c) => (asked.push(c.name), approve(c.name)) });
  return { goal, messages, events, asked };
};

test("goal: plans, works on its own, asks before writing, checks itself, and finishes", async () => {
  const { h, dir } = await setup([
    calls(["goal_criteria", { criteria: ["notes.md exists", "it lists three items"] }], ["update_plan", PLAN("in_progress", "pending")]),
    calls(["write_file", { path: "notes.md", content: "- a\n- b\n- c" }]),
    calls(["update_plan", PLAN("done", "done")], ["goal_report", { status: "complete", summary: "Wrote notes.md with three items." }]),
    say("Finished."),
  ]);
  const { goal, events, asked, messages } = await run(h, "Make notes.md with three items");
  assert.equal(goal.status, "done");
  assert.deepEqual(asked, ["write_file"], "the write was held for approval");
  assert.equal(fs.readFileSync(path.join(dir, "notes.md"), "utf8"), "- a\n- b\n- c");
  assert.deepEqual(goal.criteria, ["notes.md exists", "it lists three items"]);
  assert.equal(goalProgress(goal), 100);
  assert.equal(goal.checks.length, 1);
  assert.ok(goal.checks[0].ok);
  assert.equal(goal.summary, "Wrote notes.md with three items.");
  assert.equal(events.filter((e) => e.type === "done").length, 1, "one done for the whole goal");
  const last = events.filter((e) => e.type === "goal").pop() as Extract<AgentEvent, { type: "goal" }>;
  assert.equal(last.goal.status, "done");
  assert.ok(events.some((e) => e.type === "goal" && e.goal.round === 1 && e.goal.status === "active"));
  // The visible goal turn carries the goal; its brief is hidden.
  const first = messages[0].content;
  assert.ok(first.some((p) => p.type === "text" && p.hidden));
  assert.ok(first.some((p) => p.type === "text" && !p.hidden && p.text === "/goal Make notes.md with three items"));
});

test("goal: a declined action stops the goal as blocked when the assistant cannot go on", async () => {
  const { h, dir } = await setup([
    calls(["update_plan", PLAN("in_progress", "pending")], ["write_file", { path: "x.md", content: "x" }]),
    calls(["goal_report", { status: "blocked", summary: "I need permission to write x.md." }]),
    say("Waiting."),
  ]);
  const { goal, asked } = await run(h, "Write x.md", () => false);
  assert.deepEqual(asked, ["write_file"]);
  assert.equal(fs.existsSync(path.join(dir, "x.md")), false);
  assert.equal(goal.status, "blocked");
  assert.equal(goal.blocker, "I need permission to write x.md.");
});

test("goal: a report that claims a file that does not exist, or leaves steps open, is sent back", async () => {
  const { h, reqs } = await setup([
    calls(["update_plan", PLAN("done", "in_progress")], ["goal_report", { status: "complete", summary: "Saved the result to report.md." }]),
    say("ok"),
    // Round 2: after the check says what is wrong, fix and report again.
    calls(["update_plan", PLAN("done", "done")], ["goal_report", { status: "complete", summary: "All steps done; nothing was saved to disk." }]),
    say("ok"),
  ]);
  const { goal, events } = await run(h, "Do the thing");
  assert.equal(goal.status, "done");
  assert.equal(goal.checks.length, 2);
  assert.equal(goal.checks[0].ok, false);
  assert.match(goal.checks[0].text, /steps are not done: Check it/);
  assert.ok(events.some((e) => e.type === "notice" && /Goal check: not finished/.test(e.text)));
  const sent = reqs.flatMap((r) => r.messages).map((m) => m.content.map((p) => (p.type === "text" ? p.text : "")).join(""));
  assert.ok(sent.some((t) => t.startsWith("[goal check]")));
});

test("goal: the self-check can reject on the criteria, and gives up after two rejections rather than loop", async () => {
  const done = calls(["update_plan", PLAN("done", "done")], ["goal_report", { status: "complete", summary: "Done." }]);
  const { h } = await setup([calls(["goal_criteria", { criteria: ["has a title"] }]), done, say("x"), done, say("x"), done, say("x")], '{"met":false,"missing":["no title shown"]}');
  const { goal } = await run(h, "Write it");
  assert.equal(goal.status, "done");
  assert.equal(goal.checks.filter((c) => !c.ok).length >= 2, true);
  assert.match(goal.checks[0].text, /no title shown/);
  assert.match(goal.checks.at(-1)!.text, /open issues/);
});

test("goal: a measured prompt size carries into the next round and triggers compaction", async () => {
  const h = await Harness.create(fakeTemplate({ context: { window: 20000, compactAt: 0.5, keepTurns: 1 } }), {
    policy: null,
    dataDir: tmp(),
    workspace: tmp(),
  });
  let summaries = 0;
  let main = 0;
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      if (req.system.includes("compact long conversations")) {
        summaries++;
        return say("SUMMARY: keep the goal and the latest check.");
      }
      if (req.system.includes("check whether an assistant")) return say('{"met":false,"missing":["finish the check"]}');
      main++;
      if (main % 2 === 0) return say("Waiting for the check.");
      return {
        message: { role: "assistant", content: [{ type: "tool_call", id: `c${main}`, name: "goal_report", input: { status: "complete", summary: "Done." } }] },
        stopReason: "tool_use",
        usage: { inputTokens: main === 1 ? 15000 : 100, outputTokens: 10 },
      };
    },
  });
  const goal = newGoal("finish");
  goal.criteria = ["finish the check"];
  const messages = [h.goalMessage(goal)];
  await h.runGoal(messages, goal, { emit: () => {}, approve: async () => true });
  assert.equal(summaries, 1, "the next round compacts because the previous round measured a full prompt");
});

test("goal: a question, or going quiet twice, means it needs the person; running out of rounds stops it", async () => {
  const a = await setup([say("Which folder do you mean?")]);
  const quiet = await run(a.h, "Tidy up");
  assert.equal(quiet.goal.status, "blocked");
  assert.equal(quiet.goal.blocker, "Which folder do you mean?");
  assert.equal(quiet.goal.round, 1, "a question stops it right away");

  const stuck = await setup([say("I looked at it."), say("Still looking.")]);
  const twice = await run(stuck.h, "Tidy up");
  assert.equal(twice.goal.status, "blocked");
  assert.equal(twice.goal.round, 2, "no question, so it gets one nudge before it is called stuck");
  assert.equal(twice.goal.blocker, "Still looking.");

  const b = await setup([calls(["read_file", { path: "a.txt" }]), say("looked"), calls(["read_file", { path: "b.txt" }]), say("looked again"), calls(["read_file", { path: "c.txt" }]), say("more")]);
  const limited = await run(b.h, "Never ends", () => true, { maxRounds: 2 });
  assert.equal(limited.goal.status, "limit");
  assert.equal(limited.goal.round, 2);
  assert.match(limited.goal.blocker!, /2 rounds/);
});

test("goal: stopping mid-goal marks it stopped, and goal tools only exist in goal runs", async () => {
  const { h, reqs } = await setup([say("plain answer")]);
  const ac = new AbortController();
  const goal = newGoal("x");
  const ms: Message[] = [h.goalMessage(goal)];
  ac.abort();
  await h.runGoal(ms, goal, { emit: () => {}, approve: async () => true, signal: ac.signal }).catch(() => {});
  assert.equal(goal.status, "stopped");
  // A normal chat run offers neither goal tool.
  await h.run([h.userMessage("hello")], { emit: () => {}, approve: async () => true });
  const normal = reqs[reqs.length - 1];
  assert.ok(!normal.tools.some((t) => t.name.startsWith("goal_")));
  assert.ok(!normal.system.includes("<goal_mode>"));
});

test("goal mode makes outward actions ask, whatever the template allows", () => {
  assert.equal(goalToolPolicy("email__send_message", "allow"), "ask");
  assert.equal(goalToolPolicy("calendar_delete_event", "allow"), "ask");
  assert.equal(goalToolPolicy("read_file", "allow"), "allow");
  assert.equal(goalToolPolicy("send_mail", "deny"), "deny");
});
