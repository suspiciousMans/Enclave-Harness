import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { AgentEvent, Part } from "./api";
import { Icon } from "./icons";

type Call = Extract<Part, { type: "tool_call" }>;
type Result = Extract<Part, { type: "tool_result" }>;

export interface SubStep {
  call: Call;
  result?: Result;
}

/** What the app knows about one running (or finished) subagent, built from the events of its run. */
export interface SubView {
  kind?: string;
  label?: string;
  task?: string;
  queued?: boolean;
  turns: number;
  status?: "running" | "done" | "stopped" | "error" | "limit";
  ms?: number;
  steps: SubStep[];
}

export type Subs = Record<string, SubView>;

/** Folds one engine event into the subagent views; events that are not about a subagent leave them as they are. */
export function applySubEvent(subs: Subs, e: AgentEvent): Subs {
  if (e.type === "subagent") {
    const prev = subs[e.id] ?? { turns: 0, steps: [] };
    const next: SubView = { ...prev };
    if (e.kind) next.kind = e.kind;
    if (e.label) next.label = e.label;
    if (e.task) next.task = e.task;
    if (e.queued !== undefined) next.queued = e.queued;
    if (e.turns !== undefined) next.turns = e.turns;
    if (e.phase === "start") next.status = "running";
    if (e.phase === "end") {
      next.status = e.status ?? "done";
      next.ms = e.ms;
      next.queued = false;
    }
    return { ...subs, [e.id]: next };
  }
  if ((e.type === "tool_call" || e.type === "tool_result" || e.type === "approval_required") && e.sub) {
    const prev = subs[e.sub] ?? { turns: 0, steps: [] };
    let steps = prev.steps;
    if (e.type === "tool_call") steps = [...steps, { call: { type: "tool_call", id: e.id, name: e.name, input: e.input } }];
    else if (e.type === "tool_result") steps = steps.map((s) => (s.call.id === e.id ? { ...s, result: { type: "tool_result", id: e.id, content: e.content, isError: e.isError } } : s));
    return { ...subs, [e.sub]: { ...prev, steps } };
  }
  return subs;
}

export interface SubContextValue {
  subs: Subs;
  /** Stops just this subagent; the run that started it carries on. */
  stop: (id: string) => void;
  /** Draws one tool call inside a subagent (with its permit when it is held). */
  renderStep: (call: Call, result?: Result) => ReactNode;
  pending: (id: string) => boolean;
}

export const SubagentContext = createContext<SubContextValue>({ subs: {}, stop: () => {}, renderStep: () => null, pending: () => false });

const KINDS: Record<string, string> = { explore: "Explore", research: "Research", review: "Review", general: "General" };
const kindName = (k?: string) => (k && (KINDS[k] ?? (k.startsWith("agent:") ? k.slice(6) : k))) || "Subagent";

/** The state of a subagent after a reload, when only the saved call and its result are left. */
function savedStatus(result?: Result): SubView["status"] {
  if (!result) return "running";
  if (result.isError) return "error";
  if (/was stopped by the person/.test(result.content)) return "stopped";
  if (/hit its limit/.test(result.content)) return "limit";
  if (/ failed after /.test(result.content)) return "error";
  return "done";
}

const STATUS_LABEL: Record<string, string> = { running: "working", done: "done", stopped: "stopped", error: "failed", limit: "limit hit" };

export function SubagentCard({ call, result }: { call: Call; result?: Result }) {
  const ctx = useContext(SubagentContext);
  const live = ctx.subs[call.id];
  const status = live?.status && (live.status !== "running" || !result) ? live.status : savedStatus(result);
  const running = status === "running";
  const held = ctx.pending(call.id) || !!live?.steps.some((s) => ctx.pending(s.call.id));
  const kind = live?.kind ?? String(call.input.type ?? "");
  const label = live?.label ?? String(call.input.label ?? "");
  const task = live?.task ?? String(call.input.task ?? "");
  const steps = live?.steps ?? [];
  // Open while it works (so a permit is never hidden), folded once it is done.
  const [open, setOpen] = useState(running);
  const wasRunning = useRef(running);
  const root = useRef<HTMLDivElement>(null);
  // A permit inside a folded or off-screen card must never be missed.
  useEffect(() => {
    if (held) root.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [held]);
  useEffect(() => {
    if (wasRunning.current && !running) setOpen(false);
    wasRunning.current = running;
  }, [running]);
  const openNow = open || held;
  const head = result ? result.content.split("\n\n")[0] : "";
  const report = result ? result.content.slice(head.length).trim() : "";
  const state = held ? "wait" : running ? "run" : status === "done" ? "ok" : status === "stopped" || status === "limit" ? "wait" : "err";
  return (
    <div ref={root} className={`tool subagent ${state}`}>
      <details open={openNow} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>
          <span className="sq" />
          <span className="tool-name mono">Subagent</span>
          <span className="sub-kind mono">{kindName(kind)}</span>
          {label && label !== kindName(kind) && <span className="tool-arg mono">{label}</span>}
          {!label || label === kindName(kind) ? <span className="tool-arg mono" /> : null}
          {steps.length > 0 && <span className="sub-count mono">{steps.length} call{steps.length === 1 ? "" : "s"}</span>}
          <span className="tool-state mono">{live?.queued && running ? "queued" : held ? "held" : running ? `working${live?.turns ? ` · ${live.turns}` : ""}` : STATUS_LABEL[status ?? "done"]}</span>
          {running && (
            <button
              className="sub-stop mono"
              title="Stop this subagent. The main assistant carries on without it."
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                ctx.stop(call.id);
              }}
            >
              <span aria-hidden="true">■</span> Stop
            </button>
          )}
          <Icon.Chevron />
        </summary>
        <div className="tool-body sub-body">
          {task && (
            <>
              <div className="label">Brief</div>
              <div className="sub-task">{task}</div>
            </>
          )}
          {steps.length > 0 && (
            <>
              <div className="label">Activity</div>
              <div className="sub-steps">{steps.map((s) => <div key={s.call.id}>{ctx.renderStep(s.call, s.result)}</div>)}</div>
            </>
          )}
          {result && (
            <>
              <div className="label">Report{head && status !== "done" ? ` · ${head.replace(/^Subagent "[^"]*" \([^)]*\) /, "")}` : ""}</div>
              <div className="md sub-report">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{report || head}</ReactMarkdown>
              </div>
            </>
          )}
        </div>
      </details>
    </div>
  );
}
