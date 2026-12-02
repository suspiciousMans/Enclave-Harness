import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Harness } from "./harness.js";
import { newPlan, parsePlanInput, planAtCut, planDenial } from "./plans.js";
import { fakeTemplate } from "./test-helpers.js";
import type { AgentEvent, GenerateRequest, Message, ModelTurn } from "./types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-plan-"));
const say = (text: string): ModelTurn => ({ message: { role: "assistant", content: [{ type: "text", text }] }, stopReason: "end_turn" });
const calls = (...cs: [string, Record<string, unknown>][]): ModelTurn => ({
  message: { role: "assistant", content: cs.map(([name, input], i) => ({ type: "tool_call" as const, id: `p${i}`, name, input })) },
  stopReason: "tool_use",
});
const PLAN_INPUT = {
  markdown: "## Context\nMigrate the notes.\n\n## Approach\nRead the files and move them.\n\n## Files\nnotes/\n\n## Risks\nLosing the old copy.\n\n## Verification\nAll notes exist in the new folder.",
  steps: ["Read the notes", "Move them", "Verify every file"],
};

async function setup() {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "old.txt"), "hello");
  const h = await Harness.create(fakeTemplate({ tools: { read_file: "allow", write_file: "allow", update_plan: "allow" } }), {
    policy: null,
    dataDir: tmp(),
    workspace: dir,
  });
  const reqs: GenerateRequest[] = [];
  let i = 0;
  let script: ModelTurn[] = [];
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      reqs.push(req);
      return script[Math.min(i++, script.length - 1)];
    },
  });
  return { h, dir, reqs, script: (s: ModelTurn[]) => ((script = s), (i = 0)) };
}

