import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { THINKING_LEVELS, api, type AgentDef, type PermissionLevel, type PermissionView, type ThinkingLevel } from "./api";

export const THINKING_LABELS: Record<ThinkingLevel, string> = { off: "Off", low: "Low", medium: "Medium", high: "High", max: "Max" };
const THINKING_HINTS: Record<ThinkingLevel, string> = {
  off: "Answer straight away",
  low: "A quick look before answering",
  medium: "Balanced",
  high: "Work it through carefully",
  max: "As much reasoning as the model allows",
};

/** A small dropdown in the composer bar, styled like the model switcher. */
function Menu(props: { button: ReactNode; title?: string; right?: boolean; children: (close: () => void) => ReactNode; foot?: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [flip, setFlip] = useState(false);
  // Keep the menu on screen: open leftwards when it would run off the right edge.
  useLayoutEffect(() => {
    if (!open || !menu.current) return;
    const r = menu.current.getBoundingClientRect();
    setFlip(r.right > window.innerWidth - 8 && !flip ? true : r.left < 8 ? false : flip);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", esc);
    return () => (document.removeEventListener("mousedown", off), document.removeEventListener("keydown", esc));
  }, [open]);
  return (
    <div className="model-switch" ref={box}>
      <button className="model-picker" title={props.title} aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)}>
        {props.button}
      </button>
      {open && (
        <div ref={menu} className={`model-menu${props.right ? " narrow" : ""}${flip ? " right" : ""}`} role="listbox">
          {props.children(() => setOpen(false))}
          {props.foot && <div className="mm-foot mono">{props.foot}</div>}
        </div>
      )}
    </div>
  );
}

/** Four bars that fill with the level, so the setting reads at a glance. */
export function ThinkMeter({ level }: { level: ThinkingLevel }) {
  const n = THINKING_LEVELS.indexOf(level);
  return (
    <span className="think-meter" aria-hidden="true">
      {[1, 2, 3, 4].map((i) => (
        <i key={i} className={i <= n ? "on" : ""} />
      ))}
    </span>
  );
}

export function ThinkingPicker(props: { value: ThinkingLevel; onChange: (t: ThinkingLevel) => void }) {
  return (
    <Menu
      title={`Thinking: ${THINKING_LABELS[props.value]}`}
      button={
        <>
          <ThinkMeter level={props.value} />
          <span className="mono">{THINKING_LABELS[props.value]}</span>
        </>
      }
      foot="More thinking is slower and, on cloud models, costs more."
    >
      {(close) =>
        THINKING_LEVELS.map((t) => (
          <button key={t} role="option" aria-selected={t === props.value} className={t === props.value ? "on" : ""} onClick={() => (props.onChange(t), close())}>
            <ThinkMeter level={t} />
            <span className="mm-main">
              <span className="mm-name">{THINKING_LABELS[t]}</span>
              <span className="mm-meta mono">{THINKING_HINTS[t]}</span>
            </span>
          </button>
        ))
      }
    </Menu>
  );
}

export function AgentAvatar({ agent, size = 18 }: { agent?: Pick<AgentDef, "avatar" | "name">; size?: number }) {
  const glyph = agent?.avatar.glyph || agent?.name.slice(0, 1).toUpperCase() || "◆";
  return (
    <span className="agent-av" style={{ width: size, height: size, fontSize: size * 0.55, background: agent?.avatar.color || "var(--ink)" }} aria-hidden="true">
      {glyph}
    </span>
  );
}

export function AgentPicker(props: { agents: AgentDef[]; value: string; onChange: (id: string) => void; onManage: () => void }) {
  const cur = props.agents.find((a) => a.id === props.value);
  return (
    <Menu
      title={cur ? `${cur.name}: ${cur.role}` : "The standard assistant"}
      button={
        <>
          {cur ? <AgentAvatar agent={cur} size={14} /> : <span className="sq" />}
          <span className="mono">{cur?.name ?? "Assistant"}</span>
        </>
      }
    >
      {(close) => (
        <>
          <button role="option" aria-selected={!cur} className={!cur ? "on" : ""} onClick={() => (props.onChange(""), close())}>
            <span className="sq" />
            <span className="mm-main">
              <span className="mm-name">Assistant</span>
              <span className="mm-meta mono">the standard assistant</span>
            </span>
          </button>
          {props.agents.map((a) => (
            <button key={a.id} role="option" aria-selected={a.id === props.value} className={a.id === props.value ? "on" : ""} onClick={() => (props.onChange(a.id), close())}>
              <AgentAvatar agent={a} />
              <span className="mm-main">
                <span className="mm-name">{a.name}</span>
                <span className="mm-meta mono">{a.role}</span>
              </span>
            </button>
          ))}
          <button className="mm-manage" onClick={() => (props.onManage(), close())}>
            <span className="mono">Manage agents…</span>
          </button>
        </>
      )}
    </Menu>
  );
}

const LEVEL_ORDER: PermissionLevel[] = ["readonly", "ask", "edits", "trusted", "full"];

