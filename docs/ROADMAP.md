# Roadmap: agent control

Status: proposed · Baseline: release v0.2.120 (engine 0.2.120, repo version 0.2.0)

This document plans the four features that close table-stakes gaps against current
harnesses — **lifecycle hooks, plan mode, unified rewind, context compaction** — and
then ranks the remaining ideas by value, fit and effort so they can be pulled in
after that work lands.

The four are ordered deliberately. Hooks come first because compaction needs a
`pre_compact` notification and every later feature wants the same event plumbing.
Rewind comes after plan mode because plan mode adds messages and artifacts that
rewind must be able to unwind.

---

## 1. What exists today

Everything below is in the engine that both the CLI and the desktop app run
(`packages/core`). The plan extends these, it does not replace them.

| Concern | Where | Today | Gap for this plan |
|---|---|---|---|
| Agent loop | `harness.ts` → `run()` | Provider turn → tool calls → approvals → tool results → repeat. Emits `AgentEvent`s. | No lifecycle extension points, no read-only run mode, no context projection. |
| Tool execution | `run()` tool block (~line 1180) | Guard → permission level (`levelPolicy`) → `approve()` → run → guard → audit → `tool_result`. `messageIndex` is already passed to tools. | Hooks and plan-mode denial need a slot in this chain. |
| Approvals | `PermissionGate` (`permissions.ts`), `pendingApprovals` (`server.ts`) | `readonly/ask/edits/trusted/full`; only moves `ask` tools. | Plan mode must deny regardless of the user's level. |
| Sessions | `sessions.ts`, `server.ts` `/api/sessions` | Message history, goal, truncate route, artifacts rollback on truncate. | No plan, no rewind, no compaction state. |
| File undo | `changes.ts` → `Checkpoints` | Keeps the **first** original per file per chat; restore one or all. Used by `/undo`, `POST /sessions/:id/undo`, rail. | Needs per-mutation snapshots keyed by message index. |
| Artifacts | `artifacts.ts` | Every version stores `msg` (message index); `rollback(keep)` drops later versions. | Reuse for rewind; plan can render as an artifact later. |
| Events | `types.ts` → `AgentEvent`, `server.ts` SSE | `plan` (goal checklist), `goal`, `approval_required`, `subagent`, `usage`, `done`. | Add `hook`, `plan_ready`, `compaction`, `rewound`. |
| CLI | `packages/cli/src/index.ts` (`runOnce`, `runGoalOnce`, `renderer`), `tui.ts` | `run`, `goal`, `/undo`, `/changes`, `/artifacts`, `/queue`. | `/plan`, `/rewind`, `/compact`, context meter. |
| Desktop | `App.tsx` event switch, `Goal.tsx` card, `Pickers.tsx` | Approvals map, live plan rail, goal card, changes/undo, preview. | Plan review card, rewind panel, context meter. |
| Template | `template.ts` → `HarnessTemplate`, `loadTemplate` | YAML merged via `deepMerge`; typed fields are optional. | Add `hooks`, `context`; per-model `context`. |
| Tests | `*.test.ts` with `node:test`; `test-helpers.ts` → `fakeTemplate` | Fake provider + real temp workspaces. | Same pattern for all four. |

Two facts the plan relies on:

- `Checkpoints.record()` currently keeps only the first original per file per chat,
  so it cannot answer "what did this file look like at turn 3".
- Artifacts already tag each version with the message index, so artifact rewind is
  mostly a matter of deciding what to drop.

---

## 2. Groundwork (do first, ~1 day)

Small, additive changes that all four milestones share.

1. **Events** (`types.ts`): add
   - `{ type: "hook"; event: HookEvent; phase: "start" | "end"; ok: boolean; decision?: "allow" | "deny" | "ask"; reason?: string; ms?: number }`
   - `{ type: "plan_ready"; plan: PlanDraft }`
   - `{ type: "compaction"; from: number; to: number; tokensBefore: number; tokensAfter: number }`
   - `{ type: "rewound"; keep: number; files: string[]; artifacts: number }`
   Mirror them in `apps/desktop/src/api.ts`.
2. **Template schema** (`template.ts`): optional `hooks?: HookConfig[]`, `context?: { window?: number; compactAt?: number; keepTurns?: number }`,
   and `ModelConfig.context?: number`. All optional, so existing templates load unchanged.
