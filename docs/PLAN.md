# Plan: agent control and the improvement backlog

Status: milestones A–D implemented on main · Baseline: release v0.2.120 (engine 0.2.120, repo version 0.2.0)

This is the single plan for Enclave Harness. It merges the two planning documents that
used to sit side by side — `docs/ROADMAP.md`, which planned four control features and
ranked the work after them, and `docs/IMPROVEMENT-PLAN.md`, a ten-item review of the
same runtime — into one document with one ranked backlog. Every item from either is
accounted for: work that appeared in both is folded into a single entry carrying both
references, each of the review's ten ideas has a home (nine ranked, one shipped), and
§13 maps every old number to its new home. §14 records the few places where the shipped
implementation deliberately differs from the original sketch. The source files are
superseded by this one; their full text stays in Git history.

The first four milestones close table-stakes gaps against current harnesses —
**lifecycle hooks, plan mode, unified rewind, context compaction**. They are ordered
deliberately. Hooks come first because compaction needs a `pre_compact` notification
and every later feature wants the same event plumbing. Rewind comes after plan mode
because plan mode adds messages and artifacts that rewind must be able to unwind. The
ranked backlog (§8) then orders everything else by value, fit and effort.

---

## 1. What exists today

Enclave Harness is a local-first agent runtime with a CLI and a desktop app (Tauri +
React). The engine work is in `packages/core`, which both surfaces run; the plan
extends it, it does not replace it.

- `packages/core` — agent loop, LLM providers (Anthropic, OpenAI-compatible, Ollama,
  Enclave OS), tool registry, MCP connectors, approvals, audit log, memory, skills,
  subagents, goal mode, sandboxed shell, artifacts, git integration.
- `packages/cli` — full-screen terminal UI (`enclave` command).
- `apps/desktop` — Tauri desktop GUI.
- Templates define branding, system prompt, models, tools, MCP connectors, skills and
  approval rules per client.

Standout features: tool-level approvals (allow/ask/deny), a sandboxed `run_shell`
(bubblewrap / AppContainer / sandbox-exec), a model-free Guard that catches loops, bad
arguments and unsupported claims, subagent isolation, goal mode with self-checking, and
per-chat undo/checkpoints.

| Concern | Where | Today | Gap for this plan |
|---|---|---|---|
| Agent loop | `harness.ts` → `run()` | Provider turn → tool calls → approvals → tool results → repeat. Emits `AgentEvent`s. | No lifecycle extension points, no read-only run mode, no context projection. |
| Tool execution | `run()` tool block | Guard → permission level (`levelPolicy`) → `approve()` → run → guard → audit → `tool_result`. `messageIndex` is already passed to tools. | Hooks and plan-mode denial need a slot in this chain. |
| Approvals | `PermissionGate` (`permissions.ts`), `pendingApprovals` (`server.ts`) | `readonly/ask/edits/trusted/full`; only moves `ask` tools. | Plan mode must deny regardless of the user's level. |
| Sessions | `sessions.ts`, `server.ts` `/api/sessions` | Message history, goal, truncate route, artifacts rollback on truncate. | No plan, no rewind, no compaction state. |
| File undo | `changes.ts` → `Checkpoints` | Keeps the **first** original per file per chat; restore one or all. Used by `/undo`, `POST /sessions/:id/undo`, rail. | Needs per-mutation snapshots keyed by message index. |
| Artifacts | `artifacts.ts` | Every version stores `msg` (message index); `rollback(keep)` drops later versions; `saveToWorkspace` copies one into `artifacts/` on request. | Reuse for rewind; plan can render as an artifact later; saving is manual today. |
| Events | `types.ts` → `AgentEvent`, `server.ts` SSE | `plan` (goal checklist), `goal`, `approval_required`, `subagent`, `usage`, `done`. | Add `hook`, `plan_ready`, `compaction`. |
| CLI | `packages/cli/src/index.ts` (`runOnce`, `runGoalOnce`, `renderer`), `tui.ts` | `run`, `goal`, `/undo`, `/changes`, `/artifacts`, `/queue`. | `/plan`, `/rewind`, `/compact`, context meter. |
| Desktop | `App.tsx` event switch, `Goal.tsx` card, `Pickers.tsx` | Approvals map, live plan rail, goal card, changes/undo, preview. | Plan review card, rewind panel, context meter. |
| Template | `template.ts` → `HarnessTemplate`, `loadTemplate` | YAML merged via `deepMerge`; typed fields are optional. | Add `hooks`, `context`; per-model `context`. |
| Tests | `*.test.ts` with `node:test`; `test-helpers.ts` → `fakeTemplate` | Fake provider + real temp workspaces. | Same pattern for all four. |

