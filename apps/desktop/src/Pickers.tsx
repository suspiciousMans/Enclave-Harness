import { useEffect, useRef, useState, type ReactNode } from "react";
import { THINKING_LEVELS, type AgentDef, type ThinkingLevel } from "./api";

export const THINKING_LABELS: Record<ThinkingLevel, string> = { off: "Off", low: "Low", medium: "Medium", high: "High", max: "Max" };
const THINKING_HINTS: Record<ThinkingLevel, string> = {
  off: "Answer straight away",
  low: "A quick look before answering",
  medium: "Balanced",
  high: "Work it through carefully",
  max: "As much reasoning as the model allows",
};

/** A small dropdown in the composer bar, styled like the model switcher. */
function Menu(props: { button: ReactNode; title?: string; children: (close: () => void) => ReactNode; foot?: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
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
        <div className="model-menu" role="listbox">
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