3. **Session schema** (`sessions.ts`): optional `plan?: PlanDraft`, `lastCompaction?: { cut: number; summary: string; at: string }`.
   Additive fields; old session files need no migration.
4. **Shared helpers**: `redact` already exists for audit; expose a token estimator and a
   "safe cut point" helper so plan/rewind/compaction all agree on message boundaries.
5. **Docs**: README sections stubbed last, after behaviour is settled.

No feature flags are needed: hooks are opt-in by config, plan mode is user-invoked,
rewind is explicit, auto-compaction is a template/setting toggle.

---

## 3. Milestone A — lifecycle hooks

**Goal.** Deterministic code runs at fixed points in a run, independent of what the
model decides: format after an edit, block edits to protected paths, notify on stop,
run a check before compaction.

### Config

```yaml
hooks:
  - event: pre_tool            # session_start | pre_tool | post_tool | post_edit | stop | pre_compact
    tools: ["write_file", "edit_file"]   # optional; default all tools
    command: "./scripts/protect-paths.sh"
    timeoutMs: 10000           # clamped 100..30000
  - event: post_edit
    command: "npx prettier --write \"$ENCLAVE_FILE\""
  - event: pre_tool
    type: http                 # command (default) | http | prompt
    url: "https://hooks.internal/enclave"
    timeoutMs: 5000
```

Loading: `packages/core/src/hooks.ts` with `cleanHooks(raw)` validation (unknown
event or type throws with a clear message, max 20 hooks per event), called from
`loadTemplate`. User-level hooks come from `<data>/hooks.yaml` (same schema, merged
after template hooks); no GUI editor in v1, Settings shows the resolved list and
opens the file.

### Runtime contract

`HookRunner.run(event, payload)`:

- **Payload** (stdin JSON): `{ event, sessionId, workspace, model, tool?, input?, path?, result?, summary?, at }`.
- **Env**: `ENCLAVE_EVENT`, `ENCLAVE_SESSION`, `ENCLAVE_WORKSPACE`, `ENCLAVE_TOOL`, `ENCLAVE_FILE`.
- **Command hooks**: spawned with `cwd = workspace`, no shell interpolation of model
  data (the command string is config-owned), `timeoutMs` enforced, stdout/stderr
  captured and truncated (8 KB) into the audit entry.
- **Decisions** (only `pre_tool` is blocking in v1):
  - exit 0 → allow
  - exit 2 → deny; stderr becomes the model-visible reason
  - stdout JSON `{ "decision": "deny" | "ask" | "allow", "reason": "..." }` also accepted
  - timeout/crash → allow, warn, record failure
- **http** hooks POST the payload and accept the same JSON decision. **prompt** hooks
  ask the routed small model for a JSON decision; they cannot block on `post_*` events.
- Post hooks are observers in v1: they cannot rewrite tool output. Input rewriting is
  a later, separately reviewed feature.

### Integration order (inside the tool block of `run()`)

```
guard.beforeCall → pre_tool hook → permission level → approval → tool.run
→ post_tool / post_edit hook → guard.afterResult → audit → emit tool_result
```

`pre_tool` runs before the permission gate so a hook can deny a tool the template
allows. A tool already denied by permissions/guard skips hooks. `session_start` fires
once per run before the first provider call; `stop` fires on every return path with
`{ stopReason }`; `pre_compact` fires before the summarizer call (Milestone D).

### Security and policy

- Hooks are configuration, trusted at the same level as the template. They are never
  built from model output.
- Admin policy (`docs/policy.example.yaml`): `hooks: false` disables all; or
  `hooks: { allow: ["post_edit", "stop"] }` restricts events. `hooksSandbox: true`
  makes command hooks run through the existing shell sandbox.
- Audit: one entry per hook run, `tool: "hook:<event>"`, `decision: "auto"`, with
  duration, exit code and truncated output. Hook denials also produce a normal
  `tool_result` with `isError`.

### UI

- GUI: hook lines appear in the existing trace/activity rail (`hook` event); Settings
  lists configured hooks read-only with a "Reveal file" action.
- CLI: one muted line per hook (`↳ hook post_edit 42ms ok`); `enclave hooks` prints the
  resolved config and last failures (small new subcommand).

### Tests

