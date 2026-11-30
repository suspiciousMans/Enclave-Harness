import { useEffect, useState } from "react";
import { api, type MemoryEntry, type MemoryState } from "./api";
import { Icon } from "./icons";

const base = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** What the assistant remembers: facts for every chat, facts for one folder, and what it learned by itself. */
export function MemoryView() {
  const [m, setM] = useState<MemoryState>();
  const [err, setErr] = useState("");
  const [add, setAdd] = useState("");
  const [scope, setScope] = useState<"global" | "folder">("global");
  const [text, setText] = useState("");
  const [saved, setSaved] = useState("");
  const apply = (s: MemoryState) => (setM(s), setText(s.text), setErr(""));
  const run = (p: Promise<MemoryState>) => p.then(apply, (e) => setErr((e as Error).message));
  useEffect(() => void run(api.memory()), []);
  if (!m) return <div className="page narrow">{err ? <p className="error">{err}</p> : <p className="muted">Loading…</p>}</div>;
  const here = m.workspace;
  const groups: { key: string; title: string; note?: string; rows: MemoryEntry[] }[] = [
    { key: "global", title: "Everywhere", note: "Used in every chat.", rows: m.entries.filter((e) => e.scope === "global") },
    { key: "folder", title: `This folder · ${base(here)}`, note: here, rows: m.entries.filter((e) => e.scope === "folder" && e.folder?.toLowerCase() === here.toLowerCase()) },
    { key: "other", title: "Other folders", note: "Only used when the assistant works in that folder.", rows: m.entries.filter((e) => e.scope === "folder" && e.folder?.toLowerCase() !== here.toLowerCase()) },
  ];
  const learned = m.entries.filter((e) => e.source === "learned").length;
  return (
    <div className="page narrow memory-page">
      <div className="page-title">
        <h2>Memory</h2>
        <p className="muted small">
          What the assistant remembers between chats, saved on this machine. Edit or remove anything. Keep secrets out. For notes about a project, put an ENCLAVE.md file in the folder.
        </p>
      </div>
      {err && <p className="error">{err}</p>}
      <button className="memory-auto" role="switch" aria-checked={m.auto} onClick={() => run(api.memoryAuto(!m.auto))}>
        <span className={`switch ${m.auto ? "on" : ""}`} />
        <span className="grow">
          <span className="label">Learn from my chats</span>
          <span className="muted small"> The assistant notes lasting preferences and details by itself. They show here as “learned”; edit one to keep it.</span>
        </span>
      </button>
      <form
        className="add-row memory-add"
        onSubmit={(e) => {
          e.preventDefault();
          if (!add.trim()) return;
          run(api.addMemory(add.trim(), scope));
          setAdd("");
        }}
      >
        <input className="input" placeholder="Add a fact, e.g. Our fiscal year ends in June" value={add} onChange={(e) => setAdd(e.target.value)} />
        <div className="seg small" role="group" aria-label="Where it applies">
          <button type="button" className={scope === "global" ? "on" : ""} onClick={() => setScope("global")}>
            Everywhere
          </button>
          <button type="button" className={scope === "folder" ? "on" : ""} onClick={() => setScope("folder")} title={here}>
            This folder
          </button>
        </div>
        <button className="btn primary">Add</button>
      </form>
      {groups.map((g) =>
        g.key === "other" && !g.rows.length ? null : (
          <section key={g.key} className="memory-group">
            <h3 className="label">
              {g.title} <span className="muted">{g.rows.length}</span>
            </h3>
            <ul className="ruled memory-list">
              {g.rows.map((e) => (
                <MemoryRow key={e.id + e.text} e={e} here={g.key !== "other"} onSave={(patch) => run(api.editMemory(e.id, patch))} onRemove={() => run(api.removeMemory(e.id))} />
              ))}
              {!g.rows.length && <li className="muted">{g.key === "global" ? "Nothing saved yet." : "Nothing for this folder yet."}</li>}
            </ul>
          </section>
        ),
      )}
      <details className="raw">
        <summary className="label">Edit everywhere-facts as text</summary>
        <textarea className="input mono" rows={8} value={text} onChange={(e) => setText(e.target.value)} />
        <div className="form-foot">
          <span className="muted small">{saved}</span>
          <button
            className="btn primary"
            onClick={() =>
              run(api.saveMemory(text)).then(() => (setSaved("Saved"), setTimeout(() => setSaved(""), 1500)))
            }
          >
            Save
          </button>
        </div>
      </details>
      {m.entries.length > 0 && (
        <div className="form-foot memory-foot">
          <span className="muted small">{learned ? `${learned} learned by the assistant` : ""}</span>
          <button
            className="btn"
            onClick={() => {
              if (confirm(`Forget all ${m.entries.length} memories?`)) run(api.clearMemory());
            }}
          >
            Forget everything
          </button>
        </div>
      )}
    </div>
  );
}

function MemoryRow(props: { e: MemoryEntry; here: boolean; onSave: (p: { text?: string; scope?: "global" | "folder" }) => void; onRemove: () => void }) {
  const { e } = props;
  const [edit, setEdit] = useState(false);
  const [v, setV] = useState(e.text);
  const done = () => {
    setEdit(false);
    if (v.trim() && v.trim() !== e.text) props.onSave({ text: v });
    else if (e.source === "learned") props.onSave({ text: e.text }); // looking at it and leaving it keeps it
    setV(e.text);
  };
  return (
    <li className={`memory-row ${e.source}`}>
      <span className="sq" />
      {edit ? (
        <input
          className="input grow"
          autoFocus
          value={v}
          onChange={(x) => setV(x.target.value)}
          onBlur={done}
          onKeyDown={(x) => (x.key === "Enter" ? done() : x.key === "Escape" && (setV(e.text), setEdit(false)))}
        />
      ) : (
        <button className="memory-text grow" title="Edit" onClick={() => setEdit(true)}>
          {e.text}
        </button>
      )}
      {e.source === "learned" && <span className="tag learned">Learned</span>}
      {e.source === "assistant" && <span className="tag">Assistant</span>}
      {props.here && (
        <button className="icon-btn" title={e.scope === "global" ? "Only for this folder" : "Use everywhere"} aria-label={e.scope === "global" ? "Make this folder-only" : "Make this global"} onClick={() => props.onSave({ scope: e.scope === "global" ? "folder" : "global" })}>
          <Icon.Folder />
        </button>
      )}
      <button className="icon-btn" title="Forget" aria-label="Forget" onClick={props.onRemove}>
        <Icon.X />
      </button>
    </li>
  );
}
