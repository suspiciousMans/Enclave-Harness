import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { confine } from "./tools/builtin.js";
import { deepMerge, loadSkills, loadTemplate } from "./template.js";

const templates = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../templates");

test("confine keeps paths inside the workspace", () => {
  const ws = path.resolve("/tmp/ws");
  assert.equal(confine(ws, "a/b.txt"), path.join(ws, "a", "b.txt"));
  assert.throws(() => confine(ws, "../etc/passwd"));
  assert.throws(() => confine(ws, path.resolve("/etc/passwd")));
});

test("deepMerge merges objects and replaces arrays", () => {
  assert.deepEqual(deepMerge({ a: { x: 1, y: 2 }, l: [1, 2] }, { a: { y: 3 }, l: [9] }), { a: { x: 1, y: 3 }, l: [9] });
});

test("client template extends default", () => {
  const t = loadTemplate("client-example", [templates]);
  assert.equal(t.brand.productName, "Acme Assist");
  assert.equal(t.tools.run_shell, "deny");
  assert.equal(t.tools.read_file, "allow");
  assert.ok(t.providers.anthropic);
  assert.equal(t.models.length, 3);
  assert.match(t.system, /Acme Assist/);
  assert.equal(loadSkills(t.skills)[0].name, "weekly-status");
});

import fs from "node:fs";
import os from "node:os";
import { collectSkills, copySkill, createSkill, deleteSkill, matchSkillCommand, starterSkillsDir } from "./skills.js";
import { editFile, globToRegExp, searchFiles } from "./tools/builtin.js";
import { MemoryStore } from "./memory.js";
import { AuditLog, redact } from "./audit.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-test-"));

test("default template ships folder and file skills", () => {
  const t = loadTemplate("default", [templates]);
  const skills = collectSkills({ template: t.skills });
  const names = skills.map((s) => s.name);
  for (const n of ["create-skill", "draft-email", "meeting-actions", "review-document", "summarize-documents"]) assert.ok(names.includes(n), n);
  assert.deepEqual(skills.find((s) => s.name === "create-skill")!.resources, ["guide.md"]);
});

test("user and workspace skills override template skills, and can be disabled", () => {
  const user = tmp();
  createSkill(user, { name: "Draft Email", description: "mine", body: "custom" });
  const skills = collectSkills({ template: path.join(templates, "default", "skills"), user, disabled: ["review-document"] });
  const d = skills.find((s) => s.name === "draft-email")!;
  assert.equal(d.source, "user");
  assert.equal(d.body, "custom");
  assert.equal(skills.find((s) => s.name === "review-document")!.enabled, false);
  assert.equal(matchSkillCommand("/draft-email to Sam", skills)!.request, "to Sam");
  assert.equal(matchSkillCommand("/review-document x", skills), undefined);
  assert.equal(matchSkillCommand("hello /draft-email", skills), undefined);
});

test("starter library: every skill is complete, categorised and unique", () => {
  const dir = starterSkillsDir([templates])!;
  const skills = collectSkills({ starter: dir });
  assert.ok(skills.length >= 15, `only ${skills.length} starter skills`);
  assert.equal(new Set(skills.map((s) => s.name)).size, skills.length);
  for (const n of ["summarize-documents", "draft-email", "write-report", "analyze-spreadsheet", "code-review", "meeting-actions"]) assert.ok(skills.some((s) => s.name === n), n);
  for (const s of skills) {
    assert.equal(s.source, "starter");
    assert.ok(s.description.length > 20, `${s.name} needs a description`);
    assert.ok(s.category, `${s.name} needs a category`);
    assert.ok(s.body.length > 80, `${s.name} body is too short`);
  }
});

