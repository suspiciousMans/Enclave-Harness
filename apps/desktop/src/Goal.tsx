import { useState } from "react";
import { type Goal } from "./api";

/** 0 to 100 from the plan's steps; a finished goal is 100. */
export const goalPct = (g: Goal) => (g.status === "done" ? 100 : g.steps.length ? Math.round((g.steps.filter((s) => s.status === "done").length / g.steps.length) * 100) : 0);

const LABEL: Record<Goal["status"], string> = { active: "Working", done: "Done", blocked: "Needs you", stopped: "Stopped", limit: "Paused" };
const TAG: Record<Goal["status"], string> = { active: "run-running", done: "run-done", blocked: "run-waiting", stopped: "run-stopped", limit: "run-waiting" };

/** Ten squares, filled for the share done. */
function Bar({ pct }: { pct: number }) {
  const n = Math.round(pct / 10);
  return (
    <span className="goal-bar" role="img" aria-label={`${pct}% done`}>
      {Array.from({ length: 10 }, (_, i) => (
        <i key={i} className={i < n ? "on" : ""} />
      ))}
    </span>
  );
}

/**
 * The goal for this chat, docked above the composer: what was asked, how far along it is, what it is on
 * now, how it will know it is done, and (when it stopped) what it needs from the person.
 */
export function GoalCard(props: { goal: Goal; busy: boolean; waiting?: boolean; onStop: () => void; onClear: () => void }) {
  const g = props.goal;
  const [open, setOpen] = useState(false);
  const pct = goalPct(g);
  const now = g.status === "active" ? (g.steps.find((s) => s.status === "in_progress") ?? g.steps.find((s) => s.status === "pending"))?.step : undefined;
  const lastCheck = g.checks[g.checks.length - 1];
  return (
    <section className={`goal-card ${g.status} ${open ? "open" : "closed"}`} aria-label="Goal">
      <div className="goal-head">
        <span className="label">Goal</span>
        <span className={`tag ${props.waiting && g.status === "active" ? "run-waiting" : TAG[g.status]}`}>{props.waiting && g.status === "active" ? "Waiting for you" : LABEL[g.status]}</span>
        <Bar pct={pct} />
        <span className="mono small goal-meta">
          {pct}% · round {g.round}/{g.maxRounds}
        </span>
        <span className="spacer" />
        {props.waiting && (
          <button className="link-btn mono small" onClick={() => document.querySelector(".permit")?.scrollIntoView({ block: "center", behavior: "smooth" })}>
            Review
          </button>
        )}
        <button className="link-btn mono small" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Less" : "Details"}
        </button>
        {props.busy ? (
          <button className="link-btn mono small danger" onClick={props.onStop}>
            Stop
          </button>
        ) : (
          <button className="link-btn mono small" title="Drop the goal; the chat stays" onClick={props.onClear}>
            Clear
          </button>
        )}
      </div>
      <p className="goal-text">{g.text}</p>
      {now && (
        <p className="goal-now small">
          <span className="mono muted">NOW</span> {now}
        </p>
      )}
      {g.status === "blocked" && g.blocker && (
        <div className="goal-ask">
          <span className="label">It needs</span>
          <p>{g.blocker}</p>
          <p className="muted small">Reply below and it carries on from here.</p>
        </div>
      )}
      {g.status === "limit" && g.blocker && <p className="goal-ask muted small">{g.blocker}</p>}
      {g.status === "stopped" && <p className="muted small goal-ask">Stopped. Reply to let it carry on, or clear the goal.</p>}
      {open && g.status === "done" && g.summary && <p className="goal-result small">{g.summary}</p>}
      {open && (
        <div className="goal-more">
          {!!g.criteria.length && (
            <>
              <div className="label">Done when</div>
              <ul className="goal-criteria">
                {g.criteria.map((c, i) => (
                  <li key={i} className={g.status === "done" ? "met" : ""}>
                    <span className="sq" />
                    {c}
                  </li>
                ))}
              </ul>
            </>
          )}
          {lastCheck && (
            <p className={`small goal-check ${lastCheck.ok ? "ok" : "bad"}`}>
              <span className="mono">{lastCheck.ok ? "CHECKED" : "CHECK FAILED"}</span> {lastCheck.text}
            </p>
          )}
          {!g.criteria.length && !lastCheck && <p className="muted small">Details appear once it has planned the work.</p>}
        </div>
      )}
    </section>
  );
}