Already shipped, so it needs no milestone and no backlog entry: **optional subagent
depth 2**. `subagents.maxDepth` accepts 1–2 (default 1), the loop gates spawning on
`depth < maxDepth`, and the per-request `maxTotalCostUsd` cap spans the tree.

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
type PlanStatus = "drafting" | "review" | "approved";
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
   markdown, steps, **Approve**, **Edit**, **Discard**. Edits update the draft in place;
   they do not start a model turn. The CLI and TUI print the plan and offer
   `/plan approve` or `/plan discard`; they do not edit it.
5. Approve sets `status = "approved"` and sends one user turn
   `Implement the approved plan.`; the plan is injected into the system prompt until
   the work ends. Normal permissions return.

### Read-only enforcement

A run flag, not a change to the user's global permission level:

```ts
planActive = opts.plan && opts.plan.status !== "approved"
```

In the tool block, before `levelPolicy`: if `planActive` and
(`tool.policy !== "allow"` or the tool is not on the read-only allowlist), deny with
"Plan mode: research only. Put this in the plan." The shipped allowlist is `read_file`,
`list_dir`, `search_files`, `search_documents`, `fetch_url`, `analyze_data`, `load_skill`,
`project_files`, `agent_knowledge`, `email_read`, `email_search`, `email_folders`,
`calendar_events`, `calendar_free_time`, `drive_list`, `drive_read`, `drive_search`,
`update_plan`, `submit_plan`, and the read-only browser tools (`browser_open`,
`browser_back`, `browser_read`, `browser_scroll`). `memory` is not allowed because it
can write. Because unknown tools and every `ask` policy are denied, an MCP server
cannot slip a write through in plan mode.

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
5. Truncate `session.messages` to `keep`, save, and return the restored file list and warnings.
6. Audit a `rewind` entry (files restored, count), since it is a state-changing action.

Keep the existing `truncate` route for edit/retry (messages + artifacts only); rewind
is the stronger operation and should be offered explicitly, with files and artifacts on
by default in every client, and `--no-files` / `--no-artifacts` in the CLI.

### UI

- **GUI:** a Timeline panel in the chat rail (tabs: Plan · Timeline · Trace). One row
  per user turn with the title, files touched and a **Restore here** action; artifact
  versions are restored by the same control but not listed. Checkboxes for "files" and
  "artifacts"; a confirmation naming what will change. After rewind, the composer is
  prefilled with that turn's text so it can be edited and resent.
- **CLI:** `/rewind` lists numbered turns with their titles; `/rewind <n> --yes`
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
context menu. Shows how many turns were folded; the CLI and TUI also print the summary,
which stays stored on the session for the model.

### UI

- Composer meter: tokens used / window, amber at 75%, red at 90%; tooltip shows the
  estimate source (provider usage vs local estimate).
- A divider in the transcript: "Earlier turns summarized for the model · this chat is
  unchanged". The summary is stored on the session and sent to the model; the divider
  does not expand it.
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

## 7. How the milestones were sequenced

| Week | Work | Exit criteria |
|---|---|---|
| 1 | Groundwork + Milestone A (hooks) | Hook deny/observe tested; policy + audit; CLI/trace visible |
| 2 | Milestone B (plan mode) | Read-only enforced; approve-to-build works in GUI and CLI |
| 3 | Milestone C (rewind) | Timeline restores files + artifacts + messages |
| 4 | Milestone D (compaction) | Threshold, projection, manual + auto paths tested |
| 5 | Polish and docs | README, policy example, template reference; CI green on 3 OSes |

