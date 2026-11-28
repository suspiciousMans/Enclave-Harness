import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { confine } from "./tools/builtin.js";
import { deepMerge, loadSkills, loadTemplate } from "./template.js";

const templates = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../templates");

test("confine keeps paths inside the workspace", () => {
  const ws = path.resolve("/tmp/ws");
  assert.equal(confine(ws, "a/b.txt"), path.join(ws, "a", "b.txt"));
  assert.throws(() => confine(ws, "../etc/passwd"));
  assert.throws(() => confine(ws, path.resolve("/etc/passwd")));
});

test("deepMerge merges objects and replaces arrays", () => {
  assert.deepEqual(deepMerge({ a: { x: 1, y: 2 }, l: [1, 2] }, { a: { y: 3 }, l: [9] }), { a: { x: 1, y: 3 }, l: [9] });
});

test("client template extends default", () => {
  const t = loadTemplate("client-example", [templates]);
  assert.equal(t.brand.productName, "Acme Assist");
  assert.equal(t.tools.run_shell, "deny");
  assert.equal(t.tools.read_file, "allow");
  assert.ok(t.providers.anthropic);
  assert.equal(t.models.length, 3);
  assert.match(t.system, /Acme Assist/);
  assert.equal(loadSkills(t.skills)[0].name, "weekly-status");
});
