import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { type PlanDraft, type PlanStep } from "./api";

/**
 * The plan for this chat, docked above the composer. While it is being drafted the assistant is
 * read-only; once it is ready the person can edit the Markdown and the steps, then approve it.
 */
export function PlanCard(props: {
  plan: PlanDraft;
  busy: boolean;
  onApprove: () => void;
  onSave: (markdown: string, steps: PlanStep[]) => void;
  onDiscard: () => void;
}) {
  const p = props.plan;
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState(p.status === "review");
  const [markdown, setMarkdown] = useState(p.markdown);
  const [steps, setSteps] = useState(p.steps.map((s) => s.step).join("\n"));

  const save = () => {
    const list = steps
      .split("\n")
      .map((s) => s.trim().replace(/^\d+[.)]\s*/, ""))
      .filter(Boolean)
      .map((step) => ({ step, status: "pending" as const }));
    if (!markdown.trim() || !list.length) return;
    props.onSave(markdown.trim(), list);
    setEditing(false);
  };

  if (p.status === "approved") {
    return (
      <section className={`plan-card approved ${open ? "open" : "closed"}`} aria-label="Approved plan">
        <div className="goal-head">
          <span className="label">Plan</span>
          <span className="tag run-running">Approved</span>
          <span className="goal-meta mono small">
            {p.steps.filter((s) => s.status === "done").length}/{p.steps.length} steps
          </span>
          <span className="spacer" />
          <span className="muted small">{props.busy ? "Building it now" : "The assistant will carry this out"}</span>
          <button className="link-btn mono small" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "Less" : "Details"}
          </button>
          <button className="link-btn mono small" title="Drop the plan; later messages work normally" onClick={props.onDiscard} disabled={props.busy}>
            Clear
          </button>
        </div>
        <p className="goal-text">{p.goal}</p>
        {open && (
          <>
            <div className="md plan-md">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{p.markdown}</ReactMarkdown>
            </div>
            {!!p.steps.length && (
              <ol className="plan plan-steps ruled">
                {p.steps.map((s, i) => (
                  <li key={i} className={s.status}>
                    <span className="sq" />
                    {s.step}
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </section>
    );
  }

  return (
    <section className={`plan-card ${p.status} ${open ? "open" : "closed"}`} aria-label="Plan">
      <div className="goal-head">
        <span className="label">Plan</span>
        <span className={`tag ${p.status === "review" ? "run-waiting" : "run-running"}`}>{p.status === "review" ? "Ready for review" : "Drafting"}</span>
        {p.status === "review" && (
          <span className="goal-meta mono small">
            {p.steps.length} step{p.steps.length === 1 ? "" : "s"}
          </span>
        )}
        <span className="spacer" />
        <button className="link-btn mono small" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Less" : "Details"}
        </button>
        {p.status === "drafting" && (
          <button className="link-btn mono small danger" onClick={props.onDiscard} disabled={props.busy}>
            Discard
          </button>
        )}
        {p.status === "review" && !editing && (
          <>
            <button
              className="link-btn mono small"
              onClick={() => {
                setMarkdown(p.markdown);
                setSteps(p.steps.map((s) => s.step).join("\n"));
                setOpen(true);
                setEditing(true);
              }}
              disabled={props.busy}
            >
              Edit
            </button>
            <button className="link-btn mono small" onClick={() => setOpen(true)}>
              Review
            </button>
            <button className="link-btn mono small danger" onClick={props.onDiscard} disabled={props.busy}>
              Discard
            </button>
            <button className="btn primary small" onClick={props.onApprove} disabled={props.busy}>
              Approve &amp; build
            </button>
          </>
        )}
        {editing && (
          <>
            <button className="btn ghost small" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button className="btn primary small" onClick={save} disabled={!markdown.trim() || !steps.trim()}>
              Save plan
            </button>
          </>
        )}
      </div>
      <p className="goal-text">{p.goal}</p>
      {p.status === "drafting" && <p className="muted small">Researching read-only. Nothing changes until you approve.</p>}
      {open &&
        (editing ? (
          <div className="plan-edit">
            <label className="fieldset">
              <span className="label">Plan</span>
              <textarea className="input mono" rows={12} value={markdown} onChange={(e) => setMarkdown(e.target.value)} />
            </label>
            <label className="fieldset">
              <span className="label">Steps, one per line</span>
              <textarea className="input mono" rows={6} value={steps} onChange={(e) => setSteps(e.target.value)} />
            </label>
          </div>
        ) : (
          <>
            <div className="md plan-md">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{p.markdown}</ReactMarkdown>
            </div>
            {!!p.steps.length && (
              <ol className="plan plan-steps ruled">
                {p.steps.map((s, i) => (
                  <li key={i} className={s.status}>
                    <span className="sq" />
                    {s.step}
                  </li>
                ))}
              </ol>
            )}
          </>
        ))}
    </section>
  );
}
