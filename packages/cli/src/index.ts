#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { emitKeypressEvents } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  extractText,
  isDocument,
  Harness,
  SessionStore,
  rewindSession,
  appDataDir,
  FleetStore,
  FLEET_REGISTRY_FILE,
  listTemplates,
  loadTemplate,
  readConfig,
  PermissionGate,
  PERMISSION_LEVELS,
  isPermissionLevel,
  createSkill,
  copySkill,
  newGoal,
  ProjectStore,
  starterSkillsDir,
  deleteSkill,
  scaffoldTemplate,
  sessionsDir,
  startServer,
  titleFrom,
  userTemplatesDir,
  writeConfig,
  type AgentEvent,
  type Message,
  loadPolicy,
  policySummary,
  systemPolicyPath,
  templateAllowed,
  workspaceAllowed,
  auditRange,
  auditCsv,
  TaskStore,
  describeSchedule,
  BUILTIN_CONNECTORS,
  connectorAllowed,
  connectorTools,
  detectDriveFolders,
  serveToolsOverStdio,
  testConnector,
  type BuiltinConnector,
  speak,
  transcribe,
  voiceStatus,
  downloadWhisperModel,
  WHISPER_MODELS,
  analysisWorkerMain,
  setAnalysisWorker,
  priceLabel,
  speedLabel,
  VERSION as ENGINE_VERSION,
  NoticeCenter,
  isThinkingLevel,
  newPlan,
  type PlanDraft,
} from "@enclave/core";


// ---------- tiny arg parser ----------
const argv = process.argv.slice(2);
const BOOLEAN_FLAGS = new Set(["sealed", "clear", "yes", "help", "version", "remote", "json", "plain", "speak", "plan", "approve"]);
const flags: Record<string, string | boolean> = {};
const positional: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const [k, v] = a.slice(2).split("=", 2);
    if (v !== undefined) flags[k] = v;
    else if (BOOLEAN_FLAGS.has(k)) flags[k] = true;
    else if (argv[i + 1] && !argv[i + 1].startsWith("-")) flags[k] = argv[++i];
    else flags[k] = true;
  } else if (a.startsWith("-") && a.length === 2) {
    const map: Record<string, string> = { t: "template", m: "model", w: "workspace", y: "yes", p: "port", h: "help", v: "version", d: "description", n: "limit" };
    const k = map[a[1]] ?? a[1];
    if (["yes", "help", "version"].includes(k)) flags[k] = true;
    else flags[k] = argv[++i];
  } else positional.push(a);
}
const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);

import * as ui from "./ui.js";
import { runTui } from "./tui.js";
import { BUILTIN_HASH, BUILTIN_TEMPLATES } from "./builtin-templates.js";
import { attachFiles } from "./attach.js";
import { gitLines, GIT_HELP } from "./git-cli.js";
import { goalLines, goalStatusLine } from "./goal-cli.js";
import { projectLines } from "./project-cli.js";
import { routingLines, usageLines } from "./usage-cli.js";
import { permissionsCommand, readSecret } from "./permissions-cli.js";
import { mcpConnectorsCommand, CONNECTOR_HELP } from "./connectors-cli.js";
import { memoryLines } from "./memory-cli.js";
import { agentsCommand, workflowsCommand } from "./studio-cli.js";
import { noticeLines } from "./tui.js";
const VERSION = ENGINE_VERSION;
const { bold, dim, red, green, amber, mute } = ui;
const accent = ui.ink;
const cyan = ui.blue;

// ---------- template search paths ----------
function templatePaths(): string[] {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const exeDir = path.dirname(process.execPath);
  const cfg = readConfig();
  return [
    ...(process.env.ENCLAVE_TEMPLATES ? process.env.ENCLAVE_TEMPLATES.split(path.delimiter) : []),
    ...(cfg.templatePaths ?? []),
    userTemplatesDir(),
    path.join(exeDir, "templates"),
    path.join(exeDir, "..", "Resources", "templates"), // macOS app bundle
    path.resolve(here, "../../../templates"), // repo checkout
    builtinTemplatesDir(), // the default template carried inside the binary, last so any real folder wins
  ].filter((p): p is string => !!p && fs.existsSync(p));
}

/** Unpacks the embedded default template once per version into the data folder and returns its parent. */
function builtinTemplatesDir(): string | undefined {
  const dir = path.join(appDataDir(), "builtin-templates", BUILTIN_HASH);
  try {
    if (!fs.existsSync(path.join(dir, "default", "harness.yaml"))) {
      for (const [rel, b64] of Object.entries(BUILTIN_TEMPLATES)) {
        const f = path.join(dir, ...rel.split("/"));
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, Buffer.from(b64, "base64"));
      }
    }
    return dir;
  } catch {
    return undefined;
  }
}

const HELP = `${bold("enclave")} ${dim(VERSION)}  agent harness for local models and provider APIs

${ui.label("usage")}
  enclave [chat]                      Interactive chat (default)
  enclave run "<prompt>"              Run one task and exit (/skill-name works here too) · --plan [--approve]
              [--attach a.pdf,b.docx]  Attach files to the task
  enclave goal "<outcome>"            Goal mode: plan, work step by step on its own, check itself, stop to ask · --rounds <n>
  enclave hooks                       Lifecycle hooks in force, and recent failures
  enclave permissions [level]         Show or set how much it may do without asking: readonly, ask, edits, trusted
  enclave permissions password [off]  Set, change or remove the password that unlocks full access
  enclave workspace [folder]          Show or set the folder the assistant works in
  enclave skills                      List skills (template, yours, workspace)
  enclave skills show <name>          Print a skill
  enclave skills new <name> -d "…"    Create a skill in your skills folder
  enclave skills enable|disable <n>   Switch a skill on or off
  enclave skills copy <name> [new]    Copy a built-in skill into yours to edit it
  enclave skills delete <name>        Delete one of your skills
  enclave log [-n 50] [--json]        Audit log of every tool call
  enclave log --export <file>         Export it as .jsonl or .csv (--since/--until YYYY-MM-DD)
  enclave policy                      Show the admin policy on this machine
  enclave schedule                    Scheduled tasks · add "<name>" --every "daily 09:00" --prompt "…"
              [--allow write_file]     Tools that may run unattended · remove|enable|disable <id>
  enclave read <file>                 Print the text of a PDF, Word, Excel or PowerPoint file
  enclave search "<question>"         Search the workspace's documents by meaning and words
  enclave index                       Build or refresh the workspace search index
  enclave agents                      Custom agents · starters · new "<name>" [--starter n] · show · edit
              [--agent <name>]         Chat or run as an agent · export|import|history|add <id> <files…>
  enclave workflows                   Workflows · starters · new [--starter n] · show · edit · on|off <id>
              run <id> [k=v …]         Run one here (approvals ask in the terminal) · runs · rerun
  enclave notices                     Updates and problems worth knowing about · enclave update
  enclave projects                    Projects · new "<name>" [--folder <dir>] [--sealed] · add <id> <files…> · show <id>
              folder <id> <dir|clear> · memory <id> [add|edit|remove|clear] · sealed <id> on|off
              [--project <id>]         Chat or run inside a project (its instructions and files)
${GIT_HELP}
  enclave usage [--days 30]           Tokens and cost by model, and what auto routing saved
  enclave routing [on|off|cloud on|off|small|large <model>]   Easy tasks on a small model, hard ones on a large one
  enclave connectors [test <name>]    Email, calendar and drive connectors and MCP servers
${CONNECTOR_HELP}
  enclave mcp serve <name>            Serve a built-in connector over MCP (stdio) to other apps
  enclave voice [download <model>]    Voice input and read-aloud on this machine
  enclave say "<text>"                Read text aloud with this computer's voice
  enclave transcribe <file.wav>       Speech to text, run locally with Whisper
  enclave memory [add|edit|move|remove|clear|auto]   What the assistant remembers (view and edit)
  enclave serve [--fleet-port 4318]   Local engine API (used by the desktop app); --fleet-port also accepts Enclave OS fleet check-ins
  enclave fleet token <client>        One-time enrol token for an Enclave OS machine (it checks in to serve --fleet-port)
  enclave fleet                       Machines that have checked in, and their state
  enclave templates                   List templates
  enclave templates new <id>          Start a client solution (--from default)
  enclave models [--remote]           List models (ask providers with --remote)
  enclave sessions                    List saved chats
  enclave config set-key <name> <v>   Save an API key (e.g. ANTHROPIC_API_KEY)
  enclave config path                 Show the data folder

${ui.label("options")}
  -t, --template <id|path>   Template to load (default: config or "default")
  -m, --model <ref>          Model id or provider/model (e.g. ollama/llama3.3)
  -w, --workspace <dir>      Folder the tools may read and write (default: cwd)
  -y, --yes                  Auto-approve tools that ask (run mode)
      --permission <level>   Permission level for this run: readonly, ask, edits, trusted, full (full asks for the password)
      --resume <id>          Continue a saved chat
      --plain                Line-by-line chat instead of the full-screen UI
      --plan                 Research read-only and produce a plan (run mode)
      --approve              With --plan: approve it and implement (run mode)
      --speak                Read each reply aloud
      --agent <name>         Talk to (or run as) a custom agent
      --think <level>        How hard the model thinks: off, low, medium, high, max
  -p, --port <n>             Port for serve (default 4317, 0 = random)
      --token <t>            Bearer token required by serve
`;

