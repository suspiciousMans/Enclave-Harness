import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Skill } from "../template.js";
import type { ToolSpec } from "../types.js";

export interface ToolContext {
  workspace: string;
  signal?: AbortSignal;
}

export interface Tool {
  spec: ToolSpec;
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

/** Resolve a path inside the workspace; refuse anything that escapes it. */
export function confine(workspace: string, p: unknown): string {
  if (typeof p !== "string" || !p) throw new Error("path is required");
  const root = path.resolve(workspace);
  const full = path.resolve(root, p);
  const rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`path is outside the workspace: ${p}`);
  return full;
}

const MAX_OUTPUT = 100_000;
const clip = (s: string) => (s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) + `\n… [truncated ${s.length - MAX_OUTPUT} chars]` : s);

export const readFile: Tool = {
  spec: {
    name: "read_file",
    description: "Read a UTF-8 text file from the workspace.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
  },
  async run(input, ctx) {
    return clip(await fs.readFile(confine(ctx.workspace, input.path), "utf8"));
  },
};

export const writeFile: Tool = {
  spec: {
    name: "write_file",
    description: "Create or overwrite a text file in the workspace.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  async run(input, ctx) {
    const full = confine(ctx.workspace, input.path);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, String(input.content ?? ""), "utf8");
    return `Wrote ${Buffer.byteLength(String(input.content ?? ""))} bytes to ${input.path}`;
  },
};

export const listDir: Tool = {
  spec: {
    name: "list_dir",
    description: "List files and folders in a workspace directory.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "Defaults to ." } }, additionalProperties: false },
  },
  async run(input, ctx) {
    const full = confine(ctx.workspace, (input.path as string) || ".");
    const entries = await fs.readdir(full, { withFileTypes: true });
    return entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).join("\n") || "(empty)";
  },
};

export const runShell: Tool = {
  spec: {
    name: "run_shell",
    description:
      "Run a shell command in the workspace (bash on macOS/Linux, PowerShell on Windows). Returns exit code, stdout and stderr.",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" }, timeoutSeconds: { type: "number" } },
      required: ["command"],
      additionalProperties: false,
    },
  },
  run(input, ctx) {
    const command = String(input.command ?? "");
    const timeout = Math.min(Number(input.timeoutSeconds) || 120, 600) * 1000;
    const [shell, args] =
      process.platform === "win32"
        ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]]
        : [process.env.SHELL || "/bin/bash", ["-lc", command]];
    return new Promise((resolve) => {
      const child = spawn(shell, args, { cwd: ctx.workspace, signal: ctx.signal, timeout, windowsHide: true });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("error", (e) => resolve(`error: ${e.message}`));
      child.on("close", (code) => resolve(clip(`exit code: ${code}\n--- stdout ---\n${out}\n--- stderr ---\n${err}`)));
    });
  },
};

export const fetchUrl: Tool = {
  spec: {
    name: "fetch_url",
    description: "HTTP GET a URL and return the response body as text (HTML tags stripped).",
    inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
  },
  async run(input, ctx) {
    const url = new URL(String(input.url));
    if (!/^https?:$/.test(url.protocol)) throw new Error("only http(s) URLs are allowed");
    const res = await fetch(url, { signal: ctx.signal, headers: { "user-agent": "enclave-harness" } });
    let body = await res.text();
    if ((res.headers.get("content-type") ?? "").includes("html")) {
      body = body
        .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ");
    }
    return clip(`HTTP ${res.status}\n${body}`);
  },
};

export function skillTool(skills: Skill[]): Tool {
  return {
    spec: {
      name: "load_skill",
      description: "Load the full instructions of a skill listed in the system prompt.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string", enum: skills.map((s) => s.name) } },
        required: ["name"],
        additionalProperties: false,
      },
    },
    async run(input) {
      const s = skills.find((x) => x.name === input.name);
      if (!s) throw new Error(`unknown skill: ${input.name}`);
      return s.body;
    },
  };
}

export const BUILTIN_TOOLS: Record<string, Tool> = {
  read_file: readFile,
  write_file: writeFile,
  list_dir: listDir,
  run_shell: runShell,
  fetch_url: fetchUrl,
};
