import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Harness } from "./harness.js";
import { checkArgs, closest, Guard, runawayRepeat, similarFiles } from "./guard.js";
import { ThinkSplitter } from "./providers/openai-compat.js";
import { fakeTemplate } from "./test-helpers.js";
import type { AgentEvent, GenerateRequest, Message, ModelTurn } from "./types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-guard-"));
const say = (text: string): ModelTurn => ({ message: { role: "assistant", content: [{ type: "text", text }] }, stopReason: "end_turn" });
const call = (name: string, input: Record<string, unknown>, id = `c${Math.random()}`): ModelTurn => ({ message: { role: "assistant", content: [{ type: "tool_call", id, name, input }] }, stopReason: "tool_use" });
const lastUserText = (req: GenerateRequest) => {
  const m = req.messages[req.messages.length - 1] as Message;
  return m.content.map((p) => (p.type === "text" ? p.text : p.type === "tool_result" ? p.content : "")).join("\n");
};

test("guard helpers: runaway text, argument checks, close names, similar files, <think> splitting", () => {
  assert.equal(runawayRepeat("A normal answer that ends here."), undefined);
  assert.ok(runawayRepeat("Intro. " + "I will check the file. ".repeat(12)));
  assert.ok(runawayRepeat("ok " + "the ".repeat(70)));
  // Legitimate repetition is not a loop.
  assert.equal(runawayRepeat("| Name | Qty |\n|-------|-------|-------|-------|-------|\n"), undefined);
  assert.equal(runawayRepeat("Report\n" + "=".repeat(120)), undefined);
  assert.equal(runawayRepeat("<table>\n" + "<tr><td>0</td></tr>\n".repeat(6)), undefined);

  const spec = { name: "read_file", description: "", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } };
  assert.deepEqual(checkArgs(spec, { path: "a.md" }), []);
  assert.match(checkArgs(spec, {}).join(), /"path" is required/);
  assert.match(checkArgs(spec, { path: 3 }).join(), /should be string, not integer/);
  assert.match(checkArgs(spec, { file: "a" }).join(), /"file" is not an argument/);
  assert.match(checkArgs(spec, { _invalid_json: "{path:" }).join(), /not valid JSON/);

  assert.deepEqual(closest("readfile", ["read_file", "write_file", "list_dir"]).slice(0, 1), ["read_file"]);
  assert.deepEqual(closest("open_file", ["read_file", "list_dir"]).slice(0, 1), ["read_file"]);

  const dir = tmp();
  fs.mkdirSync(path.join(dir, "reports"));
  fs.writeFileSync(path.join(dir, "reports", "q3-summary.md"), "x");
  fs.writeFileSync(path.join(dir, "notes.txt"), "x");
  assert.deepEqual(similarFiles(dir, "q3_summary.md"), ["reports/q3-summary.md"]);

  const split = (chunks: string[]) => {
    const s = new ThinkSplitter();
    const out = [...chunks.flatMap((c) => s.push(c)), ...s.flush()];
    return { think: out.filter((p) => p.thinking).map((p) => p.text).join(""), text: out.filter((p) => !p.thinking).map((p) => p.text).join("") };
  };
  assert.deepEqual(split(["<think>plan it</think>The answer"]), { think: "plan it", text: "The answer" });
  assert.deepEqual(split(["<thi", "nk>a", "b</th", "ink>", "done"]), { think: "ab", text: "done" });
  assert.deepEqual(split(["x < y and <b>bold</b>"]), { think: "", text: "x < y and <b>bold</b>" });
});

test("guard: unknown tools and bad arguments are blocked with a hint; repeats are noted then skipped", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "a.md"), "hello");
  const h = await Harness.create(fakeTemplate(), { policy: null, dataDir: tmp(), workspace: dir });
  const events: AgentEvent[] = [];
  const seen: string[] = [];
  const script = [
    call("readfile", { path: "a.md" }),
    call("read_file", { file: "a.md" }),
    call("read_file", { path: "a.md" }),
    call("read_file", { path: "a.md" }),
    call("read_file", { path: "a.md" }),
    say("It says hello."),
  ];
  let i = 0;
  h.providers.set("fake", { id: "fake", generate: async (req) => (i && seen.push(lastUserText(req)), script[i++]) });
  await h.run([h.userMessage("what is in a.md?")], { emit: (e) => events.push(e), approve: async () => true });
  assert.match(seen[0], /no tool called "readfile". Did you mean "read_file"/);
  assert.match(seen[1], /read_file was not run: "path" is required.*"file" is not an argument.*read_file\(\{ path: string \}\)/s);
  assert.equal(seen[2], "hello");
  assert.match(seen[3], /hello\n\n\[guard\] Note: this is the same call and the same result/);
  assert.match(seen[4], /already called read_file with exactly these arguments 2 times.*It was not run again/s);
  const kinds = events.filter((e) => e.type === "guard").map((e) => (e as { kind: string }).kind);
  assert.deepEqual(kinds, ["unknown_tool", "bad_args", "repeat", "repeat"]);
});

