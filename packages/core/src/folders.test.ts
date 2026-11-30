import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listFolders, listTree } from "./folders.js";

test("folder dialog lists folders only, marks disallowed ones, and falls back to a parent that exists", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enclave-folders-"));
  fs.mkdirSync(path.join(root, "alpha"));
  fs.mkdirSync(path.join(root, "Beta"));
  fs.mkdirSync(path.join(root, ".hidden"));
  fs.writeFileSync(path.join(root, "file.txt"), "x");
  const l = listFolders(root);
  assert.deepEqual(l.folders.map((f) => f.name), ["alpha", "Beta"]);
  assert.equal(l.parent, path.dirname(root));
  assert.ok(l.places.length > 0);
  const limited = listFolders(root, { workspaceRoots: [path.join(root, "alpha")] } as never);
  assert.deepEqual(limited.folders.map((f) => [f.name, f.allowed]), [["alpha", true], ["Beta", false]]);
  assert.equal(listFolders(path.join(root, "gone", "deeper")).path, root);
});

test("file browser lists one level, folders first, and cannot leave the workspace", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enclave-tree-"));
  fs.mkdirSync(path.join(root, "docs"));
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.writeFileSync(path.join(root, "docs", "a.md"), "hello");
  fs.writeFileSync(path.join(root, "b.txt"), "x");
  fs.writeFileSync(path.join(root, ".env"), "secret");
  const top = listTree(root).entries;
  assert.deepEqual(top.map((e) => e.name), ["docs", "b.txt"]);
  assert.deepEqual(listTree(root, "docs").entries.map((e) => e.path), ["docs/a.md"]);
  assert.throws(() => listTree(root, "../"));
});