- `pre_tool` exit 2 blocks `write_file`; file unchanged; result message contains stderr.
- Hook runs only for matching tool names; non-matching tools unaffected.
- Timeout does not hang the run and is audited as a failure.
- `post_edit` receives the edited path in `ENCLAVE_FILE`.
- Policy `hooks: false` disables all; event allowlist enforced.
- Malformed config fails template load with a clear error.
- Existing suites (`npm test -w @enclave/core`) stay green.

**Estimate:** 4–5 engineer-days (core 3, UI/CLI 1, docs/tests 1).

**Done when:** a template can format every edit and block writes to `secrets/`, both
visible in the trace, with no change to a run that configures no hooks.

---

## 4. Milestone B — plan mode

**Goal.** Research without side effects, produce a reviewable plan, and only then
build. Today `update_plan` is a live checklist, not a gate.

### Data model

New `packages/core/src/plans.ts`:

```ts
type PlanStatus = "drafting" | "review" | "approved" | "discarded";
interface PlanDraft {
  goal: string;            // the user's request
  markdown: string;        // Context / Approach / Files / Risks / Verification
  steps: GoalStep[];       // reuse the goal step shape
  status: PlanStatus;
  createdAt: string;
  approvedAt?: string;
}
```

Stored on `Session.plan`. The plan is also emitted as an artifact (`type: "markdown"`,
one version per revision) so it can be previewed and diffed with existing UI; the
session field stays the source of truth for status.

### Flow

1. User starts in plan mode: GUI toggle next to Goal, CLI `/plan <request>` or
   `enclave run --plan "<request>"`.
2. Engine runs with `planMode` (read-only, see below) and one extra tool,
   `submit_plan({ markdown, steps })`, built like `goalTools`.
3. On submit, the loop stores the plan as `review`, emits `plan_ready`, and ends the
   run (same pattern as `goal_report`: consume the sentinel after tool results).
4. GUI shows a plan card above the composer (reuse `GoalCard` layout): rendered
   markdown, steps, **Approve**, **Edit**, **Discard**. Edits update the plan and push
   a "revise the plan" turn, still read-only. CLI prints the plan and prompts
   `[a]pprove [e]dit [d]iscard`.
5. Approve sets `status = "approved"` and sends one user turn
   `Implement the approved plan.`; the plan is injected into the system prompt until
   the work ends. Normal permissions return.

### Read-only enforcement

A run flag, not a change to the user's global permission level:

```ts
planActive = opts.plan && opts.plan.status !== "approved"
```

In the tool block, before `levelPolicy`: if `planActive` and
(`tool.policy !== "allow"` or the tool matches a mutating set), deny with
"Plan mode: research only. Put this in the plan." The mutating set reuses the goal
risk regex plus `write_file`, `edit_file`, `run_shell`, `save_skill`, `browser_click`,
`browser_type`, `email_send`, `email_draft`, `calendar_add_event`. `read_file`,
`list_dir`, `search_files`, `search_documents`, `fetch_url`, `memory` (read/add),
`load_skill`, `agent_knowledge` and `submit_plan` stay allowed. Because `ask` tools are
denied, unknown MCP servers cannot slip a write through in plan mode.

### Prompt

New system-prompt section, parallel to `goalPrompt`:

- research the workspace first; ask at most one clarifying question if blocked;
- do not change anything; no shell, no writes;
- produce 3–8 steps and a plan with Context, Approach, Files, Risks, Verification;
- call `submit_plan` exactly once, then stop.

When approved, a short `<approved_plan>` section tells the model to implement it,
keep steps current with `update_plan`, and stop and ask if the plan turns out wrong.

### API (`server.ts`)

- `POST /api/sessions/:id/plan` `{ text }` → create draft and stream the run.
- `PATCH /api/sessions/:id/plan` `{ markdown, steps }` → edit while `review`.
- `POST /api/sessions/:id/plan/approve` → status approved, returns session.
- `DELETE /api/sessions/:id/plan` → discard/clear.
- `GET /api/sessions/:id` already returns the session, so `plan` rides along.

`enclave serve` clients get the same surface. `enclave run --plan` prints the plan and
exits 0; `--plan --approve` continues into implementation (CI review gate).

### UI

- **GUI:** Plan card with markdown render (`react-markdown` is already a dependency),
  step list, approve/edit/discard. While drafting, a "Researching (read-only)" chip
  replaces the permission slider. After approval the card collapses to a pinned
  summary with "View plan".
