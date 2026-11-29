/** The engine's version. A test keeps it in step with package.json and tauri.conf.json. */
export const VERSION = process.env.ENCLAVE_BUILD_VERSION || "0.2.0";

/** Highlights shown once after an update, newest first. Plain words: people read these. */
export const WHATS_NEW: Record<string, string[]> = {
  "0.2.0": [
    "Custom agents with their own name, look, persona, model, tools, memory and limits.",
    "Workflows: chain agents and tools into steps, with approvals and triggers.",
    "Choose how hard the model thinks, from off to max, per chat or per agent.",
    "Update and health notices, so you hear about problems before they bite.",
  ],
  "0.1.0": ["Local connectors, voice, projects, team sharing, data analysis, browser control and the model switcher."],
};

/** -1, 0 or 1, comparing dotted versions such as 1.2.10 and 1.2.9. A leading v is ignored. */
export function compareVersions(a: string, b: string): number {
  const p = (v: string) => v.replace(/^v/i, "").split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
  const x = p(a);
  const y = p(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
