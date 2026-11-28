#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  Harness,
  SessionStore,
  appDataDir,
  listTemplates,
  loadTemplate,
  readConfig,
  scaffoldTemplate,
  sessionsDir,
  startServer,
  titleFrom,
  userTemplatesDir,
  writeConfig,
  type AgentEvent,
  type Message,
} from "@enclave/core";

const VERSION = "0.1.0";

// ---------- tiny arg parser ----------
const argv = process.argv.slice(2);
const BOOLEAN_FLAGS = new Set(["yes", "help", "version", "remote"]);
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
    const map: Record<string, string> = { t: "template", m: "model", w: "workspace", y: "yes", p: "port", h: "help", v: "version" };
    const k = map[a[1]] ?? a[1];
    if (["yes", "help", "version"].includes(k)) flags[k] = true;
    else flags[k] = argv[++i];
  } else positional.push(a);
}
const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);

// ---------- colors ----------
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = c("2"), bold = c("1"), accent = c("38;5;173"), red = c("31"), green = c("32"), cyan = c("36");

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
  ].filter((p) => fs.existsSync(p));
}

const HELP = `${bold("enclave")} ${dim(VERSION)} — agent harness for local models and provider APIs

${bold("Usage")}
  enclave [chat]                 Interactive chat (default)
  enclave run "<prompt>"         Run one task and exit
  enclave serve                  Start the local engine API (used by the desktop app)
  enclave templates              List templates
  enclave templates new <id>     Start a client solution from a template (--from default)
  enclave models                 List models in the template (--remote to ask providers)
  enclave sessions               List saved chats
  enclave config set-key <name> <value>   Save an API key (e.g. ANTHROPIC_API_KEY)
  enclave config path            Show the data folder

${bold("Options")}
  -t, --template <id|path>   Template to load (default: config or "default")
  -m, --model <ref>          Model id or provider/model (e.g. ollama/llama3.3)
  -w, --workspace <dir>      Folder the tools may read and write (default: cwd)
  -y, --yes                  Auto-approve tools that ask (run mode)
      --resume <id>          Continue a saved chat
  -p, --port <n>             Port for serve (default 4317, 0 = random)
      --token <t>            Bearer token required by serve
`;

async function main() {
  if (flags.version) return console.log(VERSION);
  if (flags.help) return console.log(HELP);
  const cmd = positional[0] ?? "chat";
  const cfg = readConfig();
  const templateRef = str("template") ?? cfg.defaultTemplate ?? "default";

  switch (cmd) {
    case "serve": {
      const { port } = await startServer({
        port: Number(str("port") ?? 4317),
        token: str("token") ?? process.env.ENCLAVE_ENGINE_TOKEN,
        templatePaths: templatePaths(),
        template: str("template"),
        workspace: str("workspace"),
      });
      // The desktop app reads this line to find the port.
      console.log(`ENCLAVE_ENGINE_READY port=${port}`);
      return;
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
    case "config": {
      if (positional[1] === "path") return console.log(appDataDir());
      if (positional[1] === "set-key" && positional[2] && positional[3]) {
        writeConfig({ ...cfg, keys: { ...(cfg.keys ?? {}), [positional[2]]: positional[3] } });
        return console.log(green(`Saved ${positional[2]}`));
      }
      if (positional[1] === "set-template" && positional[2]) {
        writeConfig({ ...cfg, defaultTemplate: positional[2] });
        return console.log(green(`Default template: ${positional[2]}`));
      }
      return console.log(JSON.stringify({ ...cfg, keys: Object.keys(cfg.keys ?? {}) }, null, 2));
    }
    case "sessions": {
      for (const s of new SessionStore(sessionsDir()).list()) console.log(`${dim(s.id)}  ${s.title}  ${dim(s.model)}`);
      return;
    }
  }

  const template = loadTemplate(templateRef, templatePaths());
  const harness = await Harness.create(template, { workspace: str("workspace") ?? cfg.workspace, keys: cfg.keys });
  for (const [name, err] of Object.entries(harness.mcpErrors)) console.error(red(`MCP ${name} failed: ${err}`));

  try {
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
        for (const m of template.models)
          console.log(`${m.id === def.id ? accent("●") : " "} ${`${m.provider}/${m.id}`.padEnd(36)} ${m.label ?? ""}${m.local ? dim(" (local)") : ""}`);
      }
      return;
    }
    if (cmd === "run") {
      const prompt = positional.slice(1).join(" ") || (await readStdin());
      if (!prompt) throw new Error('usage: enclave run "<prompt>"');
      await runOnce(harness, prompt);
      return;
    }
    if (cmd === "chat") return await chat(harness);
    throw new Error(`Unknown command: ${cmd}\n\n${HELP}`);
  } finally {
    await harness.close();
  }
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s.trim();
}

