/**
 * Auto-update for signed release builds. Unsigned builds don't include the updater, so this
 * reports nothing. Checks once at start and then every six hours; installing restarts the app.
 */
export type UpdateState = { version: string; notes?: string; install: () => Promise<void> } | undefined;

export async function checkForUpdate(): Promise<UpdateState> {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return undefined;
  const { invoke } = await import("@tauri-apps/api/core");
  if (!(await invoke<boolean>("updater_enabled").catch(() => false))) return undefined;
  const { check } = await import("@tauri-apps/plugin-updater");
  const update = await check().catch(() => null);
  if (!update) return undefined;
  return {
    version: update.version,
    notes: update.body,
    install: async () => {
      await update.downloadAndInstall();
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    },
  };
}
