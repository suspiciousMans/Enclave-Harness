import crypto from "node:crypto";
import type { ToolPolicy } from "./template.js";

/**
 * How much the assistant may do without asking. The level only changes tools whose policy is "ask"; a tool the
 * template or the admin policy denies stays denied, and one that is "allow" stays allowed.
 *
 *   readonly  nothing that changes anything: every tool that would ask is refused
 *   ask       the template's rules (the default)
 *   edits     also edit and write files in the working folder, and save skills, without asking
 *   trusted   also run sandboxed commands and drive the browser; still asks before anything leaves the machine
 *   full      never asks. Needs the password, and is never saved: the next start is back at "trusted" at most.
 */
export const PERMISSION_LEVELS = ["readonly", "ask", "edits", "trusted", "full"] as const;
export type PermissionLevel = (typeof PERMISSION_LEVELS)[number];

export interface PermissionSettings {
  level?: PermissionLevel;
  /** scrypt hash of the password that unlocks "full". */
  password?: string;
}

export const LEVEL_INFO: Record<PermissionLevel, { label: string; text: string }> = {
  readonly: { label: "Read only", text: "Reads and answers. Anything that would change something is refused." },
  ask: { label: "Ask first", text: "Asks before it changes anything, as the template says." },
  edits: { label: "Edit files", text: "Edits files in the working folder by itself. Asks for everything else." },
  trusted: { label: "Trusted", text: "Also runs sandboxed commands and uses the browser. Still asks before email, calendar and connectors." },
  full: { label: "Full access", text: "Never asks. Needs the password. Back to Trusted when the app restarts." },
};

const EDIT_TOOLS = new Set(["write_file", "edit_file", "save_skill"]);
const LOCAL_TOOLS = new Set([...EDIT_TOOLS, "run_shell", "browser_click", "browser_type"]);

export function isPermissionLevel(v: unknown): v is PermissionLevel {
  return typeof v === "string" && (PERMISSION_LEVELS as readonly string[]).includes(v);
}

/** What a tool does at a level: its own policy, moved by the level. */
export function levelPolicy(level: PermissionLevel, tool: string, policy: ToolPolicy): ToolPolicy {
  if (policy !== "ask") return policy;
  switch (level) {
    case "readonly":
      return "deny";
    case "ask":
      return "ask";
    case "edits":
      return EDIT_TOOLS.has(tool) ? "allow" : "ask";
    case "trusted":
      return LOCAL_TOOLS.has(tool) ? "allow" : "ask";
    case "full":
      return "allow";
  }
}

/** The level a saved setting starts at: "full" is never carried over a restart. */
export function startLevel(s?: PermissionSettings): PermissionLevel {
  const l = s?.level;
  return !isPermissionLevel(l) ? "ask" : l === "full" ? "trusted" : l;
}

export function cleanPermissions(raw: unknown): PermissionSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    ...(isPermissionLevel(r.level) ? { level: r.level === "full" ? "trusted" : r.level } : {}),
    ...(typeof r.password === "string" && /^scrypt\$[0-9a-f]+\$[0-9a-f]+$/.test(r.password) ? { password: r.password } : {}),
  };
}

export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${crypto.scryptSync(pw, salt, 32).toString("hex")}`;
}

export function checkPassword(pw: string, stored?: string): boolean {
  const m = /^scrypt\$([0-9a-f]+)\$([0-9a-f]+)$/.exec(stored ?? "");
  if (!m || !pw) return false;
  const want = Buffer.from(m[2], "hex");
  const got = crypto.scryptSync(pw, Buffer.from(m[1], "hex"), want.length);
  return crypto.timingSafeEqual(got, want);
}

export class PermissionError extends Error {}

/**
 * Holds the current level. Full access needs the password; the first time there is none, so one must be set first.
 * Wrong guesses wait: three in a row lock the check for a minute.
 */
export class PermissionGate {
  level: PermissionLevel;
  private fails = 0;
  private lockedUntil = 0;
  constructor(public settings: PermissionSettings = {}, private now: () => number = Date.now) {
    this.level = startLevel(settings);
  }
  get hasPassword() {
    return !!this.settings.password;
  }
  private verify(pw?: string) {
    if (this.now() < this.lockedUntil) throw new PermissionError("Too many wrong passwords. Wait a minute and try again.");
    if (!checkPassword(pw ?? "", this.settings.password)) {
      if (++this.fails >= 3) {
        this.fails = 0;
        this.lockedUntil = this.now() + 60_000;
      }
      throw new PermissionError("That password is not right.");
    }
    this.fails = 0;
  }
  set(level: PermissionLevel, password?: string) {
    if (level === "full") {
      if (!this.hasPassword) throw new PermissionError("Set a password first. Full access needs one.");
      this.verify(password);
    }
    this.level = level;
  }
  /** Sets the first password, or changes it (the old one is needed once there is one). */
  setPassword(next: string, current?: string) {
    if (next.length < 6) throw new PermissionError("Use at least 6 characters.");
    if (this.hasPassword) this.verify(current);
    this.settings = { ...this.settings, password: hashPassword(next) };
  }
  /** Removes the password (the current one is needed); full access is then off. */
  clearPassword(current?: string) {
    if (this.hasPassword) this.verify(current);
    this.settings = { ...this.settings, password: undefined };
    if (this.level === "full") this.level = "trusted";
  }
  /** What to save: the level (never "full") and the password hash. */
  toSettings(): PermissionSettings {
    return { level: this.level === "full" ? "trusted" : this.level, ...(this.settings.password ? { password: this.settings.password } : {}) };
  }
}
