import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Harness } from "./harness.js";
import { fakeTemplate } from "./test-helpers.js";
import { PermissionError, PermissionGate, cleanPermissions, levelPolicy, startLevel } from "./permissions.js";
import type { ModelTurn } from "./types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-perm-"));

test("levels move only tools that ask", () => {
  assert.equal(levelPolicy("readonly", "write_file", "ask"), "deny");
  assert.equal(levelPolicy("readonly", "read_file", "allow"), "allow");
  assert.equal(levelPolicy("ask", "write_file", "ask"), "ask");
  assert.equal(levelPolicy("edits", "write_file", "ask"), "allow");
  assert.equal(levelPolicy("edits", "run_shell", "ask"), "ask");
  assert.equal(levelPolicy("trusted", "run_shell", "ask"), "allow");
  assert.equal(levelPolicy("trusted", "email_send", "ask"), "ask");
  assert.equal(levelPolicy("full", "email_send", "ask"), "allow");
  for (const l of ["readonly", "ask", "edits", "trusted", "full"] as const) assert.equal(levelPolicy(l, "x", "deny"), "deny");
});

test("full access needs a password, locks after wrong guesses, and is not saved", () => {
  let t = 0;
  const g = new PermissionGate({}, () => t);
  assert.throws(() => g.set("full", "x"), /Set a password first/);
  assert.throws(() => g.setPassword("abc"), /at least 6/);
  g.setPassword("correct horse");
  assert.ok(!JSON.stringify(g.toSettings()).includes("correct horse"));
  for (let i = 0; i < 3; i++) assert.throws(() => g.set("full", "wrong"), /not right/);
  assert.throws(() => g.set("full", "correct horse"), /Too many/);
  t += 61_000;
  g.set("full", "correct horse");
  assert.equal(g.level, "full");
  assert.equal(g.toSettings().level, "trusted");
  assert.equal(startLevel(g.toSettings()), "trusted");
  g.set("ask");
  assert.throws(() => g.setPassword("another one", "nope"), PermissionError);
  g.setPassword("another one", "correct horse");
  assert.throws(() => g.set("full", "correct horse"), /not right/);
  assert.equal(cleanPermissions({ level: "full", password: "plain" }).level, "trusted");
  assert.equal(cleanPermissions({ password: "plain" }).password, undefined);
});

const call = (id: string): ModelTurn => ({ message: { role: "assistant", content: [{ type: "tool_call", id, name: "write_file", input: { path: "a.txt", content: "x" } }] }, stopReason: "tool_use" });
const done: ModelTurn = { message: { role: "assistant", content: [{ type: "text", text: "ok" }] }, stopReason: "end_turn" };

async function runAt(level: "readonly" | "ask" | "edits") {
  const g = new PermissionGate();
  g.set(level);
  const h = await Harness.create(fakeTemplate({ tools: { write_file: "ask" } }), { policy: null, dataDir: tmp(), workspace: tmp(), permissions: g });
  let n = 0;
  h.providers.set("fake", { id: "fake", generate: async () => (n++ === 0 ? call("c1") : done) });
  let asked = 0;
  const results: string[] = [];
  await h.run([{ role: "user", content: [{ type: "text", text: "go" }] }], {
    emit: (e) => e.type === "tool_result" && results.push(e.content),
    approve: async () => (asked++, false),
  });
  return { asked, wrote: fs.existsSync(path.join(h.workspace, "a.txt")), results };
}

test("the level decides whether a write asks, runs or is refused", async () => {
  const ro = await runAt("readonly");
  assert.equal(ro.asked, 0);
  assert.ok(!ro.wrote);
  assert.match(ro.results[0], /read only/);
  const ask = await runAt("ask");
  assert.equal(ask.asked, 1);
  assert.ok(!ask.wrote);
  const ed = await runAt("edits");
  assert.equal(ed.asked, 0);
  assert.ok(ed.wrote);
});
