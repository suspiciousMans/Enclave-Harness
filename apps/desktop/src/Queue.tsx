import { useState } from "react";

export interface QueuedPrompt {
  id: string;
  text: string;
  files: string[];
}

export interface Aside {
  id: number;
  question: string;
  answer?: string;
  error?: string;
}

/** Pure list helpers, so the order rules are easy to test. */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || from >= list.length) return list;
  const next = list.slice();
  const [it] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(next.length, to)), 0, it);
  return next;
}

/** Waiting prompts: visible, editable, reorderable. They start one by one after the current reply. */
export function QueuePanel(props: {
  items: QueuedPrompt[];
  paused: boolean;
  busy: boolean;
  onChange: (items: QueuedPrompt[]) => void;
  onResume: () => void;
}) {
  const [editing, setEditing] = useState<string>();
  const [draft, setDraft] = useState("");
  const [dragging, setDragging] = useState<number>();
  const [over, setOver] = useState<number>();
  if (!props.items.length) return null;
  const set = props.onChange;
  const save = (id: string) => {
    if (draft.trim()) set(props.items.map((q) => (q.id === id ? { ...q, text: draft.trim() } : q)));
    setEditing(undefined);
  };
  return (
    <section className={`queue corners ${props.paused ? "paused" : ""}`} aria-label="Prompt queue">
      <header className="queue-head mono">
        <span>{props.paused ? "Queue paused" : props.busy ? "Up next" : "Starting"}</span>
        <span className="queue-count">{props.items.length}</span>
        <span className="spacer" />
        {props.paused && (
          <button className="link-btn mono" onClick={props.onResume}>
            Resume
          </button>
        )}
        <button className="link-btn mono" onClick={() => set([])}>
          Clear
        </button>
      </header>
      <ol className="queue-list">
        {props.items.map((q, i) => (
          <li
            key={q.id}
            className={`queue-row ${over === i && dragging !== undefined && dragging !== i ? "over" : ""}`}
            draggable={editing !== q.id}
            onDragStart={() => setDragging(i)}
            onDragOver={(e) => (e.preventDefault(), setOver(i))}
            onDragEnd={() => (setDragging(undefined), setOver(undefined))}
            onDrop={(e) => {
              e.preventDefault();
              if (dragging !== undefined) set(moveItem(props.items, dragging, i));
              setDragging(undefined);
              setOver(undefined);
            }}
          >
            <span className="queue-no mono">{String(i + 1).padStart(2, "0")}</span>
            {editing === q.id ? (
              <input
                className="queue-edit"
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") save(q.id);
                  if (e.key === "Escape") setEditing(undefined);
                }}
                onBlur={() => save(q.id)}
              />
            ) : (
              <button className="queue-text" title="Edit" onClick={() => (setEditing(q.id), setDraft(q.text))}>
                {q.text}
                {q.files.length ? <span className="mono queue-files"> · {q.files.length} file{q.files.length === 1 ? "" : "s"}</span> : null}
              </button>
            )}
            <span className="queue-tools">
              <button title="Move up" aria-label="Move up" disabled={i === 0} onClick={() => set(moveItem(props.items, i, i - 1))}>
                ▲
              </button>
              <button title="Move down" aria-label="Move down" disabled={i === props.items.length - 1} onClick={() => set(moveItem(props.items, i, i + 1))}>
                ▼
              </button>
              <button title="Remove" aria-label="Remove" onClick={() => set(props.items.filter((x) => x.id !== q.id))}>
                ✕
              </button>
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** "btw" answers: shown beside the chat, never inside it, and gone when dismissed. */
export function AsideCards(props: { items: Aside[]; onClose: (id: number) => void }) {
  if (!props.items.length) return null;
  return (
    <div className="asides">
      {props.items.map((a) => (
        <article key={a.id} className="aside corners">
          <header className="mono">
            <span>btw</span>
            <span className="aside-q">{a.question}</span>
            <button aria-label="Dismiss" title="Dismiss" onClick={() => props.onClose(a.id)}>
              ✕
            </button>
          </header>
          <p className={a.error ? "aside-err" : a.answer ? "" : "aside-wait mono"}>{a.error ?? a.answer ?? "thinking…"}</p>
        </article>
      ))}
    </div>
  );
}
