import fs from "node:fs";
import { cleanSubagentSettings } from "./subagents.js";
import path from "node:path";
import { cleanPermissions } from "./permissions.js";
import { appDataDir, configFile } from "./paths.js";
import { cleanContextSettings, type ContextSettings } from "./context.js";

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
  /** Built-in connectors (email, calendar, drive). Their passwords are in `keys` as connector.<name>. */
  connectors?: import("./connectors/index.js").ConnectorSettings;
  /** Voice input (local Whisper) and read-aloud. */
  voice?: import("./voice.js").VoiceSettings;
  /** Browser control: which browser program, and whether to show its window. */
  browser?: import("./browser.js").BrowserSettings;
  /** Team sharing on the local network. */
  sharing?: import("./sharing.js").SharingSettings;
  /** Update checks (on by default; only the public release list is fetched). */
  updates?: import("./notices.js").UpdateSettings;
  /** The guard that catches loops and made-up tools, files and claims (on by default). */
  guard?: import("./guard.js").GuardSettings;
  /** Subagents: on or off, and their limits. */
  subagents?: import("./subagents.js").SubagentSettings;
  /** Context compaction overrides; false turns automatic compaction off. */
  context?: ContextSettings | false;
  /** Thinking level for new chats, and the loading animation style. */
  thinking?: import("./types.js").ThinkingLevel;
  animation?: "shred" | "ledger" | "seal" | "minimal";
  /** Smart routing between a small and a large model. */
  routing?: import("./router.js").RoutingSettings;
  /** How much the assistant may do without asking, and the password hash for full access. */
  permissions?: import("./permissions.js").PermissionSettings;
  /** Let Enclave OS fleet agents check in to this Harness (off by default; opens a port on the network). */
  fleetAgent?: { enabled?: boolean; port?: number };
  /** Pick up lasting facts from chats by itself (default on). */
  memoryAuto?: boolean;
  /** Workspaces opened recently, newest first. */
  recentWorkspaces?: string[];
}

export function readConfig(base = appDataDir()): UserConfig {
  const f = configFile(base);
  if (!fs.existsSync(f)) return {};
  try {
    return cleanConfig(JSON.parse(fs.readFileSync(f, "utf8")));
  } catch {
    return {};
  }
}

const isText = (v: unknown): v is string => typeof v === "string";
const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Drops settings of the wrong shape (a hand-edited file, an old version) instead of failing on them later. */
export function cleanConfig(raw: unknown): UserConfig {
  if (!isObject(raw)) return {};
  const c: UserConfig = {};
  for (const k of ["defaultTemplate", "workspace", "instructions"] as const) if (isText(raw[k])) c[k] = raw[k];
  for (const k of ["templatePaths", "disabledSkills", "recentWorkspaces"] as const) if (isTextList(raw[k])) c[k] = raw[k];
  if (raw.theme === "system" || raw.theme === "light" || raw.theme === "dark") c.theme = raw.theme;
  if (isObject(raw.keys)) c.keys = Object.fromEntries(Object.entries(raw.keys).filter(([, v]) => isText(v))) as Record<string, string>;
  if (isObject(raw.connectors)) c.connectors = Object.fromEntries(Object.entries(raw.connectors).filter(([k, v]) => ["email", "calendar", "drive"].includes(k) && isObject(v))) as UserConfig["connectors"];
  if (isObject(raw.browser)) c.browser = raw.browser as UserConfig["browser"];
  if (isObject(raw.sharing)) c.sharing = raw.sharing as UserConfig["sharing"];
  if (isObject(raw.updates)) c.updates = { ...(typeof raw.updates.check === "boolean" ? { check: raw.updates.check } : {}), ...(isText(raw.updates.repo) && /^[\w.-]+\/[\w.-]+$/.test(raw.updates.repo) ? { repo: raw.updates.repo } : {}) };
  if (["off", "low", "medium", "high", "max"].includes(raw.thinking as string)) c.thinking = raw.thinking as UserConfig["thinking"];
  if (["shred", "ledger", "seal", "minimal"].includes(raw.animation as string)) c.animation = raw.animation as UserConfig["animation"];
  if (isObject(raw.guard)) c.guard = { ...(typeof raw.guard.enabled === "boolean" ? { enabled: raw.guard.enabled } : {}), ...(typeof raw.guard.maxNudges === "number" && raw.guard.maxNudges >= 1 && raw.guard.maxNudges <= 20 ? { maxNudges: Math.round(raw.guard.maxNudges) } : {}) };
  if (isObject(raw.subagents)) c.subagents = cleanSubagentSettings(raw.subagents);
  const context = cleanContextSettings(raw.context);
  if (context !== undefined) c.context = context;
  if (isObject(raw.routing)) c.routing = { ...(typeof raw.routing.enabled === "boolean" ? { enabled: raw.routing.enabled } : {}), ...(isText(raw.routing.small) ? { small: raw.routing.small } : {}), ...(isText(raw.routing.large) ? { large: raw.routing.large } : {}), ...(typeof raw.routing.cloud === "boolean" ? { cloud: raw.routing.cloud } : {}) };
  if (isObject(raw.permissions)) c.permissions = cleanPermissions(raw.permissions);
  if (isObject(raw.fleetAgent)) {
    const f = raw.fleetAgent;
    c.fleetAgent = { ...(typeof f.enabled === "boolean" ? { enabled: f.enabled } : {}), ...(typeof f.port === "number" && Number.isInteger(f.port) && f.port >= 1 && f.port <= 65535 ? { port: f.port } : {}) };
  }
  if (typeof raw.memoryAuto === "boolean") c.memoryAuto = raw.memoryAuto;
  if (isObject(raw.voice)) c.voice = raw.voice as UserConfig["voice"];
  if (isObject(raw.mcp)) c.mcp = Object.fromEntries(Object.entries(raw.mcp).filter(([, v]) => isObject(v))) as UserConfig["mcp"];
  return c;
}

export function writeConfig(cfg: UserConfig, base = appDataDir()) {
  const f = configFile(base);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}
