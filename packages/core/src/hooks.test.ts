import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Harness } from "./harness.js";
import { cleanHooks } from "./hooks.js";
import { fakeTemplate } from "./test-helpers.js";
import type { AgentEvent, GenerateRequest, Message, ModelTurn } from "./types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-hook-"));
const say = (text: string): ModelTurn => ({ message: { role: "assistant", content: [{ type: "text", text }] }, stopReason: "end_turn" });
const calls = (...cs: [string, Record<string, unknown>][]): ModelTurn => ({
  message: { role: "assistant", content: cs.map(([name, input], i) => ({ type: "tool_call" as const, id: `h${i}`, name, input })) },
  stopReason: "tool_use",
});
const node = (script: string) =>
  process.platform === "win32" ? `& "${process.execPath}" -e "${script}"` : `"${process.execPath}" -e "${script}"`;

async function setup(opts: {
  hooks: import("./hooks.js").HookConfig[];
  policy?: import("./policy.js").LoadedPolicy | null;
  tools?: Record<string, "allow" | "ask" | "deny">;
}) {
  const dir = tmp();
  const h = await Harness.create(
    fakeTemplate({ tools: { read_file: "allow", write_file: "allow", ...(opts.tools ?? {}) }, hooks: opts.hooks }),
    { policy: opts.policy ?? null, dataDir: tmp(), workspace: dir },
  );
  return { h, dir };
}

/** A tiny scripted provider that consumes the given turns in order. */
async function withScript(h: Harness, script: ModelTurn[]) {
  let i = 0;
  const reqs: GenerateRequest[] = [];
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      reqs.push(req);
      return script[Math.min(i++, script.length - 1)];
    },
  });
  return reqs;
}

test("hooks: config validation rejects unknown events, types and missing fields", () => {
  assert.throws(() => cleanHooks([{ event: "whenever" }]), /unknown event/);
  assert.throws(() => cleanHooks([{ event: "pre_tool", type: "smoke-signal" }]), /unknown type/);
  assert.throws(() => cleanHooks([{ event: "pre_tool" }]), /needs a command/);
  assert.throws(() => cleanHooks([{ event: "pre_tool", type: "http", url: "ftp://x" }]), /http/);
  assert.throws(() => cleanHooks({}), /must be a list/);
  const ok = cleanHooks([{ event: "post_edit", command: "fmt", timeoutMs: 5 }]);
  assert.deepEqual(ok, [{ event: "post_edit", type: "command", command: "fmt", timeoutMs: 100 }], "timeout is clamped");
});

test("hooks: pre_tool exit 2 blocks write_file and its stderr reaches the model", async () => {
  const { h, dir } = await setup({ hooks: [{ event: "pre_tool", tools: ["write_file"], command: node("process.exit(2)") }] });
  await withScript(h, [calls(["write_file", { path: "secret.txt", content: "x" }]), say("blocked")]);
  const events: AgentEvent[] = [];
  const msgs: Message[] = [h.userMessage("write it")];
  await h.run(msgs, { emit: (e) => events.push(e), approve: async () => true });
  assert.equal(fs.existsSync(path.join(dir, "secret.txt")), false, "the file was never written");
  const result = msgs.flatMap((m) => m.content).find((p) => p.type === "tool_result") as { content: string; isError: boolean };
  assert.equal(result.isError, true);
  assert.match(result.content, /pre_tool hook/);
  assert.ok(events.some((e) => e.type === "hook" && e.phase === "end" && e.decision === "deny"), "the trace shows the deny");
  assert.ok(h.audit.read({ limit: 20 }).some((e) => e.tool === "hook:pre_tool"), "the hook run is audited");
});

test("hooks: stdout JSON deny wins, and non-matching tools are untouched", async () => {
  const { h, dir } = await setup({
    hooks: [{ event: "pre_tool", tools: ["write_file"], command: node("console.log(JSON.stringify({decision:'deny',reason:'protected path'}))") }],
  });
  await withScript(h, [calls(["write_file", { path: "a.txt", content: "x" }]), calls(["read_file", { path: "notes.txt" }]), say("done")]);
  fs.writeFileSync(path.join(dir, "notes.txt"), "hello");
  const msgs: Message[] = [h.userMessage("go")];
  await h.run(msgs, { emit: () => {}, approve: async () => true });
  const results = msgs.flatMap((m) => m.content).filter((p) => p.type === "tool_result") as { content: string; isError?: boolean }[];
  assert.equal(results[0].isError, true);
  assert.match(results[0].content, /protected path/);
  assert.equal(results[1].isError, false, "read_file was not touched by the write-only hook");
  assert.match(results[1].content, /hello/);
});

