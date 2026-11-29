import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HarnessTemplate } from "./template.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-feat-"));

export function fakeTemplate(over: Partial<HarnessTemplate> = {}): HarnessTemplate {
  return {
    id: "t",
    name: "T",
    brand: { productName: "T" },
    system: "sys",
    providers: {},
    models: [{ id: "m", provider: "fake", local: true }],
    defaultModel: "m",
    tools: { read_file: "allow" },
    mcp: {},
    dir: tmp(),
    ...over,
  };
}
