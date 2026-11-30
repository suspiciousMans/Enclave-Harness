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
let lastSkillSeen = "";
const mock = http.createServer(async (req, res) => {
  let b = "";
  for await (const c of req) b += c;
  if (req.url.endsWith("/models")) return res.end(JSON.stringify({ object: "list", data: [{ id: "mock", object: "model" }] }));
  const body = JSON.parse(b);
  const tools = body.messages.filter((m) => m.role === "tool").length;
  const firstUser = body.messages.find((m) => m.role === "user");
  const skill = String(firstUser?.content ?? "").match(/ran the \/([a-z-]+) skill/);
  if (skill) lastSkillSeen = skill[1];
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (d) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "mock", choices: [d] })}\n\n`);
  const call = (id, name, args) => {
    send({ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } });
    send({ index: 0, delta: {}, finish_reason: "tool_calls" });
  };
  const sys = String(body.messages[0]?.content ?? "");
  const say = (text) => (send({ index: 0, delta: { content: text } }), send({ index: 0, delta: {}, finish_reason: "stop" }), res.end("data: [DONE]\n\n"));
  if (sys.includes("check whether an assistant")) return say('{"met":true}');
  if (sys.includes("<goal_mode>")) {
    if (tools === 0) call("g1", "goal_criteria", { criteria: ["a greeting was given"] });
    else if (tools === 1) call("g2", "update_plan", { steps: [{ step: "Greet", status: "done" }] });
    else if (tools === 2) call("g3", "goal_report", { status: "complete", summary: "Said hello." });
    else return say("Finished.");
    return res.end("data: [DONE]\n\n");
  }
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
  // Goal mode: plans, works, reports, passes its own check, and exits 0.
  const gw = path.join(tmp, "goal-ws");
  fs.mkdirSync(gw, { recursive: true });
  const r = await run(["goal", "Say hello to the team", "--yes", "-t", tdir, "-w", gw]);
  check("cli goal runs to done and checks itself", r.code === 0 && /DONE/.test(r.out) && r.out.includes("Said hello.") && r.out.includes("Every criterion checked"), r.out.slice(-600));
}
{
  // Projects: working folder and the project's own memory, from the command line.
  const pf = path.join(tmp, "acme-folder");
  fs.mkdirSync(pf, { recursive: true });
  const made = await run(["projects", "new", "Acme rebrand", "--folder", pf, "--instructions", "Plain, warm voice.", "-t", tdir]);
  const mem = await run(["projects", "memory", "acme-rebrand", "add", "The client prefers email over calls", "-t", tdir]);
  const shown = await run(["projects", "show", "acme-rebrand", "-t", tdir]);
  const sealed = await run(["projects", "sealed", "acme-rebrand", "on", "-t", tdir]);
  const shown2 = await run(["projects", "show", "acme-rebrand", "-t", tdir]);
  check(
    "cli projects: folder, own memory and sealing",
    made.code === 0 && mem.out.includes("prefers email over calls") && shown.out.includes(pf) && shown.out.includes("1 facts") && sealed.code === 0 && shown2.out.includes("sealed"),
    [made.out, mem.out, shown.out, shown2.out].join("\n---\n"),
  );
}
{
  // Document extraction must work inside the compiled single-file binary too.
  const fx = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../packages/core/fixtures");
  const outs = await Promise.all(["pdf", "docx", "xlsx", "pptx"].map((e) => run(["read", path.join(fx, `sample.${e}`)])));
  check(
    "cli read extracts PDF, Word, Excel and PowerPoint",
    outs.every((r) => r.code === 0) && outs[0].out.includes("net 30") && outs[1].out.includes("Q4 Board Pack") && outs[2].out.includes("Laptops | 4200") && outs[3].out.includes("Roadmap 2027"),
    outs.map((r) => r.out).join("\n---\n"),
  );
}
{
  // Search: builds the index and ranks by words even when no embedding model is running.
  const sw = path.join(tmp, "search-ws");
  fs.mkdirSync(sw, { recursive: true });
  const fx = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../packages/core/fixtures");
  fs.copyFileSync(path.join(fx, "sample.pdf"), path.join(sw, "northwind.pdf"));
  fs.writeFileSync(path.join(sw, "notes.md"), "Dana chases the budget numbers.");
  const r = await run(["search", "-t", "default", "-w", sw, "termination notice"]);
  check("cli search finds a passage in a PDF", r.code === 0 && r.out.includes("northwind.pdf · page 2") && r.out.includes("90 days"), r.out);
  const i = await run(["index", "-t", "default", "-w", sw]);
  check("cli index reports files and passages", i.code === 0 && /2 files/.test(i.out), i.out);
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

{
  const r = await run(["skills", "-t", tdir]);
  check("cli skills lists template skills", r.code === 0 && r.out.includes("/create-skill") && r.out.includes("/meeting-actions"), r.out);
  const n = await run(["skills", "new", "Weekly Close", "-d", "Close the books every Friday", "-t", tdir]);
  const r2 = await run(["skills", "-t", tdir]);
  check("cli skills new creates a user skill", n.code === 0 && r2.out.includes("/weekly-close"), n.out + r2.out);
  const d = await run(["skills", "disable", "weekly-close", "-t", tdir]);
  check("cli skills disable", d.code === 0 && d.out.includes("off"), d.out);
}
{
  fs.rmSync(path.join(ws, "out"), { recursive: true, force: true });
  const r = await run(["run", "-t", tdir, "-w", ws, "--yes", "/meeting-actions from input.txt"]);
  check("cli run with a /skill command", r.code === 0 && r.out.includes("DONE shell said: ok") && lastSkillSeen === "meeting-actions", r.out + " skill seen: " + lastSkillSeen);
  const log = await run(["log", "--json", "-t", tdir]);
  let entries = [];
  try {
    entries = JSON.parse(log.out);
  } catch {}
  check(
    "cli audit log records tool calls and approvals",
    entries.some((e) => e.tool === "run_shell" && e.decision === "approved" && e.ok) && entries.some((e) => e.tool === "read_file" && e.decision === "auto"),
    log.out.slice(0, 800),
  );
  await run(["memory", "add", "Fiscal year ends in June", "-t", tdir]);
  const m = await run(["memory", "-t", tdir]);
  check("cli memory add and list", m.out.includes("Fiscal year ends in June"), m.out);
}
{
  // The standalone binary carries the default template: no templates folder, no repo, empty home.
  const bare = { ...env, ENCLAVE_HOME: path.join(tmp, "bare-home") };
  delete bare.ENCLAVE_TEMPLATES;
  const r = await run(["models", "-t", "default"], { env: bare, cwd: os.tmpdir() });
  check("cli runs the built-in default template with no templates folder", r.code === 0 && r.out.includes("ollama/llama3.3"), r.out);
}
{
  // Admin policy: locks the template, denies the shell, locks skills, copies the audit log.
  const central = path.join(tmp, "central-audit");
  const pf = path.join(tmp, "policy.yaml");
  fs.writeFileSync(pf, `templates: [smoke]\ntools: { run_shell: deny }\nskills: { create: false }\naudit: { dir: ${JSON.stringify(central)} }\nmessage: Managed by Smoke IT\n`);
  const penv = { env: { ...env, ENCLAVE_POLICY: pf } };
  const show = await run(["policy"], penv);
  check("cli policy shows the admin policy", show.code === 0 && show.out.includes(pf) && show.out.includes("run_shell=deny") && show.out.includes("locked"), show.out);
  const sk = await run(["skills", "new", "sneaky", "-t", tdir], penv);
  check("policy blocks creating skills", sk.code !== 0 && /policy does not allow changing skills/.test(sk.out), sk.out);
  const other = await run(["models", "-t", "default"], penv);
  check("policy refuses other templates", other.code !== 0 && /does not allow the "default" template/.test(other.out), other.out);
  const r = await run(["run", "-t", tdir, "-w", ws, "--yes", "do the smoke task"], penv);
  const files = fs.existsSync(central) ? fs.readdirSync(central) : [];
  const copied = files.length ? fs.readFileSync(path.join(central, files[0]), "utf8") : "";
  check("policy denies run_shell even with --yes", r.out.includes("DONE shell said: missing"), r.out);
  check("policy copies the audit log to the central folder", copied.includes('"tool":"read_file"') && copied.includes('"host":'), files.join(",") + copied.slice(0, 300));
  const csv = path.join(tmp, "audit.csv");
  const ex = await run(["log", "--export", csv, "-t", tdir]);
  check("cli log --export writes CSV", ex.code === 0 && fs.existsSync(csv) && /^ts,session,template/.test(fs.readFileSync(csv, "utf8")) && fs.readFileSync(csv, "utf8").includes("read_file"), ex.out);
}
if (process.platform !== "win32") {
  // Full-screen UI in a real pty: it should draw, take /exit and restore the terminal.
  // A tiny Python pty driver works the same on Linux and macOS (BSD and util-linux `script` differ).
  const driver = `
