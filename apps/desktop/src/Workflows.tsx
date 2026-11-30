import { Splitter } from "./Splitter";
import { useCallback, useEffect, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { api, type AgentDef, type Info, type RunBrief, type StepKind, type StepStatus, type Workflow, type WorkflowRun, type WorkflowStep, type WorkflowTrigger } from "./api";
import { download, readJsonFile } from "./Agents";
import { Icon } from "./icons";
import { Anim } from "./Working";

const KINDS: { kind: StepKind; label: string; hint: string; mark: string }[] = [
  { kind: "agent", label: "Ask an agent", hint: "An agent does a piece of work and replies", mark: "A" },
  { kind: "tool", label: "Use a tool", hint: "Run one tool with set inputs", mark: "T" },
  { kind: "branch", label: "Check", hint: "Go one way or another depending on a value", mark: "?" },
  { kind: "approval", label: "Ask me first", hint: "Pause until you approve", mark: "!" },
  { kind: "save", label: "Save a file", hint: "Write text to a file in the workspace", mark: "S" },
  { kind: "notify", label: "Notify me", hint: "Show a notification", mark: "N" },
];
const KIND = Object.fromEntries(KINDS.map((k) => [k.kind, k])) as Record<StepKind, (typeof KINDS)[number]>;
const TRIGGERS: { kind: WorkflowTrigger["kind"]; label: string }[] = [
  { kind: "manual", label: "When I run it" },
  { kind: "schedule", label: "On a schedule" },
  { kind: "folder", label: "When a file arrives" },
  { kind: "email", label: "When an email arrives" },
  { kind: "hook", label: "From a local hook" },
];
const OPS: { op: NonNullable<WorkflowStep["when"]>["op"]; label: string; arg: boolean }[] = [
  { op: "not_empty", label: "is not empty", arg: false },
  { op: "empty", label: "is empty", arg: false },
  { op: "contains", label: "contains", arg: true },
  { op: "not_contains", label: "does not contain", arg: true },
  { op: "equals", label: "equals", arg: true },
  { op: "matches", label: "matches pattern", arg: true },
];
const STATUS_LABEL: Record<StepStatus | RunBrief["status"], string> = {
  pending: "waiting to start",
  running: "running",
  done: "done",
  failed: "failed",
  skipped: "skipped",
  waiting: "needs you",
  stopped: "stopped",
};

function newStep(kind: StepKind, steps: WorkflowStep[]): WorkflowStep {
  let n = steps.length + 1;
  while (steps.some((s) => s.id === `${kind}${n}`)) n++;
  const id = `${kind}${n}`;
  const base: WorkflowStep = { id, kind, name: KIND[kind].label };
  if (kind === "agent") return { ...base, prompt: "" };
  if (kind === "tool") return { ...base, tool: "", input: {} };
  if (kind === "branch") return { ...base, when: { value: "{{last}}", op: "not_empty" }, then: "next", else: "end" };
  if (kind === "save") return { ...base, path: "output/{{date}}.md", content: "{{last}}" };
  return { ...base, message: kind === "approval" ? "Carry on?" : "{{last}}" };
}
const ago = (iso?: string) => {
  if (!iso) return "";
  const s = (Date.now() - Date.parse(iso)) / 1000;
  return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(iso).toLocaleDateString();
};

/** The Workflows screen: a list of workflows, the step pipeline (or canvas) editor, and live runs. */
export function WorkflowsView(props: { info: Info; agents: AgentDef[]; liveRun?: RunBrief; onOpenChat: (session: string) => void }) {
  const [list, setList] = useState<Workflow[]>([]);
  const [starters, setStarters] = useState<Partial<Workflow>[]>([]);
  const [sel, setSel] = useState<string>();
  const [err, setErr] = useState("");
  const importer = useRef<HTMLInputElement>(null);
  const load = useCallback(() => api.workflows().then((l) => (setList(l), l)), []);
  useEffect(() => {
    load().catch((e) => setErr((e as Error).message));
    api.workflowStarters().then(setStarters).catch(() => {});
  }, [load]);
  useEffect(() => {
    if (props.liveRun) load().catch(() => {});
  }, [props.liveRun, load]);
  const run = async (fn: () => Promise<unknown>) => {
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const create = (raw: Partial<Workflow> & { starter?: number }) => run(async () => (setSel((await api.createWorkflow(raw)).id), await load()));

  return (
    <div className="page two-col">
      <Splitter cssVar="--page-side-w" pane="left" fallback={320} min={240} max={() => Math.min(520, window.innerWidth - 480)} label="Resize list" className="page-split" />
      <aside className="page-side">
        <div className="page-title">
          <h2>Workflows</h2>
          <p className="muted small">Steps that run in order: agents, tools, checks and your approvals. Start them yourself, on a schedule, or when a file or email arrives.</p>
        </div>
        <div className="side-actions">
          <button className="btn primary block" onClick={() => create({ name: "New workflow", trigger: { kind: "manual" }, steps: [newStep("agent", [])], enabled: true })}>
            <Icon.Plus /> New workflow
          </button>
          <button className="btn ghost block" onClick={() => importer.current?.click()}>
            Import from a file
          </button>
          <input
            ref={importer}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) run(async () => (setSel((await api.importWorkflow(await readJsonFile(f))).id), await load()));
            }}
          />
        </div>
        {!!list.length && <div className="label rule-top">Yours</div>}
        <div className="ruled">
          {list.map((w) => (
            <button key={w.id} className={`skill-row wf-row ${sel === w.id ? "active" : ""} ${w.enabled ? "" : "off"}`} onClick={() => setSel(w.id)}>
              <span className="grow">
                <span className="ar-name">{w.name}</span>
                <span className="ar-role muted mono">{w.when}</span>
              </span>
              {w.lastRun && <span className={`run-dot ${w.lastRun.status}`} title={`Last run ${STATUS_LABEL[w.lastRun.status]}, ${ago(w.lastRun.startedAt)}`} />}
            </button>
          ))}
        </div>
      </aside>
      <section className="page-main">
        {err && <div className="notice">{err}</div>}
        {sel && list.some((w) => w.id === sel) ? (
          <WorkflowEditor
            key={sel}
            wf={list.find((w) => w.id === sel)!}
            info={props.info}
            agents={props.agents}
            liveRun={props.liveRun?.workflow === sel ? props.liveRun : undefined}
            onSaved={load}
            onDelete={() => run(async () => (await api.deleteWorkflow(sel), setSel(undefined), await load()))}
            onOpenChat={props.onOpenChat}
            onError={setErr}
          />
        ) : (
          <div className="agent-gallery">
            <div className="label">Start from</div>
            <h2 className="gallery-head">Pick a starter, then change the steps.</h2>
            <div className="gallery">
              {starters.map((s, i) => (
                <button key={i} className="gallery-card" onClick={() => create({ starter: i })}>
                  <span className="wf-marks">
                    {(s.steps ?? []).map((st) => (
                      <span key={st.id} className={`step-mark ${st.kind}`}>
                        {KIND[st.kind].mark}
                      </span>
                    ))}
                  </span>
                  <span className="gc-name">{s.name}</span>
                  <span className="gc-role muted small">{s.description}</span>
                  <span className="gc-meta mono">{TRIGGERS.find((t) => t.kind === s.trigger?.kind)?.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

function WorkflowEditor(props: {
  wf: Workflow;
  info: Info;
  agents: AgentDef[];
  liveRun?: RunBrief;
  onSaved: () => Promise<unknown>;
  onDelete: () => void;
  onOpenChat: (session: string) => void;
  onError: (m: string) => void;
}) {
  const [w, setW] = useState<Workflow>(props.wf);
  const [dirty, setDirty] = useState(false);
  const [mode, setMode] = useState<"pipeline" | "canvas">(() => (localStorage.getItem("enclave-wf-mode") as "canvas") || "pipeline");
  const [open, setOpen] = useState<string>();
  const [msg, setMsg] = useState("");
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [runs, setRuns] = useState<RunBrief[]>([]);
  const [runSel, setRunSel] = useState<string>();
  const [confirmDel, setConfirmDel] = useState(false);
  const loadRuns = useCallback(() => api.workflowRuns(props.wf.id).then(setRuns).catch(() => {}), [props.wf.id]);
  useEffect(() => {
    loadRuns();
  }, [loadRuns]);
  useEffect(() => {
    const r = props.liveRun;
    if (!r) return;
    setRuns((rs) => [r, ...rs.filter((x) => x.id !== r.id)]);
  }, [props.liveRun]);
  useEffect(() => {
    if (!dirty) setW(props.wf);
  }, [props.wf]); // eslint-disable-line react-hooks/exhaustive-deps

  const change = (patch: Partial<Workflow>) => (setW((x) => ({ ...x, ...patch })), setDirty(true), setMsg(""));
  const setStep = (id: string, patch: Partial<WorkflowStep>) => change({ steps: w.steps.map((s) => (s.id === id ? { ...s, ...patch } : s)) });
  const addStep = (kind: StepKind, at: number) => {
    const s = newStep(kind, w.steps);
    const steps = [...w.steps];
    steps.splice(at, 0, s);
    change({ steps });
    setOpen(s.id);
  };
  const move = (i: number, d: -1 | 1) => {
    const steps = [...w.steps];
    const j = i + d;
    if (j < 0 || j >= steps.length) return;
    [steps[i], steps[j]] = [steps[j], steps[i]];
    change({ steps });
  };
  const remove = (id: string) => change({ steps: w.steps.filter((s) => s.id !== id).map((s) => (s.kind === "branch" ? { ...s, then: s.then === id ? "next" : s.then, else: s.else === id ? "next" : s.else } : s)) });
  const save = async () => {
    try {
      await api.updateWorkflow(w.id, w);
      setDirty(false);
      await props.onSaved();
      setMsg("Saved");
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const start = async () => {
    try {
      if (dirty) await save();
      const r = await api.runWorkflow(w.id, inputs);
      setRuns((rs) => [r, ...rs.filter((x) => x.id !== r.id)]);
      setRunSel(r.id);
    } catch (e) {
      props.onError((e as Error).message);
    }
  };
  const latest = runs.find((r) => r.id === runSel) ?? runs[0];
  const statusOf = (id: string) => latest?.steps.find((s) => s.id === id)?.status;

  return (
    <div className="wf-editor">
      <div className="ae-head">
        <div className="grow">
          <div className="label">Workflow · version {w.version}</div>
          <input className="title-input" value={w.name} onChange={(e) => change({ name: e.target.value })} aria-label="Name" />
          <input className="input bare muted" value={w.description ?? ""} onChange={(e) => change({ description: e.target.value })} placeholder="What it does, in a sentence" aria-label="Description" />
        </div>
        <button className={`switch-btn ${w.enabled ? "on" : ""}`} onClick={() => change({ enabled: !w.enabled })} title={w.enabled ? "Turned on: its trigger can start it" : "Turned off: only you can start it"}>
          <span className={`switch ${w.enabled ? "on" : ""}`} aria-hidden="true" /> {w.enabled ? "On" : "Off"}
        </button>
      </div>
      <div className="detail-actions">
        <button className="btn ghost" onClick={async () => download(`${w.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.workflow.json`, await api.exportWorkflow(w.id))}>
          Export
        </button>
        {confirmDel ? (
          <button className="btn danger" onClick={props.onDelete}>
            Delete for good
          </button>
        ) : (
          <button className="btn ghost danger" onClick={() => setConfirmDel(true)}>
            Delete
          </button>
        )}
        <div className="spacer" />
        <div className="seg">
          {(["pipeline", "canvas"] as const).map((m) => (
            <button key={m} className={mode === m ? "on" : ""} onClick={() => (setMode(m), localStorage.setItem("enclave-wf-mode", m))}>
              {m === "pipeline" ? "Steps" : "Canvas"}
            </button>
          ))}
        </div>
      </div>

      <TriggerEditor wf={w} onChange={(trigger) => change({ trigger })} />

      <section className="ae-section">
        <h3>Inputs</h3>
        <p className="muted small">
          Asked for when you run it by hand. Use them in steps as <span className="mono">{"{{input.name}}"}</span>.
        </p>
        {w.inputs.map((inp, i) => (
          <div key={i} className="input-row">
            <input className="input mono" value={inp.name} onChange={(e) => change({ inputs: w.inputs.map((x, j) => (j === i ? { ...x, name: e.target.value.replace(/[^a-z0-9_]/gi, "") } : x)) })} placeholder="name" />
            <input className="input" value={inp.label ?? ""} onChange={(e) => change({ inputs: w.inputs.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} placeholder="Label" />
            <button className="icon-btn" title="Remove" onClick={() => change({ inputs: w.inputs.filter((_, j) => j !== i) })}>
              <Icon.X />
            </button>
          </div>
        ))}
        <button className="link-btn small" onClick={() => change({ inputs: [...w.inputs, { name: `input${w.inputs.length + 1}` }] })}>
          + Add an input
        </button>
      </section>

      <section className="ae-section">
        <h3>Steps</h3>
        {mode === "pipeline" ? (
          <div className="pipeline">
            <AddStep onAdd={(k) => addStep(k, 0)} />
            {w.steps.map((s, i) => (
              <div key={s.id} className="pipe-item">
                <StepCard
                  step={s}
                  index={i}
                  steps={w.steps}
                  info={props.info}
                  agents={props.agents}
                  status={statusOf(s.id)}
                  open={open === s.id}
                  onToggle={() => setOpen(open === s.id ? undefined : s.id)}
                  onChange={(p) => setStep(s.id, p)}
                  onUp={() => move(i, -1)}
                  onDown={() => move(i, 1)}
                  onRemove={() => remove(s.id)}
                />
                <AddStep onAdd={(k) => addStep(k, i + 1)} />
              </div>
            ))}
          </div>
        ) : (
          <Canvas
            wf={w}
            agents={props.agents}
            statusOf={statusOf}
            selected={open}
            onSelect={setOpen}
            onMove={(layout) => change({ layout })}
            onAdd={(k) => addStep(k, w.steps.length)}
          />
        )}
        {mode === "canvas" && open && w.steps.some((s) => s.id === open) && (
          <div className="canvas-detail">
            {(() => {
              const i = w.steps.findIndex((s) => s.id === open);
              const s = w.steps[i];
              return (
                <StepCard
                  step={s}
                  index={i}
                  steps={w.steps}
                  info={props.info}
                  agents={props.agents}
                  status={statusOf(s.id)}
                  open
                  onToggle={() => setOpen(undefined)}
                  onChange={(p) => setStep(s.id, p)}
                  onUp={() => move(i, -1)}
                  onDown={() => move(i, 1)}
                  onRemove={() => (remove(s.id), setOpen(undefined))}
                />
              );
            })()}
          </div>
        )}
      </section>

      <div className="ae-save">
        <span className="muted small">{dirty ? "Unsaved changes" : msg}</span>
        <button className="btn ghost" disabled={!dirty} onClick={() => (setW(props.wf), setDirty(false))}>
          Discard
        </button>
        <button className="btn ghost" disabled={!dirty} onClick={save}>
          Save
        </button>
      </div>

      <section className="ae-section run-panel">
        <h3>Run</h3>
        {w.inputs.map((inp) => (
          <label key={inp.name} className="fieldset">
            <span className="label">{inp.label || inp.name}</span>
            <input className="input" value={inputs[inp.name] ?? inp.default ?? ""} onChange={(e) => setInputs((x) => ({ ...x, [inp.name]: e.target.value }))} />
          </label>
        ))}
        <div>
          <button className="btn primary" onClick={start} disabled={!w.steps.length}>
            Run now <Icon.ArrowRight />
          </button>
        </div>
        {latest && <RunView wf={w} run={latest} runs={runs} onPick={setRunSel} onChanged={loadRuns} onOpenChat={props.onOpenChat} onError={props.onError} />}
      </section>
    </div>
  );
}

function AddStep(props: { onAdd: (k: StepKind) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`add-step ${open ? "open" : ""}`}>
      <span className="pipe-line" />
      {open ? (
        <div className="add-menu">
          {KINDS.map((k) => (
            <button key={k.kind} className="chip" title={k.hint} onClick={() => (props.onAdd(k.kind), setOpen(false))}>
              <span className={`step-mark ${k.kind}`}>{k.mark}</span> {k.label}
            </button>
          ))}
          <button className="icon-btn" onClick={() => setOpen(false)} title="Close">
            <Icon.X />
          </button>
        </div>
      ) : (
        <button className="add-btn" title="Add a step here" onClick={() => setOpen(true)}>
          <Icon.Plus />
        </button>
      )}
    </div>
  );
}

function stepSummary(s: WorkflowStep, agents: AgentDef[]) {
  switch (s.kind) {
    case "agent":
      return `${agents.find((a) => a.id === s.agent)?.name ?? "Assistant"}: ${s.prompt || "no instructions yet"}`;
    case "tool":
      return s.tool || "no tool picked";
    case "branch":
      return `if ${s.when?.value} ${OPS.find((o) => o.op === s.when?.op)?.label} ${s.when?.arg ?? ""} → ${s.then} / else ${s.else}`;
    case "save":
      return `${s.append ? "add to" : "write"} ${s.path}`;
    default:
      return s.message ?? "";
  }
}

function StepCard(props: {
  step: WorkflowStep;
  index: number;
  steps: WorkflowStep[];
  info: Info;
  agents: AgentDef[];
  status?: StepStatus;
  open: boolean;
  onToggle: () => void;
  onChange: (p: Partial<WorkflowStep>) => void;
  onUp: () => void;
  onDown: () => void;
  onRemove: () => void;
}) {
  const s = props.step;
  const k = KIND[s.kind];
  const targets = [{ id: "next", name: "the next step" }, { id: "end", name: "stop here" }, ...props.steps.filter((x) => x.id !== s.id).map((x) => ({ id: x.id, name: x.name || x.id }))];
  const [inputText, setInputText] = useState(() => JSON.stringify(s.input ?? {}, null, 2));
  const [inputErr, setInputErr] = useState(false);
  return (
    <div className={`step-card ${s.kind} ${props.status ?? ""} ${props.open ? "open" : ""}`}>
      <div className="step-head" onClick={props.onToggle}>
        <span className="mono idx">{String(props.index + 1).padStart(2, "0")}</span>
        <span className={`step-mark ${s.kind}`}>{k.mark}</span>
        <span className="grow">
          <span className="step-name">{s.name || k.label}</span>
          <span className="step-sum muted small">{stepSummary(s, props.agents)}</span>
        </span>
        {props.status && (
          <span className={`tag run-${props.status}`}>
            {props.status === "running" && <Anim />} {STATUS_LABEL[props.status]}
          </span>
        )}
        <span className="step-tools" onClick={(e) => e.stopPropagation()}>
          <button className="icon-btn" title="Move up" onClick={props.onUp}>
            ↑
          </button>
          <button className="icon-btn" title="Move down" onClick={props.onDown}>
            ↓
          </button>
          <button className="icon-btn" title="Remove step" onClick={props.onRemove}>
            <Icon.Trash />
          </button>
        </span>
      </div>
      {props.open && (
        <div className="step-body">
          <div className="ae-grid">
            <label className="fieldset">
              <span className="label">Name</span>
              <input className="input" value={s.name ?? ""} onChange={(e) => props.onChange({ name: e.target.value })} />
            </label>
            <label className="fieldset">
              <span className="label">Step id</span>
              <input className="input mono" value={s.id} disabled title={`Use its output as {{steps.${s.id}.output}}`} />
            </label>
          </div>
          {s.kind === "agent" && (
            <>
              <div className="ae-grid">
                <label className="fieldset">
                  <span className="label">Agent</span>
                  <select className="input" value={s.agent ?? ""} onChange={(e) => props.onChange({ agent: e.target.value || undefined })}>
                    <option value="">The standard assistant</option>
                    {props.agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="fieldset">
                  <span className="label">Model</span>
                  <select className="input" value={s.model ?? ""} onChange={(e) => props.onChange({ model: e.target.value || undefined })}>
                    <option value="">The agent's or the default</option>
                    {props.info.models.map((m) => (
                      <option key={m.ref} value={m.ref}>
                        {m.label ?? m.ref}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="fieldset">
                <span className="label">Instructions</span>
                <textarea className="input" rows={4} value={s.prompt ?? ""} onChange={(e) => props.onChange({ prompt: e.target.value })} />
              </label>
            </>
          )}
          {s.kind === "tool" && (
            <>
              <label className="fieldset">
                <span className="label">Tool</span>
                <select className="input mono" value={s.tool ?? ""} onChange={(e) => props.onChange({ tool: e.target.value })}>
                  <option value="">Pick a tool</option>
                  {props.info.tools.map((t) => (
                    <option key={t.name} value={t.name}>
                      {t.name} ({t.policy === "ask" ? "asks first" : t.policy})
                    </option>
                  ))}
                </select>
              </label>
              <label className="fieldset">
                <span className="label">Inputs, as JSON</span>
                <textarea
                  className={`input mono ${inputErr ? "bad" : ""}`}
                  rows={4}
                  value={inputText}
                  onChange={(e) => {
                    setInputText(e.target.value);
                    try {
                      props.onChange({ input: JSON.parse(e.target.value || "{}") });
                      setInputErr(false);
                    } catch {
                      setInputErr(true);
                    }
                  }}
                />
              </label>
              <p className="muted small">Tools that ask first will pause the run until you approve.</p>
            </>
          )}
          {s.kind === "branch" && s.when && (
            <>
              <div className="ae-grid three">
                <label className="fieldset">
                  <span className="label">If</span>
                  <input className="input mono" value={s.when.value} onChange={(e) => props.onChange({ when: { ...s.when!, value: e.target.value } })} />
                </label>
                <label className="fieldset">
                  <span className="label">Test</span>
                  <select className="input" value={s.when.op} onChange={(e) => props.onChange({ when: { ...s.when!, op: e.target.value as NonNullable<WorkflowStep["when"]>["op"] } })}>
                    {OPS.map((o) => (
                      <option key={o.op} value={o.op}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                {OPS.find((o) => o.op === s.when!.op)?.arg && (
                  <label className="fieldset">
                    <span className="label">Value</span>
                    <input className="input mono" value={s.when.arg ?? ""} onChange={(e) => props.onChange({ when: { ...s.when!, arg: e.target.value } })} />
                  </label>
                )}
              </div>
              <div className="ae-grid">
                {(["then", "else"] as const).map((f) => (
                  <label key={f} className="fieldset">
                    <span className="label">{f === "then" ? "If yes, go to" : "If no, go to"}</span>
                    <select className="input" value={s[f] ?? "next"} onChange={(e) => props.onChange({ [f]: e.target.value })}>
                      {targets.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
            </>
          )}
          {(s.kind === "approval" || s.kind === "notify") && (
            <label className="fieldset">
              <span className="label">{s.kind === "approval" ? "What to ask" : "Message"}</span>
              <textarea className="input" rows={3} value={s.message ?? ""} onChange={(e) => props.onChange({ message: e.target.value })} />
            </label>
          )}
          {s.kind === "save" && (
            <>
              <label className="fieldset">
                <span className="label">File in the workspace</span>
                <input className="input mono" value={s.path ?? ""} onChange={(e) => props.onChange({ path: e.target.value })} />
              </label>
              <label className="fieldset">
                <span className="label">Text</span>
                <textarea className="input mono" rows={3} value={s.content ?? ""} onChange={(e) => props.onChange({ content: e.target.value })} />
              </label>
              <label className="check">
                <input type="checkbox" checked={!!s.append} onChange={(e) => props.onChange({ append: e.target.checked })} /> Add to the end instead of replacing
              </label>
            </>
          )}
          <p className="muted small mono">
            {"{{last}}"} · {"{{steps.<id>.output}}"} · {"{{input.<name>}}"} · {"{{trigger.file}}"} · {"{{date}}"}
          </p>
        </div>
      )}
    </div>
  );
}

function TriggerEditor(props: { wf: Workflow; onChange: (t: WorkflowTrigger) => void }) {
  const t = props.wf.trigger;
  const [check, setCheck] = useState<{ ok: boolean; when?: string; next?: string[]; error?: string }>();
  const [showToken, setShowToken] = useState(false);
  useEffect(() => {
    if (t.kind !== "schedule" || !t.schedule.trim()) return setCheck(undefined);
    const h = setTimeout(() => api.checkSchedule(t.schedule).then(setCheck).catch(() => {}), 300);
    return () => clearTimeout(h);
  }, [t]);
  const pick = (kind: WorkflowTrigger["kind"]) =>
    props.onChange(
      kind === "schedule" ? { kind, schedule: "weekdays 9:00" } : kind === "folder" ? { kind, path: "incoming" } : kind === "email" ? { kind, folder: "INBOX" } : kind === "hook" ? { kind } : { kind: "manual" },
    );
  const hookUrl = api.rawUrl(`/hooks/${props.wf.id}`);
  return (
    <section className="ae-section">
      <h3>Starts</h3>
      <div className="seg wrap">
        {TRIGGERS.map((x) => (
          <button key={x.kind} className={t.kind === x.kind ? "on" : ""} onClick={() => t.kind !== x.kind && pick(x.kind)}>
            {x.label}
          </button>
        ))}
      </div>
      {t.kind === "schedule" && (
        <label className="fieldset">
          <span className="label">When</span>
          <input className="input" value={t.schedule} onChange={(e) => props.onChange({ ...t, schedule: e.target.value })} placeholder="weekdays 8:30, daily 09:00, every 30m" />
          <span className={`small mono ${check && !check.ok ? "warn-text" : "muted"}`}>{check ? (check.ok ? `${check.when}${check.next?.[0] ? ` · next ${new Date(check.next[0]).toLocaleString()}` : ""}` : check.error) : ""}</span>
        </label>
      )}
      {t.kind === "folder" && (
        <div className="ae-grid">
          <label className="fieldset">
            <span className="label">Folder, inside the workspace</span>
            <input className="input mono" value={t.path} onChange={(e) => props.onChange({ ...t, path: e.target.value })} />
          </label>
          <label className="fieldset">
            <span className="label">Only files like</span>
            <input className="input mono" value={t.pattern ?? ""} onChange={(e) => props.onChange({ ...t, pattern: e.target.value || undefined })} placeholder="*.pdf" />
          </label>
        </div>
      )}
      {t.kind === "email" && (
        <div className="ae-grid three">
          <label className="fieldset">
            <span className="label">Mail folder</span>
            <input className="input mono" value={t.folder ?? ""} onChange={(e) => props.onChange({ ...t, folder: e.target.value || undefined })} placeholder="INBOX" />
          </label>
          <label className="fieldset">
            <span className="label">From contains</span>
            <input className="input" value={t.from ?? ""} onChange={(e) => props.onChange({ ...t, from: e.target.value || undefined })} />
          </label>
          <label className="fieldset">
            <span className="label">Subject contains</span>
            <input className="input" value={t.subject ?? ""} onChange={(e) => props.onChange({ ...t, subject: e.target.value || undefined })} />
          </label>
        </div>
      )}
      {t.kind === "hook" && (
        <div className="hook-box">
          <p className="muted small">Other programs on this computer can start it with a POST. The JSON body fields become inputs. Only this computer can reach it.</p>
          <code className="mono small">
            curl -X POST {hookUrl} -H "Authorization: Bearer {showToken ? t.token ?? "(save first)" : "••••••••"}" -d '{"{"}"topic":"…"{"}"}'
          </code>
          <button className="link-btn small" onClick={() => setShowToken(!showToken)}>
            {showToken ? "Hide token" : "Show token"}
          </button>
        </div>
      )}
      {t.kind !== "manual" && !props.wf.enabled && <p className="warn-text small">Turn the workflow on for this to start it.</p>}
    </section>
  );
}

function RunView(props: { wf: Workflow; run: RunBrief; runs: RunBrief[]; onPick: (id: string) => void; onChanged: () => void; onOpenChat: (s: string) => void; onError: (m: string) => void }) {
  const r = props.run;
  const [full, setFull] = useState<WorkflowRun>();
  useEffect(() => {
    api.workflowRun(props.wf.id, r.id).then(setFull).catch(() => {});
  }, [props.wf.id, r.id, r.status, r.steps.map((s) => s.status).join()]); // eslint-disable-line react-hooks/exhaustive-deps
  const act = (fn: () => Promise<unknown>) => fn().then(props.onChanged).catch((e) => props.onError((e as Error).message));
  const steps = full?.steps ?? r.steps;
  return (
    <div className="run-view">
      <div className="run-head">
        <select className="input small" value={r.id} onChange={(e) => props.onPick(e.target.value)}>
          {props.runs.map((x) => (
            <option key={x.id} value={x.id}>
              {new Date(x.startedAt).toLocaleString()} · {STATUS_LABEL[x.status]} · {x.trigger.kind}
            </option>
          ))}
        </select>
        <span className={`tag run-${r.status}`}>
          {r.status === "running" && <Anim />} {STATUS_LABEL[r.status]}
        </span>
        <div className="spacer" />
        {(r.status === "running" || r.status === "waiting") && (
          <button className="btn ghost small" onClick={() => act(() => api.stopRun(props.wf.id, r.id))}>
            Stop
          </button>
        )}
        {(r.status === "done" || r.status === "failed" || r.status === "stopped") && (
          <button className="btn ghost small" onClick={() => act(() => api.rerun(props.wf.id, r.id))}>
            Run again with the same inputs
          </button>
        )}
      </div>
      {r.error && <div className="notice">{r.error}</div>}
      {r.pending && (
        <div className="approval-box">
          <div className="label">{r.pending.kind === "tool" ? `Allow ${r.pending.tool}?` : "Needs your approval"}</div>
          <pre className="small">{r.pending.message}</pre>
          {r.pending.input && <pre className="mono small">{JSON.stringify(r.pending.input, null, 2)}</pre>}
          <div className="detail-actions">
            <button className="btn primary" onClick={() => act(() => api.answerRun(props.wf.id, r.id, true))}>
              Approve
            </button>
            <button className="btn ghost" onClick={() => act(() => api.answerRun(props.wf.id, r.id, false))}>
              Decline
            </button>
          </div>
        </div>
      )}
      <div className="ruled">
        {steps.map((s) => {
          const def = props.wf.steps.find((x) => x.id === s.id);
          return (
            <details key={s.id} className={`run-step ${s.status}`}>
              <summary>
                <span className={`step-mark ${def?.kind ?? "agent"}`}>{def ? KIND[def.kind].mark : "·"}</span>
                <span className="grow">{def?.name || s.id}</span>
                <span className={`tag run-${s.status}`}>{STATUS_LABEL[s.status]}</span>
                {s.startedAt && s.endedAt && <span className="muted small mono">{((Date.parse(s.endedAt) - Date.parse(s.startedAt)) / 1000).toFixed(1)}s</span>}
              </summary>
              {s.error && <div className="warn-text small">{s.error}</div>}
              {s.output && <pre className="run-out small">{s.output}</pre>}
              {s.session && (
                <button className="link-btn small" onClick={() => props.onOpenChat(s.session!)}>
                  Open the full conversation
                </button>
              )}
            </details>
          );
        })}
      </div>
    </div>
  );
}

/* ---------- Canvas: the same workflow as boxes and arrows you can drag around ---------- */

const NODE_W = 220;
const NODE_H = 64;

function Canvas(props: {
  wf: Workflow;
  agents: AgentDef[];
  statusOf: (id: string) => StepStatus | undefined;
  selected?: string;
  onSelect: (id?: string) => void;
  onMove: (layout: Record<string, { x: number; y: number }>) => void;
  onAdd: (k: StepKind) => void;
}) {
  const steps = props.wf.steps;
  const pos = (id: string, i: number) => props.wf.layout?.[id] ?? { x: 40 + (i % 2) * 40, y: 30 + i * (NODE_H + 46) };
  const drag = useRef<{ id: string; dx: number; dy: number; moved: boolean } | undefined>(undefined);
  const svg = useRef<SVGSVGElement>(null);
  const [live, setLive] = useState<Record<string, { x: number; y: number }>>();
  const at = (id: string, i: number) => live?.[id] ?? pos(id, i);
  const all = Object.fromEntries(steps.map((s, i) => [s.id, at(s.id, i)]));
  const height = Math.max(320, ...Object.values(all).map((p) => p.y + NODE_H + 40));
  const width = Math.max(640, ...Object.values(all).map((p) => p.x + NODE_W + 40));

  const point = (e: RPointerEvent) => {
    const r = svg.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const down = (e: RPointerEvent, id: string) => {
    const p = point(e);
    const n = all[id];
    drag.current = { id, dx: p.x - n.x, dy: p.y - n.y, moved: false };
    (e.target as Element).setPointerCapture?.(e.pointerId);
  };
  const moveP = (e: RPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = point(e);
    d.moved = true;
    setLive({ ...all, [d.id]: { x: Math.max(0, Math.round((p.x - d.dx) / 10) * 10), y: Math.max(0, Math.round((p.y - d.dy) / 10) * 10) } });
  };
  const up = () => {
    const d = drag.current;
    drag.current = undefined;
    if (!d) return;
    if (d.moved && live) props.onMove(live);
    else props.onSelect(props.selected === d.id ? undefined : d.id);
    setLive(undefined);
  };

  type Edge = { from: string; to: string; label?: string; skip?: boolean };
  const edges: Edge[] = [];
  steps.forEach((s, i) => {
    const next = steps[i + 1]?.id;
    if (s.kind === "branch") {
      for (const [f, label] of [["then", "yes"], ["else", "no"]] as const) {
        const t = s[f] ?? "next";
        const to = t === "next" ? next : t === "end" ? "__end" : t;
        if (to) edges.push({ from: s.id, to, label, skip: to !== next });
      }
    } else edges.push({ from: s.id, to: next ?? "__end" });
  });
  const last = steps.length ? Object.values(all).reduce((m, p) => (p.y > m.y ? p : m), { x: 40, y: 0 }) : { x: 40, y: 0 };
  const endPos = props.wf.layout?.__end ?? { x: last.x + NODE_W / 2 - 40, y: last.y + NODE_H + 50 };
  const nodePos = (id: string) => (id === "__end" ? { x: endPos.x - NODE_W / 2 + 40, y: endPos.y, end: true } : { ...all[id], end: false });

  return (
    <div className="canvas-wrap">
      <div className="canvas-tools">
        {KINDS.map((k) => (
          <button key={k.kind} className="chip" title={k.hint} onClick={() => props.onAdd(k.kind)}>
            <span className={`step-mark ${k.kind}`}>{k.mark}</span> {k.label}
          </button>
        ))}
      </div>
      <div className="canvas-scroll">
        <svg ref={svg} className="canvas" width={width} height={Math.max(height, endPos.y + 60)} onPointerMove={moveP} onPointerUp={up} onPointerLeave={up} onClick={(e) => e.target === svg.current && props.onSelect(undefined)}>
          <defs>
            <pattern id="grid" width="20" height="20" patternUnits="userSpaceOnUse">
              <path d="M20 0H0V20" fill="none" className="grid-line" />
            </pattern>
            <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0 0L10 5L0 10z" className="edge-head" />
            </marker>
          </defs>
          <rect width="100%" height="100%" fill="url(#grid)" />
          {edges.map((e, i) => {
            const a = nodePos(e.from);
            const b = nodePos(e.to);
            if (!a || !b || a.x === undefined || b.x === undefined) return null;
            const x1 = a.x + NODE_W / 2 + (e.label === "yes" ? -40 : e.label === "no" ? 40 : 0);
            const y1 = a.y + NODE_H;
            const x2 = b.end ? b.x + NODE_W / 2 : b.x + NODE_W / 2;
            const y2 = b.y;
            const back = y2 <= y1;
            const d = back || e.skip ? `M${x1} ${y1} C ${x1 + 160} ${y1 + 60}, ${x2 + 160} ${y2 - 60}, ${x2} ${y2}` : `M${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`;
            return (
              <g key={i} className={`edge ${e.label ?? ""}`}>
                <path d={d} markerEnd="url(#arrow)" />
                {e.label && (
                  <text x={x1 + (e.label === "yes" ? -8 : 8)} y={y1 + 16} textAnchor={e.label === "yes" ? "end" : "start"} className="edge-label mono">
                    {e.label}
                  </text>
                )}
              </g>
            );
          })}
          {steps.map((s) => {
            const p = all[s.id];
            const st = props.statusOf(s.id);
            const agent = s.kind === "agent" ? props.agents.find((a) => a.id === s.agent) : undefined;
            return (
              <g key={s.id} transform={`translate(${p.x} ${p.y})`} className={`node ${s.kind} ${st ?? ""} ${props.selected === s.id ? "sel" : ""}`} onPointerDown={(e) => down(e, s.id)}>
                <rect width={NODE_W} height={NODE_H} rx="2" />
                <rect width="34" height={NODE_H} className="node-band" />
                <text x="17" y={NODE_H / 2 + 5} textAnchor="middle" className="node-mark mono">
                  {KIND[s.kind].mark}
                </text>
                <text x="46" y="26" className="node-name">
                  {(s.name || KIND[s.kind].label).slice(0, 24)}
                </text>
                <text x="46" y="46" className="node-sub mono">
                  {(agent ? agent.name : stepSummary(s, props.agents)).slice(0, 26)}
                </text>
                {st && <circle cx={NODE_W - 12} cy="12" r="4" className={`node-dot ${st}`} />}
              </g>
            );
          })}
          <g transform={`translate(${endPos.x} ${endPos.y})`} className="node end">
            <rect width="80" height="28" rx="14" />
            <text x="40" y="18" textAnchor="middle" className="node-sub mono">
              end
            </text>
          </g>
        </svg>
      </div>
      <p className="muted small">Drag boxes to arrange them. Click one to edit it. The run order is the step list; checks can jump.</p>
    </div>
  );
}
