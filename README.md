# Enclave Harness

An agent harness for local models and provider APIs, with a **CLI** and a **desktop app** for macOS, Windows and Linux. Every client deployment is a **template**: a folder that sets the assistant's branding, prompt, models, tools, MCP connectors, skills and approval rules. No code changes per client.

## What to install

Enclave Harness comes in **exactly two forms**. There is no web app, no hosted version and no VS Code extension.

| | What it is | Install |
|---|---|---|
| **Desktop app (GUI)** | The Enclave app for Windows, macOS and Linux | Installer from the [latest release](https://github.com/suspiciousMans/Enclave-Harness/releases) |
| **CLI** | The `enclave` command in a terminal | One file from the same release |

Both run the same engine on your machine. Step by step: [docs/INSTALL.md](docs/INSTALL.md). AI assistants helping with an install: read [AGENTS.md](AGENTS.md) first.

```
templates/<client>/   harness.yaml · prompts/ · skills/ · assets/
packages/core         agent loop, providers, tools, MCP, approvals, sessions, local API server
packages/cli          `enclave` command: full-screen terminal UI, run, skills, log, memory, serve, templates
apps/desktop          Tauri + React desktop app (launches the engine as a sidecar)
```

Planning: [docs/PLAN.md](docs/PLAN.md) — one plan and one ranked backlog: four milestones (hooks, plan mode, rewind, compaction), then everything else by value, fit and effort.

## Quick start

```bash
npm install
npm run build -w @enclave/core && npm run build -w @enclave/cli
export ANTHROPIC_API_KEY=...        # or: node packages/cli/dist/index.js config set-key ANTHROPIC_API_KEY ...
node packages/cli/dist/index.js     # full-screen terminal UI (--plain for line mode)
node packages/cli/dist/index.js -m ollama/llama3.3     # local model via Ollama
node packages/cli/dist/index.js run "summarize the files here" --yes
```

### Desktop app

Needs Rust, Bun and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
npm run engine:compile      # builds the engine sidecar for this machine
npm run desktop:dev         # dev window with hot reload
cd apps/desktop && npx tauri build   # installer (.dmg / .msi / .AppImage / .deb)
```

Signed installers and auto-update switch on when the signing secrets are added to the repository; see [SIGNING.md](SIGNING.md).

Developers only (not a product, nothing to install): `enclave serve` is the engine the desktop app talks to, and `npm run dev -w @enclave/desktop` shows the app's screen in a browser tab at http://localhost:1420 for faster UI work. It is the same desktop app, not a web version.

## Models

| Provider id | What | Config |
|---|---|---|
| `anthropic` | Claude (native API, adaptive thinking, refusal fallbacks) | `ANTHROPIC_API_KEY` |
| `openai` | OpenAI | `OPENAI_API_KEY` |
| `openrouter` | Any OpenRouter model | `OPENROUTER_API_KEY` |
| `nvidia` | NVIDIA NIM hosted models (build.nvidia.com) | `NVIDIA_API_KEY` |
| `ollama`, `lmstudio`, `llamacpp` | Local models over the OpenAI-compatible API | none |
| `enclave-os` | Enclave OS gateway (keys held by the OS, data-class policy) | none |

Any other OpenAI-compatible endpoint (vLLM, Groq, Gemini's OpenAI endpoint…) is one provider entry with `type: openai` and a `baseURL`.

## Templates

A client template extends the base and overrides only what differs:

```yaml
id: acme
extends: default
brand: { productName: Acme Assist, accent: "#3b82f6" }
system: prompts/system.md
skills: skills
models:
  - { id: local/default, provider: enclave-os, label: On-box model, local: true }
defaultModel: local/default
tools:
  run_shell: deny        # allow | ask | deny
mcp:
  crm: { url: https://crm.internal/mcp, policy: ask }
```

- `enclave templates new acme --from default` scaffolds one into your user templates folder.
- `node scripts/build-client.mjs acme` builds a branded desktop app that opens straight into that template.
- Skills are Markdown files with `name` and `description` frontmatter; the model loads them on demand.
- API keys never go in templates: use env vars or `enclave config set-key`.

## Skills

A skill is a markdown file of steps the assistant follows for a recurring task: `name.md`, or a folder with `SKILL.md` plus resource files. Frontmatter holds `name` and `description`; the description is what makes the assistant pick it.

- Four sources, later ones win by name: the **starter library** (17 built-in skills in the default template, grouped by category: writing, data, code, planning), the template's own `skills/`, your own skills folder (`enclave config path`/skills), and the workspace's `.enclave/skills/`.
- Built-in skills are read-only. **Edit a copy** (app) or `enclave skills copy <name> [new-name]` puts a copy in your own skills: with the same name it replaces the built-in one in your list, and deleting it restores the original.
- Run one directly with `/skill-name details` in the TUI, the app or `enclave run`. Otherwise the assistant loads a matching skill itself.
- Manage them in the app's Skills view or with `enclave skills [show|new|enable|disable|delete]`. The assistant can write new ones with `save_skill` (asks first), and the `create-skill` skill walks through it.
- The starter library covers: `summarize-documents`, `write-report`, `draft-email`, `meeting-actions`, `analyze-spreadsheet`, `code-review`, `review-document`, `research-brief`, `project-plan`, `decision-memo`, `weekly-update`, `slide-outline`, `proofread-edit`, `translate-text`, `extract-to-table`, `explain-code` and `create-skill`.

## Subagents

The assistant decides by itself when to start a **subagent**: a helper with its own fresh context that works on one self-contained task and returns a short report. Broad searches and long reads stay out of the main chat, and independent parts of a job run side by side. The system prompt and the `spawn_subagent` tool description tell it when that pays off (wide searches, independent parts, a second look at finished work) and when not to (one or two tool calls, dependent steps, anything needing the conversation).

- Types: `explore`, `research` and `review` are read-only; `general` has the caller's tools. Saved agents work too, as `agent:<id>`.
- Never more than the caller: a subagent gets at most the caller's tools and permission levels, runs under the guard, and every `ask` tool still asks you (the permit shows inside the subagent's card).
- Limits (Settings, `subagents` in the config or a template's `harness.yaml`): `maxParallel` 3, `maxPerRun` 8, `maxDepth` 1 (no subagents of their own), per subagent `maxTurns` 20, `maxMinutes` 10, `maxCostUsd` 1, and `maxTotalCostUsd` 5 per request. `enabled: false` switches it off; a policy can deny the `spawn_subagent` tool.
- App: each subagent is a collapsible card with its brief, activity and report, and its own **Stop**. Terminal UI: a header per subagent, `ctrl+o` for detail, `ctrl+x` to stop one.

## Goal mode

State an outcome and the assistant works toward it on its own: `/goal reconcile the March invoices against the bank export` in the app (or the **Goal** switch), the TUI and plain chat, or `enclave goal "<outcome>" [--rounds n] [--yes]` for a one-off run.

- It sets what "done" means (2 to 5 checkable criteria), plans the steps, and works through them over several rounds without asking at each step. Progress comes from the plan; the app shows the goal above the composer, the TUI in its side panel.
- Anything that changes things still asks first, exactly as in a normal chat; in goal mode, connector or MCP tools that send, delete, post, pay or move also always ask. Declining is fine: the assistant adapts or reports that it is blocked.
- Before it calls the goal finished, its report is checked: open plan steps, files it says it wrote (the guard's claim check), then a short second opinion from the model against the criteria. If something is missing it goes back to work (at most twice).
- It stops and asks when it is blocked or asks you a question; reply in the chat and it carries on. It also pauses after 12 rounds or 45 minutes (reply to continue). Esc or Stop ends the run; a reply resumes it, `/goal clear` drops it.

## Plan mode

Ask for a plan before anything changes: `/plan migrate the notes folder into projects` in the app (or the **Plan** switch), the TUI and plain chat, or `enclave run --plan "<request>"` (add `--approve` to build it in the same command). The assistant researches read-only, writes the plan as an artifact, and sets out numbered steps.

- **Nothing changes until you approve.** Plan mode is an allowlist: only the read-only research tools run (files, search, documents, web pages, read-only mail/calendar/drive, data analysis, skills). Everything else is refused, including subagents, whatever its policy says, so an unknown connector cannot slip a write through.
- Review the Markdown and the steps above the composer (app), in the side panel (TUI) or in the terminal. In the app you can edit either one, then **Approve & build**; edits update the draft in place. The TUI and plain chat show the plan and take `/plan approve` or `/plan discard`. Sending a comment while a plan is in review still runs read-only, so the assistant can revise the plan instead of changing files.
- `/plan` shows the current plan, `/plan approve` starts the build, `/plan discard` drops it. Discard a plan and the chat carries on as normal.
- The approved plan stays attached to the chat: every later run sees it, and rewinding past the approval puts it back in review. API: `POST /api/sessions/:id/plan`, `GET|PATCH|DELETE /api/sessions/:id/plan`, `POST /api/sessions/:id/plan/approve`.

## Rewind

Every turn can be undone as one unit, not just one file. The rail's **Timeline** tab lists the turns and the files the chat wrote or edited with its file tools; **Rewind** puts the chat, the artifacts it created and those files back to how they were before that turn, then leaves that request in the composer so you can edit and resend it. Changes made through the shell or outside the chat are not tracked.

- In the TUI: `/rewind` lists the turns, `/rewind <n> --yes` restores one. In plain chat: `/rewind <n> --yes [--no-files] [--no-artifacts]`. Files and artifacts are restored unless you say otherwise.
- Snapshots are content-addressed per mutation, so rewinding restores the right version even after many edits. Up to 50 versions are kept per file; after that, and above the 200 MB chat budget, the oldest versions go first. The pre-chat original is kept separately, so `/undo` keeps working when old versions are pruned.
- `/undo` still restores the pre-chat originals; rewind is the per-turn version. API: `POST /api/sessions/:id/rewind`, `GET /api/sessions/:id/timeline`.

## Context compaction

Long chats keep their full transcript on disk but show the model a smaller projection: one summary of earlier turns plus the recent ones. It happens automatically when a request passes 75% of the model's window, and the chat itself is never truncated.

- The composer's **context** meter shows how full the window is (amber at 75%, red at 90%); click it to summarize now, or use `/compact` and `POST /api/sessions/:id/compact`.
- The cut is only ever at a user-message boundary, never between a tool call and its result, and the last 4 turns stay intact. `/rewind` drops any summary that covered removed turns.
- Tune it per template (`window`, `compactAt`, `keepTurns`, `auto`) or in **Settings → Context** (auto-summary, threshold, recent turns). Set `context: false` (or `auto: false`) to turn automatic compaction off.

```yaml
context:
  window: 200000   # when the provider or model does not say
  compactAt: 0.75  # share of the window that triggers a summary
  keepTurns: 4     # recent user turns left untouched
  auto: true
```

## Lifecycle hooks

Hooks run fixed commands, HTTP calls or a small model check at known points in a run, so behaviour does not depend on what the model decides. Configure them in a template's `harness.yaml` or in `<data>/hooks.yaml` (merged after the template's), then see what is in force with `enclave hooks` or `GET /api/hooks`.

- Events: `session_start`, `pre_tool`, `post_tool`, `post_edit`, `stop`, `pre_compact`. Only `pre_tool` can block; `post_*` and `stop` observe.
- Types: `command` (stdin gets the JSON payload; print `{"decision":"allow|deny|ask","reason":"…"}` to decide), `http` (the payload is POSTed to the URL) and `prompt` (the routed small model is asked for the same JSON). A crash or timeout is a warning, not a stopped run.
- Hooks are configuration, never model output, and the admin policy can turn them off (`hooks: false`) or allow only some events (`hooks: { allow: [pre_tool, post_edit] }`); `hooksSandbox: true` runs command hooks through the shell sandbox.

```yaml
hooks:
  - event: pre_tool
    tools: [run_shell]
    command: node scripts/check-command.mjs
  - event: post_edit
    command: npm run lint --silent
    timeoutMs: 30000
```

## Projects

A project groups chats around one piece of work, like Claude.ai Projects. Make one in the app's sidebar (double-click or "Instructions, folder, memory and files…" to edit) or with `enclave projects new "Acme rebrand" --folder ~/clients/acme`.

- **Instructions** every chat in it follows, and **files** every chat can read (small text files go into the prompt whole; PDFs, Word, Excel and slides are read or searched on demand).
- **Working folder**: chats in the project work in it. Opening the project in the app (or `enclave --project <name>`) switches to that folder; sending a message in a project chat does too, if nothing else is running.
- **Its own memory**: facts about the project are kept with the project, not mixed into your everywhere-memory. The assistant adds them as you work (its `memory` tool with scope "folder", and facts learned from finished chats about the project); edit or remove them in the project panel or with `enclave projects memory <project> [add|edit|remove|clear]`. Turn off "Also use what the assistant remembers about me everywhere" (`enclave projects sealed <project> on`) to seal a project for client work: it then sees none of your own memory and everything it learns stays in the project.
- Move a chat into or out of a project with the folder icon on its row in the sidebar, or `/project <name>` in the terminal chat. `enclave projects show|folder|add|instructions|remove` manage the rest.

## Tools and approvals

Built-ins: `read_file`, `write_file`, `edit_file`, `list_dir`, `search_files` (glob + regex), `run_shell` (bash or PowerShell), `fetch_url`, `update_plan` (a checklist shown beside the chat), `memory`, `load_skill`, `save_skill`, plus every tool from configured MCP servers (stdio or HTTP). File and shell tools are confined to the workspace folder. Each tool is `allow`, `ask` or `deny` in the template; `ask` pauses for approval (a modal in the TUI, an Allow card in the app, with "always allow in this chat").

### Permission slider

How much the assistant may do without asking, from the composer (app), Settings, `/permissions` (CLI chat) or `enclave permissions`. It only moves tools that would ask; tools the template or admin policy deny stay denied.

| Level | What happens |
|---|---|
| Read only | Anything that would change something is refused |
| Ask first | The template's rules (default) |
| Edit files | Writes and edits in the working folder, and saved skills, run without asking |
| Trusted | Also sandboxed commands and browser actions; email, calendar and connectors still ask |
| Full access | Never asks. Needs a password, and is never saved: the next start is back at Trusted |

Set the password with `enclave permissions password` or in Settings (scrypt-hashed in `config.json`). Three wrong guesses lock the check for a minute. `enclave --permission full` unlocks one run; non-interactive runs read `ENCLAVE_PERMISSION_PASSWORD`. A change applies at once, even to a run in progress.

### Sandboxed shell commands

`run_shell` runs inside the operating system's sandbox: bubblewrap on Linux (`apt install bubblewrap`) and the built-in sandbox-exec on macOS. A command can write only to the workspace and temp, cannot read the home folder or the app's data folder, and has no network. Set it per template:

```yaml
sandbox: auto          # auto (default): sandbox when available · required: refuse without one · off
sandboxNetwork: false  # true lets sandboxed commands reach the network
```

Tools installed inside the home folder (nvm, pyenv, ~/.local/bin) are hidden too; install them system-wide or set `sandbox: off` for that template.

On Windows, commands run in an AppContainer, the isolation Windows uses for Store apps and browser tabs, and it needs no admin rights. Each workspace gets its own container, which can change only that workspace and cannot read the rest of your files. It has no network unless `sandboxNetwork` is on. A job object ends every process the command started when it finishes, is stopped or times out. The small launcher that sets this up is built on first use with the C# compiler that ships with Windows. Where no sandbox is available (Linux without bubblewrap, or a Windows without the .NET Framework compiler), `auto` runs the command normally and the result says so, and `required` refuses. The approval prompt shows how a command will run, and an admin policy can raise `sandbox` to `required`.

## Documents and attachments

`read_file` turns PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx) and OpenDocument files into text, on the machine, with no extra installs. Scanned PDFs without a text layer are reported as such (no OCR yet).

Attach files to a message:

- **App:** the paperclip, drag and drop onto the composer, or paste.
- **Full-screen CLI:** `/attach <path>`, or drop a file onto the terminal window.
- **Scripts:** `enclave run --attach report.pdf,budget.xlsx "summarize these"`.

Attachments are copied into `attachments/` in the workspace; nothing is uploaded anywhere. `enclave read <file>` prints a document's text.

## Preview, changes and undo

- **Preview pane (app):** when the assistant writes a file, the app shows it beside the chat and redraws it as it changes. It handles web pages (with Fit, Tablet and Phone widths), Word, PowerPoint, Excel, CSV, PDF, Markdown, images and code. Turn off **Follow edits** to keep it on one file. Ctrl/Cmd+\\ toggles the pane.
- **Diff before approval:** the permit for `write_file` and `edit_file` shows the exact lines added and removed, in the app and the TUI.
- **Undo:** before a chat first changes a file, the original is kept. Put one file or all of them back from the rail, the preview pane, or `/undo` in the TUI (`/changes` lists them). Shell commands are not tracked. **Rewind** in the rail goes further: back to any earlier turn, with its artifacts and files.
- **Search chats** (Ctrl/Cmd+K), **copy** buttons on replies and code blocks, and **export** of a chat as Markdown into `exports/` (Ctrl/Cmd+Shift+E, or `/export` in the TUI).

## Artifacts

When the assistant makes something for you to look at rather than a workspace file (a page, a chart, a diagram, a document, a snippet, a table), it opens as an artifact beside the chat. Every change is a new version you can step back through, see as source, copy, or save into the workspace under `artifacts/`. Pages run with no network access. In the terminal: `/artifacts` and `/artifacts save <id>`.

## Scheduled tasks

A prompt that runs on its own at set times, with each run saved as a chat (and a desktop notification when it finishes). Schedules read like speech: `every 30m`, `hourly`, `daily 09:00`, `weekdays 8:30`, `weekly mon 9am`, `monthly 1 09:00`, or a cron line. Tools that normally ask first are declined unless the task lists them. Tasks run while the desktop app (it stays in the tray) or `enclave serve` is running; a run missed while it was off happens once at the next start.

```
enclave schedule add "Morning brief" --every "weekdays 8:30" --prompt "Summarize new files in inbox/" --allow write_file
enclave schedule            # list
enclave schedule disable <id>
```

## Fleet dashboard

**You control your own fleet.** Enclave (the company) never monitors, locks or wipes your machines. The Fleet view and its control plane run on your own computer and network, and nothing is sent to Enclave.

The desktop app's **Fleet** view is the machine dashboard from Enclave OS. It lists every machine in the fleet registry with its state (healthy, degraded, offline, locked, waiting, wiped) and why, CPU, memory, disk and GPU use, model, policy pack and last report. The overview tiles count Healthy, Need attention (degraded), Offline and Locked machines and count staged updates separately; `waiting` and `wiped` machines appear in the machine list and filters but have no tile. The overview also lists release channels; a machine opens a page with 24 hour charts, AI services, GPUs, software, backup status and lock/wipe commands.

It reads a local registry at `<data>/fleet-dashboard.json`, on every request, so a machine copied in or edited by another tool appears without restarting the engine. The file is a JSON object with `devices` (each keyed by device id), `channels`, and optionally `demo`; a device carries `last` (its last heartbeat, including `last.health`) and `history`. Unknown fields are ignored; full shapes are the exported types in `packages/core/src/fleet.ts`. It is deliberately not fleetd's own `fleet.json`, and an Enclave OS fleetd store is refused rather than displayed or overwritten. With no machines yet, **Load demo fleet** fills it with six made-up boxes to try the states, charts and actions (`POST /api/fleet/demo`). Their timestamps are frozen when they are created, so all six read offline within 15 minutes of loading; **Reload demo fleet** replaces the demo's own six machines with a fresh set, and so does sending that request again. A registry that holds machines without the `demo` flag is never replaced, and a machine added to a demo registry is refused rather than deleted. Commands are delivered for real: switch on **Connect machines → Accept check-ins** (or run `enclave serve --fleet-port 4318`) and the Harness answers the Enclave OS fleet agent's `/v1/enroll`, `/v1/heartbeat` and `/v1/audit` on that port, and nothing else. Create a one-time token (**Create enrol token**, or `enclave fleet token <client>`), put it in `/var/lib/enclave-fleet/enroll-token` on the box, and point the box's `fleet.json` control plane at `http://<this computer>:4318`. A lock, unlock or wipe queued here is handed to the box at its next check-in (about 5 minutes), and its result clears the command. The port is off by default; it is open to your network while on. Release channels and image rollouts remain Enclave OS's own fleetd.

Engine routes: `GET /api/fleet` (overview), `GET /api/fleet/devices/:id`, `POST /api/fleet/devices/:id/command` (`lock` or `unlock`; `wipe` also needs the device id as confirmation) and `POST /api/fleet/demo` (seed an empty registry, or re-seed a demo one).

## Everyday conveniences

- Edit an earlier message or retry the last answer; the chat continues from there.
- Paste or drop images (for models that can see them).
- Pin and rename chats; switch between recent workspace folders from the sidebar.
- Settings: your own instructions for every chat, project notes (`ENCLAVE.md` in the workspace), and connectors (MCP servers) with their status.
- Desktop: tray icon, closing hides to the tray, and Cmd/Ctrl+Shift+Space opens a new chat from anywhere.

## Search by meaning

`search_documents` (and `enclave search "<question>"`) searches every document and text file in the workspace and returns the best passages with file and page. It ranks by matching words (BM25) and, when an embedding model is available, by meaning, fusing both. The index is kept in the app data folder and only re-reads files that changed (`enclave index` builds it up front).

Meaning needs a local embedding model; the default template uses Ollama's `nomic-embed-text` (`ollama pull nomic-embed-text`). Set another in a template:

```yaml
embeddings: { provider: enclave-os, model: local/embed }
```

Without one, search still works on words and says so.

## Changes (git)

The Changes tab (and `enclave git [diff|commit|review|branch|switch|undo|discard|init]`, `/git` in chat) shows what changed in the working folder, from the assistant or from you: files with status, each diff (new files too), a branch picker with "New branch" (a nudge to put the assistant's work on its own branch when you are on main), commit of ticked files with a model-written message, "Review" (a model reads the diff and flags problems), put a file back as it was, and undo the last commit while it is not pushed (a soft reset: the changes stay). Plain `git` runs with an argument list inside the repository only; nothing is pushed. A folder that is not a repository can be started with one click. Each write is in the activity log. API: `GET /api/git`, `GET /api/git/diff?path=`, `POST /api/git/{init,commit,branch,switch,discard,undo-commit,message,review}`. The per-chat "undo this chat's file changes" in the chat's side panel still works, with or without git.

## Smart routing and usage

Pick **Auto** in the model menu (or `-m auto`; it is the default for new chats while routing is on). Each request is rated from cheap signals (length, code, attached files, words like analyse or compare). Easy ones run on a small model, normally a local one; hard ones on a larger one. If the small model gets stuck (the guard has to step in twice), the chat moves up to the large model. Set the two models under Usage > Smart routing or with `enclave routing [on|off|small <m>|large <m>]`. Every model turn is logged on this machine (`<data>/usage/`): the Usage tab and `enclave usage [--days n]` show tokens and cost per model and day, the share that stayed local, and what Auto saved against running those turns on the large model. `GET /api/usage?days=30`, `GET|PUT /api/routing`.

## Connectors (MCP)

The Connectors tab (and `enclave connectors catalog|add|tools|test|policy|enable|disable|remove`) plugs in standard MCP servers: a catalog of common ones (folders, Google Drive/Calendar/Gmail, PostgreSQL, SQLite, GitHub, Slack, Notion, web search and pages) or your own command/address. Adding one tests it first and shows the tools it offers; each tool can be allow, ask or never, and a connector can be switched off without removing it. HTTP API: `GET /api/mcp`, `POST /api/mcp/test`, `PUT|PATCH|DELETE /api/mcp/:name`. The admin policy's `mcp` list still applies.

## Audit log and memory

Every tool call is appended to `<data folder>/audit/YYYY-MM-DD.jsonl`: time, chat, template, model, tool, input (secrets redacted), who allowed it (`auto`, `approved`, `declined`, `denied`), result and duration. See it in the app's Activity view, with `/log` in the TUI, or `enclave log [--json]`.

Memory is a list of facts the assistant keeps between chats, each for every chat or for one folder only. The assistant saves them with the `memory` tool and, unless switched off, notes lasting preferences from finished chats by itself (marked "learned" until you edit or keep them). View and edit them in the Memory view or with `enclave memory [add [--folder]|edit|move|remove|clear|auto]`. An `ENCLAVE.md` in the workspace is read into every chat as project notes.

## Admin policy

IT can manage a machine with a policy file that users cannot change: `/etc/enclave/policy.yaml`, `/Library/Application Support/Enclave/policy.yaml` or `%ProgramData%\Enclave\policy.yaml`. It only tightens. It can:

- lock the template;
- narrow the models (or allow local models only);
- raise tool approvals (`"*": ask`, `run_shell: deny`);
- limit MCP servers, lock skills and restrict the workspace;
- require the shell sandbox;
- copy every audit entry to a shared folder or a webhook.

See [docs/policy.example.yaml](docs/policy.example.yaml). `enclave policy` shows what is in force, and the app's Settings shows the locked fields. A policy that can't be parsed stops the app instead of running unmanaged.

Export the audit log with `enclave log --export audit.csv --since 2026-11-01` (`.jsonl` or `.csv`).

## Engine API

`enclave serve` exposes a local HTTP + SSE API (the desktop app uses it): `GET /api/info`, `GET|POST /api/sessions`, `POST /api/sessions/:id/messages` (streams agent events), `POST /api/approvals/:callId`, `POST /api/sessions/:id/stop`, `GET|PUT /api/config`, `GET|POST /api/templates`, `GET|POST /api/skills`, `GET|PUT|DELETE /api/skills/:name`, `GET|PUT|POST|DELETE /api/memory`, `PATCH|DELETE /api/memory/:id`, `GET /api/audit`, and the fleet routes listed under [Fleet dashboard](#fleet-dashboard). Pass `--token` to require a bearer token.

## Enclave OS

On an Enclave OS box, point models at the `enclave-os` provider (`http://127.0.0.1:8088/v1`). The gateway holds provider keys and enforces data class via `X-Enclave-Data-Class`; a denied call returns 403 `enclave_policy`. Connectors ship as MCP servers.
