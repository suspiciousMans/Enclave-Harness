# Enclave Harness — Improvement Plan

**Source:** review of the harness (v0.2.0)
**Audience:** project owner
**Status:** Proposed
**Date:** 2026-12-01

---

## Purpose

This document captures ten improvement ideas for the Enclave Harness agent runtime, grouped by priority, with proposed changes, expected impact, and rough effort. It is intended as a living plan: items can be promoted, demoted, or split into tickets as work proceeds.

For the deeper, milestone-level plan covering hooks, plan mode, rewind and context compaction, see [ROADMAP.md](ROADMAP.md).

---

## Background: what the harness is today

Enclave Harness is a local-first agent runtime with a CLI and desktop app (Tauri + React). Key architecture:

- `packages/core` — agent loop, LLM providers (Anthropic, OpenAI-compatible, Ollama, Enclave OS), tool registry, MCP connectors, approvals, audit log, memory, skills, subagents, goal mode, sandboxed shell, artifacts, git integration.
- `packages/cli` — full-screen terminal UI (`enclave` command).
- `apps/desktop` — Tauri desktop GUI.
- Templates define branding, system prompt, models, tools, MCP connectors, skills, and approval rules per client.

Standout features: tool-level approvals (allow/ask/deny), sandboxed `run_shell` (bubblewrap / AppContainer / sandbox-exec), a model-free Guard (catches loops, bad args, unsupported claims), subagent isolation (max depth 1), goal mode with self-checking, and per-chat undo/checkpoints.

---

## Improvement ideas

### Tier 1 — start here

#### 1. Agent introspection / version endpoint
**Problem:** The assistant running inside the harness cannot report its own version, template, active model, permission level, or sandbox status. There is no `about` or `/version` tool, and nothing in the system prompt exposes this. Debugging and support conversations are harder than they should be.

**Proposed change:** Add an `about` tool (or `/version` CLI command) that returns harness version (`packages/core/package.json`), template ID, active model, permission level, sandbox mode, and whether smart routing is on.

**Impact:** Low dev effort, high operational value. Makes support and self-diagnosis much faster.

**Effort:** Small (1–2 days).

---

#### 2. Streaming shell output
**Problem:** `run_shell` buffers the entire command and returns exit code + merged stdout/stderr at the end. Long-running commands (builds, test suites, installs) show no live progress, and stdout/stderr cannot be separated.

**Proposed change:** Emit `text_delta`-style events from `run_shell` so the CLI/GUI can render stdout and stderr progressively. Keep the existing buffered return as the final result for backward compatibility.

**Impact:** Makes the shell tool usable for long jobs; big quality-of-life improvement for developers.

**Effort:** Medium (2–4 days).

---

#### 3. Memory summarization and roll-up
**Problem:** Memory is a flat list of short text sentences (`global` / `folder` scope). Over long sessions it becomes noisy, there is no summarization of old facts, no structured categories (preference vs. fact vs. procedure), and no semantic search over memory itself (only the document index has optional embeddings).

**Proposed change:** Add a background summarization pass that rolls up older facts into fewer denser ones, support tagged fact types, and add optional embedding-based search over memory using the template's embedding model.

**Impact:** Keeps memory useful over months of conversations rather than weeks.

**Effort:** Medium (3–5 days).

---

### Tier 2 — next cycle

#### 4. Sandboxed network allowlist
**Problem:** Sandboxed `run_shell` commands have no network and cannot see tools installed in `~` (nvm, pyenv, ~/.local/bin). To `pip install`, `npm install`, or call an API from a shell command, the user must set `sandbox: off`, losing isolation.

**Proposed change:** Add `sandboxNetwork: allowlist` mode (e.g., registries.npmjs.org, pypi.org, plus user-defined domains) and a way to expose specific binary paths into the sandbox without disabling it entirely.

**Impact:** Lets agents install dependencies and fetch data inside the sandbox while keeping most isolation.

**Effort:** Medium (3–5 days).

