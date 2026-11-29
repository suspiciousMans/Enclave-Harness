#!/usr/bin/env node
/**
 * Builds latest.json for the Tauri updater from a folder of release files.
 *   node scripts/updater-manifest.mjs <dir> <version> <download base URL>
 * Looks for the updater bundles the build makes when signing is on (.app.tar.gz, -setup.exe,
 * .AppImage) and their .sig files. Exits 2 with no manifest when there are none.
 */
import fs from "node:fs";
import path from "node:path";

const [dir, version, base] = process.argv.slice(2);
if (!dir || !version || !base) {
  console.error("usage: updater-manifest.mjs <dir> <version> <base url>");
  process.exit(1);
}
const files = fs.readdirSync(dir);
const platforms = {};
const add = (key, file) => {
  const sig = files.find((f) => f === `${file}.sig`);
  if (sig) platforms[key] = { signature: fs.readFileSync(path.join(dir, sig), "utf8").trim(), url: `${base.replace(/\/$/, "")}/${encodeURIComponent(file)}` };
};
for (const f of files) {
  if (f.endsWith(".app.tar.gz")) add(/x86_64|x64|intel/i.test(f) ? "darwin-x86_64" : "darwin-aarch64", f);
  else if (/-setup\.exe$/i.test(f)) add("windows-x86_64", f);
  else if (f.endsWith(".AppImage")) add("linux-x86_64", f);
}
if (!Object.keys(platforms).length) {
  console.error("no signed updater bundles found; skipping latest.json");
  process.exit(2);
}
const manifest = { version, notes: `Enclave Harness ${version}`, pub_date: new Date().toISOString(), platforms };
fs.writeFileSync(path.join(dir, "latest.json"), JSON.stringify(manifest, null, 2));
console.log(`latest.json: ${Object.keys(platforms).join(", ")}`);
