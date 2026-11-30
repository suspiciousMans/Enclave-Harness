import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { api, type DiffLine, type GitFile, type GitState } from "./api";
import { Icon } from "./icons";
import { DiffView } from "./Preview";

const MARK: Record<GitFile["status"], string> = { M: "Changed", A: "Added", D: "Deleted", R: "Renamed", "?": "New", U: "Conflict" };
const when = (iso: string) => {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
};

/** Changes: what changed in the folder (the assistant's edits and yours), read as a diff, committed, put back or branched. */
export function ChangesView(props: { workspace: string }) {
  const [st, setSt] = useState<GitState>();
  const [err, setErr] = useState("");
  const [sel, setSel] = useState<string>();
  const [diff, setDiff] = useState<{ lines: DiffLine[]; truncated: boolean }>();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const [review, setReview] = useState("");
  const [newBranch, setNewBranch] = useState("");
  const [branching, setBranching] = useState(false);
  const known = useRef<Set<string>>(new Set());

  const load = useCallback(() => api.git().then((s) => (setSt(s), setErr("")), (e) => setErr((e as Error).message)), []);
  useEffect(() => {
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [load, props.workspace]);

  // New files in the list start ticked; ones that went away drop out of the selection.
  useEffect(() => {
    if (!st) return;
    const paths = new Set(st.files.map((f) => f.path));
    const fresh = st.files.map((f) => f.path).filter((x) => !known.current.has(x));
    known.current = paths;
    setPicked((p) => new Set([...[...p].filter((x) => paths.has(x)), ...fresh]));
    setSel((s) => (s && paths.has(s) ? s : st.files[0]?.path));
  }, [st]);

  const key = st?.files.find((f) => f.path === sel) ? `${sel}|${st?.files.map((f) => f.status + f.staged).join("")}` : "";
  useEffect(() => {
    if (!sel) return setDiff(undefined);
    let live = true;
    api.gitDiff(sel).then((d) => live && setDiff(d), () => live && setDiff(undefined));
    return () => {
      live = false;
    };
  }, [sel, key]);

  const act = async <T,>(name: string, p: Promise<T>, then?: (r: T) => void) => {
    setBusy(name);
    setErr("");
    try {
      then?.(await p);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy("");
  };

  if (!st) return <div className="page">{err ? <p className="error">{err}</p> : <p className="muted">Loading…</p>}</div>;
  if (!st.installed)
    return (
      <div className="page narrow">
        <PageTitle />
        <p className="muted">Git is not installed on this computer. Install it from git-scm.com, then come back here to see, commit and undo the assistant's changes.</p>
      </div>
    );
  if (!st.repo)
    return (
      <div className="page narrow">
        <PageTitle />
        <div className="git-empty">
          <h3>This folder is not tracked yet</h3>
          <p className="muted small">
            Start tracking it and every change the assistant makes can be read as a diff, saved as a step you can go back to, or put back. Nothing leaves this machine.
          </p>
          <p className="mono small muted">{props.workspace}</p>
          {err && <p className="error">{err}</p>}
          <button className="btn primary" disabled={!!busy} onClick={() => act("init", api.gitInit(), (s) => (setSt(s), setNote("")))}>
            Start tracking changes
          </button>
        </div>
      </div>
    );

  const files = st.files;
  const chosen = files.filter((f) => picked.has(f.path));
  const top = st.log[0];
  const toggle = (p: string) => setPicked((s) => (s.has(p) ? new Set([...s].filter((x) => x !== p)) : new Set([...s, p])));
  const paths = chosen.length === files.length ? undefined : chosen.map((f) => f.path);
  const onMain = !st.detached && (st.branch === "main" || st.branch === "master");
  return (
    <div className="page git-page">
      <PageTitle />
      {err && <p className="error" role="alert">{err}</p>}
      {note && <p className="small ok-text" role="status">{note}</p>}

      <div className="git-bar">
        <label className="git-branch">
          <span className="label">Branch</span>
          <select className="input" value={st.branch ?? ""} disabled={!!busy || !st.branches.length} onChange={(e) => act("switch", api.gitSwitch(e.target.value), (s) => (setSt(s), setNote(`Switched to ${e.target.value}.`)))}>
            {st.detached && <option value="">(detached)</option>}
            {st.branches.map((b) => (
              <option key={b}>{b}</option>
            ))}
            {!st.branches.length && <option>{st.branch}</option>}
          </select>
        </label>
        {branching ? (
          <form
            className="git-newbranch"
            onSubmit={(e) => {
              e.preventDefault();
              if (newBranch.trim()) act("branch", api.gitBranch(newBranch.trim()), (s) => (setSt(s), setBranching(false), setNewBranch(""), setNote(`New branch ${newBranch.trim()}. Your changes came with you.`)));
            }}
          >
            <input className="input mono" autoFocus placeholder="ai/tidy-up" value={newBranch} onChange={(e) => setNewBranch(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setBranching(false)} />
            <button className="btn primary" disabled={!newBranch.trim() || !!busy}>
              Create
            </button>
            <button type="button" className="btn" onClick={() => setBranching(false)}>
              Cancel
            </button>
          </form>
        ) : (
          <button className="btn" onClick={() => setBranching(true)}>
            New branch
          </button>
        )}
        <span className="grow" />
        <span className="muted small mono">{st.upstream ? `${st.upstream} · ↑${st.ahead} ↓${st.behind}` : "not shared anywhere"}</span>
        <button className="icon-btn" title="Refresh" aria-label="Refresh" onClick={load}>
          <Icon.Reload />
        </button>
      </div>
      {onMain && files.length > 0 && (
        <p className="muted small git-tip">
          You are on <b>{st.branch}</b>. Put the assistant's work on its own branch with “New branch”, so the main line stays as it was until you are happy.
        </p>
      )}

      {!files.length ? (
        <div className="git-clean">
          <span className="sq ok" /> Nothing has changed since the last commit.
        </div>
      ) : (
        <div className="git-grid">
          <div className="git-files">
            <div className="git-files-head">
              <label className="check">
                <input type="checkbox" checked={chosen.length === files.length} ref={(el) => { if (el) el.indeterminate = chosen.length > 0 && chosen.length < files.length; }} onChange={(e) => setPicked(e.target.checked ? new Set(files.map((f) => f.path)) : new Set())} />
                <span className="label">
                  {files.length} changed file{files.length === 1 ? "" : "s"}
                </span>
              </label>
            </div>
            <ul className="ruled git-list">
              {files.map((f) => (
                <li key={f.path} className={sel === f.path ? "on" : ""}>
                  <input type="checkbox" aria-label={`Include ${f.path}`} checked={picked.has(f.path)} onChange={() => toggle(f.path)} />
                  <button className="git-file grow" onClick={() => setSel(f.path)}>
                    <span className="mono git-path">{f.path}</span>
                    <span className="muted small">{MARK[f.status]}</span>
                  </button>
                  <button
                    className="icon-btn"
                    title={f.status === "?" ? "Delete this new file" : "Put it back as it was"}
                    aria-label={`Undo changes to ${f.path}`}
                    disabled={!!busy}
                    onClick={() => confirm(f.status === "?" ? `Delete the new file ${f.path}?` : `Put ${f.path} back as it was at the last commit? Your edits to it are lost.`) && act("discard", api.gitDiscard(f.path), (r) => (setSt(r.state), setNote(`${f.path}: ${r.result}.`)))}
                  >
                    <Icon.Undo />
                  </button>
                </li>
              ))}
            </ul>
            <div className="git-commit">
              <textarea className="input" rows={3} placeholder="What changed, in a few words" value={msg} onChange={(e) => setMsg(e.target.value)} />
              <div className="git-commit-row">
                <button className="btn" disabled={!!busy || !chosen.length} onClick={() => act("msg", api.gitMessage(paths ? chosen.map((f) => f.path) : undefined), (r) => setMsg(r.text))}>
                  {busy === "msg" ? "Writing…" : "Write a message"}
                </button>
                <button className="btn" disabled={!!busy || !chosen.length} onClick={() => act("review", api.gitReview(paths ? chosen.map((f) => f.path) : undefined), (r) => setReview(r.text))}>
                  {busy === "review" ? "Reading…" : "Review"}
                </button>
                <span className="grow" />
                <button
                  className="btn primary"
                  disabled={!!busy || !chosen.length || !msg.trim()}
                  onClick={() => act("commit", api.gitCommit(msg, paths), (r) => (setSt(r.state), setMsg(""), setReview(""), setNote(`Committed ${r.hash}.`)))}
                >
                  Commit {chosen.length === files.length ? "all" : chosen.length}
                </button>
              </div>
            </div>
          </div>
          <div className="git-diff">
            <div className="git-diff-head mono small">{sel}</div>
            <div className="git-diff-body">{diff ? <DiffView lines={diff.lines.length ? diff.lines : undefined} max={2000} /> : <p className="muted small pad">Pick a file.</p>}</div>
            {diff?.truncated && <p className="muted small pad">Long change: the first part is shown.</p>}
          </div>
        </div>
      )}

      {review && (
        <section className="git-review">
          <div className="git-review-head">
            <h3 className="label">Review</h3>
            <button className="icon-btn" aria-label="Close review" onClick={() => setReview("")}>
              <Icon.X />
            </button>
          </div>
          <div className="md small">
            <ReactMarkdown>{review}</ReactMarkdown>
          </div>
          <p className="muted small">A model's read of the diff: a second pair of eyes, not a guarantee.</p>
        </section>
      )}

      <section className="git-log">
        <h3 className="label">Recent commits</h3>
        <ul className="ruled">
          {st.log.slice(0, 8).map((c, i) => (
            <li key={c.hash}>
              <span className="mono muted small">{c.hash.slice(0, 7)}</span>
              <span className="grow">{c.subject}</span>
              <span className="muted small">{c.local ? "not pushed · " : ""}{when(c.date)}</span>
              {i === 0 && c.local && st.log.length > 1 && (
                <button className="btn" disabled={!!busy} onClick={() => confirm(`Take back “${c.subject}”? Its changes stay in the folder, uncommitted.`) && act("undo", api.gitUndo(), (r) => (setSt(r.state), setNote(`Took back “${r.subject}”. Its changes are in the list above.`)))}>
                    Undo commit
                  </button>
                )}
            </li>
          ))}
          {!st.log.length && <li className="muted">No commits yet.</li>}
        </ul>
      </section>
    </div>
  );
}

function PageTitle() {
  return (
    <div className="page-title">
      <h2>Changes</h2>
      <p className="muted small">What changed in the working folder, from the assistant or from you. Read each change, keep what you want in a commit, and put back the rest. Commits stay on this machine unless you push them yourself.</p>
    </div>
  );
}