The work landed as direct merges to `main`, one milestone at a time, each with its
tests, with `npm test -w @enclave/core` and `npm run typecheck` green throughout. GUI
work is typechecked via `npm run build -w @enclave/desktop` even though Tauri packaging
is not needed for CI. No separate 0.3.0 release was cut. After the four milestones the
ranked backlog takes over, in wave order.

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

## 8. The backlog after the four

Every remaining idea is listed here once, ranked. Score = value (1–5) × fit with
Enclave's local-first/templated/audited positioning (1–5) ÷ effort (1–5); the value and
fit inputs are not published per row, so treat the score as the roadmap's ordering,
not a reproducible calculation. Ranked, not scheduled: pull in order unless a customer
forces a different one. Scores carried over
from the roadmap are unchanged; scores for the ideas taken from the review are
proposals on the same scale, to be revised with the first real estimate. Effort is a
coarse size (S, S–M, M, M–L, L), not a commitment; §9 gives the review's day estimates
for the ideas that came from it, scoped to match the row.

Waves are batches by rank; the four milestones come before Wave 2.

| Wave | Ranks | What it is for |
|---|---|---|
| **Wave 2** | 1–6 | Do immediately after Milestone D: each removes a failure we can reproduce today (unsupported models, no CI path, unevidenced fixes, no interop context), or is a small observability or quality win. |
| **Wave 3** | 7–14 | Cheap and self-contained capability work; do it between larger bets. |
| **Wave 4** | 15–18 | Needs security or design work before code (push approval, key storage, signing, eval baselines). |
| **Wave 5** | 19–22 | Parity/quality, each large enough to be its own release. |
| **Hold** | 23–27 | Not scheduled; recorded so the reasoning is on the table. |

Source: R = item number in the previous roadmap; I = item number in the previous
improvement plan. `R# + I#` means both documents described the same work and it is
merged here.

