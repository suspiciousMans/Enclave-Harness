// Desktop integration: system notifications. In the Tauri app this uses the notification plugin;
// in a browser it falls back to the Web Notification API, and to nothing when neither is allowed.
const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export async function notify(title: string, body: string) {
  // Only interrupt when the window is not in front; otherwise the app shows it in place.
  if (document.hasFocus()) return;
  try {
    if (inTauri()) {
      const n = await import("@tauri-apps/plugin-notification");
      let ok = await n.isPermissionGranted();
      if (!ok) ok = (await n.requestPermission()) === "granted";
      if (ok) n.sendNotification({ title, body: body.slice(0, 200) });
      return;
    }
    if ("Notification" in window) {
      if (Notification.permission === "default") await Notification.requestPermission();
      if (Notification.permission === "granted") new Notification(title, { body: body.slice(0, 200) });
    }
  } catch {
    /* notifications are a nicety */
  }
}

/** The tray's "New chat" and the global shortcut (Cmd/Ctrl+Shift+Space) both ask for a fresh chat. */
export function onQuickEntry(fn: () => void): () => void {
  if (!inTauri()) return () => {};
  let stop: (() => void) | undefined;
  let gone = false;
  import("@tauri-apps/api/event")
    .then((e) => e.listen("quick-entry", () => fn()))
    .then((un) => (gone ? un() : (stop = un)))
    .catch(() => {});
  return () => {
    gone = true;
    stop?.();
  };
}

/** Opens an https link in the person's own browser. */
export function openExternal(url: string) {
  if (!/^https:\/\//.test(url)) return;
  if (inTauri()) {
    import("@tauri-apps/api/core").then((c) => c.invoke("open_link", { url })).catch(() => {});
    return;
  }
  window.open(url, "_blank", "noopener");
}
