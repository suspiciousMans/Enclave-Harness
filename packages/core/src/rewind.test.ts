import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Checkpoints } from "./changes.js";
import { rewindSession } from "./rewind.js";
import type { Session } from "./sessions.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-rewind-"));

test("rewind: a file edited at two turns restores the version from before the cut", () => {
  const dir = tmp();
  const cp = new Checkpoints(path.join(dir, "checkpoints"));
  const file = path.join(dir, "a.txt");
  fs.writeFileSync(file, "v0");
  cp.record("s", dir, "a.txt", 1);
  fs.writeFileSync(file, "v1");
  cp.record("s", dir, "a.txt", 3);
  fs.writeFileSync(file, "v3");

  assert.deepEqual(cp.rewindTo("s", 3, dir), { files: ["a.txt"], warnings: [] });
  assert.equal(fs.readFileSync(file, "utf8"), "v1", "rewind to turn 3 returns the state before turn 3");
  // Snapshot at turn 1 remains, so rewinding further still reaches the original.
  assert.deepEqual(cp.rewindTo("s", 1, dir), { files: ["a.txt"], warnings: [] });
  assert.equal(fs.readFileSync(file, "utf8"), "v0");
});

test("rewind: a file created after the cut is deleted", () => {
  const dir = tmp();
  const cp = new Checkpoints(path.join(dir, "checkpoints"));
  cp.record("s", dir, "new.txt", 3);
  fs.writeFileSync(path.join(dir, "new.txt"), "made later");
  const r = cp.rewindTo("s", 2, dir);
  assert.deepEqual(r.files, ["new.txt"]);
  assert.equal(fs.existsSync(path.join(dir, "new.txt")), false);
});

test("rewind: unchanged files are left alone, and undo still restores the original", () => {
  const dir = tmp();
  const cp = new Checkpoints(path.join(dir, "checkpoints"));
  fs.writeFileSync(path.join(dir, "a.txt"), "original");
  cp.record("s", dir, "a.txt", 1);
  fs.writeFileSync(path.join(dir, "a.txt"), "edited");
  assert.deepEqual(cp.rewindTo("s", 5, dir), { files: [], warnings: [] }, "nothing changed after the cut");
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "edited");
  assert.deepEqual(cp.restore("s"), ["a.txt"]);
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "original");
});

test("rewind: the old single-snapshot manifest still reads and restores", () => {
  const dir = tmp();
  const folder = path.join(dir, "checkpoints", "legacy");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "legacy.bin"), "before");
  fs.writeFileSync(
    path.join(folder, "manifest.json"),
    JSON.stringify({ workspace: dir, files: { "a.txt": { existed: true, blob: "legacy.bin", at: new Date().toISOString() } } }),
  );
  fs.writeFileSync(path.join(dir, "a.txt"), "after");
  const cp = new Checkpoints(path.join(dir, "checkpoints"));
  assert.equal(cp.list("legacy")[0].restorable, true);
  assert.equal(cp.original("legacy", "a.txt")!.toString(), "before");
  assert.deepEqual(cp.restore("legacy"), ["a.txt"]);
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "before");
});

test("rewind: pruning 50 versions keeps the pre-chat original for undo", () => {
  const dir = tmp();
  const cp = new Checkpoints(path.join(dir, "checkpoints"));
  const file = path.join(dir, "a.txt");
  fs.writeFileSync(file, "original");
  for (let i = 1; i <= 51; i++) {
    cp.record("s", dir, "a.txt", i);
    fs.writeFileSync(file, `edit ${i}`);
  }
  assert.equal(cp.original("s", "a.txt")!.toString(), "original", "the original is kept separately from the versions");
  assert.deepEqual(cp.restore("s"), ["a.txt"]);
  assert.equal(fs.readFileSync(file, "utf8"), "original");
});

