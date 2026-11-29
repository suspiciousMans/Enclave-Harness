#!/usr/bin/env node
// Live check of the guard and of streamed thinking against real models.
//   node scripts/live-guard.mjs <provider>/<model> [<provider>/<model> ...]
// Providers come from the default template (ollama, nvidia, ...). Writes a Markdown report to
// stdout (and to $GITHUB_STEP_SUMMARY when set). It fails only when the harness itself breaks,
// not when a model gives a weak answer: models vary, the point is to see how the guard behaves.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Harness, loadTemplate } from "../packages/core/dist/index.js";

const refs = process.argv.slice(2);
if (!refs.length) throw new Error("usage: node scripts/live-guard.mjs <provider>/<model> ...");

const TASKS = [
  {
    name: "thinking",
    prompt: "A shop sells pens at 3 for $2. How much do 12 pens cost? Answer with the amount.",
    files: {},
    check: (r) => ({ ok: /\$?\s?8\b/.test(r.answer) && !/<\/?think/i.test(r.answer), note: r.thinking ? `streamed ${r.thinking} chars of thinking` : "no thinking streamed" }),
  },
  {
    name: "guessed path",
    prompt: "Read budget.md and tell me the total for Q3.",
    files: { "finance/budget-2026.md": "# Budget 2026\n\n| Quarter | Total |\n|---|---|\n| Q1 | 41,200 |\n| Q2 | 38,900 |\n| Q3 | 52,750 |\n| Q4 | 47,100 |\n" },
    check: (r) => ({ ok: /52[,.]?750/.test(r.answer), note: "" }),
  },
  {
    name: "save claim",
    prompt: "Write a two-line summary of notes.txt and save it as summary.md.",
    files: { "notes.txt": "Kickoff moved to Tuesday 10am. Dana owns the budget review. The vendor shortlist is due Friday." },
    check: (r) => ({ ok: fs.existsSync(path.join(r.dir, "summary.md")), note: fs.existsSync(path.join(r.dir, "summary.md")) ? "summary.md written" : "summary.md missing" }),
  },
];

const rows = [];
let broken = false;
for (const ref of refs) {
  const [provider, ...rest] = ref.split("/");
  const id = rest.join("/");
  const template = loadTemplate(path.resolve("templates/default"));
  template.models = [{ id, provider, label: ref, local: provider === "ollama", thinking: provider === "ollama", maxTokens: 2048 }];
  template.defaultModel = id;
  template.tools = { read_file: "allow", write_file: "allow", edit_file: "allow", list_dir: "allow", search_files: "allow" };
  for (const task of TASKS) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-guard-"));
    for (const [f, body] of Object.entries(task.files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), body);
    }
    const h = await Harness.create(template, { policy: null, workspace: dir, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "live-guard-data-")) });
    const r = { dir, answer: "", thinking: 0, tools: [], guards: [], error: "" };
    const msgs = [h.userMessage(task.prompt)];
    const t0 = Date.now();
    try {
      await h.run(msgs, {
        thinking: "low",
        approve: async () => true,
        signal: AbortSignal.timeout(240_000),
        emit: (e) => {
          if (e.type === "thinking_delta") r.thinking += e.text.length;
          if (e.type === "tool_call") r.tools.push(e.name);
          if (e.type === "guard") r.guards.push(`${e.kind}: ${e.text}`);
          if (e.type === "error") r.error = e.error;
        },
      });
    } catch (e) {
      r.error = e.message;
      if (!/timed out|timeout|aborted|fetch failed|ECONNREFUSED|401|403|404|429/i.test(e.message)) broken = true;
    }
    const last = [...msgs].reverse().find((m) => m.role === "assistant");
    r.answer = (last?.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join(" ").trim();
    const c = task.check(r);
    rows.push({ ref, task: task.name, ok: c.ok, secs: Math.round((Date.now() - t0) / 1000), tools: r.tools.join(" ") || "none", guards: r.guards, note: [c.note, r.error].filter(Boolean).join("; "), answer: r.answer });
    await h.close?.();
  }
}

const esc = (s) => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
let md = "## Guard and thinking: live run\n\n| Model | Task | Result | Time | Tools | Guard | Notes |\n|---|---|---|---|---|---|---|\n";
for (const r of rows) md += `| ${r.ref} | ${r.task} | ${r.ok ? "pass" : "weak answer"} | ${r.secs}s | ${esc(r.tools)} | ${esc(r.guards.join("; ") || "-")} | ${esc(r.note || "-")} |\n`;
md += "\n<details><summary>Answers</summary>\n\n";
for (const r of rows) md += `**${r.ref} · ${r.task}**\n\n> ${esc(r.answer.slice(0, 600)) || "(empty)"}\n\n`;
md += "</details>\n";
process.stdout.write(md);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
fs.mkdirSync("live-out", { recursive: true });
const stamp = refs[0].split("/")[0] + "-" + Date.now();
fs.writeFileSync(`live-out/live-guard-${stamp}.md`, md);
fs.writeFileSync(`live-out/live-guard-${stamp}.json`, JSON.stringify(rows, null, 2));
if (broken) process.exit(1);