- **CLI/TUI:** `/plan`, `planBlock` reuse, approval prompt; TUI shows the plan in the
  side panel until cleared.

### Tests

- Plan mode denies `write_file` even when the template allows it and the user level is
  `trusted`; `read_file` still works.
- `submit_plan` stores markdown + steps, emits `plan_ready`, ends the run.
- Approve flips status and a following run can write.
- Editing a plan increments the artifact version; discard removes the card.
- Plan survives a session reload; jobs already running refuse a second plan run.

**Estimate:** 5–6 engineer-days (core 2.5, API 0.5, GUI 2, CLI/tests 1).

**Done when:** "plan a migration, don't touch anything" returns a plan, changes
nothing, and builds only after Approve.

---

## 5. Milestone C — unified rewind

**Goal.** One timeline that restores conversation, files and artifacts to any earlier
turn — not three separate undo mechanisms.

### Snapshot schema

Extend `changes.ts` manifests from one record per file to a list of pre-mutation
snapshots:

```ts
interface Snapshot { msg: number; at: string; existed: boolean; blob?: string }
interface Manifest { workspace: string; files: Record<string, Snapshot[]> }
```

- `record(session, workspace, rel, msg)` stores a snapshot before **every** mutation,
  not just the first.
- Blobs become content-addressed (sha256 prefix) so repeated saves of unchanged
  content do not multiply storage.
- Caps: 50 versions per file, 200 MB per chat; oldest pruned first, with a note in the
  manifest. Files over `MAX_BACKUP` remain non-restorable and are reported, not failed.
- Read compatibility: a manifest whose entry is the old single object is treated as
  `[{ msg: 0, ... }]`.

### Rewind algorithm

`POST /api/sessions/:id/rewind` `{ keep, files = true, artifacts = true }`:

1. Refuse if the session is running (`409`) or the manifest's workspace no longer
   matches (`409`).
2. For each path, find the earliest snapshot with `msg >= keep`:
   - none → leave the file alone (no later change);
   - `existed: false` → delete;
   - else → restore that blob.
   Restored paths are reported; non-restorable ones are listed as warnings.
3. Drop snapshots with `msg >= keep` from the manifest.
4. `artifacts.rollback(session, keep)` (already implemented) drops later versions and
   empty artifacts.
5. Truncate `session.messages` to `keep`, save, emit `rewound`.
6. Audit a `rewind` entry (files restored, count), since it is a state-changing action.

Keep the existing `truncate` route for edit/retry (messages + artifacts only); rewind
is the stronger operation and should be offered explicitly, with files opt-in default
on in the GUI and opt-in via `--files` in the CLI.

### UI

- **GUI:** a Timeline panel in the chat rail (tabs: Plan · Timeline · Trace). One row
  per user turn with the title, files touched, artifact versions and a
  **Restore here** action; checkboxes for "files" and "artifacts"; a confirmation
  naming what will change. After rewind, the composer is prefilled with that turn's
  text so it can be edited and resent.
- **CLI:** `/rewind` lists numbered turns with changed files; `/rewind <n> [--files]`
  confirms and restores; `/undo` stays as the "everything this chat" shortcut.

### Interaction with plan mode

Plan revisions are artifacts with `msg` tags, so rewinding before the approval also
restores the plan card to its earlier revision. A plan whose approval message is
dropped returns to `review`.

### Tests

- File edited at turns 2 and 4: rewind to 3 restores the turn-2 content; rewind to 1
  restores the original.
- File created at turn 3 disappears when rewinding to 2.
- Artifact version created after the cut is dropped; earlier versions survive.
- Messages are truncated exactly at `keep`; tool-call/result pairs stay valid.
- Large/non-restorable files produce warnings, not a partial silent failure.
- Old manifest format still restores.
- Running session refuses; workspace mismatch refuses.

**Estimate:** 4–5 engineer-days (snapshots 1.5, API/algorithm 1, GUI 1.5, tests 1).

**Done when:** from any turn in a chat you can put the conversation, the files and the
artifacts back to how they were at that turn.

---

## 6. Milestone D — context compaction

**Goal.** Long chats and 32k local models keep working instead of silently failing or
losing the earliest instructions.

### Model windows

