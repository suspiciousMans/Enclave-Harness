import { useCallback, useEffect, useState } from "react";
import { api, type FleetAgentStatus, type FleetDetail, type FleetHealth, type FleetOverview, type FleetRow, type FleetState } from "./api";

const LABEL: Record<FleetState, string> = {
  healthy: "healthy",
  degraded: "degraded",
  offline: "offline",
  locked: "locked",
  waiting: "waiting",
  wiped: "wiped",
};

const ago = (iso: string | undefined) => {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "never";
  const d = Math.max(0, Date.now() - t);
  if (d < 60_000) return "just now";
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} min ago`;
  if (d < 48 * 3_600_000) return `${Math.floor(d / 3_600_000)} h ago`;
  return `${Math.floor(d / 86_400_000)} days ago`;
};
const stamp = (iso?: string) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
const shortDate = (iso?: string) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" }) : "—");
const clock = (iso?: string) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—");
const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;
const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (a: number, b: number) => (b > 0 ? (100 * a) / b : 0);
const memPct = (h: FleetHealth) => pct(h.memTotalMB - h.memAvailMB, h.memTotalMB);
const diskPct = (h: FleetHealth) => pct(h.diskTotalGB - h.diskFreeGB, h.diskTotalGB);
const vramPct = (h: FleetHealth) => {
  const gpus = h.gpus ?? [];
  return pct(gpus.reduce((n, g) => n + g.vramUsedMB, 0), gpus.reduce((n, g) => n + g.vramTotalMB, 0));
};
const loadPct = (h: FleetHealth) => (h.cpus > 0 ? Math.min(100, (100 * h.load1) / h.cpus) : 0);
const modelName = (model?: string) => (model ? model.replace(/\.gguf$/, "").replace(/-instruct-q4_k_m$/, "") : "");
const shortImage = (image?: string) => {
  if (!image) return "";
  const i = Math.max(image.lastIndexOf("/"), image.lastIndexOf("@"));
  return i >= 0 && image.length - i > 24 ? `${image.slice(0, i + 20)}…` : image;
};
const uptime = (sec: number) => {
  const h = Math.floor(sec / 3600);
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${h}h ${Math.floor((sec % 3600) / 60)}m`;
};
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function Meter(props: { value: number; label?: string; title?: string }) {
  const value = Math.max(0, Math.min(100, props.value));
  return (
    <div className="fleet-meter" title={props.title ?? `${Math.round(value)}%`}>
      <span className="fleet-meter-bar">
        <i className={value >= 90 ? "hi" : ""} style={{ width: `${value}%` }} />
      </span>
      <span className="fleet-meter-label">{props.label ?? `${Math.round(value)}%`}</span>
    </div>
  );
}

function Tile(props: { n: string | number; l: string }) {
  return (
    <div className="fleet-tile">
      <div className="fleet-tile-n">{props.n}</div>
      <div className="fleet-tile-l">{props.l}</div>
    </div>
  );
}

function StatePill(props: { state: FleetState; inTitle?: boolean }) {
  return <span className={`fleet-state ${props.state} ${props.inTitle ? "in-title" : ""}`}>{LABEL[props.state]}</span>;
}