---

#### 5. Built-in web search
**Problem:** `fetch_url` requires a known URL. There is no built-in search tool; web search only arrives if the user wires up an MCP connector.

**Proposed change:** Add a `search_web` tool (or a default MCP search connector in the catalog) so agents can look things up without the user supplying URLs. Gate it behind the normal approval rules.

**Impact:** Removes a common friction point for research tasks.

**Effort:** Medium (3–5 days, depends on search API choice).

---

#### 6. Subagent depth of 2 (opt-in)
**Problem:** Subagents cannot spawn subagents (`maxDepth: 1`). This prevents divide-and-conquer on complex tasks like research → analyze → write.

**Proposed change:** Allow `maxDepth: 2` as an opt-in template setting, with the top-level cost/turn budget enforced across the whole tree so nested agents cannot spiral.

**Impact:** Unlocks complex multi-stage delegation without removing the safety ceiling by default.

**Effort:** Small–medium (1–3 days).

---

#### 7. OCR for scanned PDFs
**Problem:** The README states scanned PDFs without a text layer are reported as such; there is no OCR yet. Image-heavy documents are effectively unreadable.

**Proposed change:** Integrate an OCR fallback (Tesseract or a local vision model via the `enclave-os` provider) so `read_file` can extract text from image-only PDFs.

**Impact:** Makes scanned documents usable; important for offices with legacy paper archives.

**Effort:** Medium–large (5–8 days, depends on OCR engine).

---

#### 8. Auto-persist artifacts to workspace
**Problem:** Artifacts are stored under the app data folder and only copied into the workspace `artifacts/` folder if the user explicitly runs `/artifacts save <id>`. They are ephemeral by default.

**Proposed change:** Add a template setting to auto-persist newly created artifacts into `workspace/artifacts/` on creation, with an opt-out.

**Impact:** Artifacts become durable workspace files without extra steps.

**Effort:** Small (1–2 days).

---

#### 9. Optional remote git (push / PR)
**Problem:** Git integration is local-only ("Nothing is pushed"). There is no remote operation, branch push, or PR creation.

**Proposed change:** Add optional remote git (push, pull, create PR) behind an explicit approval gate and template policy. Off by default.

**Impact:** Lets the agent collaborate via GitHub/GitLab instead of being trapped locally.

**Effort:** Medium–large (5–8 days, depends on git host APIs).

---

#### 10. Agent evaluation harness
**Problem:** There are TypeScript unit tests for components, but no built-in way to run the full agent against a task set and score results. Prompt/template tuning is manual.

**Proposed change:** Add a simple eval runner: task → expected artifacts/behavior → pass/fail + cost + turn count tracking. Store results under `evals/` in the workspace.

**Impact:** Makes regression testing and prompt tuning data-driven rather than anecdotal.

**Effort:** Medium (3–5 days).

---

## Suggested rollout

| Phase | Items | Goal |
|-------|-------|------|
| **Phase 1** | 1 (introspection), 2 (streaming shell), 3 (memory summarization) | Core durability and observability |
| **Phase 2** | 4 (network allowlist), 5 (web search), 6 (depth 2 subagents) | Capability expansion |
| **Phase 3** | 7 (OCR), 8 (auto-persist artifacts), 9 (remote git), 10 (eval harness) | Polish and extensibility |

---

## Open questions before starting

1. Which template(s) should these changes target first — the default template, or a client-specific one?
2. Is there a preferred search API for item 5 (e.g., a specific MCP search server or a direct endpoint)?
3. For item 7, is Tesseract acceptable, or should OCR go through a local vision model via Ollama / Enclave OS?
4. For item 9, which git hosts matter most (GitHub, GitLab, self-hosted)?

---

## How to use this plan

- Promote any item to an active ticket by writing a spec under `docs/specs/`.
- When work starts on an item, move it from this plan into a status file (e.g., `docs/status.md`).
- When an item ships, update this plan with a "Done" date and link to the commit/PR.
