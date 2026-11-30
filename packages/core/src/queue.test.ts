import test from "node:test";
import assert from "node:assert/strict";
import { PromptQueue } from "./queue.js";
import { asideMessages, asideContext } from "./aside.js";
import type { Message } from "./types.js";

test("queue runs in order, reorders, edits and pauses", () => {
  const q = new PromptQueue();
  const a = q.add("one");
  const b = q.add("two");
  const c = q.add("three");
  q.move(c.id, 0);
  assert.deepEqual(q.items.map((x) => x.text), ["three", "one", "two"]);
  assert.ok(q.edit(b.id, "two!"));
  assert.ok(!q.edit(b.id, "  "));
  q.remove(a.id);
  q.paused = true;
  assert.equal(q.next(), undefined);
  q.paused = false;
  assert.equal(q.next()?.text, "three");
  assert.equal(q.next()?.text, "two!");
  assert.equal(q.next(), undefined);
});

test("side question context is plain text, alternating, and ends with the question", () => {
  const msgs: Message[] = [
    { role: "user", content: [{ type: "text", text: "build a site" }] },
    { role: "assistant", content: [{ type: "tool_call", id: "1", name: "write_file", input: {} }] },
    { role: "user", content: [{ type: "tool_result", id: "1", content: "ok", isError: false }] },
    { role: "assistant", content: [{ type: "text", text: "Writing the files now." }] },
  ];
  const out = asideMessages(msgs, "what framework?");
  assert.equal(out[0].role, "user");
  for (let i = 1; i < out.length; i++) assert.notEqual(out[i].role, out[i - 1].role);
  assert.equal(out[out.length - 1].role, "user");
  assert.match(JSON.stringify(out[out.length - 1]), /Side question: what framework\?/);
  assert.ok(asideContext(msgs).every((m) => m.content.every((p) => p.type === "text")));
  assert.equal(msgs.length, 4, "the chat is untouched");
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Harness } from "./harness.js";
import { fakeTemplate } from "./test-helpers.js";
import type { ModelTurn } from "./types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-stop-"));
const call = (id: string): ModelTurn => ({ message: { role: "assistant", content: [{ type: "tool_call", id, name: "write_file", input: { path: "a.txt", content: "x" } }] }, stopReason: "tool_use" });

test("Stop ends the run even when pressed while a tool waits, and nothing resumes", async () => {
  const h = await Harness.create(fakeTemplate({ tools: { write_file: "ask" } }), { policy: null, dataDir: tmp(), workspace: tmp() });
  let calls = 0;
  h.providers.set("fake", { id: "fake", generate: async () => (calls++, call(`c${calls}`)) });
  const ac = new AbortController();
  const events: string[] = [];
  await assert.rejects(
    h.run([{ role: "user", content: [{ type: "text", text: "go" }] }], {
      signal: ac.signal,
      emit: (e) => events.push(e.type),
      // Stop is pressed while the approval is pending; the handler answers after the signal fired.
      approve: async () => (ac.abort(), true),
    }),
    /Stopped/,
  );
  assert.equal(calls, 1, "no further model turn after Stop");
  assert.ok(!fs.existsSync(path.join(h.workspace, "a.txt")), "the held write did not run");
});

test("Stop pressed after a guard cut-off does not start a fresh turn", async () => {
  const h = await Harness.create(fakeTemplate(), { policy: null, dataDir: tmp(), workspace: tmp() });
  const ac = new AbortController();
  let calls = 0;
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      calls++;
      ac.abort(); // the user clicks Stop while this turn is in flight; the turn then "finishes" normally
      return { message: { role: "assistant", content: [{ type: "text", text: "still going" }] }, stopReason: "end_turn" };
    },
  });
  await assert.rejects(h.run([{ role: "user", content: [{ type: "text", text: "go" }] }], { signal: ac.signal, emit: () => {}, approve: async () => true }), /Stopped/);
  assert.equal(calls, 1);
});

test("a model that goes silent is cut off and asked again, then reported", async () => {
  const h = await Harness.create(fakeTemplate({ stallSeconds: { first: 0.2, stream: 0.2 } }), { policy: null, dataDir: tmp(), workspace: tmp() });
  let calls = 0;
  const notes: string[] = [];
  h.providers.set("fake", {
    id: "fake",
    generate: (req) =>
      new Promise((resolve, reject) => {
        calls++;
        if (calls === 2) return resolve({ message: { role: "assistant", content: [{ type: "text", text: "back" }] }, stopReason: "end_turn" });
        req.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  });
  const stop = await h.run([{ role: "user", content: [{ type: "text", text: "go" }] }], { emit: (e) => e.type === "notice" && notes.push(e.text), approve: async () => true });
  assert.equal(stop, "end_turn");
  assert.equal(calls, 2);
  assert.match(notes.join(), /went quiet/);

  let n = 0;
  h.providers.set("fake", { id: "fake", generate: (req) => new Promise((_, reject) => (n++, req.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) });
  await assert.rejects(h.run([{ role: "user", content: [{ type: "text", text: "go" }] }], { emit: () => {}, approve: async () => true }), /stopped responding/);
  assert.equal(n, 3);
});
