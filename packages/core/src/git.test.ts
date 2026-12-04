import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { checkBranchName, gitBranch, gitCommit, gitDiff, gitDiscard, gitInit, gitState, gitSwitch, gitUndoCommit, parseDiff, parseStatus } from "./git.js";

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"]);
    return true;
  } catch {
    return false;
  }
})();

test("git: status and diff text are parsed", () => {
  const s = parseStatus("## main...origin/main [ahead 1]\0 M a.txt\0A  b.txt\0R  new.txt\0old.txt\0?? c.txt\0UU m.txt\0");
  assert.deepEqual(s.files.map((f) => [f.path, f.status, f.staged, f.unstaged]), [["a.txt", "M", false, true], ["b.txt", "A", true, false], ["new.txt", "R", true, false], ["c.txt", "?", false, true], ["m.txt", "U", true, true]]);
  assert.equal(s.files[2].from, "old.txt");
  const d = parseDiff("diff --git a/a b/a\nindex 1..2 100644\n--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@ fn x\n one\n-two\n+three\n\\ No newline at end of file\n");
  assert.deepEqual(d.lines, [{ op: "…", text: "fn x" }, { op: " ", text: "one" }, { op: "-", text: "two" }, { op: "+", text: "three" }]);
  assert.deepEqual(parseDiff("diff --git a/x b/x\nBinary files a/x and b/x differ\n").lines, [{ op: "…", text: "Binary file changed" }]);
  for (const bad of ["", "@", "-x", "a b", "a..b", "x.lock", "a:b", "/a"]) assert.throws(() => checkBranchName(bad));
  assert.equal(checkBranchName("feature/ai-tidy-up"), "feature/ai-tidy-up");
});

test("git: init, see changes, diff, commit some files, branch, discard, undo a commit", { skip: !hasGit }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enclave-git-"));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.x", ...a], { cwd: dir }).toString();
  assert.equal((await gitState(dir)).repo, false);
  await gitInit(dir);
  git("config", "user.name", "T");
  git("config", "user.email", "t@e.x");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
  fs.writeFileSync(path.join(dir, "b.txt"), "keep\n");
  let st = await gitState(dir);
  assert.equal(st.repo, true);
  assert.deepEqual(st.files.map((f) => f.status), ["?", "?"]);
  assert.match((await gitDiff(dir, "a.txt")).lines.map((l) => l.op + l.text).join("|"), /\+one\|\+two/);
  await assert.rejects(gitCommit(dir, "  ", undefined), /short message/);
  await gitCommit(dir, "First files");
  st = await gitState(dir);
  assert.equal(st.files.length, 0);
  assert.equal(st.log[0].subject, "First files");
  assert.equal(st.log[0].local, true);

  // The assistant edits a file and adds another: diff shows both, commit takes only one.
  fs.writeFileSync(path.join(dir, "a.txt"), "one\nthree\n");
  fs.writeFileSync(path.join(dir, "new.txt"), "fresh\n");
  st = await gitState(dir);
  assert.deepEqual(st.files.map((f) => `${f.path}:${f.status}`).sort(), ["a.txt:M", "new.txt:?"]);
  const all = await gitDiff(dir);
  assert.match(all.text, /-two[\s\S]*\+three/);
  assert.match(all.text, /\+fresh/);
  await assert.rejects(gitDiff(dir, "../outside.txt"), /outside the repository/);
  await gitCommit(dir, "Edit a", ["a.txt"]);
  assert.deepEqual((await gitState(dir)).files.map((f) => f.path), ["new.txt"]);

  await gitBranch(dir, "ai/tidy");
  assert.equal((await gitState(dir)).branch, "ai/tidy");
  fs.writeFileSync(path.join(dir, "b.txt"), "changed\n");
  assert.equal(await gitDiscard(dir, "b.txt"), "restored");
  assert.equal(fs.readFileSync(path.join(dir, "b.txt"), "utf8").replace(/\r\n/g, "\n"), "keep\n");
  assert.equal(await gitDiscard(dir, "new.txt"), "deleted");
  assert.equal(fs.existsSync(path.join(dir, "new.txt")), false);
  await assert.rejects(gitDiscard(dir, "../x"), /outside/);

  // A new file already staged (added but never committed) is discardable too.
  fs.writeFileSync(path.join(dir, "staged.txt"), "s\n");
  execFileSync("git", ["add", "staged.txt"], { cwd: dir });
  assert.equal(await gitDiscard(dir, "staged.txt"), "deleted");
  assert.equal(fs.existsSync(path.join(dir, "staged.txt")), false);
  assert.deepEqual((await gitState(dir)).files.map((f) => f.path), []);

  // Undo the last commit: its changes come back as uncommitted edits.
  fs.writeFileSync(path.join(dir, "c.txt"), "c\n");
  await gitCommit(dir, "Add c");
  const undone = await gitUndoCommit(dir);
  assert.equal(undone.subject, "Add c");
  assert.deepEqual((await gitState(dir)).files.map((f) => f.path), ["c.txt"]);
  await gitCommit(dir, "Add c again");
  await gitSwitch(dir, "master").catch(() => gitSwitch(dir, "main"));
  assert.ok(["main", "master"].includes((await gitState(dir)).branch!));
  assert.ok((await gitState(dir)).branches.includes("ai/tidy"));
});
