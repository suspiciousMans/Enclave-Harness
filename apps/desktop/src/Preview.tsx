import { createContext, memo, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api, type Artifact, type ArtifactSummary, type DiffLine, type FileChange, type Preview } from "./api";
import { Icon } from "./icons";

/** Lets any tool card open a file or an artifact in the side pane without threading props through the ledger. */
export const PreviewContext = createContext<{ file: (path: string) => void; artifact: (id: string, version?: number) => void }>({ file: () => {}, artifact: () => {} });

export const PREVIEWABLE = /\.(html?|svg|png|jpe?g|gif|webp|pdf|docx|pptx|xlsx|odt|ods|odp|csv|tsv|md|markdown|txt|json|ya?ml|css|js|ts|tsx|py)$/i;

const STATUS: Record<FileChange["status"], string> = { added: "A", modified: "M", deleted: "D", unchanged: "·" };
type Device = "full" | "tablet" | "phone";

/**
 * The preview pane: shows the file the assistant is working on, and redraws when it changes.
 * It polls once a second and a half with the last mtime, so an unchanged file costs the engine one
 * stat; polling stops while the window is hidden.
 */
export function PreviewPane(props: {
  path: string;
  session?: string;
  changes: FileChange[];
  rev: number;
  platform: string;
  follow: boolean;
  setFollow: (on: boolean) => void;
  onOpen: (path: string) => void;
  onUndo: (path?: string) => void;
  onClose: () => void;
}) {
  const [doc, setDoc] = useState<Preview>();
  const [error, setError] = useState("");
  const [mode, setMode] = useState<"view" | "diff">("view");
  const [diff, setDiff] = useState<DiffLine[]>();
  const [device, setDevice] = useState<Device>("full");
  const mtime = useRef(0);

  // Load on open, on every engine-reported change (rev), then poll for edits made any other way.
  useEffect(() => {
    let live = true;
    mtime.current = 0;
    setDoc(undefined);
    setError("");
    const load = async () => {
      if (document.visibilityState === "hidden") return;
      try {
        const r = await api.preview(props.path, mtime.current || undefined);
        if (!live || "unchanged" in r) return;
        mtime.current = r.mtime;
        setDoc(r);
      } catch (e) {
        if (live) setError((e as Error).message);
      }
    };
    load();
    const t = setInterval(load, 1500);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [props.path]);
  useEffect(() => {
    if (!props.rev) return;
    api.preview(props.path).then((r) => "unchanged" in r || ((mtime.current = r.mtime), setDoc(r))).catch(() => {});
  }, [props.rev]);

  const changed = props.changes.find((c) => c.path === props.path && c.status !== "unchanged");
  useEffect(() => {
    if (mode !== "diff" || !props.session || !changed) return setDiff(undefined);
    api.change(props.session, props.path).then((r) => setDiff(r.diff)).catch(() => setDiff(undefined));
  }, [mode, props.path, props.session, doc?.mtime, !!changed]);
  useEffect(() => {
    if (!changed) setMode("view");
  }, [!!changed]);

  const tabs = useMemo(() => {
    const list = props.changes.filter((c) => c.status !== "unchanged").map((c) => c.path);
    return list.includes(props.path) ? list : [props.path, ...list];
  }, [props.changes, props.path]);

  return (
    <aside className="preview" aria-label="Preview">
      <div className="preview-head">
        <span className="label">Preview</span>
        <div className="spacer" />
        <label className="follow small mono" title="Open each file the assistant changes">
          <input type="checkbox" checked={props.follow} onChange={(e) => props.setFollow(e.target.checked)} /> Follow edits
        </label>
        <button className="icon-btn" title="Close preview (Ctrl+\)" onClick={props.onClose}>
          <Icon.X />
        </button>
      </div>
      {tabs.length > 1 && (
        <nav className="preview-tabs mono">
          {tabs.map((t) => {
            const c = props.changes.find((x) => x.path === t);
            return (
              <button key={t} className={t === props.path ? "on" : ""} title={t} onClick={() => props.onOpen(t)}>
                {c && <span className={`st st-${c.status}`}>{STATUS[c.status]}</span>}
                {t.split("/").pop()}
              </button>
            );
          })}
        </nav>
      )}
      <div className="preview-bar">
        <span className="mono path" title={props.path}>
          {props.path}
        </span>
        {doc?.kind === "web" && mode === "view" && (
          <div className="seg small">
            {(["full", "tablet", "phone"] as Device[]).map((d) => (
              <button key={d} className={device === d ? "on" : ""} onClick={() => setDevice(d)}>
                {d === "full" ? "Fit" : d === "tablet" ? "Tablet" : "Phone"}
              </button>
            ))}
          </div>
        )}
        {changed && (
          <div className="seg small">
            <button className={mode === "view" ? "on" : ""} onClick={() => setMode("view")}>
              View
            </button>
            <button className={mode === "diff" ? "on" : ""} onClick={() => setMode("diff")}>
              Changes
            </button>
          </div>
        )}
        <button className="icon-btn" title="Reload" onClick={() => api.preview(props.path).then((r) => "unchanged" in r || ((mtime.current = r.mtime), setDoc(r)))}>
          <Icon.Reload />
        </button>
        <button className="icon-btn" title="Open in its app" onClick={() => api.open(props.path)}>
          <Icon.External />
        </button>
        <button className="icon-btn" title="Show in folder" onClick={() => api.open(props.path, true)}>
          <Icon.Folder />
        </button>
        {changed?.restorable && (
          <button className="icon-btn" title="Undo: put this file back as it was before this chat" onClick={() => props.onUndo(props.path)}>
            <Icon.Undo />
          </button>
        )}
      </div>
      <div className={`preview-body kind-${doc?.kind ?? "loading"}`}>
        {error ? (
          <p className="muted small pad">{error}</p>
        ) : !doc ? (
          <p className="muted small pad mono">Loading…</p>
        ) : mode === "diff" ? (
          <DiffView lines={diff} />
        ) : (
          <Body doc={doc} device={device} platform={props.platform} />
        )}
      </div>
    </aside>
  );
}

const Body = memo(function Body({ doc, device, platform }: { doc: Preview; device: Device; platform: string }) {
  const src = `${api.rawUrl(doc.raw)}?v=${Math.round(doc.mtime)}`;
  switch (doc.kind) {
    case "web":
      return (
        <div className={`device device-${device}`}>
          {/* No allow-same-origin: the page gets an opaque origin and cannot reach the engine's API. */}
          <iframe title={doc.path} src={src} sandbox="allow-scripts allow-forms allow-popups allow-modals" />
        </div>
      );
    case "image":
      return (
        <div className="image-stage">
          <img src={src} alt={doc.path} />
        </div>
      );
    case "pdf":
      // WebKitGTK on Linux has no built-in PDF viewer, so it gets the text page by page.
      return platform !== "linux" ? (
        <iframe title={doc.path} src={src} className="pdf-frame" />
      ) : (
        <div className="paper">
          {doc.pages.map((p, i) => (
            <section key={i} className="page">
              <div className="label">Page {i + 1}</div>
              <pre>{p}</pre>
            </section>
          ))}
        </div>
      );
    case "document":
      return <div className="paper docx" dangerouslySetInnerHTML={{ __html: doc.html }} />;
    case "slides":
      return (
        <div className="slides">
          {doc.slides.map((s, i) => (
            <figure key={i} className="slide">
              <div className="slide-card">
                <h3>{s.title}</h3>
                <ul>
                  {s.body.map((b, k) => (
                    <li key={k}>{b}</li>
                  ))}
                </ul>
              </div>
              <figcaption className="mono small">
                <span>{String(i + 1).padStart(2, "0")}</span>
                {s.notes && <span className="muted"> · {s.notes}</span>}
              </figcaption>
            </figure>
          ))}
        </div>
      );
    case "sheets":
      return <Sheets sheets={doc.sheets} />;
    case "markdown":
      return (
        <div className="paper md">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{doc.text}</ReactMarkdown>
        </div>
      );
    case "code":
      return (
        <pre className="code-view mono">
          {doc.text.split("\n").map((l, i) => (
            <div key={i}>
              <span className="ln">{i + 1}</span>
              {l || " "}
            </div>
          ))}
        </pre>
      );
    default:
      return <p className="muted small pad">{doc.kind === "none" ? doc.reason : ""}</p>;
  }
});

function Sheets({ sheets }: { sheets: { name: string; rows: string[][]; truncated: boolean }[] }) {
  const [i, setI] = useState(0);
  const sheet = sheets[Math.min(i, sheets.length - 1)];
  if (!sheet) return <p className="muted small pad">Empty workbook.</p>;
  const cols = Math.max(...sheet.rows.map((r) => r.length), 1);
  const letter = (n: number): string => (n >= 26 ? letter(Math.floor(n / 26) - 1) : "") + String.fromCharCode(65 + (n % 26));
  return (
    <div className="sheets">
      <div className="grid-wrap">
        <table className="grid mono">
          <thead>
            <tr>
              <th />
              {Array.from({ length: cols }, (_, c) => (
                <th key={c}>{letter(c)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sheet.rows.map((r, k) => (
              <tr key={k}>
                <th>{k + 1}</th>
                {Array.from({ length: cols }, (_, c) => (
                  <td key={c} className={/^-?[\d,.]+%?$/.test(r[c] ?? "") ? "num" : ""}>
                    {r[c] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {sheet.truncated && <p className="muted small pad">Showing the first {sheet.rows.length} rows.</p>}
      </div>
      {sheets.length > 1 && (
        <nav className="sheet-tabs mono">
          {sheets.map((s, k) => (
            <button key={s.name} className={k === i ? "on" : ""} onClick={() => setI(k)}>
              {s.name}
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}

export function DiffView({ lines, max }: { lines?: DiffLine[]; max?: number }) {
  if (!lines) return <p className="muted small pad mono">No text changes to show.</p>;
  const shown = max ? lines.slice(0, max) : lines;
  return (
    <pre className="diff mono">
      {shown.map((l, i) => (
        <div key={i} className={l.op === "+" ? "add" : l.op === "-" ? "del" : l.op === "…" ? "gap" : ""}>
          <span className="op">{l.op === "…" ? "⋯" : l.op}</span>
          {l.text || " "}
        </div>
      ))}
      {max && lines.length > max && <div className="gap">⋯ {lines.length - max} more lines</div>}
    </pre>
  );
}

const ART_LABEL: Record<string, string> = { html: "Page", svg: "Diagram", markdown: "Document", code: "Code", csv: "Table" };
export const artifactLabel = (a: Pick<ArtifactSummary, "type" | "language">) => (a.type === "code" && a.language ? a.language : ART_LABEL[a.type] ?? a.type);

/** The artifact pane: the latest version as it is made, earlier versions one click back. */
export function ArtifactPane(props: {
  session: string;
  id: string;
  list: ArtifactSummary[];
  rev: number;
  /** A version to show first (from a card in the chat); otherwise the latest. */
  version?: number;
  onPick: (id: string) => void;
  onSaved: (path: string) => void;
  onClose: () => void;
}) {
  const [art, setArt] = useState<Artifact>();
  const [v, setV] = useState(0); // 0 = follow the latest
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let live = true;
    api.artifact(props.session, props.id).then((a) => live && setArt(a)).catch(() => {});
    return () => {
      live = false;
    };
  }, [props.session, props.id, props.rev]);
  useEffect(() => (setV(props.version ?? 0), setShowSource(false)), [props.id, props.version]);
  if (!art) return <aside className="preview"><p className="muted small pad mono">Loading…</p></aside>;
  const n = art.versions.length;
  const cur = v && v < n ? v : n;
  const content = art.versions[cur - 1].content;
  const rendered = art.type === "html" || art.type === "svg" || art.type === "markdown" || art.type === "csv";
  return (
    <aside className="preview artifact-pane" aria-label="Artifact">
      <div className="preview-head">
        <span className="label">Artifact · {artifactLabel(art)}</span>
        <div className="spacer" />
        <button className="icon-btn" title="Close" onClick={props.onClose}>
          <Icon.X />
        </button>
      </div>
      {props.list.length > 1 && (
        <nav className="preview-tabs mono">
          {props.list.map((a) => (
            <button key={a.id} className={a.id === props.id ? "on" : ""} title={a.title} onClick={() => props.onPick(a.id)}>
              <span className="st">▣</span>
              {a.title}
            </button>
          ))}
        </nav>
      )}
      <div className="preview-bar">
        <strong className="art-title path">{art.title}</strong>
        <div className="versions mono small">
          <button className="icon-btn" disabled={cur <= 1} title="Earlier version" onClick={() => setV(cur - 1)}>
            ‹
          </button>
          <span>
            v{cur} of {n}
          </span>
          <button className="icon-btn" disabled={cur >= n} title="Later version" onClick={() => setV(cur + 1 >= n ? 0 : cur + 1)}>
            ›
          </button>
        </div>
        {rendered && (
          <div className="seg small">
            <button className={!showSource ? "on" : ""} onClick={() => setShowSource(false)}>
              Preview
            </button>
            <button className={showSource ? "on" : ""} onClick={() => setShowSource(true)}>
              Source
            </button>
          </div>
        )}
        <button
          className="icon-btn"
          title="Copy"
          onClick={async () => {
            await navigator.clipboard.writeText(content).catch(() => {});
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          }}
        >
          {copied ? <Icon.Check /> : <Icon.Copy />}
        </button>
        <button className="icon-btn" title="Save to the workspace (artifacts/)" onClick={() => api.saveArtifact(props.session, art.id, cur).then((r) => props.onSaved(r.path))}>
          <Icon.Download />
        </button>
        <button className="icon-btn" title="Save and open in its app" onClick={() => api.saveArtifact(props.session, art.id, cur).then((r) => api.open(r.path))}>
          <Icon.External />
        </button>
      </div>
      <div className={`preview-body kind-${showSource || !rendered ? "code" : art.type === "html" ? "web" : art.type}`}>
        {showSource || !rendered ? (
          <pre className="code-view mono">
            {content.split("\n").map((l, i) => (
              <div key={i}>
                <span className="ln">{i + 1}</span>
                {l || " "}
              </div>
            ))}
          </pre>
        ) : art.type === "html" ? (
          <div className="device device-full">
            <iframe key={cur} title={art.title} src={`${api.rawUrl(art.raw)}/${cur}`} sandbox="allow-scripts allow-forms allow-modals" />
          </div>
        ) : art.type === "svg" ? (
          <div className="image-stage">
            <img src={`${api.rawUrl(art.raw)}/${cur}`} alt={art.title} />
          </div>
        ) : art.type === "csv" ? (
          <CsvTable text={content} />
        ) : (
          <div className="paper md">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
          </div>
        )}
      </div>
    </aside>
  );
}

function CsvTable({ text }: { text: string }) {
  const rows = useMemo(() => {
    const out: string[][] = [];
    let row: string[] = [];
    let cell = "";
    let q = false;
    for (let i = 0; i < text.length && out.length < 1000; i++) {
      const ch = text[i];
      if (q) {
        if (ch === '"' && text[i + 1] === '"') (cell += '"'), i++;
        else if (ch === '"') q = false;
        else cell += ch;
      } else if (ch === '"') q = true;
      else if (ch === ",") row.push(cell), (cell = "");
      else if (ch === "\n") row.push(cell), out.push(row), (row = []), (cell = "");
      else if (ch !== "\r") cell += ch;
    }
    if (cell || row.length) row.push(cell), out.push(row);
    return out;
  }, [text]);
  return <Sheets sheets={[{ name: "Table", rows, truncated: false }]} />;
}