function Chart(props: { title: string; values: number[]; max?: number; unit?: string; decimals?: number }) {
  const W = 360;
  const TOP = 18;
  const BOTTOM = 92;
  if (!props.values.length) {
    return (
      <div className="fleet-card fleet-chart-card">
        <h3>{props.title}</h3>
        <p className="muted small">No samples yet.</p>
      </div>
    );
  }
  const high = props.max ?? Math.max(1, ...props.values);
  const last = props.values[props.values.length - 1];
  const y = (v: number) => BOTTOM - (Math.max(0, Math.min(high, v)) / high) * (BOTTOM - TOP);
  const points = props.values.map((v, i) => `${((i / Math.max(1, props.values.length - 1)) * W).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const decimals = props.decimals ?? 0;
  return (
    <div className="fleet-card fleet-chart-card">
      <svg className="fleet-chart" viewBox={`0 0 ${W} 110`} role="img" aria-label={props.title}>
        <text x="0" y="11">{props.title}</text>
        <line className="ax" x1="0" y1={TOP} x2={W} y2={TOP} />
        <line className="ax" x1="0" y1={BOTTOM} x2={W} y2={BOTTOM} />
        <text x={W} y="14" textAnchor="end">{`${round1(high)}${props.unit ?? ""}`}</text>
        <polyline className="ln" points={points} />
        <text x={W} y="106" textAnchor="end">{`now ${last.toFixed(decimals)}${props.unit ?? ""}`}</text>
      </svg>
    </div>
  );
}

/** Fleet: the Enclave OS machine dashboard, reading the Harness fleet registry. */
export function FleetView() {
  const [overview, setOverview] = useState<FleetOverview>();
  const [selected, setSelected] = useState<string>();
  const [stateFilter, setStateFilter] = useState<FleetState | "">("");
  const [clientFilter, setClientFilter] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => api.fleet().then((o) => (setOverview(o), setError("")), (e) => setError(errorText(e))), []);
  useEffect(() => void load(), [load]);

  if (selected) {
    return (
      <FleetDevicePage
        id={selected}
        onBack={() => {
          setSelected(undefined);
          void load();
        }}
      />
    );
  }

  const seed = async () => {
    setBusy(true);
    setError("");
    try {
      setOverview(await api.seedFleetDemo());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!overview) {
    return (
      <div className="page fleet-page">
        <div className="page-title">
          <h2>Fleet</h2>
        </div>
        {error ? (
          <div className="notice">
            <p>{error}</p>
            <button className="btn small" onClick={() => void load()}>
              Try again
            </button>
          </div>
        ) : (
          <p className="muted">Loading the fleet registry…</p>
        )}
      </div>
    );
  }

  const rows = overview.rows.filter((r) => (!stateFilter || r.state === stateFilter) && (!clientFilter || r.client === clientFilter));
  const filtered = !!stateFilter || !!clientFilter;
  const clear = () => {
    setStateFilter("");
    setClientFilter("");
  };

  return (
    <div className="page fleet-page">
      <div className="page-title row fleet-title">
        <div className="grow">
          <h2>Fleet</h2>
          <p className="muted small">
            {overview.machines} {overview.machines === 1 ? "machine" : "machines"}
            {overview.clients.length ? ` across ${overview.clients.length} ${overview.clients.length === 1 ? "client" : "clients"}` : ""}. Updated {clock(overview.now)}.{" "}
            {overview.demo
              ? "Made-up machines for trying the dashboard. They are stamped when loaded, so reload them once they drift offline."
              : "Read from the fleet registry on this machine."}
          </p>
        </div>
        <div className="fleet-title-actions">
          {overview.demo && (
            <>
              <span className="tag">Demo data</span>
              <button className="btn" disabled={busy} onClick={() => void seed()} title="Replace the made-up machines with a fresh set, so they are seen just now again">
                {busy ? "Loading…" : "Reload demo fleet"}
              </button>
            </>
          )}
          <button className="btn" disabled={busy} onClick={() => void load()}>
            Refresh
          </button>
        </div>
      </div>

      {error && <div className="notice">{error}</div>}
      {overview.error && <div className="notice">{overview.error}</div>}

      <div className="fleet-tiles">
        <Tile n={overview.counts.healthy} l="Healthy" />
        <Tile n={overview.counts.degraded} l="Need attention" />
        <Tile n={overview.counts.offline} l="Offline" />
        <Tile n={overview.counts.locked} l="Locked" />
        <Tile n={overview.updating} l="Update staged" />
      </div>

      <h2 className="fleet-h2">Machines</h2>
      <div className="fleet-filters" role="group" aria-label="Filter machines">
        <button className={`fleet-filter ${!filtered ? "on" : ""}`} onClick={clear}>
          All
        </button>
        {overview.states.map((s) => (
          <button key={s} className={`fleet-filter ${stateFilter === s ? "on" : ""}`} onClick={() => setStateFilter(stateFilter === s ? "" : s)}>
            {LABEL[s]}
          </button>
        ))}
        {overview.clients.map((c) => (
          <button key={c} className={`fleet-filter ${clientFilter === c ? "on" : ""}`} onClick={() => setClientFilter(clientFilter === c ? "" : c)}>
            {c}
          </button>
        ))}
      </div>

      <div className="table-wrap fleet-table-wrap">
        <table className="audit fleet-table">
          <thead>
            <tr>
              <th>Machine</th>
              <th>Status</th>
              <th>CPU load</th>
              <th>Memory</th>
              <th>Disk</th>
              <th className="fleet-hide-sm">GPU</th>
              <th className="fleet-hide-sm">Model</th>
              <th className="fleet-hide-sm">Policy</th>
              <th>Seen</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <FleetRowView key={r.id} row={r} onOpen={() => setSelected(r.id)} />
            ))}
            {!rows.length && (
              <tr>
                <td colSpan={9} className="muted">
                  {overview.machines ? "No machines in this view." : "No machines yet."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {!overview.machines && (
        <div className="fleet-empty">
          <h3>{overview.error ? "The fleet registry could not be read" : "No machines enrolled"}</h3>
          <p className="muted small">
            {overview.error
              ? "Fix or move the file below, then refresh. Nothing has been overwritten; loading demo data is refused while the file is unreadable."
              : "This view reads the fleet registry kept with the Harness data. Load six made-up machines to see the states, health charts and lock/wipe actions. The dashboard is a port of the Enclave OS fleet console; fleet agents are not changed by it."}
          </p>
          {!overview.error && (
            <button className="btn primary" disabled={busy} onClick={() => void seed()}>
              {busy ? "Loading…" : "Load demo fleet"}
            </button>
          )}
          <p className="muted small mono fleet-file">{overview.file}</p>
        </div>
      )}

      <ConnectMachines onChange={() => void load()} />

      <h2 className="fleet-h2">Release channels</h2>
      <div className="table-wrap fleet-table-wrap">
        <table className="audit fleet-table">
          <thead>
            <tr>
              <th>Channel</th>
              <th>Image</th>
              <th>Rollout</th>
              <th>Fallback</th>
            </tr>
          </thead>
          <tbody>
            {overview.channels.map((c) => (
              <tr key={c.name}>
                <td>{c.name}</td>
                <td className="mono">{shortImage(c.image) || "–"}</td>
                <td className="mono">{c.percent}%</td>
                <td className="mono">{shortImage(c.previousImage) || "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small fleet-footnote">
        This registry keeps the channel and rollout state the dashboard shows; changing it stays an Enclave OS fleetd action.
      </p>
    </div>
  );
}

function ConnectMachines(props: { onChange: () => void }) {
  const [status, setStatus] = useState<FleetAgentStatus>();
  const [client, setClient] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  useEffect(() => void api.fleetAgent().then(setStatus, (e) => setError(errorText(e))), []);
  const toggle = async () => {
    setError("");
    try {
      setStatus(await api.setFleetAgent(!status?.enabled, status?.port));
      props.onChange();
    } catch (e) {
      setError(errorText(e));
    }
  };
  const mint = async () => {
    setError("");
    try {
      setToken((await api.fleetEnrollToken(client)).token);
    } catch (e) {
      setError(errorText(e));
    }
  };
  const host = status?.addresses[0] ?? "this-computer";
  return (
    <>
      <h2 className="fleet-h2">Connect machines</h2>
      <p className="muted small">
        Enclave OS machines check in to this Harness, and lock, unlock and wipe reach them at their next check-in. This opens a port on your network that serves only the fleet agent protocol.
      </p>
      {error && <div className="notice">{error}</div>}
      {status?.error && <div className="notice">{status.error}</div>}
      <div className="fleet-actions">
        <button className="btn" onClick={() => void toggle()} disabled={!status}>
          {status?.enabled ? "Stop accepting check-ins" : "Accept check-ins"}
        </button>
        {status?.listening && (
          <span className="muted small">
            Listening on port {status.port}. Set the machine's fleet control plane to <span className="mono">http://{host}:{status.port}</span>.
          </span>
        )}
      </div>
      {status?.listening && (
        <div className="fleet-actions">
          <input placeholder="Client name, e.g. northside" value={client} onChange={(e) => setClient(e.target.value)} />
          <button className="btn" disabled={!client.trim()} onClick={() => void mint()}>
            Create enrol token
          </button>
        </div>
      )}
      {token && (
        <p className="muted small">
          Put this one-time token in <span className="mono">/var/lib/enclave-fleet/enroll-token</span> on the machine. It is shown once: <span className="mono">{token}</span>
        </p>
      )}
    </>
  );
}

function FleetRowView(props: { row: FleetRow; onOpen: () => void }) {
  const { id, client, hostname, lastSeen, health: h, state, reasons } = props.row;
  return (
    <tr>
      <td>
        <button className="fleet-machine" onClick={props.onOpen}>
          {hostname || id}
        </button>
        <div className="fleet-why">{client}</div>
      </td>
      <td>
        <StatePill state={state} />
        {props.row.staged && <div className="fleet-why">update staged</div>}
        {reasons.map((r) => (
          <div key={r} className="fleet-why">
            {r}
          </div>
        ))}
      </td>
      {h ? (
        <>
          <td>
            {h.cpus > 0 && <Meter value={loadPct(h)} />}
            <span className="fleet-data">
              {h.load1.toFixed(2)} / {h.cpus} cpu
            </span>
          </td>
          <td>
            <Meter value={memPct(h)} />
          </td>
          <td>
            <Meter value={diskPct(h)} />
          </td>
          <td className="fleet-hide-sm">
            {h.gpus?.length ? (
              <>
                {h.gpus.map((g) => (
                  <div key={g.name} className="fleet-data">
                    {g.name}
                  </div>
                ))}
                <Meter value={vramPct(h)} />
              </>
            ) : (
              <span className="muted">none</span>
            )}
          </td>
          <td className="fleet-hide-sm fleet-data">{modelName(h.model) || "–"}</td>
          <td className="fleet-hide-sm">
            {h.policy ? (
              <span className="fleet-data">
                {h.policy.pack} {h.policy.passed}/{h.policy.total}
              </span>
            ) : (
              <span className="muted">–</span>
            )}
          </td>
        </>
      ) : (
        <td colSpan={6} className="muted">
          no health report yet
        </td>
      )}
      <td className="fleet-data fleet-nowrap">{ago(lastSeen)}</td>
    </tr>
  );
}

function FleetDevicePage(props: { id: string; onBack: () => void }) {
  const [detail, setDetail] = useState<FleetDetail>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [confirm, setConfirm] = useState("");

  const load = useCallback(
    () => api.fleetDevice(props.id).then((d) => (setDetail(d), setError("")), (e) => setError(errorText(e))),
    [props.id],
  );
  useEffect(() => void load(), [load]);

  const run = async (action: "lock" | "unlock" | "wipe", text = "", code = "") => {
    setBusy(true);
    setError("");
    try {
      setDetail(await api.fleetCommand(props.id, action, text, code));
      setMessage("");
      setConfirm("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!detail) {
    return (
      <div className="page fleet-page">
        <button className="fleet-back" onClick={props.onBack}>
          ← Fleet
        </button>
        {error ? (
          <div className="notice">
            <p>{error}</p>
            <button className="btn small" onClick={() => void load()}>
              Try again
            </button>
          </div>
        ) : (
          <p className="muted">Loading the machine…</p>
        )}
      </div>
    );
  }

  const d = detail.device;
  const h = d.last.health;
  const host = d.last.hostname || d.id;
  const policy = h?.policy;
  const services = Object.entries(d.last.services ?? {});
  const gpus = h?.gpus ?? [];

  return (
    <div className="page fleet-page">
      <button className="fleet-back" onClick={props.onBack}>
        ← Fleet
      </button>
      <div className="fleet-breadcrumb muted small">{d.client}</div>
      <div className="page-title row fleet-title">
        <div className="grow">
          <h2 className="fleet-machine-title">
            {host} <StatePill state={detail.state} inTitle />
          </h2>
          <p className="muted small mono">
            {d.id} · enrolled {shortDate(d.enrolled)} · seen {ago(d.lastSeen)} · agent {d.last.agentVersion || "?"}
          </p>
        </div>
        <div className="fleet-title-actions">
          {detail.demo && <span className="tag">Demo data</span>}
          <button className="btn" disabled={busy} onClick={() => void load()}>
            Refresh
          </button>
        </div>
      </div>

      {error && <div className="notice">{error}</div>}
      {detail.error && <div className="notice">{detail.error} The machine shown may be stale; changes are disabled until the registry is readable.</div>}
      {detail.queued && (
        <div className="fleet-note">
          {detail.queued.action[0].toUpperCase() + detail.queued.action.slice(1)} queued. It is delivered the next time this machine checks in (about every 5 minutes), and the result shows under Commands.
        </div>
      )}
      {detail.reasons.map((r) => (
        <div key={r} className={`fleet-note ${detail.state !== "healthy" ? "bad" : ""}`}>
          {r}
        </div>
      ))}

      {h && (
        <div className="fleet-tiles">
          <Tile n={h.load1.toFixed(2)} l={`Load (${h.cpus} CPUs)`} />
          <Tile n={`${Math.round(memPct(h))}%`} l={`Memory of ${gb(h.memTotalMB)}`} />
          <Tile n={`${Math.round(h.diskFreeGB)} GB`} l={`Disk free of ${Math.round(h.diskTotalGB)} GB`} />
          <Tile n={h.tempC ? `${Math.round(h.tempC)} C` : "–"} l="Hottest sensor" />
          <Tile n={uptime(h.uptimeSec)} l="Up since boot" />
        </div>
      )}

      <h2 className="fleet-h2">Last 24 hours</h2>
      <div className="fleet-grid2">
        <Chart title="CPU load" values={d.history.map((s) => s.load)} decimals={2} />
        <Chart title="Memory used" values={d.history.map((s) => s.mem)} max={100} unit="%" decimals={1} />
        <Chart title="Disk used" values={d.history.map((s) => s.disk)} max={100} unit="%" decimals={1} />
        <Chart title="GPU memory used" values={d.history.map((s) => s.vram ?? 0)} max={100} unit="%" decimals={1} />
      </div>

      <div className="fleet-grid2 fleet-detail-cols">
        <section>
          <h2 className="fleet-h2">AI services</h2>
          {h ? (
            <dl className="fleet-kv">
              <dt>Gateway</dt>
              <dd>{h.gatewayOk ? "answering" : <b>not answering</b>}</dd>
              <dt>Local model</dt>
              <dd>
                {h.modelOk ? "answering" : <b>not answering</b>}
                {h.model ? (
                  <>
                    {" · "}
                    <span className="fleet-data">{h.model}</span>
                  </>
                ) : null}
              </dd>
              <dt>Engine</dt>
              <dd className="fleet-data">
                {d.last.hardware.ENCLAVE_ACCEL || "–"} {d.last.hardware.ENCLAVE_MODEL_REASON || ""}
              </dd>
              {services.map(([unit, state]) => (
                <ServiceRow key={unit} unit={unit} state={state} />
              ))}
            </dl>
          ) : (
            <p className="muted small">No health report yet.</p>
          )}
          {!!gpus.length && (
            <>
              <h2 className="fleet-h2">GPUs</h2>
              <div className="table-wrap fleet-table-wrap">
                <table className="audit fleet-table">
                  <thead>
                    <tr>
                      <th>GPU</th>
                      <th>Memory</th>
                      <th>Temp</th>
                      <th>Busy</th>
                    </tr>
                  </thead>
                  <tbody>
                    {gpus.map((g) => (
                      <tr key={g.name}>
                        <td>{g.name}</td>
                        <td>
                          <Meter value={pct(g.vramUsedMB, g.vramTotalMB)} />
                          <span className="fleet-data">
                            {gb(g.vramUsedMB)} / {gb(g.vramTotalMB)}
                          </span>
                        </td>
                        <td className="fleet-data">{Math.round(g.tempC ?? 0)} C</td>
                        <td className="fleet-data">{Math.round(g.utilPct ?? 0)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>

        <section>
          <h2 className="fleet-h2">Software</h2>
          <dl className="fleet-kv">
            <dt>Channel</dt>
            <dd>
              {d.channel}
              {d.pinnedImage ? " (pinned)" : ""}
            </dd>
            <dt>Running</dt>
            <dd className="fleet-data">{shortImage(d.last.bootedImage) || "–"}</dd>
            {d.last.stagedImage && (
              <>
                <dt>Next boot</dt>
                <dd className="fleet-data">{shortImage(d.last.stagedImage)}</dd>
              </>
            )}
            <dt>Audit entries</dt>
            <dd className="fleet-data">{d.auditEntries.toLocaleString()} collected</dd>
            {policy && (
              <>
                <dt>Policy pack</dt>
                <dd>
                  {policy.pack}: {policy.passed} of {policy.total} checks pass
                  {!!policy.failed?.length && <div className="fleet-why">failing: {policy.failed.join(", ")}</div>}
                </dd>
              </>
            )}
            {h && (
              <>
                <dt>Last backup</dt>
                <dd>{ago(h.lastBackup)}</dd>
              </>
            )}
          </dl>
        </section>
      </div>

      <h2 className="fleet-h2">Lock or wipe</h2>
      <p className="muted small">Commands wait here until the machine's fleet agent next checks in, usually within 5 minutes. Check "Connect machines" on the Fleet page if this Harness is not yet accepting check-ins.</p>
      {d.wiped ? (
        <p>
          This machine was wiped{d.wipedAt ? ` on ${stamp(d.wipedAt)}` : ""}. It no longer has its keys or data.
        </p>
      ) : (
        <div className="fleet-grid2">
          <div className="fleet-card">
            <h3>{d.last.locked ? "Unlock" : "Lock"}</h3>
            {d.last.locked ? (
              <>
                <p className="muted small">Locked: {d.last.lockReason || "no reason given"}</p>
                <button className="btn primary" disabled={busy || !!detail.error} onClick={() => void run("unlock")}>
                  Unlock this machine
                </button>
              </>
            ) : (
              <>
                <p className="muted small">Queues a lock for the next fleet-agent check-in. When it runs, it stops the AI services and blocks staff sign-in until you unlock it. Data stays on the machine.</p>
                <label className="field">
                  <span>Message on screen (optional)</span>
                  <input className="input" value={message} placeholder="This machine is locked. Call IT on 555-0100." disabled={!!detail.error} onChange={(e) => setMessage(e.target.value)} />
                </label>
                <button className="btn primary" disabled={busy || !!detail.error} onClick={() => void run("lock", message)}>
                  Lock this machine
                </button>
              </>
            )}
          </div>
          <div className="fleet-card">
            <h3>Wipe</h3>
            <p className="muted small">
              For a lost or stolen machine. Queues a wipe for the next fleet-agent check-in; when it runs, it destroys the box's keys, data and audit copy, then powers off. Audit already collected here is kept. This cannot be undone.
            </p>
            <label className="field">
              <span>
                Type the device id <span className="mono">{d.id}</span> to confirm
              </span>
              <input className="input mono" value={confirm} autoComplete="off" disabled={!!detail.error} onChange={(e) => setConfirm(e.target.value)} />
            </label>
            <button className="btn danger" disabled={busy || !!detail.error || confirm.trim() !== d.id} onClick={() => void run("wipe", "", confirm.trim())}>
              Wipe this machine
            </button>
          </div>
        </div>
      )}

      <h2 className="fleet-h2">Backups held here</h2>
      <p className="muted small">
        This Harness build does not store fleet backup files; the Enclave OS control plane does. {h?.lastBackup ? `The last backup was ${ago(h.lastBackup)}.` : "No backup has been reported."}
      </p>

      <h2 className="fleet-h2">Commands</h2>
      <p className="muted small">A command is delivered at the machine's next check-in and leaves this list once the machine reports the result.</p>
      {d.pendingCommands.length || d.commandLog.length ? (
        <div className="table-wrap fleet-table-wrap">
          <table className="audit fleet-table">
            <thead>
              <tr>
                <th>When</th>
                <th>Action</th>
                <th>Result</th>
              </tr>
            </thead>
            <tbody>
              {d.pendingCommands.map((c) => (
                <tr key={c.id}>
                  <td className="fleet-data">{stamp(c.issued)}</td>
                  <td>
                    {c.action} {c.by && <span className="muted">by {c.by}</span>}
                    {c.message && <div className="fleet-why">{c.message}</div>}
                  </td>
                  <td className="muted">waiting in the registry</td>
                </tr>
              ))}
              {d.commandLog.map((c) => (
                <tr key={`${c.id}-${c.time}`}>
                  <td className="fleet-data">{stamp(c.time)}</td>
                  <td>{c.action}</td>
                  <td>
                    {c.ok ? "done" : <b>failed</b>} {c.detail && <span className="muted">{c.detail}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted small">No commands queued or run yet.</p>
      )}
    </div>
  );
}

function ServiceRow(props: { unit: string; state: string }) {
  return (
    <>
      <dt className="mono">{props.unit}</dt>
      <dd>{props.state}</dd>
    </>
  );
}