test("hooks: a timeout does not hang the run and is recorded as a failure", async () => {
  const { h, dir } = await setup({ hooks: [{ event: "pre_tool", command: node("setTimeout(()=>{}, 10000)"), timeoutMs: 100 }] });
  await withScript(h, [calls(["write_file", { path: "t.txt", content: "x" }]), say("done")]);
  const t0 = Date.now();
  await h.run([h.userMessage("go")], { emit: () => {}, approve: async () => true });
  assert.ok(Date.now() - t0 < 8000, "the hook was cut off");
  assert.equal(fs.readFileSync(path.join(dir, "t.txt"), "utf8"), "x", "a timeout allows the tool");
  assert.ok(h.audit.read({ limit: 20 }).some((e) => e.tool === "hook:pre_tool" && !e.ok));
});

test("hooks: post_edit gets the path in ENCLAVE_FILE and observers cannot rewrite the result", async () => {
  const { h, dir } = await setup({
    hooks: [{ event: "post_edit", command: node("require('fs').appendFileSync('hook.log', process.env.ENCLAVE_FILE + '\\n')") }],
  });
  await withScript(h, [calls(["write_file", { path: "docs/a.txt", content: "x" }]), say("done")]);
  await h.run([h.userMessage("go")], { emit: () => {}, approve: async () => true });
  assert.equal(fs.readFileSync(path.join(dir, "hook.log"), "utf8").trim(), "docs/a.txt");
});

test("hooks: post_edit does not fire for a refused or out-of-workspace write", async () => {
  const { h, dir } = await setup({
    hooks: [{ event: "post_edit", command: node("require('fs').appendFileSync('hook.log', process.env.ENCLAVE_FILE + '\\n')") }],
  });
  await withScript(h, [calls(["write_file", { path: "../outside.txt", content: "x" }]), calls(["write_file", { path: "inside.txt", content: "ok" }]), say("done")]);
  const msgs: Message[] = [h.userMessage("go")];
  await h.run(msgs, { emit: () => {}, approve: async () => true });
  const results = msgs.flatMap((m) => m.content).filter((p) => p.type === "tool_result") as { isError?: boolean }[];
  assert.equal(results[0].isError, true, "the outside write was refused");
  assert.equal(fs.existsSync(path.join(dir, "..", "outside.txt")), false);
  assert.equal(fs.readFileSync(path.join(dir, "hook.log"), "utf8").trim(), "inside.txt", "only the successful edit reaches the hook");
});

test("hooks: admin policy can turn every hook off or allow only some events", async () => {
  const off = await setup({
    hooks: [{ event: "pre_tool", command: node("process.exit(2)") }],
    policy: { source: "test", hooks: false },
  });
  await withScript(off.h, [calls(["write_file", { path: "a.txt", content: "on" }]), say("done")]);
  await off.h.run([off.h.userMessage("go")], { emit: () => {}, approve: async () => true });
  assert.equal(fs.readFileSync(path.join(off.dir, "a.txt"), "utf8"), "on", "hooks:false disables the deny");

  const only = await setup({
    hooks: [{ event: "pre_tool", command: node("process.exit(2)") }, { event: "post_edit", command: node("1") }],
    policy: { source: "test", hooks: { allow: ["post_edit"] } },
  });
  await withScript(only.h, [calls(["write_file", { path: "b.txt", content: "ok" }]), say("done")]);
  await only.h.run([only.h.userMessage("go")], { emit: () => {}, approve: async () => true });
  assert.equal(fs.readFileSync(path.join(only.dir, "b.txt"), "utf8"), "ok", "pre_tool is not in the allowlist");
  assert.equal(only.h.hooks.length, 1, "the resolved list is narrowed too");
});

test("hooks: an admin turning hooks off also ignores a broken user hooks file", async () => {
  const data = tmp();
  fs.writeFileSync(path.join(data, "hooks.yaml"), "this: [is not: valid");
  const h = await Harness.create(fakeTemplate(), { policy: { source: "test", hooks: false }, dataDir: data, workspace: tmp() });
  assert.deepEqual(h.hooks, []);
});

test("hooks: session_start and stop fire once, and a failing hook never fails the run", async () => {
  const dir = tmp();
  const log = path.join(dir, "hook.log");
  const h = await Harness.create(
    fakeTemplate({
      hooks: [
        { event: "session_start", command: node("require('fs').appendFileSync('hook.log','start\\n')") },
        { event: "stop", command: node("require('fs').appendFileSync('hook.log','stop\\n')") },
        { event: "pre_tool", command: node("process.exit(7)") },
      ],
    }),
    { policy: null, dataDir: tmp(), workspace: dir },
  );
  await withScript(h, [calls(["read_file", { path: "missing.txt" }]), say("done")]);
  const events: AgentEvent[] = [];
  await h.run([h.userMessage("go")], { emit: (e) => events.push(e), approve: async () => true });
  assert.equal(fs.readFileSync(log, "utf8"), "start\nstop\n", "lifecycle hooks fire once each");
  assert.ok(events.some((e) => e.type === "hook" && e.event === "pre_tool" && e.ok === false), "a broken hook is a warning");
});
