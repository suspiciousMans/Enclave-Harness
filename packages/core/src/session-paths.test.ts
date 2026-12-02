import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { estimateTokens, keepTurnsFor } from "./context.js";
import { startServer } from "./server.js";
import { noteUsage, sessionContext, type Session } from "./sessions.js";
import { truncateSession } from "./truncate.js";
import type { Message } from "./types.js";

const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] });

/** Alternating user/assistant turns, as a real chat stores them. */
function history(turns: number): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < turns; i++) out.push(user(`turn ${i}`), assistant(`answer ${i}`));
  return out;
}

function session(messages: Message[] = []): Session {
  return {
    id: "s1",
    title: "test",
    template: "default",
    model: "test/model",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    messages,
  };
}

function truncateHost(calls: string[]) {
  return {
    checkpoints: {
      dropAfter: (id: string, keep: number) => {
        calls.push(`drop:${id}:${keep}`);
        return 0;
      },
    },
    artifacts: {
      rollback: (id: string, keep: number) => {
        calls.push(`rollback:${id}:${keep}`);
        return 0;
      },
    },
  };
}

test("context: the effective keep-turns comes from settings or the default", () => {
  assert.equal(keepTurnsFor(undefined), 4);
  assert.equal(keepTurnsFor(false), 4);
  assert.equal(keepTurnsFor({ keepTurns: 2 }), 2);
  assert.equal(keepTurnsFor({ keepTurns: 0 }), 1);
});

test("session context: a provider count wins and is not approximate", () => {
  const s = session(history(2));
  s.contextUsed = 1234;
  const view = sessionContext(s, 4);
  assert.equal(view.context, 1234);
  assert.equal(view.contextApprox, false);
  assert.equal(view.compactKeepTurns, 4);
  assert.equal(view.canCompact, false);
});

test("session context: falls back to the last compaction, then an 8k-floored transcript estimate", () => {
  const compacted = session(history(2));
  compacted.lastCompaction = { cut: 2, summary: "earlier", at: "2026-01-01T00:00:00.000Z", tokensAfter: 9000 };
  const fromCompaction = sessionContext(compacted, 4);
  assert.equal(fromCompaction.context, 9000);
  assert.equal(fromCompaction.contextApprox, true);

  const estimated = session(history(2));
  const fromTranscript = sessionContext(estimated, 4);
  assert.equal(fromTranscript.context, 8000 + estimateTokens(estimated.messages));
  assert.equal(fromTranscript.contextApprox, true);
});

test("session context: an empty chat has no context and nothing to compact", () => {
  const view = sessionContext(session(), 4);
  assert.equal(view.context, 0);
  assert.equal(view.contextApprox, false);
  assert.equal(view.canCompact, false);
});

test("session context: canCompact follows the effective keep-turns instead of a fixed four", () => {
  const fiveTurns = session(history(5));
  assert.equal(sessionContext(fiveTurns, 4).canCompact, true);
  assert.equal(sessionContext(fiveTurns, 5).canCompact, false);
  assert.equal(sessionContext(fiveTurns, 0).compactKeepTurns, 1);
  assert.equal(sessionContext(fiveTurns, 0).canCompact, true);

  assert.equal(sessionContext(session(history(3)), 2).canCompact, true);
  assert.equal(sessionContext(session(history(2)), 2).canCompact, false);
});

test("usage: records a provider count and ignores missing or non-positive counts", () => {
  const s = session();
  assert.equal(noteUsage(s, undefined), false);
  assert.equal(noteUsage(s, 0), false);
  assert.equal(s.contextUsed, undefined);
  assert.equal(noteUsage(s, 321), true);
  assert.equal(s.contextUsed, 321);
  assert.equal(noteUsage(s, -1), false);
  assert.equal(s.contextUsed, 321);
});

test("truncation: cuts messages, rewinds history, clears the count, and drops the plan at the cut", () => {
  const calls: string[] = [];
  const s = session(history(4));
  s.contextUsed = 900;
  s.lastCompaction = { cut: 3, summary: "earlier", at: "2026-01-01T00:00:00.000Z", tokensAfter: 500 };
  s.plan = { goal: "g", markdown: "m", steps: [], status: "review", createdAt: "2026-01-01T00:00:00.000Z", createdMsg: 6 };

  truncateSession(s, 6, truncateHost(calls));

  assert.equal(s.messages.length, 6);
  assert.equal(s.contextUsed, undefined);
  assert.ok(s.lastCompaction, "a compaction cut before the kept range stays");
  assert.equal(s.plan, undefined, "the plan belongs to the removed request");
  assert.deepEqual(calls, ["drop:s1:6", "rollback:s1:6"]);
});

test("sessions: a new session carries the engine's effective keep-turns from its config", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enclave-session-route-"));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ workspace: dir, context: { keepTurns: 2 } }));
  const templates = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../templates");
  const srv = await startServer({ port: 0, templatePaths: [templates], dataDir: dir, noScheduler: true });
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${srv.port}${p}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as any };
  };
  try {
    const created = await call("POST", "/api/sessions", {});
    assert.equal(created.status, 200);
    assert.equal(created.data.compactKeepTurns, 2);
    assert.equal(created.data.canCompact, false);
    const got = await call("GET", `/api/sessions/${created.data.id}`);
    assert.equal(got.data.compactKeepTurns, 2);
    assert.equal(got.data.context, 0);
    assert.equal(got.data.canCompact, false);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("truncation: drops a compaction cut inside the removed range and returns an approved plan to review", () => {
  const calls: string[] = [];
  const s = session(history(4));
  s.lastCompaction = { cut: 5, summary: "earlier", at: "2026-01-01T00:00:00.000Z", tokensAfter: 500 };
  s.plan = {
    goal: "g",
    markdown: "m",
    steps: [],
    status: "approved",
    createdAt: "2026-01-01T00:00:00.000Z",
    createdMsg: 1,
    approvedAt: "2026-01-01T00:01:00.000Z",
    approvedMsg: 7,
  };

  truncateSession(s, 4, truncateHost(calls));

  assert.equal(s.lastCompaction, undefined);
  assert.equal(s.plan?.status, "review");
  assert.equal(s.plan?.approvedMsg, undefined);
  assert.equal(s.plan?.approvedAt, undefined);
  assert.deepEqual(calls, ["drop:s1:4", "rollback:s1:4"]);
});