test("copying a starter skill makes an editable override; deleting it restores the original", () => {
  const user = tmp();
  const starter = starterSkillsDir([templates])!;
  const orig = collectSkills({ starter }).find((s) => s.name === "create-skill")!;
  assert.throws(() => deleteSkill(orig));
  const file = copySkill(orig, user);
  assert.ok(fs.existsSync(path.join(path.dirname(file), "guide.md")), "resource files are copied");
  assert.throws(() => copySkill(orig, user), /already have/);
  createSkill(user, { name: "create-skill", description: orig.description, body: "mine" }, true);
  let s = collectSkills({ starter, user }).find((x) => x.name === "create-skill")!;
  assert.equal(s.source, "user");
  assert.equal(s.body, "mine");
  deleteSkill(s);
  s = collectSkills({ starter, user }).find((x) => x.name === "create-skill")!;
  assert.equal(s.source, "starter");
  copySkill(orig, user, "My Create Skill");
  assert.ok(collectSkills({ starter, user }).some((x) => x.name === "my-create-skill" && x.category === "Skills"));
});

test("edit_file replaces exactly one match", async () => {
  const ws = tmp();
  fs.writeFileSync(path.join(ws, "a.txt"), "one two two");
  await assert.rejects(editFile.run({ path: "a.txt", old_string: "two", new_string: "2" }, { workspace: ws }));
  await editFile.run({ path: "a.txt", old_string: "one", new_string: "1" }, { workspace: ws });
  await editFile.run({ path: "a.txt", old_string: "two", new_string: "2", replace_all: true }, { workspace: ws });
  assert.equal(fs.readFileSync(path.join(ws, "a.txt"), "utf8"), "1 2 2");
});

test("search_files globs and greps", async () => {
  const ws = tmp();
  fs.mkdirSync(path.join(ws, "notes", "old"), { recursive: true });
  fs.mkdirSync(path.join(ws, "node_modules"));
  fs.writeFileSync(path.join(ws, "notes", "a.md"), "budget due Friday\nother");
  fs.writeFileSync(path.join(ws, "notes", "old", "b.md"), "nothing");
  fs.writeFileSync(path.join(ws, "node_modules", "c.md"), "budget");
  assert.ok(globToRegExp("**/*.md").test("notes/old/b.md"));
  assert.ok(globToRegExp("**/*.md").test("top.md"));
  const files = await searchFiles.run({ glob: "**/*.md" }, { workspace: ws });
  assert.equal(files.split("\n").sort().join(","), "notes/a.md,notes/old/b.md");
  assert.equal(await searchFiles.run({ glob: "*.md", pattern: "budget" }, { workspace: ws }), "notes/a.md:1: budget due Friday");
  // Paths stay workspace-relative when searching a subfolder, so read_file can use them as is.
  assert.equal((await searchFiles.run({ path: "notes", glob: "*.md" }, { workspace: ws })).split("\n").sort().join(","), "notes/a.md,notes/old/b.md");
});

test("memory and audit log", () => {
  const dir = tmp();
  const m = new MemoryStore(path.join(dir, "m.md"));
  m.add("Prefers short answers");
  m.add("Prefers short answers");
  m.add("Team lead is Sam");
  assert.deepEqual(m.items(), ["Prefers short answers", "Team lead is Sam"]);
  m.remove("sam");
  assert.deepEqual(m.items(), ["Prefers short answers"]);
  const log = new AuditLog(path.join(dir, "audit"));
  const base = { template: "t", model: "m", decision: "auto" as const, ok: true, ms: 1, summary: "" };
  log.append({ ...base, ts: "2026-11-27T10:00:00Z", tool: "a", input: {} });
  log.append({ ...base, ts: "2026-11-28T10:00:00Z", tool: "b", input: redact({ apiKey: "x" }), session: "s1" });
  assert.deepEqual(log.read().map((e) => e.tool), ["b", "a"]);
  assert.equal(log.read({ session: "s1" })[0].input.apiKey, "[redacted]");
});

import { extractText } from "./documents.js";
import { readFile } from "./tools/builtin.js";
import { Harness } from "./harness.js";

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures");

