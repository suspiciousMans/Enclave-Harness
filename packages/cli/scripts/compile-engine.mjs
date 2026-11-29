// Compiles the CLI into a single self-contained binary (via Bun) and places it where
// Tauri expects its sidecar: apps/desktop/src-tauri/binaries/enclave-engine-<target-triple>[.exe]
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const triple =
  process.env.TARGET_TRIPLE ||
  execSync("rustc -vV").toString().match(/host: (\S+)/)?.[1];
if (!triple) throw new Error("Could not detect target triple (install Rust or set TARGET_TRIPLE)");

const bunTargets = {
  "x86_64-unknown-linux-gnu": "bun-linux-x64",
  "aarch64-unknown-linux-gnu": "bun-linux-arm64",
  "x86_64-apple-darwin": "bun-darwin-x64",
  "aarch64-apple-darwin": "bun-darwin-arm64",
  "x86_64-pc-windows-msvc": "bun-windows-x64",
};
const ext = triple.includes("windows") ? ".exe" : "";
const outDir = path.join(root, "apps/desktop/src-tauri/binaries");
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `enclave-engine-${triple}${ext}`);
const target = bunTargets[triple] ? `--target=${bunTargets[triple]}` : "";
execSync(`node ${JSON.stringify(path.join(root, "scripts/embed-templates.mjs"))}`, { stdio: "inherit" });
// CI builds carry their build number in the version, so the update check can compare builds.
const version = process.env.GITHUB_RUN_NUMBER ? `0.2.${process.env.GITHUB_RUN_NUMBER}` : "";
const define = version ? `--define process.env.ENCLAVE_BUILD_VERSION='"${version}"'` : "";
execSync(`bun build ${JSON.stringify(path.join(root, "packages/cli/src/index.ts"))} --compile ${target} ${define} --outfile ${JSON.stringify(out)}`, {
  stdio: "inherit",
});
console.log(`engine -> ${out}`);
