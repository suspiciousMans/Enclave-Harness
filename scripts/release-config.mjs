#!/usr/bin/env node
/**
 * Writes the Tauri config overlay for a CI build (apps/desktop/src-tauri/release.conf.json).
 * Signing and auto-update switch on by themselves once the secrets exist; with none set the
 * build is the same unsigned build as before, with only the version bumped.
 *
 *   TAURI_SIGNING_PRIVATE_KEY + UPDATER_PUBKEY  → updater artifacts (.sig) and the in-app updater
 *   WINDOWS_CERT_THUMBPRINT (set by the import step) → Authenticode signing
 *   APPLE_* (read by the Tauri CLI itself)         → macOS signing and notarization
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const env = process.env;
const repo = env.GITHUB_REPOSITORY || "suspiciousMans/Enclave-Harness";
const conf = { version: `0.1.${env.GITHUB_RUN_NUMBER || 0}`, bundle: {}, plugins: {} };
const on = [];

if (env.TAURI_SIGNING_PRIVATE_KEY && env.UPDATER_PUBKEY) {
  conf.bundle.createUpdaterArtifacts = true;
  conf.plugins.updater = {
    pubkey: env.UPDATER_PUBKEY,
    endpoints: [env.UPDATER_ENDPOINT || `https://github.com/${repo}/releases/download/updates/latest.json`],
    windows: { installMode: "passive" },
  };
  on.push("auto-update");
}
if (env.WINDOWS_CERT_THUMBPRINT) {
  conf.bundle.windows = { certificateThumbprint: env.WINDOWS_CERT_THUMBPRINT, digestAlgorithm: "sha256", timestampUrl: env.WINDOWS_TIMESTAMP_URL || "http://timestamp.digicert.com" };
  on.push("windows signing");
}
if (env.APPLE_SIGNING_IDENTITY) on.push(env.APPLE_ID ? "macOS signing + notarization" : "macOS signing");

const out = path.join(root, "apps/desktop/src-tauri/release.conf.json");
for (const k of ["bundle", "plugins"]) if (!Object.keys(conf[k]).length) delete conf[k];
fs.writeFileSync(out, JSON.stringify(conf, null, 2));
console.log(`version ${conf.version}; ${on.length ? on.join(", ") : "unsigned, no auto-update"}`);
if (env.GITHUB_ENV && conf.plugins?.updater) fs.appendFileSync(env.GITHUB_ENV, "ENCLAVE_UPDATER=1\n");