function renderer() {
  let inThinking = false;
  return (e: AgentEvent) => {
    switch (e.type) {
      case "thinking_delta":
        if (!inThinking) process.stdout.write(dim("\n∴ "));
        inThinking = true;
        process.stdout.write(dim(e.text));
        break;
      case "text_delta":
        if (inThinking) process.stdout.write("\n\n");
        inThinking = false;
        process.stdout.write(e.text);
        break;
      case "tool_call":
        inThinking = false;
        process.stdout.write(`\n${cyan("⏺")} ${bold(e.name)} ${dim(short(JSON.stringify(e.input), 160))}\n`);
        break;
      case "tool_result":
        process.stdout.write(`  ${e.isError ? red("⎿ " + short(e.content, 300)) : dim("⎿ " + short(e.content, 300))}\n`);
        break;
      case "done":
        if (e.stopReason === "refusal") process.stdout.write(red("\n[The model declined this request.]"));
        if (e.stopReason === "max_tokens") process.stdout.write(red("\n[Stopped: output or turn limit reached.]"));
        process.stdout.write("\n");
        break;
      case "error":
        process.stdout.write(red(`\nError: ${e.error}\n`));
    }
  };
}

const short = (s: string, n: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
};

async function runOnce(harness: Harness, prompt: string) {
  const messages: Message[] = [{ role: "user", content: [{ type: "text", text: prompt }] }];
  const rl = flags.yes ? undefined : readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    await harness.run(messages, {
      model: str("model"),
      emit: renderer(),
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

async function confirm(rl: readline.Interface, name: string, input: Record<string, unknown>) {
  const detail = typeof input.command === "string" ? input.command : JSON.stringify(input, null, 2);
  console.log(`\n${accent("?")} ${bold(`Allow ${name}?`)}\n${dim(short(detail, 2000))}`);
  const a = (await rl.question(`${accent("›")} [y]es / [n]o: `)).trim().toLowerCase();
  return a === "y" || a === "yes";
}

async function chat(harness: Harness) {
  const store = new SessionStore(sessionsDir());
  let model = str("model") ? harness.model(str("model")) : harness.model();
  let modelRef = `${model.provider}/${model.id}`;
  const resume = str("resume");
  let session = resume ? store.get(resume) : undefined;
  if (resume && !session) throw new Error(`No saved chat ${resume}`);
  session ??= store.create(harness.template.id, modelRef);

  const b = harness.template.brand;
  console.log(`${accent("✻")} ${bold(b.productName)} ${dim(`· ${harness.template.name} · ${modelRef}`)}`);
  console.log(dim(`  ${b.greeting ?? "How can I help?"}  /help for commands\n`));

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let ac: AbortController | undefined;
  rl.on("SIGINT", () => {
    if (ac) {
      ac.abort();
      ac = undefined;
    } else {
      rl.close();
    }
  });

  while (true) {
    let line: string;
    try {
      line = (await rl.question(`${accent("›")} `)).trim();
    } catch {
      break;
    }
    if (!line) continue;
    if (line.startsWith("/")) {
      const [cmd, ...rest] = line.slice(1).split(/\s+/);
      if (cmd === "exit" || cmd === "quit") break;
      if (cmd === "help") {
        console.log(dim("/model <ref>  switch model · /models  list · /tools  list tools · /skills · /new  new chat · /exit"));
      } else if (cmd === "models") {
        for (const m of harness.template.models) console.log(`  ${m.provider}/${m.id} ${dim(m.label ?? "")}`);
      } else if (cmd === "model" && rest[0]) {
        try {
          model = harness.model(rest[0]);
          modelRef = `${model.provider}/${model.id}`;
          console.log(dim(`model → ${modelRef}`));
        } catch (e) {
          console.log(red((e as Error).message));
        }
      } else if (cmd === "tools") {
        for (const t of harness.tools.values()) console.log(`  ${t.spec.name.padEnd(28)} ${dim(t.policy)}`);
      } else if (cmd === "skills") {
        for (const s of harness.skills) console.log(`  ${s.name.padEnd(28)} ${dim(s.description)}`);
      } else if (cmd === "new") {
        session = store.create(harness.template.id, modelRef);
        console.log(dim("new chat"));
      } else console.log(red(`unknown command /${cmd}`));
      continue;
    }

    if (!session.messages.length) session.title = titleFrom(line);
    session.messages.push({ role: "user", content: [{ type: "text", text: line }] });
    session.model = modelRef;
    ac = new AbortController();
    const render = renderer();
    try {
      await harness.run(session.messages, {
        model: modelRef,
        signal: ac.signal,
        emit: (e) => {
          render(e);
          if (e.type === "message") store.save(session!);
        },
        approve: (call) => confirm(rl, call.name, call.input),
      });
    } catch (e) {
      console.log(red(`\n${ac?.signal.aborted ? "Stopped." : `Error: ${(e as Error).message}`}`));
    }
    ac = undefined;
    store.save(session);
    console.log();
  }
  rl.close();
}

main().catch((e) => {
  console.error(red(e instanceof Error ? e.message : String(e)));
  process.exit(1);
});
