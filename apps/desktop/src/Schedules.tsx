import { useEffect, useState } from "react";
import { api, type Info, type ScheduledTask } from "./api";
import { Icon } from "./icons";

const PRESETS = [
  { label: "Weekday mornings", value: "weekdays 08:30" },
  { label: "Every morning", value: "daily 09:00" },
  { label: "Every hour", value: "hourly" },
  { label: "Mondays", value: "weekly mon 09:00" },
  { label: "First of the month", value: "monthly 1 09:00" },
];

const when = (iso?: string) =>
  iso ? new Date(iso).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

/** Scheduled tasks: prompts that run on their own while the app is open, each run saved as a chat. */
export function ScheduleView(props: { info: Info; onOpenChat: (id: string) => void; refreshKey: number }) {
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [editing, setEditing] = useState<Partial<ScheduledTask> | undefined>();
  const [error, setError] = useState("");
  const load = () => api.schedules().then(setTasks).catch((e) => setError((e as Error).message));
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [props.refreshKey]);

  return (
    <div className="page narrow schedules">
      <div className="page-title row">
        <div className="grow">
          <h2>Scheduled</h2>
          <p className="muted small">
            A prompt that runs at set times, with the same tools and approvals rules. Each run is saved as a chat. Tasks run while this app is open; a run missed while it was closed happens once
            when it opens.
          </p>
        </div>
        <button className="btn primary" onClick={() => setEditing({ schedule: "weekdays 08:30", allowTools: [] })}>
          <Icon.Plus /> New task
        </button>
      </div>
      {error && <div className="notice">{error}</div>}
      {editing && (
        <TaskForm
          info={props.info}
          initial={editing}
          onCancel={() => setEditing(undefined)}
          onSaved={() => {
            setEditing(undefined);
            load();
          }}
        />
      )}
      <div className="task-list ruled">
        {tasks.map((t) => (
          <div key={t.id} className={`task-row ${t.enabled ? "" : "off"}`}>
            <button className={`switch ${t.enabled ? "on" : ""}`} role="switch" aria-checked={t.enabled} title={t.enabled ? "On: click to pause" : "Off: click to turn on"} onClick={() => api.updateSchedule(t.id, { enabled: !t.enabled }).then(load)} />
            <div className="task-main">
              <strong>{t.name}</strong>
              <span className="muted small task-prompt">{t.prompt}</span>
              {t.lastRun && (
                <button className={`task-last mono small ${t.lastRun.ok ? "" : "err"}`} disabled={!t.lastRun.session} onClick={() => props.onOpenChat(t.lastRun!.session)} title={t.lastRun.summary}>
                  <span className="sq" /> Last run {when(t.lastRun.at)} · {t.lastRun.ok ? "open the result" : "failed"}
                </button>
              )}
            </div>
            <div className="task-when mono small">
              <span>{t.when}</span>
              <span className="muted">{t.enabled ? `next ${when(t.nextRun)}` : "off"}</span>
              {!!t.allowTools?.length && <span className="muted">may run {t.allowTools.join(", ")}</span>}
            </div>
            <div className="task-actions">
              <button className="btn ghost small" onClick={() => api.runSchedule(t.id).then(() => setTimeout(load, 800))}>
                Run now
              </button>
              <button className="icon-btn" title="Edit" onClick={() => setEditing(t)}>
                <Icon.Gear />
              </button>
              <button className="icon-btn" title="Delete" onClick={() => api.deleteSchedule(t.id).then(load)}>
                <Icon.Trash />
              </button>
            </div>
          </div>
        ))}
        {!tasks.length && !editing && (
          <div className="empty-state">
            <p>No scheduled tasks yet. Some ideas:</p>
            <ul className="muted">
              <li>Every weekday at 8:30, summarize new files in the inbox folder.</li>
              <li>Every Monday, draft a status update from last week's notes.</li>
              <li>On the first of the month, check the budget sheet for overspend.</li>
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

function TaskForm(props: { info: Info; initial: Partial<ScheduledTask>; onCancel: () => void; onSaved: () => void }) {
  const [t, setT] = useState(props.initial);
  const [check, setCheck] = useState<{ ok: boolean; when?: string; next?: string[]; error?: string }>();
  const [err, setErr] = useState("");
  const asks = props.info.tools.filter((x) => x.policy === "ask").map((x) => x.name);
  useEffect(() => {
    if (!t.schedule?.trim()) return setCheck(undefined);
    const h = setTimeout(() => api.checkSchedule(t.schedule!).then(setCheck).catch(() => {}), 250);
    return () => clearTimeout(h);
  }, [t.schedule]);
  const save = async () => {
    setErr("");
    try {
      const body = { name: t.name ?? "", prompt: t.prompt ?? "", schedule: t.schedule ?? "", allowTools: t.allowTools ?? [], model: t.model || undefined };
      if (t.id) await api.updateSchedule(t.id, body);
      else await api.addSchedule(body);
      props.onSaved();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <div className="task-form">
      <div className="label">{t.id ? "Edit task" : "New task"}</div>
      <label className="field">
        <span>Name</span>
        <input className="input" value={t.name ?? ""} placeholder="Morning brief" onChange={(e) => setT({ ...t, name: e.target.value })} autoFocus />
      </label>
      <label className="field">
        <span>What to do</span>
        <textarea className="input" rows={4} value={t.prompt ?? ""} placeholder="Read the files added to inbox/ since yesterday and write a short brief to briefs/today.md." onChange={(e) => setT({ ...t, prompt: e.target.value })} />
      </label>
      <label className="field">
        <span>When</span>
        <input className="input mono" value={t.schedule ?? ""} onChange={(e) => setT({ ...t, schedule: e.target.value })} />
      </label>
      <div className="chips">
        {PRESETS.map((p) => (
          <button key={p.value} className={`chip ${t.schedule === p.value ? "on" : ""}`} onClick={() => setT({ ...t, schedule: p.value })}>
            {p.label}
          </button>
        ))}
      </div>
      <p className={`small mono ${check && !check.ok ? "err-text" : "muted"}`}>
        {check ? (check.ok ? `${check.when} · next ${check.next!.map((x) => when(x)).join(", ")}` : check.error) : "Examples: every 30m · daily 09:00 · weekdays 8:30 · weekly mon 9am · monthly 1 09:00 · or a cron line"}
      </p>
      {!!asks.length && (
        <fieldset className="field">
          <span>May run without asking</span>
          <p className="muted small">Nobody is there to approve during a scheduled run, so these tools are declined unless you tick them.</p>
          <div className="chips">
            {asks.map((name) => {
              const on = t.allowTools?.includes(name);
              return (
                <label key={name} className={`chip mono ${on ? "on" : ""}`}>
                  <input type="checkbox" checked={!!on} onChange={() => setT({ ...t, allowTools: on ? t.allowTools!.filter((x) => x !== name) : [...(t.allowTools ?? []), name] })} />
                  {name}
                </label>
              );
            })}
          </div>
        </fieldset>
      )}
      <label className="field">
        <span>Model</span>
        <select className="input" value={t.model ?? ""} onChange={(e) => setT({ ...t, model: e.target.value })}>
          <option value="">Default ({props.info.models.find((m) => m.ref === props.info.defaultModel)?.label ?? props.info.defaultModel})</option>
          {props.info.models.map((m) => (
            <option key={m.ref} value={m.ref}>
              {m.label ?? m.ref}
            </option>
          ))}
        </select>
      </label>
      {err && <div className="notice">{err}</div>}
      <div className="row-end">
        <button className="btn ghost" onClick={props.onCancel}>
          Cancel
        </button>
        <button className="btn primary" disabled={!t.name?.trim() || !t.prompt?.trim() || (check && !check.ok)} onClick={save}>
          {t.id ? "Save" : "Schedule it"}
        </button>
      </div>
    </div>
  );
}