| # | Feature | Why it matters | Effort | Score | Wave | Source |
|---|---|---|---|---|---|---|
| 1 | **Model capability registry** (tools/context/vision/reasoning per model; picker badges; graceful no-tools fallback) | The phi3/NVIDIA failure class; needed by compaction; small change, large support win | S–M | 12.5 | 2 | R1 |
| 2 | **`@` references + AGENTS.md/CLAUDE.md/.cursorrules** | Interop with every other harness; inline file/folder/diff/url context with token counts | S | 10.0 | 2 | R2 |
| 3 | **Headless contract**: `enclave run --json` JSONL events, `--output-schema`, exit codes, `--max-cost`, `--resume` | CI, scripting, integration tests; Codex's `exec` is the benchmark | S–M | 10.0 | 2 | R3 |
| 4 | **`about` tool for the assistant** (version, template, model, permission level, sandbox, routing) | The assistant cannot report its own runtime; the local API already knows these facts | S | 10.0 | 2 | I1 |
| 5 | **Verification loop** (`checks: test/lint/typecheck`, run after edits, feed failures back) | Turns "it says it fixed it" into evidence; pairs with goal mode | M | 8.3 | 2 | R4 |
| 6 | **Streaming shell output** (emit deltas from `run_shell`; keep the buffered result for compatibility) | Builds, test suites and installs show no live progress today, and stdout/stderr arrive merged | S–M | 8.0 | 2 | I2 |
| 7 | **Session recall tool** (`search_sessions` over `SessionStore.search`) | Memory covers facts, not history; cheap and immediately useful | S | 7.5 | 3 | R5 |
| 8 | **Local OCR** (tesseract) for scanned PDFs | README already names it as a gap; common document workflow | S–M | 7.5 | 3 | R6 + I7 |
| 9 | **Local model manager** (pull/remove, context/VRAM fit, quant hints, capability badges) | Makes Ollama failures self-explanatory; pairs with #1 | S–M | 7.5 | 3 | R7 |
| 10 | **OTel export + hard budgets/alerts** | Enterprise observability; usage and audit are already recorded | M | 6.7 | 3 | R8 |
| 11 | **Memory summarization and roll-up** (older facts folded into denser ones, tagged kinds, optional embedding search) | Memory is a flat list of short sentences and gets noisy; keeps it useful over months | M | 6.7 | 3 | I3 |
| 12 | **Sandboxed network allowlist** (registries plus user domains, and specific binaries exposed into the sandbox) | Sandboxed commands cannot install dependencies or call an API; the only fix today is `sandbox: off` | M | 6.7 | 3 | I4 |
| 13 | **Auto-persist artifacts** (template setting, opt-out) | Artifacts stay ephemeral unless saved by hand; durability without an extra step | S | 6.7 | 3 | I8 |
| 14 | **Built-in web search** (a first-class `search_web` tool, provider in the template) | The catalog has a Brave-backed connector, but it needs wiring and a key; search should be one tool call | M | 6.4 | 3 | I5 |
| 15 | **Git handoff**: per-chat branch, optional auto-commit, draft PR with one explicit push approval | Aider/Codex parity without breaking "never pushes" by default; the local-only git tab is the starting point | M | 5.3 | 4 | R9 + I9 |
| 16 | **OS keychain + MCP OAuth** | Keys are plaintext in `config.json` today; buyers ask | M | 5.3 | 4 | R10 |
| 17 | **Signed skill/plugin bundles + internal registry** | Governed distribution is a real differentiator over public hubs | L | 5.0 | 4 | R11 |
| 18 | **Eval harness** (golden tasks per template/model, regression runs) | You ship client deployments; nobody can prove one still works after a model swap | M | 5.0 | 4 | R12 + I10 |
| 19 | **Browser depth** (screenshots, console/network, recordings, visual diff) | Antigravity/Hermes parity; completes the preview pane | M–L | 4.0 | 5 | R13 |
| 20 | **Artifact review comments** (annotate → agent revises) | Antigravity-style async review; fits the artifact model | M | 4.0 | 5 | R14 |
| 21 | **Code intelligence** (tree-sitter repo map, symbol search, optional LSP diagnostics) | Biggest quality gap for coding tasks; larger effort | L | 3.8 | 5 | R15 |
| 22 | **Worktree-isolated parallel agents + global Agent Inbox** | Claude/Antigravity parity; current subagents share a filesystem | L | 3.0 | 5 | R16 |
| 23 | **Remote/self-hosted runners** (SSH/Docker) | Useful but conflicts with local-first positioning; scope to opt-in enterprise | L | 1.8 | hold | R17 |
| 24 | **Hosted/SaaS execution** | Zero-install trials and multi-user workspaces, but contradicts local-first, the two-installable product boundary, and this repo's install docs | L | n/a | hold | R18 |
| 25 | **Public plugin/skill marketplace (unsigned)** | Distribution reach, but #17 (signing/governance) must exist first or it is a supply-chain liability | L | n/a | hold | R19 |
| 26 | **Multi-platform chat gateway** (Slack/Discord/Telegram/… ~20 surfaces) | Reaches users where they chat, but it is a different product with its own hosting, identity and moderation story | L | n/a | hold | R20 |
| 27 | **VS Code / JetBrains extension** | Meets developers in the editor, but adds a third surface to maintain and the documented product boundary is desktop + CLI; revisit only if that changes | M–L | n/a | hold | R21 |

Notes on the top of the list:

- **#1** is nearly a prerequisite for good compaction UX and removes the exact 400s we
  reproduced with phi3/dolphin-phi and chat-with-an-embedding-model.
- **#2** is mostly parsing and a picker UI; reading standard context files should not
  execute anything, only inject text with provenance.
- **#3** should reuse the existing SSE event union, not invent a second schema; JSONL
  on stdout, progress on stderr, non-zero exit for failed runs.
