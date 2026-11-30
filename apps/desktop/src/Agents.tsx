import { Splitter } from "./Splitter";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, THINKING_LEVELS, type AgentDef, type AgentDetail, type AgentDraft, type Info, type Project, type ToolPolicy } from "./api";
import { Icon } from "./icons";
import { AgentAvatar, THINKING_LABELS } from "./Pickers";

const COLORS = ["#111111", "#2e2e2e", "#4a4a4a", "#5b5b5b"];
const STYLES: { id: NonNullable<AgentDef["style"]>; label: string }[] = [
  { id: "auto", label: "Natural" },
  { id: "brief", label: "Brief" },
  { id: "detailed", label: "Detailed" },
  { id: "bullets", label: "Bullets" },
  { id: "formal", label: "Formal" },
  { id: "friendly", label: "Friendly" },
];

export function download(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export async function readJsonFile(f: File): Promise<unknown> {
  return JSON.parse(await f.text());
}
const lines = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);

/** The Agents screen: a gallery of your agents and starters, and an in-depth editor. */
export function AgentsView(props: { info: Info; onChat: (id: string) => void; onChanged: () => void }) {
  const [agents, setAgents] = useState<AgentDef[]>([]);
  const [starters, setStarters] = useState<AgentDraft[]>([]);
  const [sel, setSel] = useState<string>();
  const [err, setErr] = useState("");
  const importer = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    const list = await api.agents();
    setAgents(list);
    props.onChanged();
    return list;
  }, [props.onChanged]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    load().catch((e) => setErr((e as Error).message));
    api.agentStarters().then(setStarters).catch(() => {});
  }, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const create = (raw: AgentDraft & { starter?: number }) =>
    run(async () => {
      const a = await api.createAgent(raw);
      await load();
      setSel(a.id);
    });

  return (
    <div className="page two-col">
      <Splitter cssVar="--page-side-w" pane="left" fallback={320} min={240} max={() => Math.min(520, window.innerWidth - 480)} label="Resize list" className="page-split" />
      <aside className="page-side">
        <div className="page-title">
          <h2>Agents</h2>
          <p className="muted small">Assistants made for one kind of work, each with its own name, instructions, model, tools and memory. An agent never gets more access than you allow here.</p>
        </div>
        <div className="side-actions">
          <button className="btn primary block" onClick={() => create({ name: "New agent", role: "Describe what it does", persona: "" })}>
            <Icon.Plus /> New agent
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
              if (f) run(async () => (setSel((await api.importAgent(await readJsonFile(f))).id), await load()));
            }}
          />
        </div>
        {!!agents.length && <div className="label rule-top">Yours</div>}
        <div className="ruled">
          {agents.map((a) => (
            <button key={a.id} className={`skill-row agent-row ${sel === a.id ? "active" : ""}`} onClick={() => setSel(a.id)}>
              <AgentAvatar agent={a} />
              <span className="grow">
                <span className="ar-name">{a.name}</span>
                <span className="ar-role muted">{a.role}</span>
              </span>
            </button>
          ))}
        </div>
      </aside>
      <section className="page-main">
        {err && <div className="notice">{err}</div>}
        {sel ? (
          <AgentEditor
            key={sel}
            id={sel}
            info={props.info}
            agents={agents}
            onChat={() => props.onChat(sel)}
            onSaved={load}
            onDuplicate={() => run(async () => (setSel((await api.duplicateAgent(sel)).id), await load()))}
            onDelete={() => run(async () => (await api.deleteAgent(sel), setSel(undefined), await load()))}
            onError={setErr}
          />
        ) : (
          <div className="agent-gallery">
            <div className="label">Start from</div>
            <h2 className="gallery-head">Pick a starter, then make it yours.</h2>
            <div className="gallery">
              {starters.map((s, i) => (
                <button key={i} className="gallery-card" onClick={() => create({ starter: i })}>
                  <AgentAvatar agent={s as AgentDef} size={32} />
                  <span className="gc-name">{s.name}</span>
                  <span className="gc-role muted small">{s.role}</span>
                  <span className="gc-meta mono">
                    {s.tools?.mode === "only" ? `${Object.keys(s.tools.policies).length} tools` : "standard tools"} · thinking {THINKING_LABELS[s.thinking ?? "medium"].toLowerCase()}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

function Section(props: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="ae-section">
      <h3>{props.title}</h3>
      {props.hint && <p className="muted small">{props.hint}</p>}
      {props.children}
    </section>
  );
}

function AgentEditor(props: {
  id: string;
  info: Info;
  agents: AgentDef[];
  onChat: () => void;
  onSaved: () => Promise<unknown>;
  onDuplicate: () => void;
  onDelete: () => void;
  onError: (m: string) => void;
}) {
  const [a, setA] = useState<AgentDetail>();
  const [draft, setDraft] = useState<AgentDraft>({});
  const [projects, setProjects] = useState<Project[]>([]);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");
  const [confirmDel, setConfirmDel] = useState(false);
  const upload = useRef<HTMLInputElement>(null);

  const load = useCallback(() => api.agent(props.id).then((d) => (setA(d), setDraft({}))), [props.id]);
  useEffect(() => {
    load().catch((e) => props.onError((e as Error).message));
    api.projects().then(setProjects).catch(() => {});
  }, [load]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!a) return <div className="muted pad">Loading…</div>;

  const v = { ...a, ...draft } as AgentDetail;
  const set = (patch: AgentDraft) => (setDraft((d) => ({ ...d, ...patch })), setMsg(""));
  const dirty = Object.keys(draft).length > 0;
  const save = async () => {
    setSaving(true);
    try {
      await api.updateAgent(a.id, draft);
      await load();
      await props.onSaved();
      setMsg("Saved");
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const policies = v.tools.policies;
  const setPolicy = (tool: string, p: ToolPolicy | "") => {
    const next = { ...policies };
    if (p) next[tool] = p;
    else delete next[tool];
    set({ tools: { ...v.tools, policies: next } });
  };
  const toggle = (list: string[] | undefined, x: string) => (list?.includes(x) ? list.filter((y) => y !== x) : [...(list ?? []), x]);
  const connectorNames = [...(props.info.builtinConnectors ?? []).filter((c) => c.on).map((c) => c.name as string), ...(props.info.connectors ?? []).map((c) => c.name)];
  const others = props.agents.filter((x) => x.id !== a.id);

  return (
    <div className="agent-editor">
      <div className="ae-head">
        <AgentAvatar agent={v} size={52} />
        <div className="grow">
          <div className="label">Agent · version {a.version}</div>
          <h2>{v.name || "Untitled"}</h2>
          <p className="muted">{v.role}</p>
        </div>
      </div>
      <div className="detail-actions">
        <button className="btn primary" onClick={props.onChat} disabled={dirty}>
          Chat with {v.name} <Icon.ArrowRight />
        </button>
        <button className="btn ghost" onClick={props.onDuplicate}>
          Duplicate
        </button>
        <button className="btn ghost" onClick={async () => download(`${a.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.agent.json`, await api.exportAgent(a.id))}>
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
      </div>

      <Section title="Identity">
        <div className="ae-grid">
          <label className="fieldset">
            <span className="label">Name</span>
            <input className="input" value={v.name} maxLength={60} onChange={(e) => set({ name: e.target.value })} />
          </label>
          <label className="fieldset">
            <span className="label">Role</span>
            <input className="input" value={v.role} maxLength={120} onChange={(e) => set({ role: e.target.value })} placeholder="Researches suppliers and writes short briefs" />
          </label>
          <label className="fieldset">
            <span className="label">Mark</span>
            <input className="input mono" value={v.avatar.glyph} maxLength={2} onChange={(e) => set({ avatar: { ...v.avatar, glyph: e.target.value } })} placeholder="R" />
          </label>
          <div className="fieldset">
            <span className="label">Colour</span>
            <div className="swatches">
              {COLORS.map((c) => (
                <button key={c} className={`swatch ${v.avatar.color === c ? "on" : ""}`} style={{ background: c }} aria-label={c} onClick={() => set({ avatar: { ...v.avatar, color: c } })} />
              ))}
            </div>
          </div>
        </div>
        <label className="fieldset">
          <span className="label">Tags</span>
          <input className="input" value={(v.tags ?? []).join(", ")} onChange={(e) => set({ tags: e.target.value.split(",").map((t) => t.trim()).filter(Boolean) })} placeholder="finance, weekly" />
        </label>
      </Section>

      <Section title="Personality and instructions" hint="How it thinks about its job, what it must always or never do, and how it talks.">
        <textarea className="input" rows={8} value={v.persona} onChange={(e) => set({ persona: e.target.value })} placeholder={"You are the team's research analyst.\nAlways cite sources with links.\nNever send anything outside the company without asking."} />
        <div className="fieldset">
          <span className="label">Reply style</span>
          <div className="seg">
            {STYLES.map((s) => (
              <button key={s.id} className={(v.style ?? "auto") === s.id ? "on" : ""} onClick={() => set({ style: s.id })}>
                {s.label}
              </button>
            ))}
          </div>
        </div>
        <label className="fieldset">
          <span className="label">Greeting</span>
          <input className="input" value={v.greeting ?? ""} onChange={(e) => set({ greeting: e.target.value })} placeholder="What should I look into?" />
        </label>
        <label className="fieldset">
          <span className="label">Conversation starters, one per line</span>
          <textarea className="input" rows={3} value={(v.starters ?? []).join("\n")} onChange={(e) => set({ starters: lines(e.target.value) })} />
        </label>
      </Section>

      <Section title="Model and thinking" hint="If the main model is not available, the next one in the list is tried.">
        <div className="ae-grid">
          <label className="fieldset">
            <span className="label">Model</span>
            <select className="input" value={v.model ?? ""} onChange={(e) => set({ model: e.target.value || undefined })}>
              <option value="">Whatever is picked in chat</option>
              {props.info.models.map((m) => (
                <option key={m.ref} value={m.ref}>
                  {m.label ?? m.ref} {m.local ? "(local)" : "(cloud)"}
                </option>
              ))}
            </select>
          </label>
          <div className="fieldset">
            <span className="label">Thinking</span>
            <div className="seg">
              {THINKING_LEVELS.map((t) => (
                <button key={t} className={(v.thinking ?? "medium") === t ? "on" : ""} onClick={() => set({ thinking: t })}>
                  {THINKING_LABELS[t]}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="fieldset">
          <span className="label">Fallbacks, in order</span>
          <div className="chip-set">
            {props.info.models
              .filter((m) => m.ref !== v.model)
              .map((m) => {
                const i = (v.fallbackModels ?? []).indexOf(m.ref);
                return (
                  <button key={m.ref} className={`chip ${i >= 0 ? "on" : ""}`} onClick={() => set({ fallbackModels: toggle(v.fallbackModels, m.ref) })}>
                    {i >= 0 && <span className="mono">{i + 1}</span>} {m.label ?? m.ref}
                  </button>
                );
              })}
          </div>
        </div>
      </Section>

      <Section title="Tools and permissions" hint="An agent can only be stricter than your settings and the template, never looser.">
        <div className="seg">
          <button className={v.tools.mode === "inherit" ? "on" : ""} onClick={() => set({ tools: { ...v.tools, mode: "inherit" } })}>
            All tools, with these limits
          </button>
          <button className={v.tools.mode === "only" ? "on" : ""} onClick={() => set({ tools: { ...v.tools, mode: "only" } })}>
            Only the tools listed
          </button>
        </div>
        <div className="ruled tool-list">
          {props.info.tools.map((t) => {
            const p = policies[t.name] ?? "";
            const off = v.tools.mode === "only" && !p;
            return (
              <div key={t.name} className={`tool-row ${off ? "off" : ""}`}>
                <span className="mono" title={t.description}>
                  {t.name}
                </span>
                <span className="tool-pol">
                  <span className="muted small mono">yours: {t.policy}</span>
                  <select className="input small" value={p} onChange={(e) => setPolicy(t.name, e.target.value as ToolPolicy | "")}>
                    <option value="">{v.tools.mode === "only" ? "not available" : "same as yours"}</option>
                    <option value="allow">allowed</option>
                    <option value="ask">asks first</option>
                    <option value="deny">blocked</option>
                  </select>
                </span>
              </div>
            );
          })}
        </div>
      </Section>

      <Section title="Skills and connectors" hint="Nothing selected means everything you have turned on.">
        <div className="fieldset">
          <span className="label">Skills</span>
          <div className="chip-set">
            {props.info.skills
              .filter((s) => s.enabled)
              .map((s) => (
                <button key={s.name} className={`chip ${v.skills?.includes(s.name) ? "on" : ""}`} title={s.description} onClick={() => set({ skills: toggle(v.skills, s.name) })}>
                  /{s.name}
                </button>
              ))}
            {!props.info.skills.some((s) => s.enabled) && <span className="muted small">No skills turned on.</span>}
          </div>
        </div>
        <div className="fieldset">
          <span className="label">Connectors</span>
          <div className="chip-set">
            {connectorNames.map((c) => (
              <button key={c} className={`chip ${v.connectors?.includes(c) ? "on" : ""}`} onClick={() => set({ connectors: toggle(v.connectors, c) })}>
                {c}
              </button>
            ))}
            {!connectorNames.length && <span className="muted small">No connectors set up.</span>}
          </div>
        </div>
      </Section>

      <Section title="Memory and knowledge" hint="Knowledge files are read only by this agent and stay on this computer.">
        <div className="seg">
          {(["own", "shared", "off"] as const).map((m) => (
            <button key={m} className={v.memory === m ? "on" : ""} onClick={() => set({ memory: m })}>
              {m === "own" ? "Its own memory" : m === "shared" ? "Shared with you" : "No memory"}
            </button>
          ))}
        </div>
        {a.memory === "own" && a.memoryText && (
          <div className="ae-memory">
            <pre className="mono small">{a.memoryText}</pre>
            <button className="link-btn small" onClick={() => api.clearAgentMemory(a.id).then(load)}>
              Forget everything
            </button>
          </div>
        )}
        <div className="ruled">
          {a.knowledge.map((f) => (
            <div key={f.name} className="tool-row">
              <span className="mono">{f.name}</span>
              <span className="tool-pol">
                <span className="muted small mono">{(f.size / 1024).toFixed(1)} KB</span>
                <button className="link-btn small" onClick={() => api.removeAgentFile(a.id, f.name).then(load)}>
                  Remove
                </button>
              </span>
            </div>
          ))}
        </div>
        <button className="btn ghost" onClick={() => upload.current?.click()}>
          <Icon.Plus /> Add knowledge files
        </button>
        <input
          ref={upload}
          type="file"
          multiple
          hidden
          onChange={async (e) => {
            const fs = Array.from(e.target.files ?? []);
            e.target.value = "";
            try {
              for (const f of fs) await api.addAgentFile(a.id, f);
            } catch (er) {
              props.onError((er as Error).message);
            }
            load();
          }}
        />
        <label className="fieldset">
          <span className="label">Project</span>
          <select className="input" value={v.project ?? ""} onChange={(e) => set({ project: e.target.value || undefined })}>
            <option value="">None</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </Section>

      <Section title="Limits" hint="The agent stops when it reaches any of these. Leave empty for no limit.">
        <div className="ae-grid three">
          <label className="fieldset">
            <span className="label">Steps per reply</span>
            <input className="input mono" type="number" min={1} value={v.limits?.maxTurns ?? ""} onChange={(e) => set({ limits: { ...v.limits, maxTurns: e.target.value ? Number(e.target.value) : undefined } })} />
          </label>
          <label className="fieldset">
            <span className="label">Minutes per reply</span>
            <input className="input mono" type="number" min={1} value={v.limits?.maxMinutes ?? ""} onChange={(e) => set({ limits: { ...v.limits, maxMinutes: e.target.value ? Number(e.target.value) : undefined } })} />
          </label>
          <label className="fieldset">
            <span className="label">Spend per reply, USD</span>
            <input className="input mono" type="number" min={0} step={0.05} value={v.limits?.maxCostUsd ?? ""} onChange={(e) => set({ limits: { ...v.limits, maxCostUsd: e.target.value ? Number(e.target.value) : undefined } })} />
          </label>
        </div>
      </Section>

      <Section title="Can hand work to" hint="It can ask these agents for help. They never get more access than this agent has.">
        <div className="chip-set">
          {others.map((o) => (
            <button key={o.id} className={`chip ${v.canCall?.includes(o.id) ? "on" : ""}`} onClick={() => set({ canCall: toggle(v.canCall, o.id) })}>
              <AgentAvatar agent={o} size={14} /> {o.name}
            </button>
          ))}
          {!others.length && <span className="muted small">Make another agent first.</span>}
        </div>
      </Section>

      {a.history.length > 0 && (
        <Section title="History" hint="Every save keeps the earlier version. Restoring saves a new version.">
          <div className="ruled">
            {a.history.map((h) => (
              <div key={h.version} className="tool-row">
                <span className="mono">
                  v{h.version} · {h.name}
                </span>
                <span className="tool-pol">
                  <span className="muted small mono">{new Date(h.updatedAt).toLocaleString()}</span>
                  <button className="link-btn small" onClick={() => api.restoreAgent(a.id, h.version).then(load).then(props.onSaved)}>
                    Restore
                  </button>
                </span>
              </div>
            ))}
          </div>
        </Section>
      )}

      <div className="ae-save">
        <span className="muted small">{dirty ? "Unsaved changes" : msg}</span>
        <button className="btn ghost" disabled={!dirty} onClick={() => setDraft({})}>
          Discard
        </button>
        <button className="btn primary" disabled={!dirty || saving} onClick={save}>
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}