test("documents: PDF, Word, Excel, PowerPoint and OpenDocument become text", async () => {
  const pdf = await extractText(path.join(fixtures, "sample.pdf"));
  assert.match(pdf, /page 1 of 2[\s\S]*net 30[\s\S]*page 2 of 2[\s\S]*90 days/);
  const docx = await extractText(path.join(fixtures, "sample.docx"));
  assert.match(docx, /^# Q4 Board Pack/);
  assert.match(docx, /12% & margins/);
  assert.match(docx, /\| Dana \| Budget \| Dec 5 \|/);
  const xlsx = await extractText(path.join(fixtures, "sample.xlsx"));
  assert.match(xlsx, /## Sheet: Budget\n\| Item \| Cost \|\n\| Laptops \| 4200 \|/);
  assert.match(xlsx, /## Sheet: Notes\n\| Approved by Dana \|/);
  const pptx = await extractText(path.join(fixtures, "sample.pptx"));
  assert.match(pptx, /slide 1 ---\nRoadmap 2027\nShip the offline scanner fix\nNotes: Mention the Northwind delay/);
  assert.match(await extractText(path.join(fixtures, "sample.odt")), /\| Dana \| Budget \| Dec 5 \|/);
});

test("read_file extracts documents and refuses other binaries", async () => {
  const ws = tmp();
  fs.copyFileSync(path.join(fixtures, "sample.xlsx"), path.join(ws, "b.xlsx"));
  fs.writeFileSync(path.join(ws, "img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1]));
  assert.match(await readFile.run({ path: "b.xlsx" }, { workspace: ws }), /Laptops \| 4200/);
  await assert.rejects(readFile.run({ path: "img.png" }, { workspace: ws }), /binary file/);
});

test("attachments land in the workspace and are announced to the model", async () => {
  const ws = tmp();
  const h = await Harness.create(loadTemplate("default", [templates]), { workspace: ws, dataDir: tmp() });
  const a = h.attach("Q4 report.pdf", new Uint8Array([1, 2]));
  const b = h.attach("Q4 report.pdf", new Uint8Array([3]));
  assert.equal(a, "attachments/Q4 report.pdf");
  assert.equal(b, "attachments/Q4 report (2).pdf");
  assert.ok(fs.existsSync(path.join(ws, b)));
  const m = h.userMessage("summarize this", [a]);
  const hidden = m.content.find((p) => p.type === "text" && p.hidden);
  assert.ok(hidden && hidden.type === "text" && hidden.files?.[0] === a && hidden.text.includes(a));
  assert.equal(m.content.at(-1)?.type === "text" && m.content.at(-1)?.type === "text" ? (m.content.at(-1) as { text: string }).text : "", "summarize this");
});

import { SearchIndex, chunkText, terms } from "./search-index.js";

test("search index: words, meaning, pages and incremental updates", async () => {
  const ws = tmp();
  fs.mkdirSync(path.join(ws, "contracts"));
  fs.copyFileSync(path.join(fixtures, "sample.pdf"), path.join(ws, "contracts", "northwind.pdf"));
  fs.copyFileSync(path.join(fixtures, "sample.docx"), path.join(ws, "board.docx"));
  fs.writeFileSync(path.join(ws, "notes.md"), "Standup: Marco fixes the scanner crash.\n\nDana chases the budget numbers.");
  assert.deepEqual(terms("Payments were Pending"), ["payment", "pend"]);
  assert.equal(chunkText("--- page 1 of 2 ---\nA\n\n--- page 2 of 2 ---\nB")[1].where, "page 2");

  // A toy embedding: one dimension per concept, so "payment terms" lands near "net 30" with no shared word.
  const concepts = [/net 30|payment|invoice/i, /hire|engineer|recruit/i, /scanner|crash/i];
  let calls = 0;
  const embed = async (texts: string[]) => (calls++, texts.map((t) => concepts.map((c) => (c.test(t) ? 1 : 0.01))));
  const ix = new SearchIndex(ws, path.join(tmp(), "ix.json"), embed, "toy");
  const meaning = await ix.search("payment terms");
  assert.equal(meaning[0].file, "contracts/northwind.pdf");
  assert.equal(meaning[0].where, "page 1");
  assert.equal(meaning[0].via, "meaning");
  const words = await ix.search("budget");
  assert.ok(words.some((h) => h.file === "notes.md" && h.via !== "meaning"));
  assert.ok((await ix.search("recruiting engineers"))[0].file === "board.docx");

  // Unchanged files are not re-read or re-embedded; changed ones are.
  const before = calls;
  assert.equal((await ix.update()).added, 0);
  fs.writeFileSync(path.join(ws, "notes.md"), "New: the invoice is overdue.");
  assert.equal((await ix.update()).added, 1);
  assert.equal(calls, before + 1);
  fs.rmSync(path.join(ws, "board.docx"));
  assert.equal((await ix.update()).removed, 1);

  // Without embeddings, or when the model is missing, search still ranks by words.
  const broken = new SearchIndex(ws, path.join(tmp(), "ix2.json"), async () => { throw new Error("model not found"); }, "missing");
  assert.equal((await broken.search("invoice overdue"))[0].file, "notes.md");
  assert.match(broken.embedError ?? "", /model not found/);
});

import { applyPolicy, auditExporter, loadPolicy, stricter, workspaceAllowed } from "./policy.js";
import { auditCsv, auditRange } from "./audit.js";

test("admin policy only tightens a template", async () => {
  const dir = tmp();
  const f = path.join(dir, "policy.yaml");
  fs.writeFileSync(
    f,
    [
      "templates: [default]",
      "models: ['ollama/*']",
      "tools: { '*': ask, run_shell: deny, read_file: allow }",
      "skills: { create: false }",
      `workspaceRoots: [${JSON.stringify(dir)}]`,
      `audit: { dir: ${JSON.stringify(path.join(dir, "central"))} }`,
    ].join("\n"),
  );
  const p = loadPolicy(f)!;
  assert.equal(p.source, f);
  assert.equal(stricter("allow", "ask"), "ask");
  assert.equal(stricter("deny", "allow"), "deny");

  const base = loadTemplate("default", [templates]);
  const t = applyPolicy(base, p);
  assert.ok(t.models.every((m) => m.provider === "ollama"));
  assert.equal(t.tools.run_shell, "deny");
  // "*" raises allow to ask; a looser per-tool entry cannot lower it below the template.
  assert.equal(t.tools.list_dir, "ask");
  assert.throws(() => applyPolicy(loadTemplate("client-example", [templates]), p), /does not allow the "client-example" template/);
  assert.ok(workspaceAllowed(p, path.join(dir, "sub")));
  assert.ok(!workspaceAllowed(p, os.tmpdir()));

  const ws = path.join(dir, "ws");
  fs.mkdirSync(ws);
  const h = await Harness.create(base, { workspace: ws, dataDir: path.join(dir, "data"), policy: p });
  assert.ok(!h.tools.has("run_shell"));
  assert.ok(!h.tools.has("save_skill"));
  assert.equal(h.tools.get("write_file")?.policy, "ask");
  assert.throws(() => h.model("anthropic/claude-x"), /policy does not allow the model/);
  await assert.rejects(Harness.create(base, { workspace: os.tmpdir(), dataDir: path.join(dir, "data"), policy: p }), /does not allow the workspace/);

  // Audit entries are copied to the central folder, and export as CSV.
  h.audit.append({ ts: "2026-11-29T10:00:00.000Z", template: "default", model: "m", tool: "read_file", input: { path: "a,b" }, decision: "auto", ok: true, ms: 3, summary: 'said "hi"' });
  const central = fs.readdirSync(path.join(dir, "central"));
  assert.equal(central.length, 1);
  assert.match(central[0], /-2026-11-29\.jsonl$/);
  assert.match(fs.readFileSync(path.join(dir, "central", central[0]), "utf8"), /"host":/);
  const range = auditRange(h.audit.dir, "2026-11-29", "2026-11-29");
  assert.equal(range.length, 1);
  assert.match(auditCsv(range), /^ts,session,template,model,tool,decision,ok,ms,input,summary\n2026-11-29T10:00:00.000Z,,default,m,read_file,auto,true,3,"{""path"":""a,b""}","said ""hi"""\n$/);
  assert.equal(auditRange(h.audit.dir, "2026-11-30").length, 0);
  await h.close();
});

test("a broken policy file fails closed, and failed webhook sends are kept", async () => {
  const dir = tmp();
  const f = path.join(dir, "policy.yaml");
  fs.writeFileSync(f, "tools: { run_shell: maybe }");
  assert.throws(() => loadPolicy(f), /unknown policy "maybe"/);
  fs.writeFileSync(f, "tools: [oops");
  assert.throws(() => loadPolicy(f), /could not be read/);

  const exp = auditExporter({ audit: { webhook: "http://127.0.0.1:9/audit" } }, dir)!;
  exp({ ts: "2026-11-29T10:00:00.000Z", template: "t", model: "m", tool: "x", input: {}, decision: "auto", ok: true, ms: 1, summary: "" });
  for (let i = 0; i < 50 && !fs.existsSync(path.join(dir, "audit", "outbox.jsonl")); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(fs.readFileSync(path.join(dir, "audit", "outbox.jsonl"), "utf8"), /"tool":"x"/);
});

import { sandboxCommand, sandboxKind } from "./sandbox.js";
import { BUILTIN_TOOLS } from "./tools/builtin.js";

test("sandboxed shell: writes only in the workspace, home hidden, no network", async (t) => {
  const run = (command: string, mode: "auto" | "required" = "required", network = false) =>
    BUILTIN_TOOLS.run_shell.run({ command }, { workspace: ws, sandbox: { mode, network } });
  const ws = tmp();
  const win = process.platform === "win32";
  if (!sandboxKind()) {
    // Linux without bubblewrap: required refuses, auto runs and says so.
    assert.throws(() => sandboxCommand("sh", [], { workspace: ws, settings: { mode: "required", network: false } }), /must run in a sandbox/);
    assert.match(await run(win ? "Write-Output hi" : "echo hi", "auto"), /sandbox: none available/);
    return t.skip(`no sandbox on ${process.platform}`);
  }
  if (win) assert.equal(sandboxKind(), "appcontainer");
  const secret = path.join(os.homedir(), `.enclave-sandbox-test-${process.pid}`);
  fs.writeFileSync(secret, "top secret");
  const outside = path.join(os.homedir(), `.enclave-sandbox-out-${process.pid}`);
  const q = JSON.stringify;
  try {
    const ok = await run(win ? "Set-Content -Path made.txt -Value inside; Get-Content made.txt" : "echo inside > made.txt && cat made.txt");
    assert.match(ok, new RegExp(`sandbox: ${sandboxKind()}, no network`));
    assert.match(ok, /exit code: 0[\s\S]*inside/);
    assert.equal(fs.readFileSync(path.join(ws, "made.txt"), "utf8").trim(), "inside");
    await run(win ? `Set-Content -Path ${q(outside)} -Value x` : `echo x > ${q(outside)}`);
    assert.ok(!fs.existsSync(outside), "wrote outside the workspace");
    assert.doesNotMatch(await run(win ? `Get-Content ${q(secret)}` : `cat ${q(secret)}`), /top secret/);
    const net = win
      ? "try { $r = Invoke-WebRequest -Uri https://example.com -UseBasicParsing -TimeoutSec 8; 'HTTP ' + $r.StatusCode } catch { 'blocked: ' + $_.Exception.Message }"
      : "curl -sS -m 5 -o /dev/null -w 'HTTP %{http_code}' https://example.com";
    assert.doesNotMatch(await run(net), /HTTP [1-5]\d\d/);
    if (win) {
      // Every process a command starts ends with it: a background child cannot outlive the call.
      const marker = path.join(ws, "late.txt");
      await run(`Start-Process -WindowStyle Hidden powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep 4; Set-Content -Path ${marker.replace(/'/g, "''")} -Value late'; Start-Sleep 1`);
      await new Promise((r) => setTimeout(r, 6000));
      assert.ok(!fs.existsSync(marker), "a child process outlived the sandboxed command");
      // The network can be turned on.
      assert.match(await run(net, "required", true), /sandbox: appcontainer, network on/);
    }
  } finally {
    fs.rmSync(secret, { force: true });
    fs.rmSync(outside, { force: true });
  }
});

test("analysis runs in the OS sandbox where there is one", { skip: process.platform !== "win32" && "covered on Windows; Linux and macOS run it above" }, async () => {
  const { runAnalysis } = await import("./analysis.js");
  const ws = tmp();
  const r = await runAnalysis("return sum(rows(), 'n')", { t: [{ n: 2 }, { n: 3 }] }, { workspace: ws, sandbox: { mode: "required", network: false } });
  assert.equal(r.sandbox, "appcontainer, no network");
  assert.equal(r.error, undefined);
  assert.match(String(r.result), /^5$/);
});

import { Checkpoints, lineDiff, proposedChange } from "./changes.js";
import { csvSheet, preview } from "./preview.js";
import { SessionStore, sessionMarkdown } from "./sessions.js";

test("line diff, proposed edits and undo", () => {
  const d = lineDiff("a\nb\nc\nd\ne\nf\ng\nh\ni\nj", "a\nb\nC\nd\ne\nf\ng\nh\ni\nj\nk", 1);
  assert.deepEqual(d.map((l) => l.op + l.text), ["…1 unchanged line", " b", "-c", "+C", " d", "…5 unchanged lines", " j", "+k"]);

  const ws = tmp();
  fs.writeFileSync(path.join(ws, "notes.txt"), "one\ntwo\n");
  const ch = proposedChange(ws, "edit_file", { path: "notes.txt", old_string: "two", new_string: "2" })!;
  assert.equal(ch.added, 1);
  assert.equal(ch.removed, 1);
  assert.equal(proposedChange(ws, "write_file", { path: "new.md", content: "x" })!.isNew, true);
  assert.equal(proposedChange(ws, "read_file", { path: "notes.txt" }), undefined);

  const cp = new Checkpoints(path.join(tmp(), "cp"));
  cp.record("s1", ws, "notes.txt");
  fs.writeFileSync(path.join(ws, "notes.txt"), "changed");
  cp.record("s1", ws, "notes.txt"); // second write keeps the first original
  fs.writeFileSync(path.join(ws, "notes.txt"), "changed again");
  cp.record("s1", ws, "sub/new.md");
  fs.mkdirSync(path.join(ws, "sub"));
  fs.writeFileSync(path.join(ws, "sub", "new.md"), "# new");
  assert.deepEqual(cp.list("s1").map((c) => `${c.path}:${c.status}`), ["notes.txt:modified", "sub/new.md:added"]);
  assert.deepEqual(cp.restore("s1", "notes.txt"), ["notes.txt"]);
  assert.equal(fs.readFileSync(path.join(ws, "notes.txt"), "utf8"), "one\ntwo\n");
  assert.deepEqual(cp.restore("s1"), ["sub/new.md"]);
  assert.ok(!fs.existsSync(path.join(ws, "sub", "new.md")));
  assert.deepEqual(cp.list("s1"), []);
});

test("preview turns office files into something drawable", async () => {
  const fx = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures");
  const doc = await preview(fx, "sample.docx");
  assert.equal(doc.kind, "document");
  assert.match((doc as any).html, /<h1|<h2/);
  assert.doesNotMatch((doc as any).html, /<script/);
  const slides = await preview(fx, "sample.pptx");
  assert.equal(slides.kind, "slides");
  assert.ok((slides as any).slides.length >= 1 && (slides as any).slides[0].title);
  const sheets = await preview(fx, "sample.xlsx");
  assert.equal(sheets.kind, "sheets");
  assert.ok((sheets as any).sheets[0].rows.length > 1);
  assert.equal((await preview(fx, "sample.pdf")).kind, "pdf");
  assert.equal((await preview(fx, "nope.html")).kind, "none");
  await assert.rejects(preview(fx, "../../package.json"), /outside the workspace/);
  assert.deepEqual(csvSheet("t", 'a,"b, c"\n1,"say ""hi"""\n').rows, [["a", "b, c"], ["1", 'say "hi"']]);
});

test("chat search and Markdown export", () => {
  const store = new SessionStore(tmp());
  const s = store.create("default", "ollama/x", "Quarterly numbers");
  s.messages.push({ role: "user", content: [{ type: "text", text: "Compare Northwind invoices", files: ["attachments/a.pdf"] }] });
  s.messages.push({ role: "assistant", content: [{ type: "text", text: "Here is the comparison." }, { type: "tool_call", id: "1", name: "read_file", input: { path: "attachments/a.pdf" } }] });
  store.save(s);
  store.create("default", "ollama/x", "Other");
  assert.deepEqual(store.search("northwind").map((x) => x.title), ["Quarterly numbers"]);
  assert.match(store.search("northwind")[0].snippet!, /Northwind invoices/);
  const md = sessionMarkdown(s, "Enclave");
  assert.match(md, /^# Quarterly numbers/);
  assert.match(md, /## You\n\n- Attached: `attachments\/a.pdf`\n\nCompare Northwind invoices/);
  assert.match(md, /> Used \*\*read_file\*\* on `attachments\/a.pdf`/);
});

import { ArtifactStore } from "./artifacts.js";
import { TaskStore, Scheduler, describeSchedule, nextRun, parseSchedule } from "./scheduler.js";

test("artifacts keep every version and save into the workspace", async () => {
  const dir = tmp();
  const store = new ArtifactStore(path.join(dir, "arts"));
  const a = store.create("s1", { title: "Sales Chart", type: "svg", content: "<svg>1</svg>" });
  assert.equal(a.id, "sales-chart");
  assert.equal(store.create("s1", { title: "Sales Chart", type: "svg", content: "x" }).id, "sales-chart-2");
  store.update("s1", "sales-chart", { old_string: "1", new_string: "2" });
  assert.throws(() => store.update("s1", "sales-chart", { old_string: "zzz", new_string: "" }), /not found/);
  const got = store.get("s1", "sales-chart")!;
  assert.deepEqual(got.versions.map((v) => v.content), ["<svg>1</svg>", "<svg>2</svg>"]);
  assert.equal(store.list("s1").find((x) => x.id === "sales-chart")!.version, 2);
  const ws = path.join(dir, "ws");
  assert.equal(store.saveToWorkspace("s1", "sales-chart", ws, 1), "artifacts/sales-chart.svg");
  assert.equal(fs.readFileSync(path.join(ws, "artifacts/sales-chart.svg"), "utf8"), "<svg>1</svg>");

  // Through the harness tool, with the chat id and an event for the app.
  const h = await Harness.create(loadTemplate("default", [templates]), { workspace: ws, dataDir: path.join(dir, "data"), policy: null });
  const events: any[] = [];
  const out = await h.tools.get("artifact")!.run({ action: "create", title: "Brief", type: "markdown", content: "# Hi" }, { workspace: ws, sessionId: "chat1", emit: (e) => events.push(e) });
  assert.match(out, /id: brief, version 1/);
  assert.equal(events[0].type, "artifact");
  assert.equal(h.artifacts.list("chat1")[0].title, "Brief");
  await h.close();
});

test("schedules read like speech and fire at the right times", async () => {
  assert.deepEqual(parseSchedule("daily 09:00"), { cron: "0 9 * * *" });
  assert.deepEqual(parseSchedule("weekdays 8:30pm"), { cron: "30 20 * * 1-5" });
  assert.deepEqual(parseSchedule("weekly mon 9am"), { cron: "0 9 * * 1" });
  assert.deepEqual(parseSchedule("every 30m"), { everyMs: 1_800_000 });
  assert.throws(() => parseSchedule("sometimes"), /could not read/);
  assert.throws(() => parseSchedule("61 * * * *"), /out of range/);
  assert.equal(describeSchedule("weekdays 08:30"), "Weekdays at 08:30");
  const from = new Date(2026, 10, 27, 10, 0); // Friday 27 Nov 2026, 10:00
  assert.equal(nextRun("daily 09:00", from).getTime(), new Date(2026, 10, 28, 9, 0).getTime());
  assert.equal(nextRun("weekdays 09:00", from).getTime(), new Date(2026, 10, 30, 9, 0).getTime()); // Monday
  assert.equal(nextRun("*/15 * * * *", from).getTime(), new Date(2026, 10, 27, 10, 15).getTime());
  assert.equal(nextRun("monthly 1 07:00", from).getTime(), new Date(2026, 11, 1, 7, 0).getTime());

  const store = new TaskStore(path.join(tmp(), "schedules.json"));
  const t = store.add({ name: "Brief", prompt: "Summarize inbox/", schedule: "every 5m" });
  store.update(t.id, { nextRun: new Date(Date.now() - 1000).toISOString() }); // missed while off
  const ran: string[] = [];
  const sch = new Scheduler(store, async (task) => (ran.push(task.prompt), { session: "s9", ok: true, summary: "done" }));
  await sch.tick();
  await sch.tick(); // not due again
  assert.deepEqual(ran, ["Summarize inbox/"]);
  const after = store.get(t.id)!;
  assert.equal(after.lastRun?.session, "s9");
  assert.ok(Date.parse(after.nextRun!) > Date.now());
});

test("images go to the model as data, personal instructions in the prompt", async () => {
  const dir = tmp();
  const ws = path.join(dir, "ws");
  fs.mkdirSync(path.join(ws, "attachments"), { recursive: true });
  fs.writeFileSync(path.join(ws, "attachments", "shot.png"), Buffer.from([137, 80, 78, 71]));
  const t = loadTemplate("default", [templates]);
  let seen: any;
  const h = await Harness.create({ ...t, models: [{ id: "m", provider: "fake" }, { id: "blind", provider: "fake", vision: false }], defaultModel: "m" }, { workspace: ws, dataDir: path.join(dir, "d"), policy: null, instructions: "Answer in French." });
  h.providers.set("fake", { id: "fake", generate: async (req) => ((seen = req), { message: { role: "assistant", content: [{ type: "text", text: "ok" }] }, stopReason: "end_turn" }) });
  const msgs = [h.userMessage("what is this?", ["attachments/shot.png"])];
  assert.ok(msgs[0].content.some((p) => p.type === "image"));
  await h.run(msgs, { emit: () => {}, approve: async () => true });
  const img = seen.messages[0].content.find((p: any) => p.type === "image");
  assert.equal(img.data, Buffer.from([137, 80, 78, 71]).toString("base64"));
  assert.equal(msgs[0].content.find((p) => p.type === "image")!.hasOwnProperty("data"), false, "stored transcript keeps only the path");
  assert.match(seen.system, /<user_instructions>[\s\S]*Answer in French/);
  await h.run([h.userMessage("again", ["attachments/shot.png"])], { model: "blind", emit: () => {}, approve: async () => true });
  assert.match(JSON.stringify(seen.messages[0].content), /cannot see images/);
  await h.close();
});

test("an edit or retry takes back the artifact versions it dropped", () => {
  const store = new ArtifactStore(fs.mkdtempSync(path.join(os.tmpdir(), "art-")));
  store.create("s", { title: "Kept", type: "markdown", content: "a", msg: 1 });
  store.update("s", "kept", { content: "b", msg: 3 });
  store.create("s", { title: "Dropped", type: "markdown", content: "x", msg: 3 });
  store.rollback("s", 3);
  assert.deepEqual(store.list("s").map((a) => [a.id, a.version]), [["kept", 1]]);
});

test("cron with day of month and day of week fires on either, as cron does", async () => {
  const { nextRun, TaskStore } = await import("./scheduler.js");
  // Sunday 1 Nov 2026: the 1st of the month matches before the next Monday.
  const d = nextRun("0 9 1 * 1", new Date(2026, 9, 31, 12));
  assert.equal(d.getDate(), 1);
  const ts = new TaskStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ts-")), "s.json"));
  assert.throws(() => ts.remove("nope"), /not found/);
  const t = ts.add({ name: "A", prompt: "B", schedule: "hourly" });
  assert.throws(() => ts.update(t.id, { name: " " }), /name/);
  assert.throws(() => ts.update(t.id, { schedule: "zzz" }), /could not read/);
});