// The analysis sandbox starts this same program as its worker.
setAnalysisWorker(process.execPath, /\.[cm]?js$/.test(process.argv[1] ?? "") ? [process.argv[1], "__analyze"] : ["__analyze"]);

async function main() {
  if (positional[0] === "__analyze") return analysisWorkerMain();
  if (flags.version) return console.log(VERSION);
  if (flags.help) return console.log(HELP);
  const cmd = positional[0] ?? "chat";
  const cfg = readConfig();
  const policy = loadPolicy();
  const templateRef = policy?.template ?? str("template") ?? cfg.defaultTemplate ?? "default";
  if (policy?.template && str("template") && str("template") !== policy.template) console.error(amber(`Your organisation's policy locks the template to ${policy.template}.`));

  switch (cmd) {
    case "serve": {
      const { port } = await startServer({
        port: Number(str("port") ?? 4317),
        token: str("token") ?? process.env.ENCLAVE_ENGINE_TOKEN,
        templatePaths: templatePaths(),
        template: str("template"),
        workspace: str("workspace"),
        fleetPort: str("fleet-port") ? Number(str("fleet-port")) : undefined,
      });
      // The desktop app reads this line to find the port.
      console.log(`ENCLAVE_ENGINE_READY port=${port}`);
      return;
    }
    case "fleet": {
      const fleet = new FleetStore(path.join(appDataDir(), FLEET_REGISTRY_FILE));
      if (positional[1] === "token") {
        if (!positional[2]) throw new Error("usage: enclave fleet token <client>");
        const token = fleet.newEnrollToken(positional[2]);
        return console.log(`${token}\n${mute("Put this on the machine as /var/lib/enclave-fleet/enroll-token. It works once and is not shown again.")}`);
      }
      const o = fleet.overview();
      if (o.error) throw new Error(o.error);
      if (!o.rows.length) return console.log(mute("No machines yet. Create a token with `enclave fleet token <client>` and run `enclave serve --fleet-port 4318`."));
      for (const r of o.rows) console.log(`${bold(r.id)}  ${r.client}  ${r.hostname || "-"}  ${r.state}${r.reasons[0] ? mute(`  ${r.reasons[0]}`) : ""}`);
      return;
    }
    case "read": {
      const file = positional[1];
      if (!file) throw new Error("usage: enclave read <file>");
      return console.log(isDocument(file) ? await extractText(file) : fs.readFileSync(file, "utf8"));
    }
    case "templates": {
      if (positional[1] === "new") {
        const id = positional[2];
        if (!id) throw new Error("usage: enclave templates new <id> [--from default] [--dir <folder>]");
        const dest = scaffoldTemplate(str("from") ?? "default", id, str("dir") ?? userTemplatesDir(), templatePaths());
        return console.log(`${green("Created")} ${dest}\nEdit harness.yaml, prompts/system.md and skills/, then: enclave -t ${id}`);
      }
      for (const t of listTemplates(templatePaths())) console.log(`${bold(t.id.padEnd(22))} ${t.description ?? ""}\n${"".padEnd(22)} ${dim(t.dir)}`);
      return;
    }
    case "workspace": {
      // enclave workspace            show the folder and recent ones
      // enclave workspace <dir|n>    use that folder (or the nth recent one) from now on
      const cfgNow = readConfig();
      const recents = cfgNow.recentWorkspaces ?? [];
      const arg = positional[1];
      if (!arg) {
        console.log(`${ui.rule(bold("Working folder"))}\n ${cfgNow.workspace ?? process.cwd()}${cfgNow.workspace ? "" : mute("  (the folder you start in)")}`);
        if (recents.length) console.log(`\n${ui.label("recent")}\n${recents.map((r, i) => ` ${i + 1}. ${r}`).join("\n")}`);
        return console.log(mute("\n Change it with: enclave workspace <folder>  (or a number above). Use -w <folder> for one run only."));
      }
      const dir = path.resolve(/^\d+$/.test(arg) && recents[Number(arg) - 1] ? recents[Number(arg) - 1] : arg.replace(/^~(?=$|[\\/])/, os.homedir()));
      if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`There is no folder at ${dir}.`);
      if (!workspaceAllowed(policy, dir)) throw new Error(`Your organisation's policy does not allow ${dir} as a working folder.`);
      writeConfig({ ...cfgNow, workspace: dir, recentWorkspaces: [dir, ...recents.filter((r) => r !== dir)].slice(0, 8) });
      return console.log(green(`Working folder: ${dir}`));
    }
    case "config": {
      if (positional[1] === "path") return console.log(appDataDir());
      if (positional[1] === "set-key" && positional[2] && positional[3]) {
        writeConfig({ ...cfg, keys: { ...(cfg.keys ?? {}), [positional[2]]: positional[3] } });
        return console.log(green(`Saved ${positional[2]}`));
      }
      if (positional[1] === "set-template" && positional[2]) {
        if (!templateAllowed(policy, positional[2])) throw new Error("Your organisation's policy locks the template.");
        writeConfig({ ...cfg, defaultTemplate: positional[2] });
        return console.log(green(`Default template: ${positional[2]}`));
      }
      return console.log(JSON.stringify({ ...cfg, keys: Object.keys(cfg.keys ?? {}) }, null, 2));
    }
    case "policy": {
      if (!policy) return console.log(`${ui.rule(bold("Admin policy"))}\n${mute(" None on this machine. IT can place one at")} ${systemPolicyPath()}`);
      const sum = policySummary(policy)!;
      console.log(ui.rule(bold("Admin policy")));
      const row = (k: string, v?: string | boolean) => v !== undefined && v !== "" && v !== false && console.log(` ${ui.pad(ui.label(k), 18)}${v === true ? "yes" : v}`);
      row("file", sum.source);
      row("message", sum.message);
      row("template", sum.template);
      row("models", sum.models);
      row("local only", sum.localOnly);
      row("tools", sum.tools && Object.entries(sum.tools).map(([k, v]) => `${k}=${v}`).join("  "));
      row("mcp servers", sum.mcp);
      row("skills", sum.skillsLocked ? "locked" : undefined);
      row("user skills", sum.userSkills ? undefined : "off");
      row("workspaces", sum.workspaceRoots?.join(", "));
      row("sandbox", sum.sandbox);
      row("audit export", sum.auditExport);
      return;
    }
    case "schedule":
    case "schedules": {
      const store = new TaskStore(path.join(appDataDir(), "schedules.json"));
      const [, sub, ...rest] = positional;
      if (sub === "add") {
        const name = rest.join(" ") || str("name");
        const t = store.add({ name: name ?? "", prompt: str("prompt") ?? "", schedule: str("every") ?? str("at") ?? "", allowTools: str("allow")?.split(",").filter(Boolean) });
        return console.log(`${green("Scheduled")} ${bold(t.name)} ${mute(`(${t.id})`)} ${describeSchedule(t.schedule)} · next ${stamp(t.nextRun!)}\n${mute("Runs while the desktop app or `enclave serve` is running.")}`);
      }
      if (sub === "remove" || sub === "rm") return store.remove(rest[0]), console.log(`Removed ${rest[0]}`);
      if (sub === "enable" || sub === "disable") return store.update(rest[0], { enabled: sub === "enable" }), console.log(`${rest[0]} ${sub === "enable" ? green("on") : mute("off")}`);
      if (sub && sub !== "list" && sub !== "ls") throw new Error(`unknown "schedule ${sub}". Use add, remove, enable, disable or list.`);
      console.log(ui.rule(bold("Scheduled tasks")));
      const list = store.list();
      if (!list.length) console.log(mute(' None yet. enclave schedule add "Morning brief" --every "weekdays 08:30" --prompt "Summarize new files in inbox/"'));
      for (const t of list)
        console.log(
          ` ${t.enabled ? ui.ink("■") : mute("□")} ${ui.pad(bold(t.name), 28)} ${ui.pad(describeSchedule(t.schedule), 26)} ${mute(t.enabled && t.nextRun ? `next ${stamp(t.nextRun)}` : "off")}  ${mute(t.id)}` +
            (t.lastRun ? `\n   ${t.lastRun.ok ? mute("last ok") : red("last failed")} ${mute(stamp(t.lastRun.at))} ${mute(short(t.lastRun.summary, 60))}` : ""),
        );
      return;
    }
    case "sessions": {
      for (const s of new SessionStore(sessionsDir()).list()) console.log(`${dim(s.id)}  ${s.title}  ${dim(s.model)}`);
      return;
    }
  }

  const template = loadTemplate(templateRef, templatePaths());
  const gate = new PermissionGate(cfg.permissions);
  if (str("permission")) {
    const want = str("permission")!;
    if (!isPermissionLevel(want)) {
      console.error(red(`--permission is one of ${PERMISSION_LEVELS.join(", ")}`));
      process.exit(2);
    }
    try {
      gate.set(want, want === "full" && gate.hasPassword ? await readSecret("Password for full access") : undefined);
    } catch (e) {
      console.error(red((e as Error).message));
      process.exit(2);
    }
  }
  const harness = await Harness.create(template, {
    permissions: gate,
    policy: policy ?? null,
    workspace: str("workspace") ?? projectWorkspace() ?? cfg.workspace,
    keys: cfg.keys,
    disabledSkills: cfg.disabledSkills,
    starterSkills: starterSkillsDir(templatePaths()),
    instructions: cfg.instructions,
    mcp: cfg.mcp,
    connectors: cfg.connectors,
    browser: cfg.browser,
    guard: cfg.guard,
    subagents: cfg.subagents,
    context: cfg.context,
    memoryAuto: cfg.memoryAuto,
    routing: cfg.routing,
  });
  for (const [name, err] of Object.entries(harness.mcpErrors)) console.error(red(`MCP ${name} failed: ${err}`));

  try {
    if (cmd === "hooks") return hooksCommand(harness);
    if (cmd === "models") {
      if (flags.remote) {
        for (const [id, p] of harness.providers) {
          try {
            const ms = (await p.listModels?.()) ?? [];
            console.log(bold(id));
            for (const m of ms) console.log(`  ${id}/${m}`);
          } catch (e) {
            console.log(`${bold(id)} ${red((e as Error).message)}`);
          }
        }
      } else {
        const def = harness.model();
        for (const m of template.models) {
          const ref = `${m.provider}/${m.id}`;
          console.log(`${m.id === def.id ? accent("●") : " "} ${ref.padEnd(36)} ${m.label ?? ""}${m.local ? dim(" (local)") : ""}`);
          console.log(dim(`  ${[priceLabel(m), speedLabel(harness.stats.speed(ref))].filter(Boolean).join(" · ")}`));
        }
      }
      return;
    }
    if (cmd === "agents" || cmd === "agent") return await agentsCommand(harness, positional.slice(1), flags);
    if (cmd === "workflows" || cmd === "workflow" || cmd === "wf") return await workflowsCommand(harness, positional.slice(1), flags);
    if (cmd === "notices" || cmd === "update") {
      const nc = new NoticeCenter(path.join(harness.dataDir, "notices.json"));
      const off = policy?.updates === false || cfg.updates?.check === false;
      const r = off ? undefined : await nc.checkForUpdate({ repo: harness.template.updates?.repo, ...(cfg.updates ?? {}) }, cmd === "update");
      if (cmd === "update") {
        if (off) return console.log(mute("Update checks are off on this machine."));
        return console.log(r ? `${ui.blue("■")} ${bold(`Enclave ${r.version}`)} is available (you have ${VERSION}).
  ${ui.blue(r.url)}` : `${green("■")} You have the newest version (${VERSION}).`);
      }
      const list = nc.list(await harness.health(str("model")));
      console.log(ui.rule(bold("Notices")));
      if (!list.length) console.log(mute(" Nothing needs your attention."));
      for (const n of list) console.log(noticeLines(n).map((l) => " " + l).join("\n"));
      return;
    }
    if (cmd === "run") {
      const prompt = positional.slice(1).join(" ") || (await readStdin());
      if (!prompt) throw new Error('usage: enclave run "<prompt>"');
      if (flags.plan) await runPlanOnce(harness, prompt, !!flags.approve);
      else await runOnce(harness, prompt);
      return;
    }
    if (cmd === "goal") {
      const text = positional.slice(1).join(" ") || (await readStdin());
      if (!text) throw new Error('usage: enclave goal "<what you want done>" [--rounds n] [--yes]');
      await runGoalOnce(harness, text);
      return;
    }
    if (cmd === "skills") return skillsCommand(harness);
    if (cmd === "connectors") return await connectorsCommand(harness);
    if (cmd === "git") {
      console.log(ui.rule(bold("Git")));
      return console.log((await gitLines(harness, positional.slice(1))).join("\n"));
    }
    if (cmd === "usage") {
      console.log(ui.rule(bold("Usage")));
      return console.log(usageLines(harness, Number(str("days")) || 30).join("\n"));
    }
    if (cmd === "permissions") return console.log((await permissionsCommand(harness, positional.slice(1))).join("\n"));
    if (cmd === "routing") {
      console.log(ui.rule(bold("Smart routing")));
      return console.log(routingLines(harness, positional.slice(1)).join("\n"));
    }
    if (cmd === "projects" || cmd === "project") return await projectsCommand(harness);
    if (cmd === "say" || cmd === "transcribe" || cmd === "voice") {
      const vs = { ...(harness.template.voice ?? {}), ...(cfg.voice ?? {}) };
      if (cmd === "say") return await speak(positional.slice(1).join(" ") || (await readStdin()), vs);
      if (cmd === "transcribe") {
        const f = positional[1];
        if (!f) throw new Error("usage: enclave transcribe <recording.wav>");
        return console.log(await transcribe(fs.readFileSync(f), harness.dataDir, vs));
      }
      const st = voiceStatus(harness.dataDir, vs);
      console.log(ui.rule(bold("Voice")));
      console.log(` ${ui.pad(ui.label("read aloud"), 16)}${st.speak ?? red("none (install speech-dispatcher or espeak-ng)")}`);
      console.log(` ${ui.pad(ui.label("voice input"), 16)}${st.transcribe ? `${st.transcribe.kind} · ${st.transcribe.detail}` : amber(st.hint ?? "not set up")}`);
      if (st.needsModel) console.log(mute(`   Fetch a model: enclave voice download base.en (${Object.keys(WHISPER_MODELS).join(", ")})`));
      if (positional[1] === "download") {
        const name = (positional[2] ?? "base.en") as keyof typeof WHISPER_MODELS;
        let last = -1;
        const f = await downloadWhisperModel(harness.dataDir, name, (p) => {
          const pc = Math.floor(p * 20);
          if (pc !== last) (last = pc), process.stdout.write(`\r ${ui.label("downloading")} ${"■".repeat(pc)}${"□".repeat(20 - pc)} ${Math.round(p * 100)}%`);
        });
        console.log(`\n ${green("Saved")} ${f}`);
      }
      return;
    }
    if (cmd === "mcp") {
      // enclave mcp serve <email|calendar|drive>: the built-in connector as an MCP server on stdio.
      const name = positional[2] as BuiltinConnector;
      if (positional[1] !== "serve" || !BUILTIN_CONNECTORS.includes(name)) throw new Error(`usage: enclave mcp serve <${BUILTIN_CONNECTORS.join("|")}>`);
      if (!connectorAllowed(policy, name)) throw new Error("Your organisation's policy turns this connector off.");
      await serveToolsOverStdio(name, connectorTools(name, harness.connectorSettings, (k) => harness.secret(k)), harness.workspace);
      await new Promise(() => {});
    }
    if (cmd === "search") {
      const q = positional.slice(1).join(" ");
      if (!q) throw new Error('usage: enclave search "<question>"');
      return console.log(await harness.searchDocuments(q, Number(str("limit")) || 8));
    }
    if (cmd === "index") {
      const t = Date.now();
      const r = await harness.index.update();
      const st = harness.index.stats();
      console.log(`${ui.label("indexed")} ${r.files} files · ${r.passages} passages · ${r.added} updated · ${r.removed} removed · ${((Date.now() - t) / 1000).toFixed(1)}s`);
      console.log(
        st.embedModel
          ? st.embedError
            ? amber(`Search by meaning unavailable (${st.embedError.slice(0, 120)}). Words only. Try: ollama pull ${harness.template.embeddings?.model}`)
            : `${ui.label("meaning")} ${st.withMeaning}/${st.passages} passages embedded with ${st.embedModel}`
          : mute("No embedding model in this template; search ranks by words."),
      );
      return;
    }
    if (cmd === "log") return logCommand(harness);
    if (cmd === "memory") return memoryCommand(harness);
    if (cmd === "chat") return await chat(harness);
    throw new Error(`Unknown command: ${cmd}\n\n${HELP}`);
  } finally {
    await harness.close();
  }
}