test("rewind: pruned versions never restore a newer version, and keep the original reachable", () => {
  const dir = tmp();
  const cp = new Checkpoints(path.join(dir, "checkpoints"));
  const file = path.join(dir, "a.txt");
  fs.writeFileSync(file, "orig");
  for (let i = 1; i <= 55; i++) {
    cp.record("s", dir, "a.txt", i);
    fs.writeFileSync(file, `v${i}`);
  }
  // Snapshot 1 was pruned. Rewinding to turn 2 cannot know its state: warn, leave the file alone.
  const lost = cp.rewindTo("s", 2, dir);
  assert.equal(lost.files.length, 0);
  assert.match(lost.warnings[0], /pruned/);
  assert.equal(fs.readFileSync(file, "utf8"), "v55", "no newer version is written over the file");
  // A turn whose version is still retained restores exactly that version.
  const kept = cp.rewindTo("s", 50, dir);
  assert.deepEqual(kept.files, ["a.txt"]);
  assert.equal(fs.readFileSync(file, "utf8"), "v49");
  // Rewinding to the very start reaches the pre-chat original even after pruning.
  const start = cp.rewindTo("s", 0, dir);
  assert.deepEqual(start.files, ["a.txt"]);
  assert.equal(fs.readFileSync(file, "utf8"), "orig");
});

test("rewind: going back to the plan request removes the plan and its stale artifact link", () => {
  const dir = tmp();
  const cp = new Checkpoints(path.join(dir, "checkpoints"));
  const now = new Date().toISOString();
  const session: Session = {
    id: "plan-rewind",
    title: "plan",
    template: "t",
    model: "fake/m",
    createdAt: now,
    updatedAt: now,
    messages: [{ role: "user", content: [{ type: "text", text: "/plan migrate" }] }, { role: "assistant", content: [{ type: "text", text: "plan ready" }] }],
    plan: { goal: "migrate", markdown: "# Plan", steps: [{ step: "Move", status: "pending" }], status: "review", createdAt: now, createdMsg: 0, artifactId: "gone" },
  };
  const host = { workspace: dir, checkpoints: cp, artifacts: { list: () => [], rollback: () => 0 } };
  rewindSession(session, 0, host);
  assert.equal(session.plan, undefined, "the plan did not survive the request that made it");
  assert.equal(session.messages.length, 0);
});

test("rewind: clears the provider count for the messages it removed", () => {
  const dir = tmp();
  const cp = new Checkpoints(path.join(dir, "checkpoints"));
  const now = new Date().toISOString();
  const session: Session = {
    id: "counted",
    title: "counted",
    template: "t",
    model: "fake/m",
    createdAt: now,
    updatedAt: now,
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    contextUsed: 999,
  };
  const host = { workspace: dir, checkpoints: cp, artifacts: { list: () => [], rollback: () => 0 } };
  rewindSession(session, 0, host);
  assert.equal(session.contextUsed, undefined, "the old prompt size no longer describes the chat");
});

test("rewind: a workspace mismatch refuses instead of restoring into the wrong folder", () => {
  const dir = tmp();
  const cp = new Checkpoints(path.join(dir, "checkpoints"));
  fs.writeFileSync(path.join(dir, "a.txt"), "x");
  cp.record("s", dir, "a.txt", 1);
  assert.throws(() => cp.rewindTo("s", 0, path.join(dir, "other")), /different workspace/);
});

test("rewind: content-addressed blobs are deduplicated and dropAfter prunes history", () => {
  const dir = tmp();
  const cp = new Checkpoints(path.join(dir, "checkpoints"));
  fs.writeFileSync(path.join(dir, "a.txt"), "same");
  for (const msg of [1, 2, 3]) {
    cp.record("s", dir, "a.txt", msg);
    fs.writeFileSync(path.join(dir, "a.txt"), "same");
  }
  const blobs = path.join(dir, "checkpoints", "s", "blobs");
  assert.equal(fs.readdirSync(blobs).length, 1, "identical content is stored once");
  assert.equal(cp.timeline("s")["a.txt"].length, 3);
  const dropped = cp.dropAfter("s", 2);
  assert.equal(dropped, 2);
  assert.equal(cp.timeline("s")["a.txt"].length, 1);
});
