import { useEffect, useState } from "react";
import { api, type Info, type UsageSummary } from "./api";

const usd = (n: number) => (n === 0 ? "$0" : n < 0.01 ? "<$0.01" : `$${n < 100 ? n.toFixed(2) : Math.round(n)}`);
const tok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const day = (iso: string) => new Date(iso + "T12:00:00").toLocaleDateString([], { month: "short", day: "numeric" });

/** Usage and cost: what was used, by which model, what smart routing saved, and the routing settings. */
export function UsageView(props: { info: Info; onChanged: () => void }) {
  const [days, setDays] = useState(30);
  const [u, setU] = useState<UsageSummary>();
  const [err, setErr] = useState("");
  const [hover, setHover] = useState<number>();
  const load = () => api.usage(days).then((s) => (setU(s), setErr("")), (e) => setErr((e as Error).message));
  useEffect(() => void load(), [days]);
  if (!u) return <div className="page">{err ? <p className="error">{err}</p> : <p className="muted">Loading…</p>}</div>;
  const t = u.totals;
  const all = t.inputTokens + t.outputTokens;
  const max = Math.max(...u.byDay.map((d) => d.tokens), 1);
  const routedN = u.routed.small + u.routed.large;
  const h = hover !== undefined ? u.byDay[hover] : undefined;
  return (
    <div className="page usage-page">
      <div className="page-title usage-title">
        <div>
          <h2>Usage</h2>
          <p className="muted small">Tokens and cost from your chats, kept on this machine. Local models are free; cloud costs use the prices in the template.</p>
        </div>
        <div className="seg small" role="group" aria-label="Period">
          {[7, 30, 90].map((d) => (
            <button key={d} className={days === d ? "on" : ""} onClick={() => setDays(d)}>
              {d} days
            </button>
          ))}
        </div>
      </div>
      {err && <p className="error">{err}</p>}

      <div className="stats usage-stats">
        <div>
          <span className="label">Spent</span>
          <span className="stat">{usd(t.cost)}</span>
          <span className="muted small">{t.unpriced ? `${t.unpriced} turns have no price` : `${t.calls} turns`}</span>
        </div>
        <div>
          <span className="label">Tokens</span>
          <span className="stat">{tok(all)}</span>
          <span className="muted small">
            {tok(t.inputTokens)} in · {tok(t.outputTokens)} out
          </span>
        </div>
        <div>
          <span className="label">On this machine</span>
          <span className="stat">{all ? Math.round((t.localTokens / all) * 100) : 0}%</span>
          <span className="muted small">of tokens, free</span>
        </div>
        <div>
          <span className="label">Saved by Auto</span>
          <span className="stat">{usd(t.saved)}</span>
          <span className="muted small">{routedN ? `${u.routed.small} of ${routedN} turns went small` : "Auto not used yet"}</span>
        </div>
      </div>

      <section>
        <h3 className="label">
          Tokens per day <span className="muted">{h ? `${day(h.date)} · ${tok(h.tokens)} tokens · ${usd(h.cost)}` : ""}</span>
        </h3>
        <div className="bars" role="img" aria-label={`Tokens per day over the last ${days} days`} onMouseLeave={() => setHover(undefined)}>
          {u.byDay.map((d, i) => (
            <div key={d.date} className={`bar ${hover === i ? "hot" : ""}`} onMouseEnter={() => setHover(i)} title={`${day(d.date)}: ${tok(d.tokens)} tokens, ${usd(d.cost)}`}>
              <span className="bar-cloud" style={{ height: `${((d.tokens - d.localTokens) / max) * 100}%` }} />
              <span className="bar-local" style={{ height: `${(d.localTokens / max) * 100}%` }} />
            </div>
          ))}
        </div>
        <div className="bars-axis mono muted small">
          <span>{day(u.byDay[0].date)}</span>
          <span className="legend">
            <i className="bar-cloud" /> cloud <i className="bar-local" /> local
          </span>
          <span>{day(u.byDay[u.byDay.length - 1].date)}</span>
        </div>
      </section>

      <section>
        <h3 className="label">By model</h3>
        <div className="table-wrap">
          <table className="audit usage-table">
            <thead>
              <tr>
                <th>Model</th>
                <th className="num">Turns</th>
                <th className="num">In</th>
                <th className="num">Out</th>
                <th className="num">Cost</th>
              </tr>
            </thead>
            <tbody>
              {u.byModel.map((m) => (
                <tr key={m.model}>
                  <td className="mono">
                    <span className={`sq ${m.local ? "inside" : "outside"}`} /> {m.model}
                  </td>
                  <td className="num">{m.calls}</td>
                  <td className="num">{tok(m.inputTokens)}</td>
                  <td className="num">{tok(m.outputTokens)}</td>
                  <td className="num">{m.local ? "free" : m.priced ? usd(m.cost) : <span className="muted">no price</span>}</td>
                </tr>
              ))}
              {!u.byModel.length && (
                <tr>
                  <td colSpan={5} className="muted">
                    Nothing used yet. Start a chat.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <RoutingCard info={props.info} routing={u.routing} onChanged={() => (load(), props.onChanged())} />
    </div>
  );
}

function RoutingCard(props: { info: Info; routing: UsageSummary["routing"]; onChanged: () => void }) {
  const r = props.routing;
  const [err, setErr] = useState("");
  const models = props.info.models.filter((m) => !m.auto);
  const save = (patch: Partial<{ enabled: boolean; small: string; large: string; cloud: boolean }>) =>
    api.setRouting({ enabled: r.wanted, small: r.settings.small, large: r.settings.large, cloud: !!r.settings.cloud, ...patch }).then(
      () => (setErr(""), props.onChanged()),
      (e) => setErr((e as Error).message),
    );
  return (
    <section className="routing-card">
      <h3 className="label">Smart routing</h3>
      <p className="muted small">
        Easy requests (short, simple questions) run on a small model, usually a local one that costs nothing. Hard ones (analysis, long or multi-step work, files, code) run on a larger model. If the small model struggles, the chat moves up to the large one. Pick “Auto” in the model menu, or leave it on as the default for new chats.
      </p>
      {r.wanted && !r.enabled && <p className="small err-text">Auto needs a small and a large model. Add a local model and a cloud model, or choose them below.</p>}
      {err && <p className="error">{err}</p>}
      <button className="memory-auto" role="switch" aria-checked={r.wanted} onClick={() => save({ enabled: !r.wanted })}>
        <span className={`switch ${r.wanted ? "on" : ""}`} />
        <span className="grow">
          <span className="label">Use Auto for new chats</span>
          <span className="muted small"> Easy and hard tasks run on this machine unless you allow the cloud below.</span>
        </span>
      </button>
      <button className="memory-auto" role="switch" aria-checked={!!r.settings.cloud} onClick={() => save({ cloud: !r.settings.cloud })}>
        <span className={`switch ${r.settings.cloud ? "on" : ""}`} />
        <span className="grow">
          <span className="label">Let Auto use the cloud for hard tasks</span>
          <span className="muted small"> Off by default. When on, requests Auto rates as hard (and chats where the small model struggles) are sent to the large model if it is a cloud model.</span>
        </span>
      </button>
      <div className="route-pick">
        <label className="field">
          <span className="label">Easy tasks</span>
          <select className="input" value={r.settings.small ?? ""} onChange={(e) => save({ small: e.target.value })}>
            <option value="">{r.small ? `Automatic · ${r.small}` : "Automatic"}</option>
            {models.map((m) => (
              <option key={m.ref} value={m.ref}>
                {m.label ?? m.ref}
                {m.local ? " · local" : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="label">Hard tasks</span>
          <select className="input" value={r.settings.large ?? ""} onChange={(e) => save({ large: e.target.value })}>
            <option value="">{r.large ? `Automatic · ${r.large}` : "Automatic"}</option>
            {models.map((m) => (
              <option key={m.ref} value={m.ref}>
                {m.label ?? m.ref}
                {m.local ? " · local" : ""}
              </option>
            ))}
          </select>
        </label>
      </div>
    </section>
  );
}
