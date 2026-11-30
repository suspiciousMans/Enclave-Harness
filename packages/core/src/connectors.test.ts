import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Harness } from "./harness.js";
import { CATALOG, fromCatalog } from "./connectors/catalog.js";
import { testMcpServer } from "./tools/mcp.js";
import { fakeTemplate } from "./test-helpers.js";

const echo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/mcp-echo.mjs");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-mcp-"));

test("catalog: fields become args, env and headers; missing required fields are refused", () => {
  const pg = fromCatalog(CATALOG.find((e) => e.id === "postgres")!, { url: "postgresql://u:p@h/db" });
  assert.deepEqual(pg.args, ["-y", "@modelcontextprotocol/server-postgres", "postgresql://u:p@h/db"]);
  assert.equal(pg.catalog, "postgres");
  const gh = fromCatalog(CATALOG.find((e) => e.id === "github")!, { GITHUB_PERSONAL_ACCESS_TOKEN: " tok " });
  assert.deepEqual(gh.env, { GITHUB_PERSONAL_ACCESS_TOKEN: "tok" });
  assert.throws(() => fromCatalog(CATALOG.find((e) => e.id === "github")!, {}), /Personal access token is required/);
  assert.equal(new Set(CATALOG.map((e) => e.id)).size, CATALOG.length);
});

test("connectors: test lists tools, a bad command says why, disabled servers stay off, per-tool policy applies", async () => {
  const tools = await testMcpServer({ command: process.execPath, args: [echo] });
  assert.deepEqual(tools.map((t) => t.name), ["echo", "wipe"]);
  await assert.rejects(testMcpServer({ command: "no-such-program-xyz" }), /Could not start|ENOENT/);
  await assert.rejects(testMcpServer({}), /command to run or an address/);

  const dir = tmp();
  const mcp = { echo: { command: process.execPath, args: [echo], policy: "allow" as const, tools: { wipe: "deny" as const } }, idle: { command: process.execPath, args: [echo], disabled: true } };
  const h = await Harness.create(fakeTemplate(), { policy: null, dataDir: dir, workspace: dir, mcp });
  try {
    assert.deepEqual(Object.keys(h.mcpOffered), ["echo"], "the disabled one never connected");
    assert.equal(h.tools.get("echo__echo")?.policy, "allow");
    assert.equal(h.tools.has("echo__wipe"), false, "a denied tool is not offered to the model");
    assert.equal(await h.tools.get("echo__echo")!.run({ text: "hi" }, { workspace: dir }), "hi");
  } finally {
    await h.close();
  }
});
