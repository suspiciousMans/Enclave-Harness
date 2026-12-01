import { useState } from "react";
import { type Timeline as TimelineData } from "./api";

/** Every turn in the chat, with what it touched; rewinding puts the chat, artifacts and files back. */
export function Timeline(props: { data?: TimelineData; busy?: boolean; onRewind: (keep: number, title: string, opts: { files: boolean; artifacts: boolean }) => void }) {
  const turns = props.data?.turns ?? [];
  const [pending, setPending] = useState<{ keep: number; title: string }>();
  const [files, setFiles] = useState(true);
  const [artifacts, setArtifacts] = useState(true);
  const ask = (keep: number, title: string) => {
    setPending({ keep, title });
    setFiles(true);
    setArtifacts(true);
  };
  return (
    <div className="timeline ruled">
      {turns.map((t, i) => (
        <div key={t.keep} className="timeline-row">
          <span className="when mono">{String(i + 1).padStart(2, "0")}</span>
          <span className="timeline-title" title={t.title}>
            {t.title}
            {!!t.files.length && <span className="timeline-files mono">{t.files.slice(0, 4).join(" · ")}{t.files.length > 4 ? ` · +${t.files.length - 4}` : ""}</span>}
          </span>
          <button className="link-btn mono small" disabled={props.busy || !!pending} title="Put the chat back to this turn" onClick={() => ask(t.keep, t.title)}>
            Rewind
          </button>
        </div>
      ))}
      {pending && (
        <div className="timeline-confirm" role="dialog" aria-label="Confirm rewind">
          <p className="small">
            Rewind to <strong>{pending.title}</strong>? That turn's request goes back in the composer; later messages are removed.
          </p>
          <div className="timeline-choices mono small">
            <label>
              <input type="checkbox" checked={files} onChange={(e) => setFiles(e.target.checked)} /> restore files
            </label>
            <label>
              <input type="checkbox" checked={artifacts} onChange={(e) => setArtifacts(e.target.checked)} /> restore artifacts
            </label>
          </div>
          <div className="timeline-actions">
            <button className="btn ghost small" onClick={() => setPending(undefined)}>
              Cancel
            </button>
            <button
              className="btn primary small"
              disabled={props.busy}
              onClick={() => {
                props.onRewind(pending.keep, pending.title, { files, artifacts });
                setPending(undefined);
              }}
            >
              Rewind
            </button>
          </div>
        </div>
      )}
      {!turns.length && <div className="muted small empty">Turns appear here once you have sent a message.</div>}
    </div>
  );
}