/** With --project and no --workspace, work in the project's own folder when it has one. */
function projectWorkspace(): string | undefined {
  const want = str("project");
  if (!want || str("workspace")) return undefined;
  const p = new ProjectStore(path.join(appDataDir(), "projects")).list().find((x) => x.id === want || x.name.toLowerCase() === want.toLowerCase());
  return p?.folder && fs.existsSync(p.folder) ? p.folder : undefined;
}

/** --project <id or name>: the project a new chat or run belongs to. */
function projectFlag(harness: Harness): string | undefined {
  const want = str("project");
  if (!want) return undefined;
  const p = harness.projects.list().find((x) => x.id === want || x.name.toLowerCase() === want.toLowerCase());
  if (!p) throw new Error(`No project "${want}". See: enclave projects`);
  return p.id;
}

async function projectsCommand(harness: Harness) {
  const [, sub, ...rest] = positional;
  const ps = harness.projects;
  const find = (ref?: string) => {
    const p = ps.list().find((x) => x.id === ref || x.name.toLowerCase() === (ref ?? "").toLowerCase());
    if (!p) throw new Error(`No project "${ref ?? ""}". See: enclave projects`);
    return p;
  };
  if (sub === "new") {
    const p = ps.create({ name: rest.join(" ") || str("name") || "", instructions: str("instructions"), folder: str("folder"), globalMemory: flags.sealed ? false : undefined });
    return console.log(`${green("Created")} ${bold(p.name)} ${mute(`(${p.id})`)}\n${mute(`Add files: enclave projects add ${p.id} brief.pdf · chat in it: enclave --project ${p.id}${p.folder ? ` (works in ${p.folder})` : ""}`)}`);
  }
  if (sub === "add") {
    const p = find(rest[0]);
    for (const f of rest.slice(1)) console.log(`${green("Added")} ${ps.addFile(p.id, path.basename(f), fs.readFileSync(f))}`);
    return;
  }
  if (sub === "instructions") {
    const p = find(rest[0]);
    ps.update(p.id, { instructions: rest.slice(1).join(" ") || (await readStdin()) });
    return console.log(green("Saved instructions"));
  }
  if (sub === "folder") {
    // enclave projects folder <project> <path>   or   --clear
    const p = find(rest[0]);
    if (flags.clear || rest[1] === "clear") return ps.update(p.id, { folder: "" }), console.log(`${bold(p.name)} no longer has a working folder`);
    if (!rest[1]) return console.log(p.folder ? `${p.folder}` : mute("No working folder. enclave projects folder <project> <path>"));
    const f = ps.update(p.id, { folder: rest.slice(1).join(" ") }).folder;
    return console.log(`${green("Working folder")} ${f}\n${mute(`enclave --project ${p.id} now works there`)}`);
  }
  if (sub === "sealed") {
    // enclave projects sealed <project> on|off: keep what the assistant knows about you out of this project
    const p = find(rest[0]);
    if (rest[1] !== "on" && rest[1] !== "off") return console.log(p.globalMemory === false ? "on: this project does not see what the assistant remembers about you" : "off: this project also uses what the assistant remembers about you");
    ps.update(p.id, { globalMemory: rest[1] === "off" });
    return console.log(rest[1] === "on" ? "Sealed: this project keeps its own memory and does not see yours." : "Open: this project also uses what the assistant remembers about you.");
  }
  if (sub === "memory") {
    // enclave projects memory <project> [add <fact> | edit <n> <text> | remove <n> | clear]
    const p = find(rest[0]);
    const mem = ps.memory(p.id);
    const [op, ...args] = rest.slice(1);
    const pick = (s: string) => {
      const e = mem.list()[Number(s) - 1];
      if (!e) throw new Error(`no memory number ${s}`);
      return e;
    };
    if (op === "add") mem.add(args.join(" "), { source: "user" });
    else if (op === "edit" && args[0]) mem.update(pick(args[0]).id, { text: args.slice(1).join(" ") });
    else if (op === "remove" && args[0]) mem.remove(pick(args[0]).id);
    else if (op === "clear") mem.clear();
    else if (op) throw new Error("usage: enclave projects memory <project> [add <fact> | edit <n> <text> | remove <n> | clear]");
    const list = mem.list();
    console.log(ui.rule(bold(`${p.name} · memory`)));
    if (!list.length) console.log(mute(" Nothing yet. The assistant adds facts as you work in this project, or: enclave projects memory " + p.id + " add <fact>"));
    list.forEach((e, i) => console.log(` ${mute(String(i + 1).padStart(2))} ${ui.ink("■")} ${e.text}${e.source === "learned" ? ui.amber(" · learned") : ""}`));
    return;
  }
  if (sub === "remove" || sub === "rm") return find(rest[0]), ps.remove(find(rest[0]).id), console.log(`Removed ${rest[0]}`);
  if (sub === "show") {
    const p = find(rest[0]);
    console.log(`${ui.rule(bold(p.name))}\n${mute(p.id)}\n`);
    console.log(` ${ui.label("folder")} ${p.folder ?? mute("none (uses whichever folder is open)")}`);
    console.log(` ${ui.label("memory")} ${ps.memory(p.id).list().length} facts${p.globalMemory === false ? ui.amber(" · sealed: does not see your own memory") : ""}\n`);
    console.log(`${p.instructions || mute("No instructions.")}\n`);
    for (const f of ps.files(p.id)) console.log(` ${ui.ink("■")} ${f.name} ${mute(`${Math.max(1, Math.round(f.size / 1024))} KB`)}`);
    return;
  }
  console.log(ui.rule(bold("Projects")));
  const list = ps.list();
  if (!list.length) console.log(mute(' None yet. enclave projects new "Acme rebrand" --folder ~/clients/acme --instructions "Use the Acme style guide."'));
  for (const p of list)
    console.log(` ${ui.pad(bold(p.name), 28)} ${ui.pad(mute(`${p.files} files · ${p.memories} facts`), 22)} ${mute(p.folder ? short(p.folder, 30) : p.id)}`);
}