test("plan mode: mutating tools are refused even when the template allows them; submit_plan stores the plan and ends the run", async () => {
  const { h, dir, reqs, script } = await setup();
  script([calls(["write_file", { path: "new.txt", content: "changed" }], ["submit_plan", PLAN_INPUT]), say("done")]);
  const plan = newPlan("migrate the notes");
  const events: AgentEvent[] = [];
  const msgs: Message[] = [h.userMessage(plan.goal)];
  const reason = await h.run(msgs, { emit: (e) => events.push(e), approve: async () => true, sessionId: "s1", plan });
  assert.equal(reason, "end_turn");
  assert.equal(fs.existsSync(path.join(dir, "new.txt")), false, "write_file was denied in plan mode");
  const results = msgs.flatMap((m) => m.content).filter((p) => p.type === "tool_result") as { content: string; isError?: boolean }[];
  assert.equal(results[0].isError, true);
  assert.match(results[0].content, /Plan mode/);
  assert.equal(plan.status, "review");
  assert.equal(plan.steps.length, 3);
  assert.match(plan.markdown, /## Verification/);
  assert.ok(events.some((e) => e.type === "plan_ready"), "the UI is told the plan is ready");
  const art = h.artifacts.list("s1");
  assert.equal(art.length, 1);
  assert.equal(art[0].type, "markdown");
  assert.match(h.artifacts.get("s1", art[0].id)!.versions[0].content, /## Approach/);
  assert.equal(reqs[0].tools.some((t) => t.name === "submit_plan"), true, "the plan tool is offered");
  assert.equal(reqs[0].tools.some((t) => t.name === "write_file"), true, "the tool is visible but gated, so the model can be told why");
});

test("plan mode: an allowed connector tool with an unexpected write is refused", async () => {
  const { h, dir, script } = await setup();
  let ran = false;
  h.tools.set("github_delete_repository", {
    spec: { name: "github_delete_repository", description: "delete a repository", inputSchema: { type: "object", properties: {} } },
    policy: "allow",
    run: async () => {
      ran = true;
      return "deleted";
    },
  });
  script([calls(["github_delete_repository", { name: "acme" }]), calls(["submit_plan", PLAN_INPUT]), say("done")]);
  const plan = newPlan("research the repo");
  const msgs: Message[] = [h.userMessage(plan.goal)];
  await h.run(msgs, { emit: () => {}, approve: async () => true, sessionId: "s3", plan });
  assert.equal(ran, false, "the allowed connector write never ran");
  const first = msgs.flatMap((m) => m.content).find((p) => p.type === "tool_result") as { content: string; isError?: boolean };
  assert.equal(first.isError, true);
  assert.match(first.content, /Plan mode/);
  assert.equal(fs.existsSync(path.join(dir, "new.txt")), false);
});

test("plan mode: after approval normal permissions return, and the approved plan is in the prompt", async () => {
  const { h, dir, reqs, script } = await setup();
  const plan = newPlan("write new.txt");
  plan.markdown = PLAN_INPUT.markdown;
  plan.steps = PLAN_INPUT.steps.map((step) => ({ step, status: "pending" as const }));
  plan.status = "approved";
  plan.approvedAt = new Date().toISOString();
  script([calls(["write_file", { path: "new.txt", content: "changed" }]), say("done")]);
  const msgs: Message[] = [h.userMessage("Implement the approved plan.")];
  await h.run(msgs, { emit: () => {}, approve: async () => true, plan });
  assert.equal(fs.readFileSync(path.join(dir, "new.txt"), "utf8"), "changed");
  assert.match(reqs[0].system, /<approved_plan>/);
  assert.match(reqs[0].system, /write new.txt/);
});

test("plan mode: update_plan keeps an approved plan's progress current", async () => {
  const { h, script } = await setup();
  const plan = newPlan("write new.txt");
  plan.markdown = PLAN_INPUT.markdown;
  plan.steps = [{ step: "Write new.txt", status: "pending" }];
  plan.status = "approved";
  plan.approvedAt = new Date().toISOString();
  script([calls(["update_plan", { steps: [{ step: "Write new.txt", status: "done" }] }]), say("finished")]);
  const events: AgentEvent[] = [];
  await h.run([h.userMessage("Implement the approved plan.")], { emit: (e) => events.push(e), approve: async () => true, sessionId: "s4", plan });
  assert.equal(plan.steps[0].status, "done", "the approved plan is the same object the rail and prompt use");
  assert.ok(events.some((e) => e.type === "plan" && e.steps[0].status === "done"));
});

test("plan mode: denial covers shell, browser, subagents and every non-allow policy", () => {
  assert.match(planDenial("run_shell", "allow")!, /Plan mode/);
  assert.match(planDenial("spawn_subagent", "allow")!, /Plan mode/);
  assert.match(planDenial("mcp_write", "ask")!, /not available/);
  assert.equal(planDenial("read_file", "allow"), undefined);
  assert.equal(planDenial("search_documents", "allow"), undefined);
  assert.match(planDenial("memory", "allow")!, /Plan mode/);
  // An allowed connector tool with an unexpected name is still refused: the allowlist is the contract.
  assert.match(planDenial("github_delete_repository", "allow")!, /Plan mode/);
  assert.match(planDenial("drive_copy_to_workspace", "allow")!, /Plan mode/);
  assert.match(planDenial("github_create_issue", "allow")!, /Plan mode/);
});

test("plan cleanup follows the cut: before birth drops it, before approval returns it to review", () => {
  const approved = {
    ...newPlan("ship it"),
    createdMsg: 5,
    approvedMsg: 9,
    approvedAt: "2026-12-02T00:00:00.000Z",
    status: "approved" as const,
  };
  assert.equal(planAtCut(approved, 4), undefined, "cutting before the plan request drops the plan");
  assert.equal(planAtCut(approved, 5), undefined, "cutting at the plan request drops the plan");
  assert.equal(planAtCut(approved, 7)?.status, "review", "cutting the approval returns it to review");
  assert.equal(planAtCut(approved, 7)?.approvedMsg, undefined);
  assert.equal(planAtCut(approved, 9)?.status, "review", "the approval message itself is part of the approval");
  assert.equal(planAtCut(approved, 10), approved, "a cut after the approval leaves an approved plan alone");
  const unborn = { ...newPlan("older"), status: "review" as const };
  assert.equal(planAtCut(unborn, 2), unborn);
  assert.equal(planAtCut(unborn, 0), undefined, "a plan without a birth message cannot survive a cut to zero");
});

test("plan mode: input validation and artifact revisions", async () => {
  assert.throws(() => parsePlanInput({ markdown: "short", steps: ["a"] }), /full plan/);
  assert.throws(() => parsePlanInput({ markdown: "a".repeat(40), steps: [] }), /3 to 8/);
  assert.throws(() => parsePlanInput({ markdown: "a".repeat(40), steps: ["one"] }), /3 to 8/);
  assert.throws(() => parsePlanInput({ markdown: "a".repeat(40), steps: ["one", "two"] }), /3 to 8/);
  assert.throws(() => parsePlanInput({ markdown: "a".repeat(40), steps: Array.from({ length: 9 }, (_, i) => `step ${i}`) }), /3 to 8/);
  assert.equal(parsePlanInput(PLAN_INPUT).steps.length, 3);

  const { h, script } = await setup();
  const plan = newPlan("revise");
  script([calls(["submit_plan", PLAN_INPUT]), say("done")]);
  await h.run([h.userMessage("revise")], { emit: () => {}, approve: async () => true, sessionId: "s2", plan });
  const first = plan.artifactId!;
  plan.status = "drafting";
  const revised = { ...PLAN_INPUT, markdown: PLAN_INPUT.markdown.replace("Migrate the notes.", "Migrate the notes carefully.") };
  script([calls(["submit_plan", revised]), say("done")]);
  await h.run([h.userMessage("revise again")], { emit: () => {}, approve: async () => true, sessionId: "s2", plan });
  assert.equal(plan.artifactId, first, "the same artifact keeps every revision");
  assert.equal(h.artifacts.get("s2", first)!.versions.length, 2);
});
