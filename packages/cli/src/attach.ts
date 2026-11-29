import fs from "node:fs";
import path from "node:path";
import type { Harness } from "@enclave/core";

/** Copy local files into the workspace's attachments/ folder and return their workspace paths. */
export function attachFiles(harness: Harness, paths: string[]): string[] {
  return paths.map((p) => {
    const full = path.resolve(p.replace(/^~(?=$|[\\/])/, process.env.HOME || process.env.USERPROFILE || "~"));
    if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) throw new Error(`No such file: ${p}`);
    return harness.attach(path.basename(full), fs.readFileSync(full));
  });
}