async function connectorsCommand(harness: Harness) {
  if (await mcpConnectorsCommand(harness, positional, flags)) return;
  const [, sub, name] = positional;
  if (sub === "test") {
    if (!BUILTIN_CONNECTORS.includes(name as BuiltinConnector)) throw new Error(`usage: enclave connectors test <${BUILTIN_CONNECTORS.join("|")}>`);
    try {
      return console.log(green(await testConnector(name as BuiltinConnector, harness.connectorSettings, (k) => harness.secret(k))));
    } catch (e) {
      console.log(red((e as Error).message));
      process.exitCode = 1;
      return;
    }
  }
  console.log(ui.rule(bold("Connectors")));
  for (const n of BUILTIN_CONNECTORS) {
    const on = harness.connectors.find((c) => c.name === n);
    console.log(` ${on ? ui.ink("■") : mute("□")} ${ui.pad(bold(n), 12)} ${on ? on.tools.join(", ") : mute("not set up")}`);
  }
  if (!harness.connectors.some((c) => c.name === "drive")) {
    const found = detectDriveFolders();
    if (found.length) console.log(mute(`   drive folders on this machine: ${found.map((f) => f.name).join(", ")} (turn on in the app's Settings)`));
  }
  for (const [n, c] of Object.entries(harness.template.mcp)) console.log(` ${c.disabled ? mute("□") : harness.mcpErrors[n] ? red("■") : ui.ink("■")} ${ui.pad(bold(n), 12)}${c.disabled ? mute("off  ") : ""} ${mute(c.url ?? [c.command, ...(c.args ?? [])].join(" "))}${harness.mcpErrors[n] ? red(` ${harness.mcpErrors[n]}`) : ""}`);
  console.log(mute(" Set up in the app (Connectors) or with enclave connectors catalog / add. enclave connectors test <name> checks one."));
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s.trim();
}