test("guard: a guessed path gets real suggestions; a run of failures is told to rethink; too many corrections end in a tool-free answer", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "budget-2026.xlsx.md"), "rows");
  const h = await Harness.create(fakeTemplate(), { policy: null, dataDir: tmp(), workspace: dir, guard: { maxNudges: 3 } });
  const reqs: GenerateRequest[] = [];
  let i = 0;
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      reqs.push({ ...req, messages: [...req.messages] });
      i++;
      if (i <= 4) return call("read_file", { path: `budget${i}.md` });
      if (i <= 6) return call("nope_tool", { x: i });
      return say("I could not find it.");
    },
  });
  const events: AgentEvent[] = [];
  await h.run([h.userMessage("open the budget")], { emit: (e) => events.push(e), approve: async () => true });
  assert.match(lastUserText(reqs[1]), /Files with similar names: budget-2026\.xlsx\.md/);
  assert.match(lastUserText(reqs[4]), /last several tool calls all failed/);
  const kinds = events.filter((e) => e.type === "guard").map((e) => (e as { kind: string }).kind);
  assert.ok(kinds.includes("stalled"));
  assert.ok(kinds.includes("wrap_up"));
  // After too many corrections the model gets no tools and is asked for its best answer.
  const last = reqs[reqs.length - 1];
  assert.equal(last.tools.length, 0);
  assert.match(lastUserText(last), /Stop using tools now/);
});

test("guard: an answer claiming a file that was never written is sent back once", async () => {
  const dir = tmp();
  const h = await Harness.create(fakeTemplate({ tools: { read_file: "allow", write_file: "allow" } }), { policy: null, dataDir: tmp(), workspace: dir });
  let i = 0;
  const reqs: GenerateRequest[] = [];
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      reqs.push({ ...req, messages: [...req.messages] });
      i++;
      if (i === 1) return say("Done! I saved the summary to `summary.md`.");
      if (i === 2) return call("write_file", { path: "summary.md", content: "# Summary" });
      return say("I wrote summary.md.");
    },
  });
  const events: AgentEvent[] = [];
  await h.run([h.userMessage("summarise to a file")], { emit: (e) => events.push(e), approve: async () => true });
  assert.match(lastUserText(reqs[1]), /says summary\.md was created or saved, but no tool wrote it/);
  assert.equal(fs.readFileSync(path.join(dir, "summary.md"), "utf8"), "# Summary");
  assert.equal(events.filter((e) => e.type === "guard").length, 1);
  // A true claim passes.
  assert.equal(new Guard(dir, []).checkAnswer("I saved summary.md."), undefined);
});

test("guard: a reply stuck repeating itself is cut off and the model is told to finish", async () => {
  const h = await Harness.create(fakeTemplate(), { policy: null, dataDir: tmp(), workspace: tmp() });
  let i = 0;
  const reqs: GenerateRequest[] = [];
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      reqs.push({ ...req, messages: [...req.messages] });
      if (i++ === 0) {
        req.onEvent?.({ type: "text_delta", text: "Here is the plan. " });
        for (let k = 0; k < 200 && !req.signal?.aborted; k++) req.onEvent?.({ type: "text_delta", text: "Let me check that again. " });
        if (req.signal?.aborted) throw new Error("aborted");
        return say("never");
      }
      return say("The plan is done.");
    },
  });
  const events: AgentEvent[] = [];
  await h.run([h.userMessage("plan")], { emit: (e) => events.push(e), approve: async () => true });
  assert.ok(events.some((e) => e.type === "guard" && e.kind === "runaway_text"));
  const kept = reqs[1].messages[reqs[1].messages.length - 2] as Message;
  assert.equal(kept.role, "assistant");
  const keptText = kept.content.map((p) => (p.type === "text" ? p.text : "")).join("");
  assert.ok(keptText.startsWith("Here is the plan."));
  assert.ok(keptText.length < 200, "the repeated tail is dropped");
  assert.match(lastUserText(reqs[1]), /stuck repeating/);
  assert.equal((events.filter((e) => e.type === "done").pop() as { stopReason: string }).stopReason, "end_turn");
});

test("guard: can be turned off", async () => {
  const h = await Harness.create(fakeTemplate(), { policy: null, dataDir: tmp(), workspace: tmp(), guard: { enabled: false } });
  let i = 0;
  h.providers.set("fake", { id: "fake", generate: async () => (i++ === 0 ? call("readfile", {}) : say("ok")) });
  const events: AgentEvent[] = [];
  await h.run([h.userMessage("x")], { emit: (e) => events.push(e), approve: async () => true });
  assert.equal(events.filter((e) => e.type === "guard").length, 0);
  assert.ok(events.some((e) => e.type === "tool_result" && /Unknown tool/.test(e.content)));
});

test("a model that cannot reason is asked again without the thinking setting, and remembered", async () => {
  const { OpenAICompatProvider } = await import("./providers/openai-compat.js");
  const bodies: Record<string, unknown>[] = [];
  const srv = (await import("node:http")).createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    bodies.push(body);
    if (body.reasoning_effort) {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: '"qwen2.5:1.5b" does not support thinking' } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "<think>hmm</think>Hi" }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const p = new OpenAICompatProvider("ollama", { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "x" } as never);
  const thinking: string[] = [];
  const req = { model: "qwen2.5:1.5b", system: "", messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }], tools: [], thinking: "low" as const, onEvent: (e: { type: string; text?: string }) => e.type === "thinking_delta" && thinking.push(e.text!) };
  const r1 = await p.generate(req as never);
  const r2 = await p.generate(req as never);
  srv.close();
  assert.deepEqual(r1.message.content, [{ type: "text", text: "Hi" }]);
  assert.deepEqual(r2.message.content, [{ type: "text", text: "Hi" }]);
  assert.deepEqual(thinking, ["hmm", "hmm"]);
  assert.equal(bodies.length, 3, "one refused try, then remembered");
});
