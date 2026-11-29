import fs from "node:fs";
import path from "node:path";
import { appDataDir, configFile } from "./paths.js";

/** Per-user settings. API keys live here or in env vars, never in templates. */
export interface UserConfig {
  defaultTemplate?: string;
  templatePaths?: string[];
  workspace?: string;
  /** Keyed by provider id (e.g. "anthropic") or env var name (e.g. "ANTHROPIC_API_KEY"). */
  keys?: Record<string, string>;
  /** Skills switched off by name. */
  disabledSkills?: string[];
  theme?: "system" | "light" | "dark";
  /** Standing instructions added to every chat ("answer in British English", "be brief"). */
  instructions?: string;
  /** Connectors (MCP servers) the user added, by name. */
  mcp?: Record<string, import("./template.js").McpServerConfig>;
  /** Workspaces opened recently, newest first. */
  recentWorkspaces?: string[];
}

export function readConfig(base = appDataDir()): UserConfig {
  const f = configFile(base);
  if (!fs.existsSync(f)) return {};
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return {};
  }
}

export function writeConfig(cfg: UserConfig, base = appDataDir()) {
  const f = configFile(base);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}
