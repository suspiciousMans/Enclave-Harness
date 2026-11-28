// End-to-end smoke test for a built `enclave` binary on any OS.
//   node scripts/smoke.mjs <path-to-enclave-binary-or-"node packages/cli/dist/index.js">
// Uses a scripted OpenAI-compatible model server so the agent loop, tools, approvals,
// templates and the engine API are all exercised without network or keys.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = process.argv.slice(2).map((a) => (fs.existsSync(a) ? path.resolve(a) : a));
if (!bin.length) throw new Error("usage: node scripts/smoke.mjs <enclave binary> [args...]");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "enclave-smoke-"));
const ws = path.join(tmp, "ws");
fs.mkdirSync(ws);
fs.writeFileSync(path.join(ws, "input.txt"), "smoke input\n");
const env = { ...process.env, ENCLAVE_HOME: path.join(tmp, "home"), ENCLAVE_TEMPLATES: path.join(root, "templates"), NO_COLOR: "1" };
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      ${detail}`}`);
  if (!ok) failures++;
};

// ---- scripted model server ----
const mock = http.createServer(async (req, res) => {
  let b = "";
  for await (const c of req) b += c;
  if (req.url.endsWith("/models")) return res.end(JSON.stringify({ object: "list", data: [{ id: "mock", object: "model" }] }));
  const body = JSON.parse(b);
  const tools = body.messages.filter((m) => m.role === "tool").length;
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (d) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "mock", choices: [d] })}\n\n`);
  const call = (id, name, args) => {
    send({ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } });
    send({ index: 0, delta: {}, finish_reason: "tool_calls" });
  };
  if (tools === 0) call("c1", "read_file", { path: "input.txt" });
  else if (tools === 1) call("c2", "write_file", { path: "out/result.txt", content: "written by enclave" });
  else if (tools === 2) call("c3", "run_shell", { command: "echo hello-from-shell" });
  else {
    const last = body.messages.at(-1).content;
    send({ index: 0, delta: { content: `DONE shell said: ${String(last).includes("hello-from-shell") ? "ok" : "missing"}` } });
    send({ index: 0, delta: {}, finish_reason: "stop" });
  }
  res.end("data: [DONE]\n\n");
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
const mockPort = mock.address().port;

const tdir = path.join(tmp, "tpl", "smoke");
fs.mkdirSync(tdir, { recursive: true });
fs.writeFileSync(
  path.join(tdir, "harness.yaml"),
  `id: smoke\nextends: default\nproviders:\n  mock: { type: openai, baseURL: "http://127.0.0.1:${mockPort}/v1" }\nmodels:\n  - { id: mock, provider: mock, label: Mock }\ndefaultModel: mock\ntools:\n  run_shell: ask\n  write_file: ask\n`,
);

const run = (args, opts = {}) =>
  new Promise((resolve) => {
    const p = spawn(bin[0], [...bin.slice(1), ...args], { env, cwd: tmp, ...opts });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });

// ---- CLI ----
{
  const r = await run(["--version"]);
  check("cli --version", r.code === 0 && /\d+\.\d+\.\d+/.test(r.out), r.out);
}
{
  const r = await run(["templates"]);
  check("cli templates lists default + client-example", r.code === 0 && r.out.includes("default") && r.out.includes("client-example"), r.out);
}
{
  const r = await run(["models", "-t", "client-example"]);
  check("cli models for client template (extends works)", r.code === 0 && r.out.includes("enclave-os/local/default"), r.out);
}
{
  const r = await run(["run", "-t", tdir, "-w", ws, "--yes", "do the smoke task"]);
  const written = fs.existsSync(path.join(ws, "out", "result.txt")) && fs.readFileSync(path.join(ws, "out", "result.txt"), "utf8") === "written by enclave";
  check("cli run: read_file, write_file, run_shell", r.code === 0 && written && r.out.includes("DONE shell said: ok"), r.out);
}
{
  fs.rmSync(path.join(ws, "out"), { recursive: true, force: true });
  const r = await run(["run", "-t", tdir, "-w", ws, "do the smoke task"], { stdio: ["ignore", "pipe", "pipe"] });
  check("cli run without --yes declines risky tools", !fs.existsSync(path.join(ws, "out", "result.txt")), r.out);
}
{
  const r = await run(["templates", "new", "acme", "--dir", path.join(tmp, "tpl")]);
  const r2 = await run(["models", "-t", path.join(tmp, "tpl", "acme")]);
  check("cli templates new scaffolds a working client template", r.code === 0 && r2.code === 0 && r2.out.includes("ollama/llama3.3"), r.out + r2.out);
}

// ---- engine API ----
{
  const token = "smoke-token";
  const p = spawn(bin[0], [...bin.slice(1), "serve", "-t", tdir, "-w", ws, "-p", "0", "--token", token], { env, cwd: tmp });
  const port = await new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error("engine did not start: " + buf)), 20000);
    p.stdout.on("data", (d) => {
      buf += d;
      const m = buf.match(/ENCLAVE_ENGINE_READY port=(\d+)/);
      if (m) {
        clearTimeout(t);
        resolve(Number(m[1]));
      }
    });
    p.stderr.on("data", (d) => (buf += d));
  }).catch((e) => {
    check("engine starts", false, e.message);
    return 0;
  });
  if (port) {
    const base = `http://127.0.0.1:${port}/api`;
    const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    check("engine rejects missing token", (await fetch(`${base}/info`)).status === 401);
    const info = await (await fetch(`${base}/info`, { headers: h })).json();
    check("engine /info", info.template?.id === "smoke" && info.tools.some((t) => t.name === "run_shell"), JSON.stringify(info));
    const s = await (await fetch(`${base}/sessions`, { method: "POST", headers: h, body: "{}" })).json();
    fs.rmSync(path.join(ws, "out"), { recursive: true, force: true });
    const res = await fetch(`${base}/sessions/${s.id}/messages`, { method: "POST", headers: h, body: JSON.stringify({ text: "smoke" }) });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const events = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const line = buf.slice(0, i).replace(/^data: /, "");
        buf = buf.slice(i + 2);
        const e = JSON.parse(line);
        events.push(e);
        if (e.type === "approval_required") await fetch(`${base}/approvals/${e.id}`, { method: "POST", headers: h, body: JSON.stringify({ approve: true }) });
      }
    }
    const approvals = events.filter((e) => e.type === "approval_required").length;
    const text = events.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
    check("engine SSE run with approvals", approvals === 2 && text.includes("DONE shell said: ok") && fs.existsSync(path.join(ws, "out", "result.txt")), JSON.stringify(events).slice(0, 2000));
    const saved = await (await fetch(`${base}/sessions/${s.id}`, { headers: h })).json();
    check("engine saves the session", saved.messages.length >= 8, String(saved.messages?.length));
  }
  p.kill();
}

mock.close();
console.log(failures ? `\n${failures} check(s) failed` : "\nAll smoke checks passed");
process.exit(failures ? 1 : 0);
