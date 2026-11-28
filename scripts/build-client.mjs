// Build a branded desktop app for one client template.
//   node scripts/build-client.mjs <template-id> [extra tauri build args]
// Uses the template's brand.productName for the app name and bakes the template in,
// so the client's app opens straight into their assistant.
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const id = process.argv[2];
if (!id) {
  console.error("usage: node scripts/build-client.mjs <template-id>");
  process.exit(1);
}
const file = path.join(root, "templates", id, "harness.yaml");
if (!fs.existsSync(file)) throw new Error(`No template at ${file}`);
const t = YAML.parse(fs.readFileSync(file, "utf8"));
const name = t.brand?.productName ?? id;
const slug = id.toLowerCase().replace(/[^a-z0-9]+/g, "");

const overrides = {
  productName: name,
  identifier: `ai.enclave.client.${slug}`,
  app: { windows: [{ title: name, width: 1200, height: 800, minWidth: 720, minHeight: 520 }] },
};
const cfgPath = path.join(root, "apps/desktop/src-tauri", `tauri.${slug}.conf.json`);
fs.writeFileSync(cfgPath, JSON.stringify(overrides, null, 2));

execSync("npx tsc -b packages/core packages/cli", { cwd: root, stdio: "inherit" });
execSync("npm run engine:compile", { cwd: root, stdio: "inherit" });
execSync(`npx tauri build --config ${JSON.stringify(cfgPath)} ${process.argv.slice(3).join(" ")}`, {
  cwd: path.join(root, "apps/desktop"),
  stdio: "inherit",
  env: { ...process.env, ENCLAVE_TEMPLATE: id },
});
