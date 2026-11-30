import { useEffect, useState } from "react";
import { api, type CatalogEntry, type McpState, type McpServerView, type ToolPolicy } from "./api";
import { Icon } from "./icons";

const POLICY_LABEL: Record<ToolPolicy, string> = { allow: "Allow", ask: "Ask first", deny: "Never" };
const target = (s: McpServerView) => s.config.url ?? [s.config.command, ...(s.config.args ?? [])].join(" ");

/** Connectors: plug other systems in over MCP. What is connected, what the assistant may do with it, and a catalog to add from. */
export function ConnectorsView() {
  const [st, setSt] = useState<McpState>();
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<string>();
  const [adding, setAdding] = useState<CatalogEntry | "custom">();
  const [cat, setCat] = useState("All");
  const run = (p: Promise<McpState>) => p.then((s) => (setSt(s), setErr("")), (e) => setErr((e as Error).message));
  useEffect(() => void run(api.mcp()), []);
  if (!st) return <div className="page">{err ? <p className="error">{err}</p> : <p className="muted">Loading…</p>}</div>;
  const cats = ["All", ...new Set(st.catalog.map((c) => c.category))];
  const have = new Set(st.servers.map((s) => s.config.catalog).filter(Boolean));
  return (
    <div className="page connectors-page">
      <div className="page-title">
        <h2>Connectors</h2>
        <p className="muted small">
          Plug in other systems so the assistant can use them: files, databases, chat, work tools. They run on this machine through standard MCP servers. Email, calendar and drive folders are in Settings. Anything that changes data asks first unless you allow it.
        </p>
      </div>
      {err && <p className="error">{err}</p>}
      <section>
        <h3 className="label">Connected {st.servers.length > 0 && <span className="muted">{st.servers.length}</span>}</h3>
        <ul className="ruled conn-list">
          {st.servers.map((s) => (
            <li key={s.name} className={`conn ${s.status}`}>
              <div className="conn-head">
                <span className={`sq ${s.status === "on" ? "ok" : s.status === "error" ? "err" : ""}`} />
                <button className="conn-name grow" aria-expanded={open === s.name} onClick={() => setOpen(open === s.name ? undefined : s.name)}>
                  <span className="mono">{s.name}</span> <span className="muted small mono conn-target">{target(s)}</span>
                  <span className={`small conn-state ${s.status === "error" ? "err-text" : "muted"}`}>
                    {s.status === "error" ? `Could not connect: ${s.error}` : s.status === "off" ? "Switched off" : `${s.tools.length} tool${s.tools.length === 1 ? "" : "s"} · ${s.source === "template" ? "from the template" : "added by you"}`}
                  </span>
                </button>
                <button className={`switch ${s.status === "off" ? "" : "on"}`} role="switch" aria-checked={s.status !== "off"} aria-label={`${s.name} on or off`} onClick={() => run(api.patchMcp(s.name, { disabled: s.status !== "off" }))} />
              </div>
              {open === s.name && (
                <div className="conn-body">
                  <div className="conn-tools-head">
                    <span className="label">When it uses a tool</span>
                    <select className="input" value={s.config.policy ?? "ask"} onChange={(e) => run(api.patchMcp(s.name, { policy: e.target.value as ToolPolicy }))}>
                      {(["ask", "allow", "deny"] as ToolPolicy[]).map((p) => (
                        <option key={p} value={p}>
                          {POLICY_LABEL[p]}
                        </option>
                      ))}
                    </select>
                  </div>
                  {s.tools.length ? (
                    <ul className="conn-tools">
                      {s.tools.map((t) => (
                        <li key={t.name}>
                          <span className="grow">
                            <span className="mono">{t.name}</span>
                            <span className="muted small conn-desc">{t.description.split("\n")[0]}</span>
                          </span>
                          <select className={`input small pol-${t.policy}`} aria-label={`${t.name} permission`} value={t.policy} onChange={(e) => run(api.patchMcp(s.name, { tool: { name: t.name, policy: e.target.value as ToolPolicy } }))}>
                            {(["ask", "allow", "deny"] as ToolPolicy[]).map((p) => (
                              <option key={p} value={p}>
                                {POLICY_LABEL[p]}
                              </option>
                            ))}
                          </select>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted small">{s.status === "off" ? "Switch it on to see its tools." : "No tools yet."}</p>
                  )}
                  <div className="form-foot">
                    {s.source === "user" ? (
                      <button className="btn" onClick={() => confirm(`Remove ${s.name}?`) && run(api.removeMcp(s.name))}>
                        <Icon.Trash /> Remove
                      </button>
                    ) : (
                      <span className="muted small">Part of the template; switch it off to stop using it.</span>
                    )}
                  </div>
                </div>
              )}
            </li>
          ))}
          {!st.servers.length && <li className="muted">Nothing connected yet. Pick one below.</li>}
        </ul>
      </section>

      <section className="conn-add">
        <h3 className="label">Add a connector</h3>
        <div className="seg small conn-cats" role="group" aria-label="Kind">
          {cats.map((c) => (
            <button key={c} className={cat === c ? "on" : ""} onClick={() => setCat(c)}>
              {c}
            </button>
          ))}
        </div>
        <div className="conn-grid">
          {st.catalog
            .filter((c) => cat === "All" || c.category === cat)
            .map((c) => (
              <button key={c.id} className={`conn-card ${adding !== "custom" && adding?.id === c.id ? "on" : ""}`} onClick={() => setAdding(c)}>
                <span className="conn-card-head">
                  <b>{c.name}</b>
                  {have.has(c.id) && <span className="tag">Added</span>}
                </span>
                <span className="muted small">{c.description}</span>
              </button>
            ))}
          {(cat === "All" || cat === "Your own") && (
            <button className={`conn-card ${adding === "custom" ? "on" : ""}`} onClick={() => setAdding("custom")}>
              <span className="conn-card-head">
                <b>Your own</b>
              </span>
              <span className="muted small">Any MCP server: a command to run, or an address.</span>
            </button>
          )}
        </div>
        {adding && <AddForm key={adding === "custom" ? "custom" : adding.id} entry={adding} taken={new Set(st.servers.map((s) => s.name))} onClose={() => setAdding(undefined)} onAdded={(s) => (setSt(s), setAdding(undefined), setErr(""))} />}
      </section>
    </div>
  );
}

function AddForm(props: { entry: CatalogEntry | "custom"; taken: Set<string>; onClose: () => void; onAdded: (s: McpState) => void }) {
  const e = props.entry === "custom" ? undefined : props.entry;
  const free = (base: string) => {
    let n = base;
    for (let i = 2; props.taken.has(n); i++) n = `${base}_${i}`;
    return n;
  };
  const [name, setName] = useState(free(e?.id.replace(/[^\w-]/g, "_") ?? ""));
  const [vals, setVals] = useState<Record<string, string>>({});
  const [line, setLine] = useState("");
  const [busy, setBusy] = useState("");
  const [res, setRes] = useState<{ ok: boolean; text: string }>();
  const body = () => {
    if (e) return { catalog: { id: e.id, values: vals } };
    const t = line.trim();
    return { config: /^https?:\/\//.test(t) ? { url: t, policy: "ask" as const } : { command: t.split(/\s+/)[0], args: t.split(/\s+/).slice(1), policy: "ask" as const } };
  };
  const ready = !!name.trim() && (e ? e.fields.every((f) => f.optional || vals[f.key]?.trim()) : !!line.trim());
  const test = async () => {
    setBusy("test");
    setRes(undefined);
    try {
      const r = await api.testMcp(body());
      setRes(r.ok ? { ok: true, text: `Connected. ${r.tools!.length} tool${r.tools!.length === 1 ? "" : "s"}: ${r.tools!.map((t) => t.name).join(", ")}` } : { ok: false, text: r.error ?? "Failed" });
    } catch (x) {
      setRes({ ok: false, text: (x as Error).message });
    }
    setBusy("");
  };
  const add = async () => {
    setBusy("add");
    try {
      const t = await api.testMcp(body());
      if (!t.ok) return setRes({ ok: false, text: `Not added: ${t.error}` }), setBusy("");
      props.onAdded(await api.saveMcp(name.trim().replace(/[^\w-]/g, "_"), body()));
    } catch (x) {
      setRes({ ok: false, text: (x as Error).message });
      setBusy("");
    }
  };
  return (
    <form
      className="conn-addform"
      onSubmit={(ev) => {
        ev.preventDefault();
        if (ready && !busy) add();
      }}
    >
      <div className="conn-addform-head">
        <h4>{e ? `Add ${e.name}` : "Add your own connector"}</h4>
        <button type="button" className="icon-btn" aria-label="Close" onClick={props.onClose}>
          <Icon.X />
        </button>
      </div>
      {e?.note && <p className="muted small">{e.note}</p>}
      {e && <p className="muted small">Runs with {e.runner === "npx" ? "Node.js (npx)" : "uv (uvx)"}; the first start downloads the server.</p>}
      <label className="field">
        <span className="label">Name</span>
        <input className="input mono" value={name} onChange={(x) => setName(x.target.value)} placeholder="crm" />
      </label>
      {e ? (
        e.fields.map((f) => (
          <label key={f.key} className="field">
            <span className="label">
              {f.label}
              {f.optional ? " (optional)" : ""}
            </span>
            <input className="input mono" type={f.secret ? "password" : "text"} autoComplete="off" placeholder={f.placeholder} value={vals[f.key] ?? ""} onChange={(x) => setVals({ ...vals, [f.key]: x.target.value })} />
          </label>
        ))
      ) : (
        <label className="field">
          <span className="label">Command or address</span>
          <input className="input mono" value={line} onChange={(x) => setLine(x.target.value)} placeholder="npx -y @acme/mcp-server  or  https://crm.internal/mcp" />
        </label>
      )}
      {res && (
        <p className={`small ${res.ok ? "ok-text" : "err-text"}`} role="status">
          {res.text}
        </p>
      )}
      <div className="form-foot">
        <button type="button" className="btn" disabled={!ready || !!busy} onClick={test}>
          {busy === "test" ? "Trying…" : "Test"}
        </button>
        <button className="btn primary" disabled={!ready || !!busy}>
          {busy === "add" ? "Connecting…" : "Add"}
        </button>
      </div>
    </form>
  );
}