- **#4** is a thin tool, not a new subsystem: `GET /api/info` already returns the
  version, template, models, routing, tools and sandbox state, and `enclave --version`
  exists. Hand the same snapshot to the model so it can answer "what are you running
  as?" without guessing.
- **#5** should be template-declared (`checks: { test: "npm test", lint: ... }`), run
  sandboxed, and never auto-commit.
- **#6** should emit through the existing event stream and keep the buffered return
  value, so no existing caller changes.

Why the last five are on hold rather than ranked normally: #23 conflicts with the
local-first stance unless sold as an enterprise add-on; #24 and #26 each imply a hosted
control plane (accounts, tenancy, billing) that the current architecture deliberately
avoids; #25 is unsafe until #17 lands; #27 forks the product across three surfaces. If
any of them becomes strategic, re-score with the same formula before writing code — the
fit term drops to 1 for all of them today, which is what pushes them to the bottom.

Suggested next three, if only three get done this quarter: **#1** (fixes real 400s and
unblocks compaction), **#3** (makes the engine scriptable/CI-testable), **#2** (cheapest
interop win). They are independent and each is under a week. **#4** is 1–2 days and can
ride along with any of them.

---

## 9. Detail on the ideas carried over from the review

The ten ideas from the v0.2.0 review, each with its place in this plan and anything the
code has settled since. Merged items keep their proposal here; the backlog row in §8
carries the ranking (rank, effort, score and wave are the table of record), and the
entries below keep the review's problem, impact and effort detail, with the effort
scoped to the same work as the row; if the two ever differ, the row wins.

### 1. `about` tool for the assistant — rank 4

**Problem:** The assistant running inside the harness cannot report its own version,
template, active model, permission level, or sandbox status. There is no `about` tool,
and nothing in the system prompt exposes this, so support and self-diagnosis are harder
than they should be. The engine already has the facts: `GET /api/info` returns version,
template, models, routing, tools, skills, sandbox and policy summary, and
`enclave --version` prints the version; neither is reachable by the model.

**Proposed change:** Add an `about` tool that returns the runtime snapshot (version,
template id and name, active model, permission level, sandbox mode, smart-routing
state), built from the same helper `/api/info` uses.

**Impact:** Low effort, high operational value; makes support conversations faster.

**Effort:** Small (1–2 days).

### 2. Streaming shell output — rank 6

**Problem:** `run_shell` buffers the entire command and returns exit code plus merged
stdout/stderr at the end. Long-running commands (builds, test suites, installs) show no
live progress, and stdout/stderr cannot be separated.

**Proposed change:** Emit `text_delta`-style events from `run_shell` so the CLI/GUI can
render stdout and stderr progressively. Keep the existing buffered return as the final
result for backward compatibility.

**Impact:** Makes the shell tool usable for long jobs; big quality-of-life improvement.

**Effort:** Small–medium (2–4 days).

### 3. Memory summarization and roll-up — rank 11

**Problem:** Memory is a flat list of short text sentences (`global` / `folder` scope).
Over long sessions it becomes noisy; there is no summarization of old facts, no
structured categories (preference vs fact vs procedure), and no semantic search over
memory itself (only the document index has optional embeddings).

**Proposed change:** Add a background summarization pass that rolls older facts into
fewer denser ones, support tagged fact types, and add optional embedding-based search
over memory using the template's embedding model.

**Impact:** Keeps memory useful over months of conversations rather than weeks.

**Effort:** Medium (3–5 days).

### 4. Sandboxed network allowlist — rank 12

**Problem:** Sandboxed `run_shell` commands have no network and cannot see tools
installed in `~` (nvm, pyenv, ~/.local/bin). To `pip install`, `npm install`, or call an
API from a shell command, the user must set `sandbox: off`, losing isolation.
`sandboxNetwork` is a boolean today.

**Proposed change:** Add `sandboxNetwork: allowlist` mode (for example
registries.npmjs.org, pypi.org, plus user-defined domains) and a way to expose specific
binary paths into the sandbox without disabling it entirely.

