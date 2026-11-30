import { useCallback, useEffect, useState } from "react";
import { api, type FolderListing, type TreeEntry } from "./api";
import { Icon } from "./icons";
import { PREVIEWABLE } from "./Preview";

const sizeText = (n?: number) => (n === undefined ? "" : n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

/** A dialog for choosing the folder the assistant works in. Folders only; the choice is confirmed with the button. */
export function FolderPicker(props: { start?: string; current?: string; onPick: (dir: string) => void; onClose: () => void }) {
  const [list, setList] = useState<FolderListing>();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");
  const go = useCallback((p?: string) => {
    api
      .folders(p)
      .then((l) => (setList(l), setTyped(l.path), setError("")))
      .catch((e) => setError((e as Error).message));
  }, []);
  useEffect(() => go(props.start), [go, props.start]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && props.onClose();
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [props]);
  const crumbs = list ? list.path.split(/[\\/]/).filter(Boolean) : [];
  return (
    <div className="modal-backdrop folder-backdrop" onClick={props.onClose}>
      <div className="modal folder-picker" role="dialog" aria-label="Choose a folder" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Choose a folder</h2>
          <button className="icon-btn" title="Close" onClick={props.onClose}>
            <Icon.X />
          </button>
        </div>
        <p className="muted small fp-note">The assistant can read and change files only inside the folder you choose. Nothing leaves this computer.</p>
        <form
          className="fp-path"
          onSubmit={(e) => (e.preventDefault(), go(typed))}
        >
          <button type="button" className="btn" disabled={!list?.parent} title="Up one level" onClick={() => go(list?.parent)}>
            Up
          </button>
          <input className="input mono" value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Folder path" spellCheck={false} />
          <button className="btn" type="submit">
            Go
          </button>
        </form>
        <div className="fp-body">
          <nav className="fp-places" aria-label="Places">
            {list?.places.map((p) => (
              <button key={p.path} className={list.path === p.path ? "on" : ""} onClick={() => go(p.path)} title={p.path}>
                <Icon.Folder /> {p.name}
              </button>
            ))}
          </nav>
          <div className="fp-list ruled" role="listbox" aria-label={list?.path}>
            {list?.folders.map((f) => (
              <button
                key={f.path}
                role="option"
                aria-selected={false}
                className="fp-row"
                disabled={!f.allowed}
                title={f.allowed ? f.path : "Your organisation's policy does not allow this folder"}
                onClick={() => go(f.path)}
                onDoubleClick={() => f.allowed && props.onPick(f.path)}
              >
                <Icon.Folder /> <span className="grow">{f.name}</span>
                {!f.allowed && <span className="mono small muted">locked</span>}
                <Icon.Chevron />
              </button>
            ))}
            {list && !list.folders.length && <p className="muted small pad">No folders inside this one.</p>}
            {!list && !error && <p className="muted small pad">Loading…</p>}
          </div>
        </div>
        {error && <p className="danger-text small">{error}</p>}
        <div className="modal-foot fp-foot">
          <span className="mono small muted clip grow" title={list?.path}>
            {crumbs.length ? crumbs[crumbs.length - 1] : list?.path}
          </span>
          <button className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!list || list.path === props.current} onClick={() => list && props.onPick(list.path)}>
            {list?.path === props.current ? "Already working here" : "Work in this folder"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** The workspace as a tree: folders open in place, files open in the preview pane. */
export function FileTree(props: { root: string; rev: number; active?: string; onOpen: (path: string) => void; onAttach: (path: string) => void }) {
  const [levels, setLevels] = useState<Record<string, TreeEntry[]>>({});
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [more, setMore] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const load = useCallback(async (dir: string) => {
    try {
      const r = await api.tree(dir);
      setLevels((l) => ({ ...l, [dir]: r.entries }));
      setMore((m) => {
        const n = new Set(m);
        if (r.truncated) n.add(dir);
        else n.delete(dir);
        return n;
      });
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  // A new folder, or a change the assistant made, reloads what is open.
  useEffect(() => {
    setLevels({});
    setOpen(new Set());
  }, [props.root]);
  useEffect(() => {
    load("");
    open.forEach((d) => load(d));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.root, props.rev, load]);
  const toggle = (e: TreeEntry) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(e.path)) n.delete(e.path);
      else (n.add(e.path), levels[e.path] || load(e.path));
      return n;
    });
  const rows = (dir: string, depth: number): React.ReactNode =>
    (levels[dir] ?? []).map((e) => (
      <div key={e.path}>
        <div className={`tree-row ${props.active === e.path ? "active" : ""}`} style={{ paddingLeft: 6 + depth * 14 }}>
          <button
            className="tree-main"
            title={e.path}
            aria-expanded={e.dir ? open.has(e.path) : undefined}
            onClick={() => (e.dir ? toggle(e) : PREVIEWABLE.test(e.name) ? props.onOpen(e.path) : api.open(e.path).catch(() => {}))}
          >
            <span className={`tree-caret ${e.dir ? (open.has(e.path) ? "down" : "") : "none"}`}>{e.dir && <Icon.Chevron />}</span>
            {e.dir ? <Icon.Folder /> : <Icon.File />}
            <span className="tree-name">{e.name}</span>
            {!e.dir && <span className="tree-size mono">{sizeText(e.size)}</span>}
          </button>
          {!e.dir && (
            <button className="tree-act" title="Attach to the next message" aria-label={`Attach ${e.name}`} onClick={() => props.onAttach(e.path)}>
              <Icon.Clip />
            </button>
          )}
        </div>
        {e.dir && open.has(e.path) && (
          <div>
            {rows(e.path, depth + 1)}
            {levels[e.path] && !levels[e.path].length && (
              <div className="tree-empty muted small" style={{ paddingLeft: 26 + depth * 14 }}>
                Empty
              </div>
            )}
          </div>
        )}
      </div>
    ));
  return (
    <div className="filetree">
      <div className="tree-head">
        <span className="label">Files</span>
        <button className="icon-btn" title="Refresh" aria-label="Refresh files" onClick={() => (load(""), open.forEach((d) => load(d)))}>
          <Icon.Reload />
        </button>
        <button className="icon-btn" title="Show this folder in your file manager" aria-label="Show folder" onClick={() => api.open(".", true).catch(() => {})}>
          <Icon.External />
        </button>
      </div>
      <div className="tree-body ruled">
        {rows("", 0)}
        {levels[""] && !levels[""].length && <p className="muted small pad">This folder is empty. Files the assistant writes will show here.</p>}
        {more.has("") && <p className="muted small pad">Showing the first 500 entries.</p>}
        {error && <p className="danger-text small pad">{error}</p>}
      </div>
    </div>
  );
}
