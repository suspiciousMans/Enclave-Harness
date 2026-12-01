import { LEVEL_INFO, PERMISSION_LEVELS, PermissionError, isPermissionLevel, readConfig, writeConfig, type Harness } from "@enclave/core";
import * as ui from "./ui.js";

/** Reads a password without echoing it. Non-interactive runs take ENCLAVE_PERMISSION_PASSWORD instead. */
export function readSecret(label: string): Promise<string | undefined> {
  if (!process.stdin.isTTY) return Promise.resolve(process.env.ENCLAVE_PERMISSION_PASSWORD || undefined);
  return new Promise((resolve) => {
    process.stdout.write(`${label}: `);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    let v = "";
    const done = (r: string | undefined) => {
      stdin.off("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      process.stdout.write("\n");
      resolve(r);
    };
    const onData = (b: Buffer) => {
      for (const ch of b.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return done(v);
        if (ch === "\x03" || ch === "\x1b") return done(undefined);
        if (ch === "\x7f" || ch === "\b") v = v.slice(0, -1);
        else if (ch >= " ") v += ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** The slider as text: the levels, with the current one marked. */
export function permissionLines(h: Harness): string[] {
  const cur = h.permissions.level;
  const out = [` ${ui.label("permissions")}  ${ui.bold(LEVEL_INFO[cur].label)}${h.permissions.hasPassword ? "" : ui.mute("  · no password set, so full access is off")}`, ""];
  PERMISSION_LEVELS.forEach((l, i) => out.push(` ${l === cur ? ui.ink("■") : ui.mute("□")} ${ui.pad(`${i + 1}  ${l}`, 14)} ${ui.mute(LEVEL_INFO[l].text)}`));
  out.push("", ui.mute(" /permissions <level> to change · /permissions password to set or change the password · /permissions password off to remove it"));
  return out;
}

const save = (h: Harness) => writeConfig({ ...readConfig(), permissions: h.permissions.toSettings() });

/**
 * `enclave permissions [level | password [off]]` and the /permissions command.
 * `ask` reads a password (hidden) and may be async; a wrong or missing one changes nothing.
 */
export async function permissionsCommand(h: Harness, args: string[], ask: (label: string) => Promise<string | undefined> = readSecret): Promise<string[]> {
  const [sub, sub2] = args;
  const g = h.permissions;
  try {
    if (!sub) return permissionLines(h);
    if (sub === "password") {
      const current = g.hasPassword ? await ask("Current password") : undefined;
      if (g.hasPassword && current === undefined) return [ui.mute("Cancelled.")];
      if (sub2 === "off") {
        g.clearPassword(current);
        save(h);
        return [ui.mute("Password removed. Full access is off.")];
      }
      const next = await ask("New password");
      if (next === undefined) return [ui.mute("Cancelled.")];
      const again = await ask("Again");
      if (again !== next) return [ui.red("The two passwords do not match.")];
      g.setPassword(next, current);
      save(h);
      return [ui.mute("Password saved.")];
    }
    const level = /^[1-5]$/.test(sub) ? PERMISSION_LEVELS[Number(sub) - 1] : sub;
    if (!isPermissionLevel(level)) return [ui.red(`Unknown level "${sub}". Use ${PERMISSION_LEVELS.join(", ")}.`)];
    let pw: string | undefined;
    if (level === "full" && g.hasPassword) {
      pw = await ask("Password for full access");
      if (pw === undefined) return [ui.mute("Cancelled.")];
    }
    g.set(level, pw);
    save(h);
    return [`${ui.ink("■")} ${ui.bold(LEVEL_INFO[level].label)}  ${ui.mute(level === "full" ? "for this session only" : LEVEL_INFO[level].text)}`];
  } catch (e) {
    if (e instanceof PermissionError) return [ui.red(e.message)];
    throw e;
  }
}