**Impact:** Lets agents install dependencies and fetch data inside the sandbox while
keeping most isolation.

**Effort:** Medium (3–5 days).

### 5. Built-in web search — rank 14

**Problem:** `fetch_url` requires a known URL. The connector catalog already offers
Brave-backed "Web search" and a "Web pages" fetch server, but using either means wiring
a connector and supplying a key; there is no search tool that works out of the box.

**Proposed change:** Add a first-class `search_web` tool, with the provider set in the
template and the existing Brave key as the default. Gate it behind the normal approval
rules.

**Impact:** Removes a common friction point for research tasks.

**Effort:** Medium (3–5 days, depends on search API choice).

### 6. Subagent depth 2 — done

**Problem:** Subagents could not spawn subagents (`maxDepth: 1`), so divide-and-conquer
tasks such as research → analyze → write could not nest.

**Proposed change:** Allow `maxDepth: 2` as an opt-in template setting, with the
top-level cost and turn budget enforced across the whole tree so nested agents cannot
spiral.

**Impact:** Unlocks complex multi-stage delegation without removing the safety ceiling
by default.

**Effort:** 1–3 days (review estimate); already spent.

**Status:** shipped. `SubagentSettings.maxDepth` already accepts 1–2
(`SUBAGENT_DEFAULTS` sets 1, `RANGES.maxDepth` is `[1, 2]`), the loop gates spawning on
`depth < maxDepth`, and the per-request `maxTotalCostUsd` cap covers the tree — raising
a template's `subagents.maxDepth` to 2 is exactly the opt-in that was proposed. What
remains is a line in the template reference, not engine work. No backlog entry.

### 7. OCR for scanned PDFs — merged into rank 8

**Problem:** The README states scanned PDFs without a text layer are reported as such;
there is no OCR yet. Image-heavy documents are effectively unreadable.

**Proposed change:** Integrate an OCR fallback (Tesseract or a local vision model via
the `enclave-os` provider) so `read_file` can extract text from image-only PDFs.

**Impact:** Makes scanned documents usable; important for offices with legacy paper
archives.

**Effort:** Small–medium (2–4 days) for the Tesseract path the backlog ranks; a local
vision-model fallback for hard scans is a later add-on (3–4 more days) and is not part
of the score.

### 8. Auto-persist artifacts — rank 13

**Problem:** Artifacts are stored under the app data folder and only copied into the
workspace `artifacts/` folder when the user explicitly runs `/artifacts save <id>`
(`Artifacts.saveToWorkspace`). They are ephemeral by default.

**Proposed change:** Add a template setting to auto-persist newly created artifacts into
`workspace/artifacts/` on creation, with an opt-out.

**Impact:** Artifacts become durable workspace files without extra steps.

**Effort:** Small (1–2 days).

### 9. Optional remote git (push / PR) — merged into rank 15

**Problem:** Git integration is local-only ("Nothing is pushed"). There is no remote
operation, branch push, or PR creation.

**Proposed change:** Add optional remote git (push, pull, create PR) behind an explicit
approval gate and template policy, off by default. The roadmap's version adds a
per-chat branch and optional auto-commit; rank 15 carries both.

**Impact:** Lets the agent collaborate via GitHub/GitLab instead of being trapped
locally.

**Effort:** Medium (3–5 days) for v1: per-chat branch, optional auto-commit, push the
current branch and open a draft PR through the host CLI behind one approval. Broader
host-API coverage and remote pull are later add-ons (the review's 5–8 days assumed
them).

### 10. Agent evaluation harness — merged into rank 18

**Problem:** There are TypeScript unit tests for components, but no built-in way to run
the full agent against a task set and score results. Prompt/template tuning is manual.

**Proposed change:** Add a simple eval runner: task → expected artifacts/behavior →
pass/fail + cost + turn count tracking. Store results under `evals/` in the workspace,
with golden tasks per template and model.

**Impact:** Makes regression testing and prompt tuning data-driven rather than
anecdotal.

**Effort:** Medium (3–5 days).