/** The permission slider: how much the assistant may do without asking. The top stop needs the password. */
export function PermissionSlider({ onChange }: { onChange?: (level: PermissionLevel) => void }) {
  const [view, setView] = useState<PermissionView>();
  const [error, setError] = useState("");
  const [askFull, setAskFull] = useState(false);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.permissions().then(setView).catch((e) => setError((e as Error).message));
  }, []);
  const apply = (v: PermissionView) => (setView(v), onChange?.(v.level), window.dispatchEvent(new CustomEvent("enclave-permission", { detail: v.level })), setError(""), setAskFull(false), setPw(""), setPw2(""));
  const choose = async (level: PermissionLevel) => {
    if (!view) return;
    if (level === "full") return setAskFull(true), setError("");
    setAskFull(false);
    try {
      apply(await api.setPermission(level));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const unlock = async () => {
    setBusy(true);
    try {
      if (!view?.hasPassword) {
        if (pw !== pw2) throw new Error("The two passwords do not match.");
        await api.setPermissionPassword(pw);
      }
      apply(await api.setPermission("full", pw));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (!view) return <div className="perm-slider muted small">{error || "Loading…"}</div>;
  const idx = LEVEL_ORDER.indexOf(view.level);
  const info = view.levels.find((l) => l.id === view.level);
  return (
    <div className={`perm-slider${view.level === "full" ? " full" : ""}`}>
      <input
        type="range"
        min={0}
        max={4}
        step={1}
        value={idx}
        aria-label="Permission level"
        aria-valuetext={info?.label}
        onChange={(e) => void choose(LEVEL_ORDER[Number(e.target.value)])}
      />
      <div className="perm-stops mono" aria-hidden="true">
        {view.levels.map((l) => (
          <span key={l.id} className={l.id === view.level ? "on" : ""}>
            {l.id === "full" ? "🔒 " : ""}
            {l.label}
          </span>
        ))}
      </div>
      <p className="perm-text small">{info?.text}</p>
      {askFull && (
        <form className="perm-pw" onSubmit={(e) => (e.preventDefault(), void unlock())}>
          <span className="small">{view.hasPassword ? "Password for full access" : "Choose a password to unlock full access (6 or more characters)"}</span>
          <input type="password" autoFocus autoComplete="off" value={pw} onChange={(e) => setPw(e.target.value)} aria-label="Password" />
          {!view.hasPassword && <input type="password" autoComplete="off" placeholder="Again" value={pw2} onChange={(e) => setPw2(e.target.value)} aria-label="Password again" />}
          <div className="row" style={{ gap: 8 }}>
            <button type="submit" className="primary" disabled={busy || !pw}>
              Unlock
            </button>
            <button type="button" onClick={() => (setAskFull(false), setPw(""), setPw2(""), setError(""))}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {error && <p className="perm-err small" role="alert">{error}</p>}
    </div>
  );
}

/** Composer button that opens the slider; the label shows the level in force. */
export function PermissionPicker() {
  const [level, setLevel] = useState<PermissionLevel>("ask");
  useEffect(() => {
    api.permissions().then((v) => setLevel(v.level)).catch(() => {});
    const on = (e: Event) => setLevel((e as CustomEvent<PermissionLevel>).detail);
    window.addEventListener("enclave-permission", on);
    return () => window.removeEventListener("enclave-permission", on);
  }, []);
  const label = { readonly: "Read only", ask: "Ask first", edits: "Edit files", trusted: "Trusted", full: "Full access" }[level];
  return (
    <Menu right title={`Permissions: ${label}`} button={<span className={`mono${level === "full" ? " perm-full" : ""}`}>{label}</span>} foot="Applies at once, even to a run in progress.">
      {() => <PermissionSlider onChange={setLevel} />}
    </Menu>
  );
}

/** Settings: set, change or remove the password that unlocks full access. */
export function PermissionPassword() {
  const [has, setHas] = useState<boolean>();
  const [open, setOpen] = useState(false);
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [msg, setMsg] = useState("");
  useEffect(() => {
    api.permissions().then((v) => setHas(v.hasPassword)).catch(() => {});
  }, []);
  const run = async (f: () => Promise<PermissionView>, done: string) => {
    try {
      const v = await f();
      setHas(v.hasPassword);
      window.dispatchEvent(new CustomEvent("enclave-permission", { detail: v.level }));
      setMsg(done);
      setOpen(false);
      setCur("");
      setNext("");
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  if (has === undefined) return null;
  return (
    <div className="perm-pw-settings">
      <button onClick={() => (setOpen(!open), setMsg(""))}>{has ? "Change or remove password" : "Set a password for full access"}</button>
      {open && (
        <form className="perm-pw" onSubmit={(e) => (e.preventDefault(), void run(() => api.setPermissionPassword(next, has ? cur : undefined), "Password saved."))}>
          {has && <input type="password" autoComplete="off" placeholder="Current password" value={cur} onChange={(e) => setCur(e.target.value)} />}
          <input type="password" autoComplete="off" placeholder="New password (6 or more characters)" value={next} onChange={(e) => setNext(e.target.value)} />
          <div className="row" style={{ gap: 8 }}>
            <button type="submit" className="primary" disabled={!next || (has && !cur)}>
              Save
            </button>
            {has && (
              <button type="button" disabled={!cur} onClick={() => void run(() => api.clearPermissionPassword(cur), "Password removed. Full access is off.")}>
                Remove password
              </button>
            )}
          </div>
        </form>
      )}
      {msg && <p className="small muted">{msg}</p>}
    </div>
  );
}
