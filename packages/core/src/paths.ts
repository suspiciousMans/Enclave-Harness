import os from "node:os";
import path from "node:path";

/** Per-OS app data folder: macOS Application Support, Windows %APPDATA%, Linux XDG. */
export function appDataDir(appName = "Enclave Harness"): string {
  if (process.env.ENCLAVE_HOME) return process.env.ENCLAVE_HOME;
  const home = os.homedir();
  switch (process.platform) {
    case "darwin":
      return path.join(home, "Library", "Application Support", appName);
    case "win32":
      return path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), appName);
    default:
      return path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"), appName.toLowerCase().replace(/\s+/g, "-"));
  }
}

export const sessionsDir = (base = appDataDir()) => path.join(base, "sessions");
export const userTemplatesDir = (base = appDataDir()) => path.join(base, "templates");
export const configFile = (base = appDataDir()) => path.join(base, "config.json");