import fcntl, os, pty, select, struct, sys, termios, time
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 120, 0, 0))
def pump(t):
    end = time.time() + t
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if fd in r:
            try:
                d = os.read(fd, 65536)
            except OSError:
                return
            if not d:
                return
            sys.stdout.buffer.write(d); sys.stdout.flush()
pump(4); os.write(fd, b"/exit"); pump(0.4); os.write(fd, b"\\r"); pump(4)
`;
  const p = spawn("python3", ["-c", driver, ...bin, "-t", tdir, "-w", ws], { env: { ...env, TERM: "xterm-256color" }, cwd: tmp });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  const code = await Promise.race([new Promise((r) => p.on("close", r)), new Promise((r) => setTimeout(() => r("timeout"), 15000))]);
  if (code === "timeout") p.kill();
  check("tui draws, shows skills and exits on /exit", out.includes("E N C L A V E") && out.includes("/meeting-actions") && out.includes("Saved chat") && out.includes("\x1b[?1049l"), JSON.stringify(out.slice(-600)));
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
    const pv = await (await fetch(`${base}/preview?path=out/result.txt`, { headers: h })).json();
    const raw = pv.raw ? await (await fetch(base.replace(/\/api$/, "") + pv.raw)).text() : "";
    check("engine previews a written file and serves it on the preview route", pv.kind === "code" && raw === "written by enclave", JSON.stringify(pv).slice(0, 300) + raw);
    const changes = await (await fetch(`${base}/sessions/${s.id}/changes`, { headers: h })).json();
    const undo = await (await fetch(`${base}/sessions/${s.id}/undo`, { method: "POST", headers: h, body: JSON.stringify({ path: "out/result.txt" }) })).json();
    check("engine lists changed files and undoes one", changes.some((c) => c.path === "out/result.txt") && undo.restored?.[0] === "out/result.txt", JSON.stringify({ changes, undo }));
    const saved = await (await fetch(`${base}/sessions/${s.id}`, { headers: h })).json();
    check("engine saves the session", saved.messages.length >= 8, String(saved.messages?.length));
    const skills = await (await fetch(`${base}/skills`, { headers: h })).json();
    const up = await (await fetch(`${base}/files`, { method: "POST", headers: h, body: JSON.stringify({ name: "notes.txt", data: Buffer.from("attached text").toString("base64") }) })).json();
    check("engine saves an attachment into the workspace", up.path === "attachments/notes.txt" && fs.readFileSync(path.join(ws, up.path), "utf8") === "attached text", JSON.stringify(up));
    check("engine lists skills with sources", skills.some((x) => x.name === "create-skill" && x.source === "starter" && x.category) && skills.some((x) => x.name === "weekly-close" && !x.enabled), JSON.stringify(skills).slice(0, 500));
    const copied = await (await fetch(`${base}/skills/code-review/copy`, { method: "POST", headers: h, body: "{}" })).json();
    check("engine copies a starter skill into the user's own", copied.some((x) => x.name === "code-review" && x.source === "user" && x.overrides === true), JSON.stringify(copied.filter((x) => x.name === "code-review")));
    const restored = await (await fetch(`${base}/skills/code-review`, { method: "DELETE", headers: h })).json();
    check("engine restores the original when the copy is deleted", restored.some((x) => x.name === "code-review" && x.source === "starter"), JSON.stringify(restored.filter((x) => x.name === "code-review")));
    await fetch(`${base}/skills/weekly-close`, { method: "PUT", headers: h, body: JSON.stringify({ enabled: true }) });
    const one = await (await fetch(`${base}/skills/weekly-close`, { headers: h })).json();
    check("engine toggles and reads a skill", one.enabled === true && one.source === "user", JSON.stringify(one));
    const audit = await (await fetch(`${base}/audit?session=${s.id}`, { headers: h })).json();
    check("engine audit log for the session", audit.length === 3 && audit.every((e) => e.session === s.id), JSON.stringify(audit).slice(0, 500));
    const chk = await (await fetch(`${base}/schedules`, { method: "PUT", headers: h, body: JSON.stringify({ schedule: "weekdays 8:30" }) })).json();
    const task = await (await fetch(`${base}/schedules`, { method: "POST", headers: h, body: JSON.stringify({ name: "Brief", prompt: "Say hi", schedule: "daily 09:00" }) })).json();
    const tasks = await (await fetch(`${base}/schedules`, { headers: h })).json();
    await fetch(`${base}/schedules/${task.id}`, { method: "DELETE", headers: h });
    const after = await (await fetch(`${base}/schedules`, { headers: h })).json();
    check("engine checks, adds and removes a scheduled task", chk.ok && chk.next?.length === 3 && tasks.some((t) => t.id === task.id && t.nextRun) && !after.some((t) => t.id === task.id), JSON.stringify({ chk, tasks }).slice(0, 500));
    const arts = await (await fetch(`${base}/sessions/${s.id}/artifacts`, { headers: h })).json();
    check("engine lists the chat's artifacts", Array.isArray(arts), JSON.stringify(arts).slice(0, 300));
  }
  p.kill();
}

mock.close();
console.log(failures ? `\n${failures} check(s) failed` : "\nAll smoke checks passed");
process.exit(failures ? 1 : 0);