Add `context?: number` to `ModelConfig`; fill from template when known. Conservative
provider defaults when absent: Anthropic 200k, OpenAI 128k, local/other 32k. The
picker shows "context" next to speed/price. (Capability detection from Ollama is a
separate backlog item; the field makes it possible.)

### Measure

`estimateTokens(system + tool specs + messages)`: ~4 chars/token, images ~1.5k each,
plus the serialized tool schemas — those can be 8–15k tokens and must be counted.
Calibrate with the last `usage.inputTokens` when available (`max(estimate, reported)`).

Compact before a provider call when `estimate > compactAt × window` (default
`compactAt = 0.75`) and there are more than `keepTurns + 2` turns.

### Algorithm (projection, not truncation)

Keep the full transcript on disk and in the UI; only the model sees the summary.

1. Choose a cut at a user-message boundary that contains no `tool_result`, so no
   assistant tool call is separated from its result. Leave the last `keepTurns`
   (default 4) user turns intact. Never cut inside a goal round's current turn.
2. Summarize `messages[0..cut]` with `complete()` (quality model when routing allows):
   preserve the goal, constraints, decisions, file paths touched, commands and
   failures, open tasks and user preferences; cap the summary at ~800 tokens.
3. Build `modelMessages = [summaryMessage, ...messages.slice(cut)]` where the summary
   is a hidden user message prefixed `[earlier conversation, summarized]`.
4. Cache by `(sessionId, cut)`; recompute only when the window is full again.
5. Emit `compaction` with before/after token estimates; store
   `session.lastCompaction` for display after reload.

Failure handling: if summarization fails or returns junk, fall back to dropping the
oldest whole turns with a truncation notice — never block the run. `pre_compact` hooks
fire before summarization (notification only in v1).

Manual: `POST /api/sessions/:id/compact`, CLI `/compact`, GUI "Compact now" in the
context menu. Shows the summary and how many turns were folded.

### UI

- Composer meter: tokens used / window, amber at 75%, red at 90%; tooltip shows the
  estimate source (provider usage vs local estimate).
- A divider in the transcript: "N earlier turns summarized · show summary".
- Settings: auto-compact on/off, threshold, turns to keep.

### Tests

- Fake provider with reported usage; a long history triggers exactly one summary call
  and the request messages contain the summary plus recent turns.
- A cut never separates `tool_call` from `tool_result`.
- Full `session.messages` remain unchanged; rewind after compaction still works.
- Summarizer failure falls back to whole-turn truncation and still answers.
- `/compact` forces it; second call is a no-op until history grows.
- No compaction below threshold; model context override honoured.

**Estimate:** 5–6 engineer-days (measure/cut 1.5, summarizer 1, API/UI 2, tests 1).

**Done when:** a 200-message chat on an 8k/32k local model keeps answering with the
original instructions and recent turns intact, and the user can see that it happened.

---

## 7. Sequencing and release

| Week | Work | Exit criteria |
|---|---|---|
| 1 | Groundwork + Milestone A (hooks) | Hook deny/observe tested; policy + audit; CLI/trace visible |
| 2 | Milestone B (plan mode) | Read-only enforced; approve-to-build works in GUI and CLI |
| 3 | Milestone C (rewind) | Timeline restores files + artifacts + messages |
| 4 | Milestone D (compaction) | Threshold, projection, manual + auto paths tested |
| 5 | Polish, docs, release 0.3.0 | README, policy example, template reference; CI green on 3 OSes |

One PR per milestone, each with its tests; keep `npm test -w @enclave/core` and
`npm run typecheck` green throughout. GUI work is typechecked via
`npm run build -w @enclave/desktop` even though Tauri packaging is not needed for CI.

Risks and mitigations:

- **Hook latency/security** — hard timeouts, config-only commands, audit, policy
  switch; never model-controlled arguments.
- **Plan-mode leak through MCP** — deny every tool whose policy is not `allow`, plus
  the mutating name set; test with a fake MCP write tool.
- **Snapshot storage growth** — content-addressed blobs, per-file/chat caps, clear
  non-restorable warnings.
- **Compaction quality on small models** — quality model when available, keep last 4
  turns, mechanical fallback, never fatal.
- **Schema drift** — all fields additive; old sessions, manifests and templates load.

---

## 8. After the four: ranked backlog

