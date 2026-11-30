import { sandboxCommand, type SandboxSettings } from "../sandbox.js";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type { AgentEvent, ToolSpec } from "../types.js";
import { extractText, isDocument } from "../documents.js";

export interface ToolContext {
  workspace: string;
  /** How run_shell is sandboxed. Left out, commands run unsandboxed. */
  sandbox?: SandboxSettings;
  /** The app's data folder, hidden from sandboxed commands. */
  dataDir?: string;
  /** The chat this call belongs to, for tools that keep per-chat state (artifacts). */
  sessionId?: string;
  /** The id of this tool call. */
  callId?: string;
  /** Index in the chat of the assistant message that made this call. */
  messageIndex?: number;
  signal?: AbortSignal;
  emit?: (e: AgentEvent) => void;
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
    description:
      "Read a file from the workspace. Text files are returned as-is; PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx) and OpenDocument files are converted to plain text.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
  },
  async run(input, ctx) {
    const full = confine(ctx.workspace, input.path);
    if (isDocument(full)) return clip(await extractText(full));
    const buf = await fs.readFile(full);
    if (buf.subarray(0, 8000).includes(0)) throw new Error(`${input.path} is a binary file and cannot be read as text`);
    return clip(buf.toString("utf8"));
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
    const sandboxed = ctx.sandbox && ctx.sandbox.mode !== "off";
    const [shell, args] =
      process.platform === "win32"
        ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]]
        : // A login shell reads ~/.profile, which the sandbox hides, so sandboxed commands use a plain one.
          [process.env.SHELL || "/bin/bash", [sandboxed ? "-c" : "-lc", command]];
    // Throws when the sandbox is required and missing: the call fails instead of running unconfined.
    const sb = ctx.sandbox ? sandboxCommand(shell, args, { workspace: ctx.workspace, settings: ctx.sandbox, dataDir: ctx.dataDir }) : undefined;
    const note = sb ? `sandbox: ${sb.label}\n` : sandboxed ? "sandbox: none available on this machine, ran unsandboxed\n" : "";
    return new Promise((resolve) => {
      const child = spawn(sb?.file ?? shell, sb?.args ?? args, { cwd: ctx.workspace, signal: ctx.signal, timeout, windowsHide: true });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("error", (e) => (sb?.cleanup?.(), resolve(`error: ${e.message}`)));
      child.on("close", (code) => (sb?.cleanup?.(), resolve(clip(`${note}exit code: ${code}\n--- stdout ---\n${out}\n--- stderr ---\n${err}`))));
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

export const editFile: Tool = {
  spec: {
    name: "edit_file",
    description:
      "Replace exact text in a workspace file. old_string must match exactly once unless replace_all is true. Read the file first.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        replace_all: { type: "boolean" },
      },
      required: ["path", "old_string", "new_string"],
      additionalProperties: false,
    },
  },
  async run(input, ctx) {
    const full = confine(ctx.workspace, input.path);
    const text = await fs.readFile(full, "utf8");
    const oldS = String(input.old_string ?? "");
    const newS = String(input.new_string ?? "");
    if (!oldS) throw new Error("old_string is empty");
    const count = text.split(oldS).length - 1;
    if (count === 0) throw new Error("old_string was not found in the file");
    if (count > 1 && !input.replace_all) throw new Error(`old_string matches ${count} times; add context or set replace_all`);
    await fs.writeFile(full, input.replace_all ? text.split(oldS).join(newS) : text.replace(oldS, () => newS), "utf8");
    return `Edited ${input.path} (${input.replace_all ? count : 1} replacement${count > 1 && input.replace_all ? "s" : ""})`;
  },
};

const IGNORE = new Set([".git", "node_modules", ".venv", "__pycache__", "target", "dist", ".next"]);

/** Glob to RegExp: ** matches any depth, * within a segment, ? one char. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

async function walk(root: string, rel: string, out: string[], max: number) {
  if (out.length >= max) return;
  let entries;
  try {
    entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (out.length >= max) return;
    if (IGNORE.has(e.name)) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) await walk(root, r, out, max);
    else if (e.isFile()) out.push(r);
  }
}

export const searchFiles: Tool = {
  spec: {
    name: "search_files",
    description:
      "Find files in the workspace by glob (e.g. **/*.md) and optionally search their contents with a regex. Returns paths, or path:line: text for content matches.",
    inputSchema: {
      type: "object",
      properties: {
        glob: { type: "string", description: "Defaults to **/*" },
        pattern: { type: "string", description: "Regex to search file contents (case-insensitive)" },
        path: { type: "string", description: "Folder to search in. Defaults to ." },
      },
      additionalProperties: false,
    },
  },
  async run(input, ctx) {
    const base = confine(ctx.workspace, (input.path as string) || ".");
    const files: string[] = [];
    await walk(base, "", files, 20_000);
    const g = globToRegExp(String(input.glob || "**/*"));
    const matched = files.filter((f) => g.test(f) || (!String(input.glob ?? "").includes("/") && g.test(path.posix.basename(f))));
    // Report paths relative to the workspace, so they can be passed straight to read_file.
    const prefix = path.relative(path.resolve(ctx.workspace), base).split(path.sep).join("/");
    const show = (f: string) => (prefix ? `${prefix}/${f}` : f);
    if (!input.pattern) return matched.slice(0, 500).map(show).join("\n") + (matched.length > 500 ? `\n… ${matched.length - 500} more` : "") || "No files matched.";
    const re = new RegExp(String(input.pattern), "i");
    const hits: string[] = [];
    for (const f of matched) {
      if (hits.length >= 300) break;
      const full = path.join(base, f);
      const st = await fs.stat(full);
      if (st.size > 2_000_000) continue;
      const text = await fs.readFile(full, "utf8").catch(() => "");
      if (text.includes("\u0000")) continue;
      text.split(/\r?\n/).forEach((line, i) => {
        if (hits.length < 300 && re.test(line)) hits.push(`${show(f)}:${i + 1}: ${line.trim().slice(0, 240)}`);
      });
    }
    return hits.length ? hits.join("\n") : "No matches.";
  },
};

export const updatePlan: Tool = {
  spec: {
    name: "update_plan",
    description:
      "Show the user a short checklist for multi-step work and keep it current. Send the whole list each time; mark one step in_progress at a time.",
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: { step: { type: "string" }, status: { type: "string", enum: ["pending", "in_progress", "done"] } },
            required: ["step", "status"],
          },
        },
      },
      required: ["steps"],
      additionalProperties: false,
    },
  },
  async run(input, ctx) {
    const steps = (Array.isArray(input.steps) ? input.steps : []) as { step: string; status: "pending" | "in_progress" | "done" }[];
    ctx.emit?.({ type: "plan", steps });
    const done = steps.filter((s) => s.status === "done").length;
    return `Plan updated: ${done}/${steps.length} done.`;
  },
};

export const BUILTIN_TOOLS: Record<string, Tool> = {
  read_file: readFile,
  write_file: writeFile,
  list_dir: listDir,
  run_shell: runShell,
  fetch_url: fetchUrl,
  edit_file: editFile,
  search_files: searchFiles,
  update_plan: updatePlan,
};