---

## 10. Open questions

Questions 1–5 come from the old roadmap and 6–9 from the old improvement plan. The
proposals for 6–9 are new in this merge — neither source answered them — so they need
the owner's sign-off before they become decisions.

1. Should command hooks be sandboxed by default? Proposal: no (formatting/notification
   tools need the network), with a policy switch to require the sandbox — revisit after
   the first enterprise deployment.
2. Should plan mode and goal mode be combined ("plan, then pursue the approved plan
   autonomously")? Proposal: yes in v0.4; v1 keeps them separate to limit state.
3. Rewind artifacts: dropping later versions mirrors edit/retry but loses history.
   Proposal: v1 drops them (consistent), with a follow-up "keep as redo" if requested.
4. Where do personal hooks live long-term — `hooks.yaml`, `config.json`, or a Settings
   editor? Proposal: file in v1, GUI editor only after the schema stabilizes.
5. Should compaction summaries be user-editable? Proposal: show them, allow "compact
   differently" by editing the summary on retry — defer.
6. Which template should backlog work target first — the default one or a
   client-specific one? Proposal (new here): the default template, since client
   templates extend it; `client-example` only for branding-specific checks.
7. Which search API should back `search_web`? Proposal (new here): keep the tool
   provider-agnostic (a `search:` template field), default to the existing Brave
   connector key, and allow any HTTP endpoint.
8. For OCR, is Tesseract acceptable, or should it go through a local vision model via
   Ollama / Enclave OS? Proposal (new here): Tesseract first (offline, no model
   download), vision model as a fallback when one is installed.
9. Which git hosts matter most for remote git (GitHub, GitLab, self-hosted)? Proposal
   (new here): GitHub first (this repo's host), GitLab second, self-hosted via plain
   `git push`.

---

## 11. File-by-file change list

For the four milestones:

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

The Fleet dashboard port, shipped after the four milestones:

| File | Change |
|---|---|
| `packages/core/src/fleet.ts` (new) | Registry types, state assessment, demo seed, command queue, fleetd-store refusal |
| `packages/core/src/fleet.test.ts` (new) | Assessment, demo seed, command queue and registry-conflict tests |
| `packages/core/src/server.ts` | `/api/fleet` overview, device, command and demo routes |
| `apps/desktop/src/Fleet.tsx` (new) | Fleet overview and machine page |
| `apps/desktop/src/api.ts`, `App.tsx`, `styles.css` | Client types, navigation/view, styles |
| `README.md` | Fleet section, registry contract and routes |

For the backlog items, when they are pulled:

| File | Change |
|---|---|
| `packages/core/src/tools/builtin.ts` | `about` tool (#4), `search_web` (#14), streaming `run_shell` events (#6) |
| `packages/core/src/memory.ts` | Summarization/roll-up, tagged fact kinds, optional embedding search (#11) |
| `packages/core/src/sandbox.ts`, `template.ts`, `policy.ts` | `sandboxNetwork: allowlist`, extra binary paths (#12) |
| `packages/core/src/artifacts.ts` | Auto-persist into `artifacts/` (#13) |
| `packages/core/src/git.ts`, `server.ts`, `apps/desktop/src/Changes.tsx` | Remote push and draft PR behind one approval (#15) |
| `evals/` (new, in the workspace) | Eval task definitions and results (#18) |
| `packages/core/src/models.ts`, `template.ts`, `apps/desktop/src/Pickers.tsx` | Capability registry fields and badges (#1) |

---

## 12. How to use this plan

- Promote any item to an active ticket by writing a spec under `docs/specs/`.
- When work starts on an item, move it from this plan into a status file (for example
  `docs/status.md`).
- When an item ships, update this plan with a "Done" date and link to the commit/PR.
- One PR per milestone, each with its tests; keep `npm test -w @enclave/core`,
  `npm run typecheck` and `npm run build` green.
- Keep the ranked table honest: a new idea gets a score with the same formula before it
  gets a wave.

---

## 13. Merge map

Every item from the two source documents, and where it lives now. Lists map in order,
so a range such as `#10–#16` covers the seven ranks listed beside it.

| Source | Item | Here |
|---|---|---|
| roadmap | Milestones A–D | §3–§6, merged; §14 records the implementation deltas |
| roadmap | Groundwork | §2 |
| roadmap | Sequencing and release, risks | §7 |
| roadmap | Backlog #1–#4 (in order) | Ranks 1, 2, 3, 5 |
| roadmap | Backlog #5–#8 (in order) | Ranks 7, 8, 9, 10 |
| roadmap | Backlog #9 | Rank 15, merged with review #9 (Wave 4 under the merged ranking) |
| roadmap | Backlog #10–#16 (in order) | Ranks 16, 17, 18, 19, 20, 21, 22 |
| roadmap | Backlog #17–#21 (in order) | Ranks 23, 24, 25, 26, 27 (hold) |
| roadmap | Open questions 1–5 | §10 questions 1–5 |
| roadmap | File-by-file change list | §11 (first table) |
| improvement plan | Background and standout features | §1 |
| improvement plan | #1 `about` tool | Rank 4, §9.1 |
| improvement plan | #2 streaming shell | Rank 6, §9.2 |
| improvement plan | #3 memory summarization | Rank 11, §9.3 |
| improvement plan | #4 network allowlist | Rank 12, §9.4 |
| improvement plan | #5 web search | Rank 14, §9.5 |
| improvement plan | #6 subagent depth 2 | Done; §9.6 |
| improvement plan | #7 OCR | Rank 8, merged with roadmap #6; §9.7 |
| improvement plan | #8 auto-persist artifacts | Rank 13, §9.8 |
| improvement plan | #9 remote git | Rank 15, merged with roadmap #9; §9.9 |
| improvement plan | #10 eval harness | Rank 18, merged with roadmap #12; §9.10 |
| improvement plan | Tier 1 (#1–#3) and Tier 2 (#4–#10) | Tier 1 → ranks 4, 6, 11; Tier 2 → ranks 8, 12, 13, 14, 15, 18, plus shipped review #6 |
| improvement plan | Suggested rollout phases | Replaced by the waves in §8 |
| improvement plan | Open questions 1–4 | §10 questions 6–9 |
| improvement plan | How to use this plan | §12 |

---

## 14. Implementation deltas

The milestones shipped with a few narrower contracts than the source roadmap, and one
piece of work shipped after them: the Fleet dashboard port. Both are recorded here so
the plan describes the code that exists, not only the sketch it came from; the original
text remains in Git history.

- **Events and plan status.** There is no separate `rewound` event, and `PlanStatus`
  has no `discarded` value. Rewind returns restored files and warnings from its route
  and audit entry; discarding deletes the plan.
- **Plan-mode allowlist.** The shipped check is an allowlist, not a denylist, so an
  unknown connector or MCP tool cannot write before approval. `memory` is denied
  because it can write; the full list is in §4.
- **Timeline and summary display.** Rewind restores artifact versions as well as files,
  but the GUI timeline lists only files and the CLI `/rewind` lists only turn titles.
  The transcript divider reports that earlier turns were summarized but does not expand
  the summary; the summary is stored on the session and sent to the model.
- **Plan editing.** The app's Edit saves the Markdown and steps in place, with no model
  turn. The CLI and TUI only show, approve or discard a plan.
- **Rewind's file scope.** Snapshots are taken by `write_file` and `edit_file`, so the
  timeline and file restore cover files the chat wrote or edited with those tools.
  Changes made through `run_shell` or outside the chat are not captured or restored;
  artifacts are still restored.
- **Fleet dashboard.** The desktop Fleet view ports the Enclave OS overview and machine
  pages, state assessment, demo seed and lock/wipe queue over a local
  `fleet-dashboard.json` (separate from fleetd's own `fleet.json`).
  Enrollment, heartbeats, audit and backup file storage, and release writes stay in
  Enclave OS; this build queues commands but ships no fleet agent to execute them.
