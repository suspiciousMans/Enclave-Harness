import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Harness } from "./harness.js";
import { MemoryBook } from "./memory.js";
import { fakeTemplate } from "./test-helpers.js";
import type { ModelTurn } from "./types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-mem-"));
const say = (text: string): ModelTurn => ({ message: { role: "assistant", content: [{ type: "text", text }] }, stopReason: "end_turn" });

test("memory book: scopes, edit, remove, text round trip, and old bullet files are read in", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "t.md"), "- Likes short answers\n- Team lead is Sam\n");
  const m = new MemoryBook(path.join(dir, "t.md"));
  assert.deepEqual(m.items(), ["Likes short answers", "Team lead is Sam"]);
  const a = path.join(dir, "projA");
  const b = path.join(dir, "projB");
  m.add("Uses pnpm", { scope: "folder", folder: a, source: "assistant" });
  m.add("Uses yarn", { scope: "folder", folder: b });
  assert.deepEqual(m.items(a), ["Likes short answers", "Team lead is Sam", "Uses pnpm"]);
  assert.deepEqual(m.items(b).slice(2), ["Uses yarn"]);
  m.add("uses PNPM", { scope: "folder", folder: a });
  assert.equal(m.list().length, 4, "no duplicates");
  const e = m.list(a).find((x) => x.text === "Uses pnpm")!;
  m.update(e.id, { text: "Uses pnpm 9", scope: "global" });
  assert.deepEqual(m.items(b).includes("Uses pnpm 9"), true);
  // Edit as text keeps folder entries and replaces the global list.
  m.write("- One\n- Two");
  assert.deepEqual(m.items(a), ["One", "Two"]);
  assert.equal(m.list().length, 3);
  assert.equal(new MemoryBook(path.join(dir, "t.md")).list().length, 3, "saved to disk");
  m.remove("two");
  assert.equal(m.remove(m.list(b).find((x) => x.text === "Uses yarn")!.id), 1);
  assert.throws(() => m.remove("nothing like this"));
});

test("memory: folder facts reach the prompt only in that folder; the tool takes a scope", async () => {
  const dir = tmp();
  const ws = path.join(dir, "ws");
  fs.mkdirSync(ws);
  const h = await Harness.create(fakeTemplate({ tools: { memory: "allow" } as never }), { policy: null, dataDir: dir, workspace: ws });
  h.memory.add("Prefers metric units");
  let n = 0;
  h.providers.set("fake", {
    id: "fake",
    generate: async () =>
      ++n === 1
        ? { message: { role: "assistant", content: [{ type: "tool_call", id: "c", name: "memory", input: { action: "add", text: "Invoices live in /billing", scope: "folder" } }] }, stopReason: "tool_use" }
        : say("done"),
  });
  await h.run([h.userMessage("remember where invoices are")], { emit: () => {}, approve: async () => true });
  assert.equal(h.memory.list()[1].scope, "folder");
  assert.equal(h.memory.list()[1].source, "assistant");
  const sys = h.systemPrompt();
  assert.match(sys, /<memory>[\s\S]*Prefers metric units[\s\S]*<\/memory>/);
  assert.match(sys, /<folder_memory[^>]*>[\s\S]*Invoices live in \/billing/);
  const other = await Harness.create(fakeTemplate({ tools: { memory: "allow" } as never }), { policy: null, dataDir: dir, workspace: dir });
  assert.doesNotMatch(other.systemPrompt(), /Invoices live/);
  assert.match(other.systemPrompt(), /Prefers metric/);
});

test("memory: learning from a chat keeps real facts, drops secrets and repeats, and can be switched off", async () => {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ tools: { memory: "allow" } as never }), { policy: null, dataDir: dir, workspace: dir });
  h.providers.set("fake", {
    id: "fake",
    generate: async () =>
      say('Sure: [{"text":"Prefers answers in British English","scope":"global"},{"text":"My password is hunter2","scope":"global"},{"text":"Reports go in /out","scope":"folder"}]'),
  });
  const chat = [h.userMessage("From now on please use British English, and put reports in /out"), { role: "assistant" as const, content: [{ type: "text" as const, text: "Understood." }] }];
  const added = await h.learn(chat);
  assert.deepEqual(added, ["Prefers answers in British English", "Reports go in /out"]);
  assert.deepEqual(h.memory.list().map((e) => e.source), ["learned", "learned"]);
  assert.deepEqual(await h.learn(chat), [], "nothing new the second time");
  h.memoryAuto = false;
  h.memory.clear();
  assert.deepEqual(await h.learn(chat), []);
});

test("memory book: a second reader (the command line next to the app) does not lose the other's changes", () => {
  const dir = tmp();
  const a = new MemoryBook(path.join(dir, "t.md"));
  const b = new MemoryBook(path.join(dir, "t.md"));
  a.add("From the app");
  b.add("From the CLI");
  a.add("Again from the app");
  assert.deepEqual(new MemoryBook(path.join(dir, "t.md")).items(), ["From the app", "From the CLI", "Again from the app"]);
  assert.deepEqual(b.items(), ["From the app", "From the CLI", "Again from the app"]);
});