Every remaining idea is listed here once, ranked — including the ones that are only
worth doing if the product's positioning changes, so no decision is lost. Score =
value (1–5) × fit with Enclave's local-first/templated/audited positioning (1–5) ÷
effort (1–5). Ranked, not scheduled; pull in order unless a customer forces a different
one.

Tiers, for planning:

- **Wave 2 (#1–#4)** — after Milestone D. Each removes a failure we can reproduce
  today (unsupported models, no CI path, unevidenced fixes, no interop context).
- **Wave 3 (#5–#9)** — cheap and self-contained; do them between larger bets.
- **Wave 4 (#10–#12)** — need security or design work before code (key storage,
  signing, eval baselines).
- **Wave 5 (#13–#16)** — parity/quality, each large enough to be its own release.
- **Hold (#17–#21)** — not scheduled; recorded so the reasoning is on the table.

| # | Feature | Why it matters | Effort | Score | Wave |
|---|---|---|---|---|---|
| 1 | **Model capability registry** (tools/context/vision/reasoning per model; picker badges; graceful no-tools fallback) | The phi3/NVIDIA failure class; needed by compaction; small change, large support win | S–M | 12.5 | 2 |
| 2 | **`@` references + AGENTS.md/CLAUDE.md/.cursorrules** | Interop with every other harness; inline file/folder/diff/url context with token counts | S | 10.0 | 2 |
| 3 | **Headless contract**: `enclave run --json` JSONL events, `--output-schema`, exit codes, `--max-cost`, `--resume` | CI, scripting, integration tests; Codex's `exec` is the benchmark | S–M | 10.0 | 2 |
| 4 | **Verification loop** (`checks: test/lint/typecheck`, run after edits, feed failures back) | Turns "it says it fixed it" into evidence; pairs with goal mode | M | 8.3 | 2 |
| 5 | **Session recall tool** (`search_sessions` over `SessionStore.search`) | Memory covers facts, not history; cheap and immediately useful | S | 7.5 | 3 |
| 6 | **Local OCR** (tesseract) for scanned PDFs | README already names it as a gap; common document workflow | S–M | 7.5 | 3 |
| 7 | **Local model manager** (pull/remove, context/VRAM fit, quant hints, capability badges) | Makes Ollama failures self-explanatory; pairs with #1 | S–M | 7.5 | 3 |
| 8 | **OTel export + hard budgets/alerts** | Enterprise observability; you already record usage and audit | M | 6.7 | 3 |
| 9 | **Git handoff**: per-chat branch, optional auto-commit, draft PR with one explicit push approval | Aider/Codex parity without breaking "never pushes" by default | M | 5.3 | 3 |
| 10 | **OS keychain + MCP OAuth** | Keys are plaintext in `config.json` today; buyers ask | M | 5.3 | 4 |
| 11 | **Signed skill/plugin bundles + internal registry** | Governed distribution is a real differentiator over public hubs | L | 5.0 | 4 |
| 12 | **Eval harness** (golden tasks per template/model, regression runs) | You ship client deployments; nobody can prove one still works after a model swap | M | 5.0 | 4 |
| 13 | **Browser depth** (screenshots, console/network, recordings, visual diff) | Antigravity/Hermes parity; completes the preview pane | M–L | 4.0 | 5 |
| 14 | **Artifact review comments** (annotate → agent revises) | Antigravity-style async review; fits the artifact model | M | 4.0 | 5 |
| 15 | **Code intelligence** (tree-sitter repo map, symbol search, optional LSP diagnostics) | Biggest quality gap for coding tasks; larger effort | L | 3.8 | 5 |
| 16 | **Worktree-isolated parallel agents + global Agent Inbox** | Claude/Antigravity parity; current subagents share a filesystem | L | 3.0 | 5 |
| 17 | **Remote/self-hosted runners** (SSH/Docker) | Useful but conflicts with local-first positioning; scope to opt-in enterprise | L | 1.8 | hold |
| 18 | **Hosted/SaaS execution** | Zero-install trials and multi-user workspaces, but contradicts local-first, the two-installable product boundary, and this repo's install docs | L | n/a | hold |
| 19 | **Public plugin/skill marketplace (unsigned)** | Distribution reach, but #11 (signing/governance) must exist first or it is a supply-chain liability | L | n/a | hold |
| 20 | **Multi-platform chat gateway** (Slack/Discord/Telegram/… ~20 surfaces) | Reaches users where they chat, but it is a different product with its own hosting, identity and moderation story | L | n/a | hold |
| 21 | **VS Code / JetBrains extension** | Meets developers in the editor, but adds a third surface to maintain and the documented product boundary is desktop + CLI; revisit only if that changes | M–L | n/a | hold |

Notes on the top of the list:

- **#1** is nearly a prerequisite for good compaction UX and removes the exact 400s we
  reproduced with phi3/dolphin-phi and chat-with-an-embedding-model.
- **#2** is mostly parsing and a picker UI; reading standard context files should not
  execute anything, only inject text with provenance.
- **#3** should reuse the existing SSE event union, not invent a second schema; JSONL
  on stdout, progress on stderr, non-zero exit for failed runs.
- **#4** should be template-declared (`checks: { test: "npm test", lint: ... }`), run
  sandboxed, and never auto-commit.

Why the last five are on hold rather than ranked normally: #17 conflicts with the
local-first stance unless sold as an enterprise add-on; #18 and #20 each imply a hosted
control plane (accounts, tenancy, billing) that the current architecture deliberately
avoids; #19 is unsafe until #11 lands; #21 forks the product across three surfaces. If
any of them becomes strategic, re-score with the same formula before writing code —
the fit term drops to 1 for all of them today, which is what pushes them to the bottom.

Suggested next three, if only three get done this quarter: **#1** (fixes real 400s and
unblocks compaction), **#3** (makes the engine scriptable/CI-testable), **#2** (cheapest
interop win). They are independent and each is under a week.

---

## 9. Open questions

1. Should command hooks be sandboxed by default? Proposal: no (formatting/notification
   tools need the network), with a policy switch to require the sandbox — revisit after
   the first enterprise deployment.
2. Can plan mode and goal mode be combined ("plan, then pursue the approved plan
   autonomously")? Proposal: yes in v0.4; v1 keeps them separate to limit state.
3. Rewind artifacts: dropping later versions mirrors edit/retry but loses history.
   Proposal: v1 drops them (consistent), with a follow-up "keep as redo" if requested.
4. Where do personal hooks live long-term — `hooks.yaml`, `config.json`, or a Settings
   editor? Proposal: file in v1, GUI editor only after the schema stabilizes.
5. Should compaction summaries be user-editable? Proposal: show them, allow "compact
   differently" by editing the summary on retry — defer.

---

## 10. File-by-file change list

| File | Change |
|---|---|
| `packages/core/src/hooks.ts` (new) | Schema, `cleanHooks`, `HookRunner`, payload/decision contracts |
| `packages/core/src/plans.ts` (new) | `PlanDraft`, `submit_plan` tool, plan prompt section |
| `packages/core/src/context.ts` (new) | Token estimate, safe cut point, summarizer, projection cache |
| `packages/core/src/harness.ts` | Run options (`plan`, `readOnly`), hook calls in tool block, plan sentinel, compaction projection |
| `packages/core/src/changes.ts` | Per-mutation snapshots, content-addressed blobs, `rewindTo`, caps, legacy read |
| `packages/core/src/sessions.ts` | `plan`, `lastCompaction` fields |
| `packages/core/src/template.ts` | `hooks`, `context`, per-model `context`; validation |
| `packages/core/src/types.ts` | New `AgentEvent` variants |
| `packages/core/src/server.ts` | Plan routes, rewind route, compact route; save plan/compaction |
| `packages/core/src/policy.ts` + `docs/policy.example.yaml` | Hook allow/deny, sandbox switch |
| `packages/core/src/index.ts` | Export new types/helpers |
| `packages/cli/src/index.ts` | `--plan`, `--rewind`, `/compact`, `/plan`, `/rewind`, hook lines |
| `packages/cli/src/tui.ts`, `ui.ts` | Plan card reuse, rewind list, context meter |
| `apps/desktop/src/api.ts` | Types + client methods (`plan`, `approvePlan`, `rewind`, `compact`) |
| `apps/desktop/src/App.tsx` | Event cases, plan card, timeline panel, meter |
| `apps/desktop/src/Plan.tsx`, `Timeline.tsx` (new) | Review card, rewind panel |
| `apps/desktop/src/styles.css` | Card/panel/meter styles |
| `README.md`, `docs/policy.example.yaml` | New sections and policy fields |
| `packages/core/src/*.test.ts` | Hook, plan, rewind, compaction suites |