/** Streams agent events to the terminal in the Enclave style. Text is printed a line at a time so markdown can be styled. */
function renderer() {
  let inThinking = false;
  let lineBuf = "";
  let spin: { stop(): void } | undefined = ui.spinner("thinking");
  let tools = 0;
  let inTok = 0;
  let outTok = 0;
  const started = Date.now();
  const calls = new Map<string, number>();
  const stopSpin = () => {
    spin?.stop();
    spin = undefined;
  };
  /** Print complete lines (or everything, at the end of a turn) with light markdown styling. */
  let tableBuf: string[] = [];
  let afterTool = false;
  let lastRound = 0;
  let inCode = false;
  const isRow = (l: string) => /^\s*\|.*\|\s*$/.test(l);
  const flushTable = () => {
    if (tableBuf.length) process.stdout.write((tableBuf.length > 1 && /^[\s|:-]+$/.test(tableBuf[1]) ? ui.table(tableBuf, ui.width() - 2) : tableBuf).join("\n") + "\n");
    tableBuf = [];
  };
  const flushText = (all = false) => {
    const parts = lineBuf.split("\n");
    lineBuf = all ? "" : parts.pop()!;
    // Markdown tables are held until complete, then drawn as aligned, ruled columns.
    for (const p of parts) {
      if (/^\s*```/.test(p)) {
        inCode = !inCode;
        continue;
      }
      if (inCode) {
        process.stdout.write(mute("▏ ") + ui.blue(p) + "\n");
        continue;
      }
      if (isRow(p)) {
        tableBuf.push(p);
        continue;
      }
      flushTable();
      process.stdout.write(ui.mdLine(p) + "\n");
    }
    if (all) flushTable();
  };
  const subLabels = new Map<string, string>();
  return (e: AgentEvent) => {
    switch (e.type) {
      case "turn_start":
        if (!spin) spin = ui.spinner("thinking");
        break;
      case "guard":
        stopSpin();
        if (lineBuf) flushText(true);
        inThinking = false;
        process.stdout.write("\n" + ui.amber("↺ back on track") + " " + mute(e.text) + "\n");
        break;
      case "thinking_delta":
        stopSpin();
        if (!inThinking) process.stdout.write(mute("\n" + ui.label("reasoning") + " "));
        inThinking = true;
        process.stdout.write(dim(e.text));
        break;
      case "text_delta":
        stopSpin();
        if (inThinking) process.stdout.write("\n\n");
        inThinking = false;
        if (afterTool) process.stdout.write("\n");
        afterTool = false;
        lineBuf += e.text;
        if (lineBuf.includes("\n")) flushText();
        break;
      case "subagent":
        stopSpin();
        if (lineBuf) flushText(true);
        if (e.phase === "start") subLabels.set(e.id, e.label ?? e.kind ?? e.id);
        if (e.phase === "start") process.stdout.write(`\n${ui.amber("◆")} ${ui.label("subagent")} ${ui.bold(e.kind ?? "")}  ${mute(e.label ?? "")}${e.queued ? mute("  (waiting for a free slot)") : ""}\n`);
        else if (e.phase === "end") process.stdout.write(`${ui.amber("◆")} ${ui.label("subagent")} ${mute(`${subLabels.get(e.id) ?? e.id} ${e.status}${e.turns ? ` after ${e.turns} turn${e.turns === 1 ? "" : "s"}` : ""}`)}\n`);
        break;
      case "tool_call":
        stopSpin();
        if (lineBuf) flushText(true);
        inThinking = false;
        tools++;
        calls.set(e.id, Date.now());
        // The plan renders as its own checklist; the call itself is noise.
        if (e.name !== "update_plan" && !e.name.startsWith("goal_") && e.name !== "spawn_subagent") process.stdout.write(`\n${e.sub ? mute("  ┊ ") : ""}${ui.toolLine(e.name, e.input)}\n`);
        break;
      case "approval_required":
        stopSpin();
        break;
      case "tool_result": {
        if ((e.name === "update_plan" || e.name.startsWith("goal_")) && !e.isError) break;
        if (e.name === "spawn_subagent") {
          afterTool = true;
          break;
        }
        const t = calls.get(e.id);
        const declined = e.content === "The user declined this action.";
        process.stdout.write(`${ui.toolResult(e.content, e.isError && !declined, declined ? "declined" : undefined, t ? Date.now() - t : undefined)}\n`);
        afterTool = true;
        break;
      }
      case "plan":
        process.stdout.write(`\n${ui.planBlock(e.steps)}\n`);
        break;
      case "plan_ready":
        stopSpin();
        if (lineBuf) flushText(true);
        printPlan(e.plan);
        process.stdout.write(mute("\nReview the plan in the app, or run with --plan --approve to build it.\n"));
        break;
      case "hook":
        if (e.phase === "end")
          process.stdout.write(mute(`↳ hook ${e.event}${e.tool ? ` ${e.tool}` : ""} ${e.ms ?? ""}ms ${e.ok ? (e.decision === "deny" ? "denied" : "ok") : "failed"}${e.reason ? ` · ${e.reason.slice(0, 100)}` : ""}\n`));
        break;
      case "compaction":
        stopSpin();
        if (lineBuf) flushText(true);
        process.stdout.write(mute(`↳ context: summarized ${e.from} earlier messages (${ui.fmtTokens(e.tokensBefore)} → ${ui.fmtTokens(e.tokensAfter)} tokens)\n`));
        break;
      case "goal":
        stopSpin();
        if (lineBuf) flushText(true);
        // A line when a round starts and one when the goal ends; plan changes already show as the checklist.
        if (e.goal.status === "active" && e.goal.round !== lastRound) process.stdout.write(`\n${ui.rule(`goal · ${goalStatusLine(e.goal)}`)}\n`);
        if (e.goal.status !== "active") process.stdout.write(`\n${goalLines(e.goal).join("\n")}\n`);
        lastRound = e.goal.round;
        break;
      case "usage":
        inTok += e.inputTokens ?? 0;
        outTok += e.outputTokens ?? 0;
        break;
      case "done":
        stopSpin();
        if (lineBuf) flushText(true);
        if (e.stopReason === "refusal") process.stdout.write(red("\nThe model declined this request."));
        if (e.stopReason === "max_tokens") process.stdout.write(red("\nStopped: output or turn limit reached."));
        process.stdout.write(
          "\n" +
            mute(
              `── ${ui.fmtTokens(inTok)} in · ${ui.fmtTokens(outTok)} out · ${tools} tool${tools === 1 ? "" : "s"} · ${((Date.now() - started) / 1000).toFixed(1)}s`,
            ) +
            "\n",
        );
        break;
      case "error":
        stopSpin();
        process.stdout.write(red(`\nError: ${e.error}\n`));
    }
  };
}

const short = ui.short;
const stamp = (iso: string) => new Date(iso).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function agentFlag(harness: Harness): string | undefined {
  const ref = str("agent");
  if (!ref) return undefined;
  const a = harness.agents.find(ref);
  if (!a) throw new Error(`No agent named ${ref}. Run: enclave agents`);
  return a.id;
}

function thinkFlag() {
  const t = str("think") ?? readConfig().thinking;
  if (t !== undefined && !isThinkingLevel(t)) throw new Error("--think is off, low, medium, high or max");
  return t;
}

/** `enclave hooks`: the resolved hooks, where the user file lives, and recent failures. */
function hooksCommand(harness: Harness) {
  console.log(ui.rule(bold("Lifecycle hooks")));
  if (harness.policy?.hooks === false) return console.log(mute(" Your organisation's policy turns every hook off."));
  if (!harness.hooks.length) return console.log(mute(` None configured. Add them to a template's harness.yaml or to ${path.join(harness.dataDir, "hooks.yaml")}.`));
  for (const h of harness.hooks)
    console.log(` ${ui.ink("■")} ${ui.pad(bold(h.event), 16)} ${ui.pad(h.type ?? "command", 9)} ${h.tools?.length ? mute(`tools: ${h.tools.join(", ")}`) : mute("all tools")}\n   ${mute(h.command ?? h.url ?? "(prompt model)")}${h.timeoutMs ? mute(` · ${h.timeoutMs}ms`) : ""}`);
  console.log(mute(`\nuser hooks: ${path.join(harness.dataDir, "hooks.yaml")}`));
  const failures = harness.audit.read({ limit: 300 }).filter((e) => e.tool.startsWith("hook:") && !e.ok).slice(0, 10);
  if (failures.length) {
    console.log(`\n${ui.label("recent failures")}`);
    for (const f of failures) console.log(` ${red("err")} ${mute(f.ts.replace("T", " ").slice(0, 19))} ${ui.pad(f.tool, 22)} ${mute(short(f.summary, 70))}`);
  }
}

/** Print a plan and its steps after the read-only planning run. */
function printPlan(plan: PlanDraft) {
  console.log(`\n${ui.rule(bold("Plan"))}\n${plan.markdown.split("\n").map((l) => ui.mdLine(l)).join("\n")}`);
  if (plan.steps.length) console.log(`\n${plan.steps.map((s, i) => ` ${i + 1}. ${s.step}`).join("\n")}`);
}

/** `enclave run --plan`: research read-only, print the plan, and with --approve implement it. */
async function runPlanOnce(harness: Harness, prompt: string, approve: boolean) {
  const plan = newPlan(prompt);
  const messages: Message[] = [harness.userMessage(prompt)];
  const rl = flags.yes ? undefined : readline.createInterface({ input: process.stdin, output: process.stdout });
  const run = async () =>
    harness.run(messages, {
      project: projectFlag(harness),
      model: str("model") ?? (harness.routingOn ? "auto" : undefined),
      agent: agentFlag(harness),
      thinking: thinkFlag(),
      plan,
      emit: speakReplies(harness, renderer()),
      approve: async (call) => {
        if (flags.yes) return true;
        if (!process.stdin.isTTY) return false;
        return confirm(rl!, call.name, call.input);
      },
    });
  try {
    console.log(`${ui.label("plan")}\n ${bold(prompt)}\n${mute(" Researching read-only; nothing will be changed until you approve.")}`);
    await run();
    if (plan.status !== "review") {
      console.error(red("The assistant did not submit a plan."));
      process.exitCode = 1;
      return;
    }
    printPlan(plan);
    if (!approve) {
      console.log(mute("\nApprove and implement it with the same command plus --approve."));
      return;
    }
    plan.status = "approved";
    plan.approvedAt = new Date().toISOString();
    plan.approvedMsg = messages.length;
    messages.push(harness.userMessage("Implement the approved plan."));
    console.log(`\n${ui.label("approved")} ${mute("implementing the plan")}`);
    await run();
  } finally {
    rl?.close();
  }
}

async function runOnce(harness: Harness, prompt: string) {
  const files = str("attach") ? attachFiles(harness, str("attach")!.split(",").map((x) => x.trim()).filter(Boolean)) : [];
  if (files.length) console.log(mute(`attached ${files.join(", ")}`));
  const messages: Message[] = [harness.userMessage(prompt, files)];
  const rl = flags.yes ? undefined : readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    await harness.run(messages, {
      project: projectFlag(harness),
      model: str("model") ?? (harness.routingOn ? "auto" : undefined),
      agent: agentFlag(harness),
      thinking: thinkFlag(),
      emit: speakReplies(harness, renderer()),
      approve: async (call) => {
        if (flags.yes) return true;
        if (!process.stdin.isTTY) return false;
        return confirm(rl!, call.name, call.input);
      },
    });
  } finally {
    rl?.close();
  }
}

/**
 * `enclave goal "<text>"`: goal mode in one command. Plans, works through the steps on its own, checks its work,
 * and stops to ask for approval before anything that changes files or runs commands (unless --yes).
 * Exits non-zero unless the goal was completed.
 */
async function runGoalOnce(harness: Harness, text: string) {
  const goal = newGoal(text, { maxRounds: Number(str("rounds")) || undefined });
  const messages: Message[] = [harness.goalMessage(goal)];
  const rl = flags.yes ? undefined : readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log(`${ui.label("goal")}\n ${bold(text)}\n${mute(flags.yes ? " Working on its own; --yes approves every action." : " Working on its own. You will be asked before anything is changed.")}`);
  try {
    await harness.runGoal(messages, goal, {
      project: projectFlag(harness),
      model: str("model") ?? (harness.routingOn ? "auto" : undefined),
      agent: agentFlag(harness),
      thinking: thinkFlag(),
      emit: speakReplies(harness, renderer()),
      approve: async (call) => {
        if (flags.yes) return true;
        if (!process.stdin.isTTY) return false;
        return confirm(rl!, call.name, call.input);
      },
    });
  } finally {
    rl?.close();
  }
  if (goal.status !== "done") process.exitCode = 1;
}

/** With --speak, reads each finished reply aloud (and waits for it before the next prompt). */
function speakReplies(harness: Harness, emit: (e: AgentEvent) => void): (e: AgentEvent) => void {
  if (!flags.speak) return emit;
  const vs = { ...(harness.template.voice ?? {}), ...(readConfig().voice ?? {}) };
  return (e) => {
    emit(e);
    if (e.type === "message" && e.message.role === "assistant") {
      const t = e.message.content.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim();
      if (t) speak(t, vs).catch((err) => console.error(mute(`(could not read aloud: ${(err as Error).message})`)));
    }
  };
}

/** Permits asked at the same moment are put to the person one at a time, so none is dropped. */
let confirmChain: Promise<unknown> = Promise.resolve();
function confirm(rl: readline.Interface, name: string, input: Record<string, unknown>): Promise<boolean> {
  const turn = confirmChain.then(() => confirmOne(rl, name, input));
  confirmChain = turn.catch(() => {});
  return turn;
}

async function confirmOne(rl: readline.Interface, name: string, input: Record<string, unknown>) {
  console.log(`\n${ui.approvalBox(name, input)}`);
  const a = (await rl.question(`${amber("┃")} ${ui.bold("y")} allow  ${ui.bold("n")} decline ${amber("›")} `)).trim().toLowerCase();
  const ok = a === "y" || a === "yes";
  console.log(ok ? ui.bold(ui.blue("  [APPROVED]")) : ui.bold(ui.red("  [DECLINED]")));
  return ok;
}

// ---------- skills / log / memory ----------
function skillsCommand(harness: Harness) {
  const [, sub, name] = positional;
  const cfg = readConfig();
  const find = () => {
    const s = harness.skills.find((x) => x.name === name);
    if (!s) throw new Error(`No skill named ${name}. Run: enclave skills`);
    return s;
  };
  if (!sub || sub === "list") return printSkills(harness);
  if (sub === "show") {
    const s = find();
    console.log(`${ui.rule(bold(s.name))}\n${ui.label(s.source)}  ${mute(s.file)}\n\n${s.description}\n\n${s.body}`);
    if (s.resources.length) console.log(`\n${ui.label("resources")}\n${s.resources.map((r) => "  " + r).join("\n")}`);
    return;
  }
  const locked = harness.policy?.skills?.create === false;
  if (locked && (sub === "new" || sub === "delete" || sub === "copy")) throw new Error("Your organisation's policy does not allow changing skills.");
  if (sub === "new") {
    if (!name) throw new Error('usage: enclave skills new <name> -d "when to use it"');
    const file = createSkill(harness.userSkillsDir, {
      name,
      description: str("description") ?? `Describe when to use ${name}.`,
      body: "1. First step the assistant should take.\n2. Next step.\n3. What a finished result looks like.",
    });
    return console.log(`${green("Created")} ${file}\nEdit it, then run it in chat with /${ui.bold(file.split(/[\\/]/).at(-2)!)}`);
  }
  if (sub === "copy") {
    if (locked) throw new Error("Your organisation's policy does not allow changing skills.");
    const s = find();
    const to = positional[3];
    const file = copySkill(s, harness.userSkillsDir, to);
    return console.log(`${green("Copied")} ${s.name} to ${file}\nEdit it${to ? "" : " (it replaces the original in your list; delete it to go back)"}, then run it with /${file.split(/[\\/]/).at(-2)}`);
  }
  if (sub === "enable" || sub === "disable") {
    const s = find();
    const set = new Set(cfg.disabledSkills ?? []);
    sub === "enable" ? set.delete(s.name) : set.add(s.name);
    writeConfig({ ...cfg, disabledSkills: [...set] });
    return console.log(`${s.name} ${sub === "enable" ? green("on") : mute("off")}`);
  }
  if (sub === "delete") {
    deleteSkill(find());
    return console.log(`Deleted ${name}`);
  }
  throw new Error(`Unknown: enclave skills ${sub}`);
}

function printSkills(harness: Harness) {
  console.log(ui.rule(bold("Skills")));
  for (const src of ["starter", "template", "user", "workspace"] as const) {
    const list = harness.skills.filter((s) => s.source === src);
    if (!list.length) continue;
    console.log(ui.label({ starter: "starter library", template: "from template", user: "yours", workspace: "this workspace" }[src]));
    for (const s of list)
      console.log(
        ` ${s.enabled ? ui.ink("■") : mute("□")} ${ui.pad(s.enabled ? bold("/" + s.name) : mute("/" + s.name), 26)} ${mute(short(s.description, ui.width() - 32))}`,
      );
  }
  console.log(mute(`\nyour skills folder: ${harness.userSkillsDir}`));
}

function logCommand(harness: Harness) {
  const out = str("export");
  if (out) {
    const entries = auditRange(harness.audit.dir, str("since"), str("until"));
    const csv = (str("format") ?? (out.endsWith(".csv") ? "csv" : "jsonl")) === "csv";
    const text = csv ? auditCsv(entries) : entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "");
    if (out === "-") return void process.stdout.write(text);
    fs.writeFileSync(out, text);
    return console.log(`${green("Exported")} ${entries.length} tool calls to ${out}`);
  }
  const entries = harness.audit.read({ limit: Number(str("limit")) || 30 });
  if (flags.json) return console.log(JSON.stringify(entries, null, 2));
  console.log(ui.rule(bold("Audit log")));
  if (!entries.length) return console.log(mute(" No tool calls yet."));
  const col: Record<string, (s: string) => string> = { auto: mute, approved: amber, declined: red, denied: red };
  for (const e of entries.reverse()) {
    const when = e.ts.replace("T", " ").slice(5, 19);
    const status = e.ok ? ui.ink("ok ") : red("err");
    console.log(` ${mute(when)}  ${status}  ${ui.pad(bold(e.tool), 16)} ${ui.pad((col[e.decision] ?? mute)(e.decision), 10)} ${mute(short(JSON.stringify(e.input), ui.width() - 60))}`);
  }
  console.log(mute(`\n${harness.audit.dir}`));
}

function memoryCommand(harness: Harness) {
  console.log(ui.rule(bold("Memory")));
  console.log(memoryLines(harness, positional.slice(1), saveMemoryAuto).join("\n"));
}

/** Remember the learning switch in the user's settings. */
function saveMemoryAuto(on: boolean) {
  const cfg = readConfig();
  cfg.memoryAuto = on;
  writeConfig(cfg);
}

// ---------- interactive chat ----------
const COMMANDS: [string, string][] = [
  ["/permissions", "how much it may do without asking · /permissions <level>"],
  ["/help", "this list"],
  ["/project [name|off]", "move this chat into a project, or out of one · lists projects"],
  ["/goal <outcome>", "goal mode: plans and works on its own, checks itself · /goal (status) · /goal clear"],
  ["/plan <request>", "research read-only and produce a plan · /plan (show) · /plan approve · /plan discard"],
  ["/rewind [n]", "list earlier turns · /rewind <n> --yes restores the chat, artifacts and files · --no-files · --no-artifacts"],
  ["/compact", "summarize earlier turns for the model without dropping them from the chat"],
  ["/skills", "list skills · /skill <name> to read one"],
  ["/<skill> [details]", "run a skill"],
  ["/model <ref>", "switch model · /models to list"],
  ["/tools", "tools and their approval policy"],
  ["/git", "changes · diff · commit [msg] · review · branch <n> · undo"],
  ["/usage", "tokens and cost · /routing on|off|small <m>|large <m>"],
  ["/memory", "what is remembered · add [--folder] <fact> · edit <n> <text> · remove <n> · auto on|off"],
  ["/log", "recent tool calls in this chat"],
  ["/new", "start a new chat"],
  ["/exit", "quit"],
];

async function chat(harness: Harness) {
  const store = new SessionStore(sessionsDir());
  let model = str("model") ? harness.model(str("model")) : harness.model();
  let modelRef = harness.routingOn && !str("model") ? "auto" : `${model.provider}/${model.id}`;
  const resume = str("resume");
  let session = resume ? store.get(resume) : undefined;
  if (resume && !session) throw new Error(`No saved chat ${resume}`);
  session ??= Object.assign(store.create(harness.template.id, modelRef), projectFlag(harness) ? { project: projectFlag(harness) } : {});
  const ag = agentFlag(harness);
  if (ag) {
    const a = harness.agents.get(ag)!;
    session.agent = ag;
    if (a.model && !str("model"))
      try {
        model = harness.model(a.model);
        modelRef = `${model.provider}/${model.id}`;
        session.model = modelRef;
      } catch {
        /* keep the default model */
      }
    session.thinking ??= a.thinking;
  }
  if (thinkFlag()) session.thinking = thinkFlag();

  if (process.stdin.isTTY && process.stdout.isTTY && !flags.plain && !process.env.ENCLAVE_PLAIN) {
    // Updates and problems: what is known now, with a fresh update check in the background for next time.
    const cfg = readConfig();
    const nc = new NoticeCenter(path.join(harness.dataDir, "notices.json"));
    if (loadPolicy()?.updates !== false && cfg.updates?.check !== false) void nc.checkForUpdate({ repo: harness.template.updates?.repo, ...(cfg.updates ?? {}) });
    const notices = nc.list(await harness.health(modelRef));
    for (const n of notices) if (n.level === "new" || n.level === "update") nc.dismiss(n.id);
    return runTui({ harness, store, session, modelRef, speak: !!flags.speak, notices });
  }

  const home = process.env.HOME || process.env.USERPROFILE || "";
  const showBanner = () =>
    console.log(
      ui.banner({
        product: harness.template.brand.productName,
        tagline: harness.template.brand.tagline,
        template: harness.template.name,
        model: modelRef,
        local: !!model.local,
        workspace: home && harness.workspace.startsWith(home) ? "~" + harness.workspace.slice(home.length) : harness.workspace,
        skills: harness.activeSkills.length,
        tools: harness.tools.size,
      }),
    );
  showBanner();

  const completer = (line: string): [string[], string] => {
    if (!line.startsWith("/")) return [[], line];
    const all = [...COMMANDS.map(([c]) => c.split(" ")[0]).filter((c) => c !== "/<skill>"), ...harness.activeSkills.map((s) => "/" + s.name)];
    const hits = all.filter((c) => c.startsWith(line));
    return [hits.length ? hits : all, line];
  };
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, completer });
  let ac: AbortController | undefined;
  rl.on("SIGINT", () => {
    if (ac) {
      ac.abort();
      ac = undefined;
    } else {
      rl.close();
    }
  });
  if (process.stdin.isTTY) {
    emitKeypressEvents(process.stdin);
    process.stdin.on("keypress", (_s, key) => {
      if (key?.name === "escape" && ac) ac.abort();
    });
  }

  while (true) {
    let line: string;
    try {
      line = (await rl.question(`\n${ui.ink("▌")} `)).trim();
    } catch {
      break;
    }
    if (!line) continue;
    let goalText: string | undefined;
    let planText: string | undefined;
    let planApproved = false;
    const gm = line.match(/^\/goal(?:\s+([\s\S]*))?$/i);
    if (gm) {
      const arg = (gm[1] ?? "").trim();
      if (!arg) {
        console.log(session.goal ? goalLines(session.goal).join("\n") : mute(" No goal set. Try: /goal reconcile the March invoices against the bank export"));
        continue;
      }
      if (arg === "clear") {
        delete session.goal;
        store.save(session);
        console.log(mute(" Goal cleared."));
        continue;
      }
      goalText = arg;
    }
    const pm = line.match(/^\/plan(?:\s+([\s\S]*))?$/i);
    if (pm) {
      const arg = (pm[1] ?? "").trim();
      if (!arg) {
        if (!session.plan) console.log(mute(" No plan. Try: /plan migrate the notes folder, don't touch anything"));
        else printPlan(session.plan);
        continue;
      }
      if (arg === "discard") {
        delete session.plan;
        store.save(session);
        console.log(mute(" Plan discarded."));
        continue;
      }
      if (arg === "approve") {
        if (!session.plan || session.plan.status !== "review") {
          console.log(red(" There is no plan waiting for review."));
          continue;
        }
        session.plan.status = "approved";
        session.plan.approvedAt = new Date().toISOString();
        session.plan.approvedMsg = session.messages.length;
        store.save(session);
        planText = "Implement the approved plan.";
        planApproved = true;
      } else if (session.plan?.status === "review") {
        console.log(red(" A plan is already waiting for review. Run /plan approve or /plan discard first."));
        continue;
      } else planText = arg;
    }
    if (!goalText && !planText && line.startsWith("/") && !harness.userMessage(line).content.some((p) => p.type === "text" && p.hidden)) {
      const [cmd, ...rest] = line.slice(1).split(/\s+/);
      if (cmd === "exit" || cmd === "quit") break;
      if (cmd === "help") {
        console.log(ui.rule(bold("Commands")));
        for (const [c, d] of COMMANDS) console.log(` ${ui.pad(bold(c), 22)} ${mute(d)}`);
      } else if (cmd === "git") {
        console.log((await gitLines(harness, rest)).join("\n"));
      } else if (cmd === "usage") {
        console.log(usageLines(harness, Number(rest[0]) || 30).join("\n"));
      } else if (cmd === "permissions") {
        const noSecret = async () => (console.log(mute(" A password can't be typed in line mode. Use the full-screen chat, or start with --permission full.")), undefined);
        console.log((await permissionsCommand(harness, rest, noSecret)).join("\n"));
      } else if (cmd === "routing") {
        console.log(routingLines(harness, rest).join("\n"));
      } else if (cmd === "models") {
        if (harness.routingOn) console.log(` ${modelRef === "auto" ? ui.ink("■") : " "} ${ui.pad("auto", 36)} ${mute("small model for easy tasks, large for hard ones")}`);
        for (const m of harness.template.models)
          console.log(` ${`${m.provider}/${m.id}` === modelRef ? ui.ink("■") : " "} ${ui.pad(`${m.provider}/${m.id}`, 36)} ${mute(m.label ?? "")}${m.local ? cyan("  local") : ""}  ${mute([priceLabel(m), speedLabel(harness.stats.speed(`${m.provider}/${m.id}`))].filter(Boolean).join(" · "))}`);
      } else if (cmd === "model" && rest[0]) {
        try {
          model = harness.model(rest[0]);
          modelRef = rest[0] === "auto" ? "auto" : `${model.provider}/${model.id}`;
          console.log(`${ui.label("model")} ${modelRef} ${model.local ? cyan("local") : amber("cloud")}`);
        } catch (e) {
          console.log(red((e as Error).message));
        }
      } else if (cmd === "tools") {
        const col: Record<string, (s: string) => string> = { allow: mute, ask: amber, deny: red };
        for (const t of harness.tools.values()) console.log(` ${ui.pad(bold(t.spec.name), 30)} ${(col[t.policy] ?? mute)(t.policy)}`);
      } else if (cmd === "skills") {
        harness.reloadSkills();
        printSkills(harness);
      } else if (cmd === "skill" && rest[0]) {
        const s = harness.skills.find((x) => x.name === rest[0]);
        console.log(s ? `${ui.rule(bold(s.name))}\n${s.description}\n\n${s.body}` : red(`No skill ${rest[0]}`));
      } else if (cmd === "project" || cmd === "projects") {
        console.log(projectLines(harness, session, rest).join("\n"));
        store.save(session);
      } else if (cmd === "memory") {
        console.log(memoryLines(harness, rest, saveMemoryAuto).join("\n"));
        const facts = session.project && harness.projects.get(session.project) ? harness.projects.memory(session.project).items() : [];
        if (facts.length) console.log(`\n${ui.label("this project")}\n${facts.map((f) => ` ${ui.ink("■")} ${f}`).join("\n")}`);
      } else if (cmd === "log") {
        const entries = harness.audit.read({ session: session.id, limit: 20 }).reverse();
        if (!entries.length) console.log(mute(" No tool calls in this chat yet."));
        for (const e of entries) console.log(` ${e.ok ? ui.ink("ok ") : red("err")} ${ui.pad(bold(e.tool), 16)} ${mute(e.decision)}  ${mute(short(JSON.stringify(e.input), 60))}`);
      } else if (cmd === "compact") {
        try {
          const r = await harness.compact(session.messages, {
            sessionId: session.id,
            current: session.lastCompaction ? { cut: session.lastCompaction.cut, summary: session.lastCompaction.summary } : undefined,
            reported: session.contextUsed ?? session.lastCompaction?.tokensAfter,
          });
          session.lastCompaction = { cut: r.cut, summary: r.summary, at: new Date().toISOString(), tokensAfter: r.tokensAfter };
          delete session.contextUsed;
          store.save(session);
          console.log(`${ui.label("compacted")} ${r.cut} earlier messages · ${ui.fmtTokens(r.tokensBefore)} → ${ui.fmtTokens(r.tokensAfter)} tokens\n${mute(r.summary)}`);
        } catch (e) {
          console.log(red((e as Error).message));
        }
      } else if (cmd === "rewind") {
        const turns = session.messages
          .map((m, i) => ({ m, i }))
          .filter(({ m }) => m.role === "user" && m.content.some((p) => p.type === "text" && !p.hidden))
          .map(({ m, i }) => ({ keep: i, title: m.content.map((p) => (p.type === "text" && !p.hidden ? p.text : "")).join(" ").trim().slice(0, 80) }));
        const target = rest.find((r) => !r.startsWith("--"));
        if (!target) {
          console.log(ui.rule(bold("Rewind")));
          if (!turns.length) console.log(mute(" Nothing to rewind yet."));
          for (let i = 0; i < turns.length; i++) console.log(` ${i + 1}. ${turns[i].title}`);
          if (turns.length) console.log(mute("\n /rewind <n> --yes restores the chat, artifacts and files; add --no-files or --no-artifacts to leave those."));
        } else {
          const n = Number(target);
          if (!Number.isInteger(n) || n < 1 || n > turns.length) console.log(red(" Pick a turn from /rewind."));
          else if (!rest.includes("--yes")) {
            console.log(mute(` That restores the chat, artifacts and files to turn ${n}. Add --yes to confirm.`));
          } else {
            const turn = turns[n - 1];
            const withFiles = !rest.includes("--no-files");
            const withArtifacts = !rest.includes("--no-artifacts");
            try {
              const r = rewindSession(session, turn.keep, harness, { files: withFiles, artifacts: withArtifacts });
              store.save(session);
              console.log(`${ui.ink("■")} rewound to turn ${n}: ${mute(turn.title)}\n${mute(` ${r.files.length} file${r.files.length === 1 ? "" : "s"} restored${r.warnings.length ? ` · ${r.warnings.join("; ")}` : ""}`)}`);
              if (!withFiles) console.log(mute(" Files were left as they are."));
              if (!withArtifacts) console.log(mute(" Artifacts were left as they are."));
            } catch (e) {
              console.log(red((e as Error).message));
            }
          }
        }
      } else if (cmd === "new") {
        session = store.create(harness.template.id, modelRef);
        console.clear();
        showBanner();
      } else console.log(red(`Unknown command /${cmd}. Try /help`));
      continue;
    }

    if (!session.messages.length) session.title = titleFrom(goalText ?? planText ?? line);
    // A goal that stopped to ask (or ran out of rounds, or was stopped) carries on with the person's reply.
    const resume = !goalText && !planText && !!session.goal && ["blocked", "limit", "stopped"].includes(session.goal.status);
    if (goalText) session.goal = newGoal(goalText);
    else if (resume) session.goal!.maxRounds = session.goal!.round + 12;
    if (planText && !planApproved) {
      session.plan = newPlan(planText);
      session.plan.createdMsg = session.messages.length;
    }
    const msg = goalText ? harness.goalMessage(session.goal!) : harness.userMessage(planText ?? line);
    const skill = msg.content.find((p) => p.type === "text" && p.skill);
    if (skill && skill.type === "text") console.log(`${ui.label("skill")} ${bold(skill.skill!)}`);
    session.messages.push(msg);
    session.model = modelRef;
    ac = new AbortController();
    const render = renderer();
    process.stdout.write("\n");
    try {
      const runOpts = {
        project: session.project,
        model: modelRef,
        thinking: session.thinking,
        agent: session.agent,
        signal: ac.signal,
        sessionId: session.id,
        plan: session.plan,
        contextUsed: session.contextUsed,
        compaction: session.lastCompaction ? { cut: session.lastCompaction.cut, summary: session.lastCompaction.summary, tokensAfter: session.lastCompaction.tokensAfter } : undefined,
        emit: speakReplies(harness, (e) => {
          render(e);
          if (e.type === "compaction") {
            session!.lastCompaction = { cut: e.from, summary: e.summary ?? "", at: new Date().toISOString(), tokensAfter: e.tokensAfter };
            delete session!.contextUsed;
            store.save(session!);
          } else if (e.type === "usage" && !e.sub && e.inputTokens && e.inputTokens > 0) session!.contextUsed = e.inputTokens;
          else if (e.type === "message" || e.type === "goal" || e.type === "plan") store.save(session!);
        }),
        approve: (call: { name: string; input: Record<string, unknown> }) => confirm(rl, call.name, call.input),
      };
      if (session.goal && (goalText || resume)) await harness.runGoal(session.messages, session.goal, runOpts);
      else await harness.run(session.messages, runOpts);
    } catch (e) {
      render({ type: "done", stopReason: "error" });
      console.log(red(`${ac?.signal.aborted ? "Stopped." : `Error: ${(e as Error).message}`}`));
    }
    if (session.goal?.status === "active") {
      // The run ended without the goal closing (an error): keep it resumable.
      session.goal.status = ac?.signal.aborted ? "stopped" : "blocked";
      if (!ac?.signal.aborted) session.goal.blocker ??= "It stopped unexpectedly. Reply to let it carry on.";
    }
    if (session.plan && session.plan.status === "review") {
      printPlan(session.plan);
      console.log(mute("\n /plan approve to build it · /plan discard to drop it."));
    }
    // Pick up lasting facts for later chats once the reply is complete.
    if (ac && !ac.signal.aborted && !session.agent) await harness.learn(session.messages, { model: modelRef }).then((f) => f.length && console.log(mute(` remembered: ${f.join(" · ")}`)));
    ac = undefined;
    store.save(session);
  }
  rl.close();
}

main().catch((e) => {
  console.error(red(e instanceof Error ? e.message : String(e)));
  process.exit(1);
});
