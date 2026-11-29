import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Notice } from "./api";
import { openExternal } from "./desktop";

/**
 * The notices bell in the top bar: a new version, what changed since the last one, and problems
 * that will bite (a model that is not running, a missing key, a connector that failed). A warning
 * or an update also shows once as a toast, so it is not missed.
 */
export function NoticeBell(props: { model: string; onOpenSettings: (section?: string) => void; refreshKey?: number }) {
  const [list, setList] = useState<Notice[]>([]);
  const [open, setOpen] = useState(false);
  const [toast, setToast] = useState<Notice>();
  const shown = useRef(new Set<string>());
  const box = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    api
      .notices(props.model)
      .then((r) => {
        setList(r.notices);
        const loud = r.notices.find((n) => (n.level === "update" || n.level === "warn" || n.level === "new") && !shown.current.has(n.id));
        if (loud) {
          shown.current.add(loud.id);
          setToast(loud);
        }
      })
      .catch(() => {});
  }, [props.model]);

  useEffect(() => {
    load();
    const t = setInterval(load, 10 * 60 * 1000);
    return () => clearInterval(t);
  }, [load, props.refreshKey]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(undefined), toast.level === "warn" ? 12_000 : 9_000);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", off);
    return () => document.removeEventListener("mousedown", off);
  }, [open]);

  const dismiss = (n: Notice) => {
    setList((l) => l.filter((x) => x.id !== n.id));
    if (toast?.id === n.id) setToast(undefined);
    api.dismissNotice(n.id).catch(() => {});
  };
  const act = (n: Notice) => {
    if (n.action?.url) openExternal(n.action.url);
    else if (n.action?.settings) props.onOpenSettings(n.action.settings);
    setOpen(false);
    setToast(undefined);
  };
  const warn = list.some((n) => n.level === "warn");

  return (
    <div className="notice-bell" ref={box}>
      <button className={`icon-btn ${list.length ? "has" : ""} ${warn ? "warn" : ""}`} title={list.length ? `${list.length} notice${list.length > 1 ? "s" : ""}` : "Notices"} onClick={() => setOpen(!open)} aria-expanded={open}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M4 11V7a4 4 0 0 1 8 0v4l1.5 1.5h-11L4 11Z" strokeLinejoin="round" />
          <path d="M6.5 14h3" strokeLinecap="round" />
        </svg>
        {list.length > 0 && <span className="badge mono">{list.length}</span>}
      </button>
      {open && (
        <div className="notice-panel" role="dialog" aria-label="Notices">
          <div className="notice-head">
            <span className="label">Notices</span>
            <button
              className="link-btn small"
              onClick={() =>
                api
                  .checkUpdates()
                  .then((r) => (r.available ? load() : setToast({ id: "uptodate", level: "info", title: r.enabled ? `You have the newest version (${r.version})` : "Update checks are off" })))
                  .catch(() => {})
              }
            >
              Check for updates
            </button>
          </div>
          {!list.length && <p className="muted small pad">Nothing needs your attention.</p>}
          {list.map((n) => (
            <NoticeRow key={n.id} n={n} onAct={act} onDismiss={dismiss} />
          ))}
        </div>
      )}
      {toast && !open && (
        <div className={`toast notice-toast ${toast.level}`} role="status">
          <NoticeRow n={toast} onAct={act} onDismiss={toast.id === "uptodate" ? () => setToast(undefined) : dismiss} />
        </div>
      )}
    </div>
  );
}

function NoticeRow(props: { n: Notice; onAct: (n: Notice) => void; onDismiss: (n: Notice) => void }) {
  const { n } = props;
  return (
    <div className={`notice-row ${n.level}`}>
      <span className="notice-mark" aria-hidden="true" />
      <div className="notice-text">
        <div className="notice-title">{n.title}</div>
        {n.body && <div className="notice-body">{n.body}</div>}
        <div className="notice-actions">
          {n.action && (
            <button className="btn small" onClick={() => props.onAct(n)}>
              {n.action.label}
            </button>
          )}
          {!n.sticky && (
            <button className="link-btn small" onClick={() => props.onDismiss(n)}>
              Dismiss
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
