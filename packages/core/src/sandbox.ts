import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appContainerArgs, appContainerSupported, windowsLauncher, windowsLauncherError } from "./sandbox-win.js";

/**
 * Runs shell commands inside the operating system's own sandbox, so a command can only write to
 * the workspace (and temp), cannot read the user's home folder outside it, and has no network
 * unless allowed. Linux uses bubblewrap, macOS uses the built-in sandbox-exec, Windows uses an
 * AppContainer with a job object (see sandbox-win.ts). Where none is available, "auto" runs
 * unsandboxed and says so, and "required" refuses.
 */
export type SandboxMode = "auto" | "required" | "off";

export interface SandboxSettings {
  mode: SandboxMode;
  network: boolean;
}

export interface SandboxedCommand {
  file: string;
  args: string[];
  /** Short description for the tool result, e.g. "bubblewrap, no network". */
  label: string;
  cleanup?: () => void;
}

const RANK: Record<SandboxMode, number> = { off: 0, auto: 1, required: 2 };
/** The stricter of two modes: the admin policy can raise the template's, never lower it. */
export const stricterMode = (a: SandboxMode, b?: SandboxMode): SandboxMode => (b && RANK[b] > RANK[a] ? b : a);

let bwrapOk: boolean | undefined;
/** Whether bubblewrap is installed and allowed to create namespaces on this machine. */
export function bubblewrapAvailable(): boolean {
  if (bwrapOk === undefined) {
    const r = spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-all", "--die-with-parent", "true"], { timeout: 5000 });
    bwrapOk = r.status === 0;
  }
  return bwrapOk;
}

export function sandboxKind(): "bubblewrap" | "sandbox-exec" | "appcontainer" | undefined {
  if (process.platform === "linux") return bubblewrapAvailable() ? "bubblewrap" : undefined;
  if (process.platform === "darwin") return fs.existsSync("/usr/bin/sandbox-exec") ? "sandbox-exec" : undefined;
  if (process.platform === "win32") return appContainerSupported() && windowsLauncher() ? "appcontainer" : undefined;
  return undefined;
}

/** Folders a command must not read: the home folder (keys, mail, browser data) and the app's data folder. */
function hidden(dataDir?: string) {
  const out = [os.homedir()];
  if (dataDir && !out.some((h) => dataDir.startsWith(h + path.sep))) out.push(dataDir);
  return out.filter((d) => d && d !== "/" && fs.existsSync(d));
}

/**
 * Wraps `shell args` for the sandbox. Returns undefined when it should run as is (mode off, or
 * auto with no sandbox here). Throws when the mode is "required" and no sandbox is available.
 */
export function sandboxCommand(
  shell: string,
  args: string[],
  o: { workspace: string; settings: SandboxSettings; dataDir?: string; readOnly?: string[] },
): SandboxedCommand | undefined {
  const { mode, network } = o.settings;
  if (mode === "off") return undefined;
  const kind = sandboxKind();
  if (!kind) {
    if (mode === "required")
      throw new Error(
        process.platform === "win32"
          ? `Shell commands must run in a sandbox here, and the Windows sandbox is not available (${windowsLauncherError() || "this Windows version has no AppContainers"}). Ask your IT team, or use the file tools instead.`
          : "Shell commands must run in a sandbox here, but bubblewrap is not installed or not permitted (install the bubblewrap package).",
      );
    return undefined;
  }
  // On Windows the long form (no 8.3 names like RUNNER~1): a container cannot list the parent folders to expand them.
  const ws = process.platform === "win32" ? fs.realpathSync.native(o.workspace) : fs.realpathSync(o.workspace);
  const label = `${kind}, ${network ? "network on" : "no network"}`;
  if (kind === "appcontainer") return { file: windowsLauncher()!, args: appContainerArgs(shell, args, { workspace: ws, network, readOnly: o.readOnly }), label };
  if (kind === "bubblewrap") {
    const a = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];
    for (const h of hidden(o.dataDir)) a.push("--tmpfs", h);
    // Code the command itself needs (the engine's own files) shows through, read only.
    for (const r of o.readOnly ?? []) if (fs.existsSync(r)) a.push("--ro-bind", r, r);
    // The workspace is bound last so it shows through even when it sits inside the hidden home.
    a.push("--bind", ws, ws, "--chdir", ws, "--setenv", "HOME", "/tmp", "--unshare-all", "--die-with-parent", "--new-session");
    if (network) a.push("--share-net");
    return { file: "bwrap", args: [...a, "--", shell, ...args], label };
  }
  // macOS: Seatbelt profile. Later rules win, so the workspace is re-allowed after the home is denied.
  const q = (p: string) => JSON.stringify(p);
  const tmp = fs.realpathSync(os.tmpdir());
  const profile = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    ...hidden(o.dataDir).map((h) => `(deny file-read* (subpath ${q(fs.realpathSync(h))}))`),
    "(allow file-read-metadata)",
    ...(o.readOnly ?? []).filter((r) => fs.existsSync(r)).map((r) => `(allow file-read* (subpath ${q(fs.realpathSync(r))}))`),
    `(allow file-read* file-write* (subpath ${q(ws)}))`,
    `(allow file-write* (subpath ${q(tmp)}) (subpath "/private/tmp") (subpath "/private/var/folders") (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))`,
    ...(network ? [] : ["(deny network*)", "(allow network* (remote unix-socket))"]),
  ].join("\n");
  const file = path.join(tmp, `enclave-sb-${process.pid}-${Date.now()}.sb`);
  fs.writeFileSync(file, profile);
  return { file: "/usr/bin/sandbox-exec", args: ["-f", file, shell, ...args], label, cleanup: () => fs.rmSync(file, { force: true }) };
}
