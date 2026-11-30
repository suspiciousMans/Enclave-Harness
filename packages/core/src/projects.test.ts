import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Harness } from "./harness.js";
import { ProjectStore } from "./projects.js";
import { fakeTemplate } from "./test-helpers.js";
import type { GenerateRequest, ModelTurn } from "./types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-proj-"));
const say = (text: string): ModelTurn => ({ message: { role: "assistant", content: [{ type: "text", text }] }, stopReason: "end_turn" });
const call = (name: string, input: Record<string, unknown>): ModelTurn => ({ message: { role: "assistant", content: [{ type: "tool_call", id: `c${Math.random()}`, name, input }] }, stopReason: "tool_use" });

test("projects: working folder is checked and can be cleared; memory is the project's own", () => {
  const store = new ProjectStore(tmp());
  const folder = tmp();
  const p = store.create({ name: "Acme rebrand", folder, globalMemory: false });
  assert.equal(p.folder, path.resolve(folder));
  assert.equal(p.globalMemory, false);
  assert.throws(() => store.create({ name: "Bad", folder: path.join(folder, "nope") }), /no folder at/);
  assert.throws(() => store.update(p.id, { folder: path.join(folder, "nope") }), /no folder at/);
  assert.equal(store.update(p.id, { folder: "" }).folder, undefined);
  assert.equal(store.update(p.id, { globalMemory: true }).globalMemory, undefined, "true is the default and is not stored");
  store.memory(p.id).add("The client's name is spelled Acme, not ACME", { source: "user" });
  assert.match(store.prompt(p.id), /<project_memory>[\s\S]*spelled Acme/);
  assert.equal(store.list()[0].memories, 1);
  const other = store.create({ name: "Other" });
  assert.equal(store.memory(other.id).list().length, 0, "another project does not see it");
});

test("in a project: the memory tool saves project facts to the project, and a sealed project hides the person's memory", async () => {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ tools: { read_file: "allow", memory: "allow" } }), { policy: null, dataDir: tmp(), workspace: dir });
  h.memory.add("Prefers short answers", { scope: "global", source: "user" });
  const open = h.projects.create({ name: "Open" });
  const sealed = h.projects.create({ name: "Sealed", globalMemory: false });
  let turn = 0;
  const reqs: GenerateRequest[] = [];
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      reqs.push({ ...req, messages: [...req.messages] });
      if (req.system.includes("decide what an assistant should remember")) return say("[]");
      return turn++ % 2 === 0 ? call("memory", { action: "add", text: "Deadline is the 14th", scope: "folder" }) : say("noted");
    },
  });
  const run = (project: string) => h.run([h.userMessage("remember the deadline")], { project, emit: () => {}, approve: async () => true });
  await run(open.id);
  assert.deepEqual(h.projects.memory(open.id).items(), ["Deadline is the 14th"]);
  assert.equal(h.memory.items().includes("Deadline is the 14th"), false, "not in the person's memory");
  assert.match(reqs[0].system, /Prefers short answers/, "an open project still uses the person's memory");
  assert.match(h.systemPrompt(open.id), /<project_memory>[\s\S]*Deadline is the 14th/, "the next chat sees it");

  await run(sealed.id);
  assert.doesNotMatch(reqs[reqs.length - 1].system, /Prefers short answers/, "a sealed project does not see the person's memory");
  // In a sealed project even a "global" fact stays in the project.
  turn = 0;
  h.providers.set("fake", { id: "fake", generate: async () => (turn++ % 2 === 0 ? call("memory", { action: "add", text: "Likes tables", scope: "global" }) : say("ok")) });
  await run(sealed.id);
  assert.deepEqual(h.projects.memory(sealed.id).items().sort(), ["Deadline is the 14th", "Likes tables"]);
  assert.equal(h.memory.items().includes("Likes tables"), false);
  await h.close();
});

test("learning in a project keeps project facts in the project", async () => {
  const h = await Harness.create(fakeTemplate({ tools: { memory: "allow" } }), { policy: null, dataDir: tmp(), workspace: tmp() });
  const p = h.projects.create({ name: "Acme" });
  h.providers.set("fake", { id: "fake", generate: async () => say('[{"text":"Acme launches in March","scope":"folder"},{"text":"Prefers metric units","scope":"global"}]') });
  const added = await h.learn([h.userMessage("We launch Acme in March and I always use metric units please")], { project: p.id });
  assert.equal(added.length, 2);
  assert.deepEqual(h.projects.memory(p.id).items(), ["Acme launches in March"]);
  assert.deepEqual(h.memory.items(), ["Prefers metric units"]);
  await h.close();
});

test("engine API: project memory, and a chat in a project switches to its working folder", async () => {
  const { startServer } = await import("./server.js");
  const templates = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../templates");
  const dir = tmp();
  const home = tmp();
  const folder = tmp();
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ workspace: home, updates: { check: false } }));
  // A model that just answers, so the chat can run.
  const model = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url?.includes("/models")) return res.end(JSON.stringify({ data: [{ id: "llama3.3" }] }));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
  });
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  process.env.ENCLAVE_OLLAMA_BASE_URL = `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`;
  const srv = await startServer({ port: 0, templatePaths: [templates], dataDir: dir, noScheduler: true, token: "t" });
  const call = async (method: string, p: string, b?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${srv.port}${p}`, { method, headers: { "content-type": "application/json", authorization: "Bearer t" }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, data: (await r.json().catch(() => ({}))) as any };
  };
  try {
    const p = (await call("POST", "/api/projects", { name: "Acme", folder })).data;
    assert.equal(p.folder, path.resolve(folder));
    assert.equal((await call("PUT", `/api/projects/${p.id}`, { folder: path.join(folder, "missing") })).status, 400);

    let mem = (await call("POST", `/api/projects/${p.id}/memory`, { text: "Client prefers email over calls" })).data;
    assert.equal(mem.entries.length, 1);
    const id = mem.entries[0].id;
    mem = (await call("PUT", `/api/projects/${p.id}/memory/${id}`, { text: "Client prefers email" })).data;
    assert.equal(mem.entries[0].text, "Client prefers email");
    assert.equal((await call("GET", `/api/projects/${p.id}`)).data.memories, 1);
    assert.equal((await call("DELETE", `/api/projects/${p.id}/memory/${id}`)).data.entries.length, 0);

    assert.equal((await call("GET", "/api/info")).data.workspace, path.resolve(home));
    const s = (await call("POST", "/api/sessions", { project: p.id })).data;
    const r = await fetch(`http://127.0.0.1:${srv.port}/api/sessions/${s.id}/messages`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t" }, body: JSON.stringify({ text: "hello" }) });
    const events = (await r.text()).split("\n\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    assert.ok(events.some((e) => e.type === "notice" && e.text.includes(path.resolve(folder))), JSON.stringify(events.slice(0, 4)));
    assert.equal((await call("GET", "/api/info")).data.workspace, path.resolve(folder), "the chat ran in the project's folder");
  } finally {
    delete process.env.ENCLAVE_OLLAMA_BASE_URL;
    await srv.close();
    model.close();
  }
});
