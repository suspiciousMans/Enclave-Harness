import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  api,
  assetUrl,
  connect,
  type AgentEvent,
  type AuditEntry,
  type Config,
  type FileChange,
  type ProposedChange,
  type Info,
  type Message,
  type Part,
  type PlanStep,
  type SessionSummary,
  type SkillInfo,
} from "./api";
import { Icon } from "./icons";
import { checkForUpdate, type UpdateState } from "./updates";
import { DiffView, PREVIEWABLE, PreviewContext, PreviewPane } from "./Preview";

/** What a held write or edit would change, by call id; filled from approval events. */
const proposals = new Map<string, ProposedChange>();
const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* private window */
    }
  },
};
const FILE_TOOLS = new Set(["write_file", "edit_file"]);

/** A message as shown in the UI: neutral message + live thinking text. */
type ViewMessage = Message & { thinking?: string; streaming?: boolean };
type View = "chat" | "skills" | "activity" | "memory";
type Theme = "system" | "light" | "dark";

const VIEWS: { id: View; label: string }[] = [
  { id: "chat", label: "Chat" },
  { id: "skills", label: "Skills" },
  { id: "activity", label: "Activity" },
  { id: "memory", label: "Memory" },
];

// Horizontal offset per slice, in em: the same strip-cut shred as the Enclave site's hero.
const SHRED = [-0.03, 0.07, -0.1, 0.05, -0.07, 0.1, -0.04, 0.08];

function Shredded({ word }: { word: string }) {
  const n = SHRED.length;
  const cut = "0.035em";
  return (
    <span className="shred">
      {word}
      {SHRED.map((dx, i) => (
        <span
          key={i}
          className="shred-slice"
          aria-hidden="true"
          data-word={word}
          style={
            {
              "--i": i,
              "--dx": `${dx}em`,
              "--top": `calc(${(i / n) * 100}% + ${i === 0 ? "0em" : cut})`,
              "--bottom": `calc(${((n - i - 1) / n) * 100}% + ${i === n - 1 ? "0em" : cut})`,
              "--top0": `${(i / n) * 100}%`,
              "--bottom0": `${((n - i - 1) / n) * 100}%`,
            } as CSSProperties
          }
        />
      ))}
    </span>
  );
}

const toolLabel = (name: string) => name.replace(/__/g, " · ");
const toolArg = (input: Record<string, unknown>) =>
  [input.path, input.command, input.url, input.name, input.glob, input.action]
    .filter((v) => typeof v === "string" && v)
    .map(String)[0] ?? "";
const clock = (ts: string | number) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

function applyTheme(t: Theme) {
  const root = document.documentElement;
  if (t === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", t);
  try {
    localStorage.setItem("enclave-theme", t);
  } catch {
    /* storage can be unavailable */
  }
}

export default function App() {
  const [status, setStatus] = useState<"connecting" | "ready" | "error">("connecting");
  const [error, setError] = useState("");
  const [info, setInfo] = useState<Info>();
  const [view, setView] = useState<View>("chat");
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [current, setCurrent] = useState<string>();
  const [messages, setMessages] = useState<ViewMessage[]>([]);
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [approvals, setApprovals] = useState<Record<string, "pending" | "allowed" | "denied">>({});
  const [alwaysAllow, setAlwaysAllow] = useState<Set<string>>(new Set());
  const [plan, setPlan] = useState<PlanStep[]>([]);
  const [trace, setTrace] = useState<{ id: string; name: string; arg: string; at: number; ms?: number; ok?: boolean; decision?: string }[]>([]);
  const [tokens, setTokens] = useState({ in: 0, out: 0 });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [railOpen, setRailOpen] = useState(true);
  const [notice, setNotice] = useState("");
  const [draft, setDraft] = useState("");
  const [previewPath, setPreviewPath] = useState<string>();
  const [previewRev, setPreviewRev] = useState(0);
  const [changes, setChanges] = useState<FileChange[]>([]);
  const [follow, setFollowState] = useState(() => store.get("enclave-follow") !== "0");
  const setFollow = (on: boolean) => (setFollowState(on), store.set("enclave-follow", on ? "1" : "0"));
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<(SessionSummary & { snippet?: string })[]>();
  const searchBox = useRef<HTMLInputElement>(null);
  const callInputs = useRef(new Map<string, Record<string, unknown>>());
  const currentRef = useRef<string | undefined>(undefined);
  const followRef = useRef(follow);
  followRef.current = follow;
  const [previewW, setPreviewW] = useState(() => Number(store.get("enclave-preview-w")) || 520);
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      return (localStorage.getItem("enclave-theme") as Theme) || "system";
    } catch {
      return "system";
    }
  });

  useEffect(() => applyTheme(theme), [theme]);

  const [update, setUpdate] = useState<UpdateState>();
  const [installing, setInstalling] = useState(false);
  useEffect(() => {
    const run = () => checkForUpdate().then(setUpdate).catch(() => {});
    run();
    const t = setInterval(run, 6 * 60 * 60 * 1000);
    return () => clearInterval(t);
  }, []);

  const refreshSessions = useCallback(() => api.sessions().then(setSessions).catch(() => {}), []);
  const loadInfo = useCallback(async () => {
    const i = await api.info();
    shellSandbox = i.sandbox;
    setInfo(i);
    setModel((m) => (m && i.models.some((x) => x.ref === m) ? m : i.defaultModel));
    document.title = i.template.brand.productName;
  }, []);

  useEffect(() => {
    (async () => {
      for (let attempt = 0; attempt < 40; attempt++) {
        try {
          await connect();
          await loadInfo();
          await refreshSessions();
          setStatus("ready");
          return;
        } catch (e) {
          setError((e as Error).message);
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      setStatus("error");
    })();
  }, [loadInfo, refreshSessions]);

  const refreshChanges = useCallback((id: string | undefined = currentRef.current) => {
    if (!id) return setChanges([]);
    api.changes(id).then(setChanges).catch(() => {});
  }, []);
  currentRef.current = current;

  // Chat search: titles and message text, as you type.
  useEffect(() => {
    if (!query.trim()) return setFound(undefined);
    const t = setTimeout(() => api.search(query).then(setFound).catch(() => {}), 180);
    return () => clearTimeout(t);
  }, [query]);

  const undo = async (path?: string) => {
    if (!current) return;
    const r = await api.undo(current, path).catch((e) => (setNotice((e as Error).message), undefined));
    if (!r) return;
    setChanges(r.changes);
    setPreviewRev((n) => n + 1);
    setNotice(r.restored.length ? `Put back ${r.restored.length === 1 ? r.restored[0] : `${r.restored.length} files`} as before this chat.` : "Nothing to undo.");
  };

  const exportChat = async (id: string) => {
    const r = await api.exportChat(id).catch((e) => (setNotice((e as Error).message), undefined));
    if (r) {
      setPreviewPath(r.path);
      setNotice(`Saved ${r.path}`);
    }
  };

  const resetRun = () => {
    setApprovals({});
    setPlan([]);
    setTrace([]);
    setTokens({ in: 0, out: 0 });
    setAlwaysAllow(new Set());
  };

  const openSession = async (id: string) => {
    if (busy) return;
    const s = await api.session(id);
    setView("chat");
    setCurrent(s.id);
    setMessages(s.messages);
    refreshChanges(s.id);
    if (info?.models.some((m) => m.ref === s.model)) setModel(s.model);
    resetRun();
    // Rebuild the trace from the saved transcript.
    const calls: typeof trace = [];
    for (const m of s.messages)
      for (const p of m.content) {
        if (p.type === "tool_call") calls.push({ id: p.id, name: p.name, arg: toolArg(p.input), at: Date.parse(s.updatedAt) });
        if (p.type === "tool_result") {
          const c = calls.find((x) => x.id === p.id);
          if (c) c.ok = !p.isError;
        }
      }
    setTrace(calls);
  };

  const newChat = () => {
    if (busy) return;
    setView("chat");
    setCurrent(undefined);
    setMessages([]);
    setChanges([]);
    resetRun();
  };

  const send = async (text: string, files: string[] = []) => {
    if ((!text.trim() && !files.length) || busy) return;
    if (!text.trim()) text = files.length === 1 ? "Summarize this file." : "Summarize these files.";
    setView("chat");
    setBusy(true);
    setNotice("");
    try {
      let id = current;
      if (!id) {
        const s = await api.createSession(model);
        id = s.id;
        setCurrent(id);
      }
      setMessages((m) => [...m, { role: "user", content: [...(files.length ? [{ type: "text" as const, text: "", hidden: true, files }] : []), { type: "text", text }] }]);
      await api.send(id, text, model, (e) => handleEvent(e), files);
    } catch (e) {
      setNotice((e as Error).message);
    } finally {
      flush();
      setBusy(false);
      setMessages((m) => m.filter((x) => !(x.streaming && !x.content.length && !x.thinking)).map((x) => ({ ...x, streaming: false })));
      refreshSessions();
    }
  };

  const alwaysRef = useRef(alwaysAllow);
  alwaysRef.current = alwaysAllow;

  const pending = useRef({ text: "", thinking: "" });
  const frame = useRef(0);
  const flush = () => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    const { text, thinking } = pending.current;
    if (!text && !thinking) return;
    pending.current = { text: "", thinking: "" };
    setMessages((m) => {
      const last = m[m.length - 1];
      if (!last?.streaming) return m;
      const next = { ...last };
      if (thinking) next.thinking = (next.thinking ?? "") + thinking;
      if (text) {
        const parts = [...next.content];
        const tail = parts[parts.length - 1];
        if (tail?.type === "text") parts[parts.length - 1] = { ...tail, text: tail.text + text };
        else parts.push({ type: "text", text });
        next.content = parts;
      }
      return [...m.slice(0, -1), next];
    });
  };

  const handleEvent = (e: AgentEvent) => {
    if (e.type !== "text_delta" && e.type !== "thinking_delta") flush();
    switch (e.type) {
      case "session":
        refreshSessions();
        break;
      case "turn_start":
        setMessages((m) => [...m, { role: "assistant", content: [], thinking: "", streaming: true }]);
        break;
      case "text_delta":
      case "thinking_delta":
        // Tokens can arrive hundreds of times a second; collect them and paint once per frame.
        if (e.type === "text_delta") pending.current.text += e.text;
        else pending.current.thinking += e.text;
        if (!frame.current) frame.current = requestAnimationFrame(flush);
        break;
      case "message":
        setMessages((m) => {
          const last = m[m.length - 1];
          if (e.message.role === "assistant" && last?.streaming) return [...m.slice(0, -1), { ...e.message, thinking: last.thinking, streaming: false }];
          // The server's copy of the user turn carries the hidden skill text; swap it in for the optimistic one.
          if (e.message.role === "user" && last?.role === "user" && !last.content.some((p) => p.type === "tool_result")) return [...m.slice(0, -1), e.message];
          return [...m, e.message];
        });
        break;
      case "tool_call":
        callInputs.current.set(e.id, e.input);
        setTrace((t) => [...t, { id: e.id, name: e.name, arg: toolArg(e.input), at: Date.now() }]);
        break;
      case "tool_result":
        if (FILE_TOOLS.has(e.name) && !e.isError) {
          // A file changed: refresh the list of changes, redraw the preview, and follow it there.
          const p = callInputs.current.get(e.id)?.path;
          refreshChanges();
          setPreviewRev((n) => n + 1);
          if (typeof p === "string" && followRef.current && PREVIEWABLE.test(p)) setPreviewPath(p.replace(/^\.\//, ""));
        }
        setTrace((t) => t.map((x) => (x.id === e.id ? { ...x, ok: !e.isError, ms: Date.now() - x.at, decision: x.decision ?? (e.content === "The user declined this action." ? "declined" : x.decision) } : x)));
        break;
      case "approval_required":
        if (e.change) proposals.set(e.id, e.change);
        if (alwaysRef.current.has(e.name)) {
          setTrace((t) => t.map((x) => (x.id === e.id ? { ...x, decision: "approved" } : x)));
          api.approve(e.id, true).catch(() => {});
        } else setApprovals((a) => ({ ...a, [e.id]: "pending" }));
        break;
      case "plan":
        setPlan(e.steps);
        break;
      case "usage":
        setTokens((t) => ({ in: t.in + (e.inputTokens ?? 0), out: t.out + (e.outputTokens ?? 0) }));
        break;
      case "error":
        setNotice(e.error);
        break;
      case "done":
        if (e.stopReason === "refusal") setNotice("The model declined this request.");
        if (e.stopReason === "max_tokens") setNotice("Stopped: the output or turn limit was reached.");
        break;
    }
  };

  const decide = async (id: string, ok: boolean, always?: string) => {
    setApprovals((a) => ({ ...a, [id]: ok ? "allowed" : "denied" }));
    setTrace((t) => t.map((x) => (x.id === id ? { ...x, decision: ok ? "approved" : "declined" } : x)));
    if (always) setAlwaysAllow((s) => new Set(s).add(always));
    await api.approve(id, ok).catch((e) => setNotice((e as Error).message));
  };

  const results = useMemo(() => {
    const map: Record<string, Extract<Part, { type: "tool_result" }>> = {};
    for (const m of messages) for (const p of m.content) if (p.type === "tool_result") map[p.id] = p;
    return map;
  }, [messages]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const mod = ev.metaKey || ev.ctrlKey;
      if (!mod) return;
      const k = ev.key.toLowerCase();
      if (k === "k") (ev.preventDefault(), setView("chat"), setTimeout(() => searchBox.current?.focus(), 0));
      else if (k === "n" && !ev.shiftKey) (ev.preventDefault(), newChatRef.current());
      else if (k === "\\") (ev.preventDefault(), setPreviewPath((p) => (p ? undefined : changesRef.current.find((c) => c.status !== "unchanged")?.path)));
      else if (k === "e" && ev.shiftKey && currentRef.current) (ev.preventDefault(), exportRef.current(currentRef.current));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const newChatRef = useRef(newChat);
  newChatRef.current = newChat;
  const exportRef = useRef(exportChat);
  exportRef.current = exportChat;
  const changesRef = useRef(changes);
  changesRef.current = changes;
  const openPreview = useCallback((p: string) => setPreviewPath(p.replace(/^\.\//, "")), []);

  const enabledSkills = useMemo(() => (info?.skills ?? []).filter((s) => s.enabled).map((s) => s.name), [info]);

  if (status !== "ready" || !info) {
    return (
      <div className="splash">
        <Icon.Mark size={40} />
        <p className="mono">{status === "error" ? `Could not start the engine: ${error}` : "Starting the local engine…"}</p>
      </div>
    );
  }

  const brand = info.template.brand;
  const currentModel = info.models.find((m) => m.ref === model);
  const local = !!currentModel?.local;
  const runSkill = (name: string) => {
    setView("chat");
    setDraft(`/${name} `);
  };

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          {brand.logo ? <img src={assetUrl(brand.logo)} alt="" /> : <Icon.Mark />}
          <span className="wordmark">{brand.productName}</span>
        </div>
        <nav className="seg" aria-label="Views">
          {VIEWS.map((v) => (
            <button key={v.id} className={view === v.id ? "on" : ""} aria-pressed={view === v.id} onClick={() => setView(v.id)}>
              {v.label}
            </button>
          ))}
        </nav>
        <div className="spacer" />
        {update && (
          <button
            className="update-pill mono"
            disabled={installing}
            title={update.notes ?? "A signed update is ready"}
            onClick={async () => {
              setInstalling(true);
              try {
                await update.install();
              } catch (e) {
                setNotice(`Update failed: ${(e as Error).message}`);
                setInstalling(false);
              }
            }}
          >
            <span className="sq" /> {installing ? "Installing…" : `Update ${update.version} · restart`}
          </button>
        )}
        <div className={`boundary ${local ? "inside" : "outside"}`} title={local ? "This model runs on this machine or your network" : "This model runs at a cloud provider"}>
          <span className="sq" />
          {local ? "Local model" : "Cloud model"}
        </div>
        <button
          className="icon-btn"
          title={theme === "dark" ? "Light mode" : "Dark mode"}
          onClick={() => setTheme((t) => (t === "dark" || (t === "system" && matchMedia("(prefers-color-scheme: dark)").matches) ? "light" : "dark"))}
        >
          {theme === "dark" ? <Icon.Sun /> : <Icon.Moon />}
        </button>
        <button className="icon-btn" title="Settings" onClick={() => setSettingsOpen(true)}>
          <Icon.Gear />
        </button>
      </header>

      {view === "chat" && (
        <PreviewContext.Provider value={openPreview}>
        <div className={`chat-layout ${previewPath ? "with-preview" : railOpen ? "" : "no-rail"}`} style={{ "--preview-w": `${previewW}px` } as CSSProperties}>
          <aside className="sidebar">
            <button className="btn primary block" onClick={newChat}>
              <Icon.Plus /> New chat
            </button>
            <label className="search-box">
              <Icon.Search />
              <input ref={searchBox} placeholder="Search chats" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setQuery("")} />
              <kbd className="mono">{navigator.platform.startsWith("Mac") ? "⌘K" : "Ctrl K"}</kbd>
            </label>
            <div className="label">{found ? `${found.length} found` : "Recent chats"}</div>
            <nav className="recents ruled">
              {(found ?? sessions).map((s) => (
                <div key={s.id} className={`recent ${s.id === current ? "active" : ""}`} onClick={() => openSession(s.id)}>
                  <span className="title">
                    {s.title}
                    {(s as { snippet?: string }).snippet ? <span className="snippet">{(s as { snippet?: string }).snippet}</span> : null}
                  </span>
                  <span className="when mono">{new Date(s.updatedAt).toLocaleDateString([], { month: "short", day: "numeric" })}</span>
                  <button
                    className="del exp"
                    title="Export as Markdown into the workspace (Ctrl+Shift+E)"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      exportChat(s.id);
                    }}
                  >
                    <Icon.Download />
                  </button>
                  <button
                    className="del"
                    title="Delete chat"
                    onClick={async (ev) => {
                      ev.stopPropagation();
                      await api.deleteSession(s.id);
                      if (s.id === current) newChat();
                      refreshSessions();
                    }}
                  >
                    <Icon.Trash />
                  </button>
                </div>
              ))}
              {!(found ?? sessions).length && <div className="muted small pad">{found ? "No chats match" : "No chats yet"}</div>}
            </nav>
            <div className="sidebar-foot mono small muted" title={info.template.description}>
              {info.template.name}
            </div>
          </aside>

          <main className="main">
            {messages.length === 0 ? (
              <Welcome info={info} model={currentModel?.label ?? model} local={local} onPick={send} onSkill={runSkill} />
            ) : (
              <Thread
                messages={messages}
                results={results}
                approvals={approvals}
                decide={decide}
                busy={busy}
                productName={brand.productName}
                skills={enabledSkills}
              />
            )}
            <div className="composer-dock">
              {notice && <div className="notice">{notice}</div>}
              <Composer
                info={info}
                model={model}
                setModel={setModel}
                busy={busy}
                onSend={send}
                onStop={() => current && api.stop(current)}
                draft={draft}
                clearDraft={() => setDraft("")}
              />
              <div className="dock-foot mono">
                <span>{info.workspace}</span>
                <span className="nowrap">
                  {tokens.in ? `${fmt(tokens.in)} in · ${fmt(tokens.out)} out · ` : ""}
                  {local ? "stays on this machine" : "goes to a cloud provider"}
                </span>
              </div>
            </div>
          </main>

          {previewPath ? (
            <>
              <Resizer width={previewW} setWidth={(w) => (setPreviewW(w), store.set("enclave-preview-w", String(w)))} />
              <PreviewPane
                path={previewPath}
                session={current}
                changes={changes}
                rev={previewRev}
                platform={info.platform}
                follow={follow}
                setFollow={setFollow}
                onOpen={openPreview}
                onUndo={undo}
                onClose={() => setPreviewPath(undefined)}
              />
            </>
          ) : railOpen ? (
            <Rail plan={plan} trace={trace} local={local} model={currentModel?.label ?? model} changes={changes} onOpen={openPreview} onUndo={undo} onClose={() => setRailOpen(false)} />
          ) : (
            <button className="rail-toggle icon-btn" title="Show plan and trace" onClick={() => setRailOpen(true)}>
              <Icon.Panel />
            </button>
          )}
        </div>
        </PreviewContext.Provider>
      )}

      {view === "skills" && <SkillsView onRun={runSkill} onChanged={loadInfo} onAskToWrite={() => send("/create-skill Help me turn a workflow I repeat into a skill.")} />}
      {view === "activity" && <ActivityView currentSession={current} />}
      {view === "memory" && <MemoryView />}

      {settingsOpen && (
        <Settings
          info={info}
          theme={theme}
          setTheme={setTheme}
          onClose={() => setSettingsOpen(false)}
          onChanged={async () => {
            await loadInfo();
            await refreshSessions();
          }}
        />
      )}
    </div>
  );
}

const fmt = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function Welcome({ info, model, local, onPick, onSkill }: { info: Info; model: string; local: boolean; onPick: (s: string) => void; onSkill: (n: string) => void }) {
  const brand = info.template.brand;
  const isEnclave = brand.productName.toLowerCase() === "enclave";
  const skills = info.skills.filter((s) => s.enabled).slice(0, 6);
  const asks = info.tools.filter((t) => t.policy === "ask").map((t) => t.name);
  return (
    <div className="welcome">
      <div className="welcome-inner">
        <div className="label">{brand.productName} · {info.template.name}</div>
        {isEnclave ? (
          <h1>
            Private AI for your work. Not in the <Shredded word="cloud" />.
          </h1>
        ) : (
          <h1>{brand.greeting ?? "How can I help today?"}</h1>
        )}
        <p className="lede">{isEnclave ? brand.greeting ?? "How can I help today?" : brand.tagline}</p>

        {/* The equipment plate: what this assistant is, where data goes and what it must ask for. */}
        <dl className="plate corners">
          <div>
            <dt className="label">Model</dt>
            <dd className="mono">{model}</dd>
          </div>
          <div>
            <dt className="label">Data</dt>
            <dd className={`mono ${local ? "inside-text" : "warn-text"}`}>
              <span className={`sq ${local ? "inside" : "outside"}`} /> {local ? "stays on this machine" : "goes to a cloud provider"}
            </dd>
          </div>
          <div>
            <dt className="label">Workspace</dt>
            <dd className="mono clip" title={info.workspace}>{info.workspace}</dd>
          </div>
          <div>
            <dt className="label">Asks first</dt>
            <dd className="mono clip" title={asks.join(", ")}>{asks.length ? asks.join(" · ") : "nothing"}</dd>
          </div>
        </dl>

        {!!brand.suggestions?.length && (
          <>
            <div className="label rule-top">Start with</div>
            <div className="ruled suggestions">
              {brand.suggestions.map((s, i) => (
                <button key={s} className="row-btn" onClick={() => onPick(s)}>
                  <span className="mono idx">{String(i + 1).padStart(2, "0")}</span>
                  <span className="grow">{s}</span>
                  <Icon.ArrowRight />
                </button>
              ))}
            </div>
          </>
        )}
        {!!skills.length && (
          <>
            <div className="label rule-top">Skills</div>
            <div className="skill-chips">
              {skills.map((s) => (
                <button key={s.name} className="chip" title={s.description} onClick={() => onSkill(s.name)}>
                  <span className="mono">/</span>
                  {s.name}
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

type Results = Record<string, Extract<Part, { type: "tool_result" }>>;
type Approvals = Record<string, "pending" | "allowed" | "denied">;

function Thread(props: {
  messages: ViewMessage[];
  results: Results;
  approvals: Approvals;
  decide: (id: string, ok: boolean, always?: string) => void;
  busy: boolean;
  productName: string;
  skills: string[];
}) {
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // Follow the output only while the reader is at the bottom; scrolling up to read stops it.
  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [props.messages, props.approvals]);

  // One record per exchange: a visible user turn, then everything the assistant did until the next one
  // (text, tool calls, and the hidden tool-result turns in between) folds into a single numbered entry.
  const groups: { role: "user" | "assistant"; ms: ViewMessage[] }[] = [];
  for (const m of props.messages) {
    const userVisible = m.role === "user" && m.content.some((p) => p.type === "text" && !p.hidden);
    if (userVisible) groups.push({ role: "user", ms: [m] });
    else if (m.role === "assistant" && (m.content.length || m.thinking || m.streaming)) {
      const g = groups[groups.length - 1];
      if (g?.role === "assistant") g.ms.push(m);
      else groups.push({ role: "assistant", ms: [m] });
    }
  }
  const last = props.messages[props.messages.length - 1];
  const waiting = props.busy && !last?.streaming && groups[groups.length - 1]?.role !== "assistant";
  return (
    <div className="thread" ref={box} onScroll={(e) => {
      const el = e.currentTarget;
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    }}>
      <div className="ledger">
        {groups.map((g, i) => (
          <Entry key={i} no={i + 1} role={g.role} ms={g.ms} busy={props.busy && i === groups.length - 1} results={props.results} approvals={props.approvals} decide={props.decide} productName={props.productName} skills={props.skills} />
        ))}
        {waiting && (
          <article className="entry assistant">
            <div className="gutter mono">
              <span className="no">{String(groups.length + 1).padStart(2, "0")}</span>
              <span className="who">{props.productName}</span>
            </div>
            <div className="body">
              <Working />
            </div>
          </article>
        )}
      </div>
    </div>
  );
}

type EntryProps = {
  no: number;
  role: "user" | "assistant";
  ms: ViewMessage[];
  busy: boolean;
  results: Results;
  approvals: Approvals;
  decide: (id: string, ok: boolean, always?: string) => void;
  productName: string;
  skills: string[];
};

/** One numbered record in the ledger. Memoised: while a reply streams, only the entry being written re-renders. */
const Entry = memo(
  function Entry({ no, role, ms, busy, results, approvals, decide, productName, skills }: EntryProps) {
    const num = String(no).padStart(2, "0");
    if (role === "user") {
      const m = ms[0];
      const shown = m.content.filter((p) => p.type === "text" && !p.hidden) as { text: string }[];
      const typed = shown.map((p) => p.text).join("\n");
      const skill =
        (m.content.find((p) => p.type === "text" && p.skill) as { skill?: string } | undefined)?.skill ??
        skills.find((s) => typed === `/${s}` || typed.startsWith(`/${s} `));
      const rest = skill && typed.startsWith(`/${skill}`) ? typed.slice(skill.length + 1).trim() : typed;
      const files = m.content.flatMap((p) => (p.type === "text" && p.files ? p.files : []));
      return (
        <article className="entry user">
          <div className="gutter mono">
            <span className="no">{num}</span>
            <span className="who">You</span>
          </div>
          <div className="body">
            {skill && <span className="skill-tag mono">/{skill}</span>}
            {rest && <div className="user-text">{rest}</div>}
            {!!files.length && (
              <div className="file-chips">
                {files.map((f) => (
                  <span key={f} className="file-chip mono" title={f}>
                    <Icon.File /> {f.replace(/^attachments\//, "")}
                  </span>
                ))}
              </div>
            )}
          </div>
        </article>
      );
    }
    const streaming = ms.some((m) => m.streaming);
    const tail = ms[ms.length - 1];
    return (
      <article className={`entry assistant ${streaming ? "streaming" : ""}`}>
        <div className="gutter mono">
          <span className="no">{num}</span>
          <span className="who">{productName}</span>
        </div>
        <div className="body">
          {ms.map((m, k) => (
            <div key={k} className="turn">
              {m.thinking ? (
                <details className="thinking" open={m.streaming && !m.content.length}>
                  <summary className="label">{m.streaming && !m.content.length ? "Reasoning…" : "Reasoning"}</summary>
                  <div className="thinking-body">{m.thinking}</div>
                </details>
              ) : null}
              {m.content.map((p, j) =>
                p.type === "text" ? (
                  <div key={j} className="md">
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={MD_COMPONENTS}>
                      {p.text}
                    </ReactMarkdown>
                  </div>
                ) : p.type === "tool_call" && p.name !== "update_plan" ? (
                  <ToolCall key={j} call={p} result={results[p.id]} approval={approvals[p.id]} decide={decide} />
                ) : null,
              )}
            </div>
          ))}
          {!streaming && <CopyButton text={() => ms.flatMap((m) => m.content.map((p) => (p.type === "text" && !p.hidden ? p.text : ""))).filter(Boolean).join("\n\n")} label="Copy reply" />}
          {busy && !(tail.streaming && tail.content.some((p) => p.type === "text")) && !Object.values(approvals).includes("pending") && <Working />}
        </div>
      </article>
    );
  },
  (a, b) => {
    if (a.no !== b.no || a.role !== b.role || a.busy !== b.busy || a.ms.length !== b.ms.length || a.productName !== b.productName || a.skills !== b.skills) return false;
    for (let i = 0; i < b.ms.length; i++) if (a.ms[i] !== b.ms[i]) return false;
    for (const m of b.ms) for (const p of m.content) if (p.type === "tool_call" && (a.results[p.id] !== b.results[p.id] || a.approvals[p.id] !== b.approvals[p.id])) return false;
    // The working indicator hides while any permit is open.
    if (b.busy && Object.values(a.approvals).includes("pending") !== Object.values(b.approvals).includes("pending")) return false;
    return true;
  },
);

function CopyButton({ text, label = "Copy" }: { text: () => string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="copy-btn mono"
      title={label}
      onClick={async () => {
        await navigator.clipboard.writeText(text()).catch(() => {});
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
    >
      {done ? <Icon.Check /> : <Icon.Copy />} {done ? "Copied" : label}
    </button>
  );
}

const textOf = (n: ReactNode): string =>
  typeof n === "string" || typeof n === "number" ? String(n) : Array.isArray(n) ? n.map(textOf).join("") : n && typeof n === "object" && "props" in n ? textOf((n as { props: { children?: ReactNode } }).props.children) : "";

/** Code blocks get a copy button. */
const MD_COMPONENTS = {
  pre: ({ children }: { children?: ReactNode }) => (
    <div className="code-block">
      <CopyButton text={() => textOf(children).replace(/\n$/, "")} />
      <pre>{children}</pre>
    </div>
  ),
};

/** Drag handle between the chat and the preview pane. */
function Resizer({ width, setWidth }: { width: number; setWidth: (w: number) => void }) {
  return (
    <div
      className="resizer"
      role="separator"
      aria-orientation="vertical"
      onPointerDown={(e) => {
        const x0 = e.clientX;
        const w0 = width;
        const move = (ev: PointerEvent) => setWidth(Math.max(320, Math.min(window.innerWidth - 520, w0 + x0 - ev.clientX)));
        const up = () => (window.removeEventListener("pointermove", move), window.removeEventListener("pointerup", up));
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      }}
    />
  );
}

function Working() {
  return (
    <div className="working" aria-label="Working">
      <span />
      <span />
      <span />
      <span />
    </div>
  );
}

/** Where a tool's data goes. Only traffic that leaves the machine is called out in colour. */
const custody = (name: string): { label: string; out: boolean } =>
  name === "fetch_url"
    ? { label: "outbound", out: true }
    : name.includes("__")
      ? { label: "connector", out: false }
      : name === "run_shell"
        ? { label: "this machine", out: false }
        : name === "memory" || name.endsWith("_skill")
          ? { label: "harness", out: false }
          : { label: "workspace", out: false };

/** Set from /api/info; the run_shell permit says how the command will be confined. */
let shellSandbox: Info["sandbox"];
const sandboxNote = (s: Info["sandbox"]) =>
  !s || s.mode === "off"
    ? "Runs without a sandbox, with your permissions."
    : s.kind
      ? `Runs in the ${s.kind} sandbox: it can change only the workspace, cannot read your home folder${s.network ? "" : ", and has no network"}.`
      : "No sandbox on this computer: runs with your permissions.";

function ToolCall(props: {
  call: Extract<Part, { type: "tool_call" }>;
  result?: Extract<Part, { type: "tool_result" }>;
  approval?: "pending" | "allowed" | "denied";
  decide: (id: string, ok: boolean, always?: string) => void;
}) {
  const { call, result, approval } = props;
  const arg = toolArg(call.input);
  const state = approval === "pending" ? "wait" : !result ? "run" : result.isError ? "err" : "ok";
  const c = custody(call.name);
  const openPreview = useContext(PreviewContext);
  const change = proposals.get(call.id);
  const filePath = FILE_TOOLS.has(call.name) && typeof call.input.path === "string" ? call.input.path : undefined;
  return (
    <div className={`tool ${state}`}>
      <details>
        <summary>
          <span className="sq" />
          <span className="tool-name mono">{toolLabel(call.name)}</span>
          {arg && <span className="tool-arg mono">{arg}</span>}
          {c.label !== "workspace" && <span className={`custody mono ${c.out ? "out" : ""}`}>{c.label}</span>}
          {filePath && state === "ok" && (
            <button
              className="peek mono"
              title="Show in the preview pane"
              onClick={(e) => {
                e.preventDefault();
                openPreview(filePath);
              }}
            >
              <Icon.Eye /> Preview
            </button>
          )}
          {approval === "allowed" || approval === "denied" ? (
            <span className={`stamp mono ${approval}`}>{approval === "allowed" ? "Approved" : "Declined"}</span>
          ) : (
            <span className="tool-state mono">{state === "run" ? "running" : state === "wait" ? "held" : state === "err" ? "error" : "done"}</span>
          )}
          <Icon.Chevron />
        </summary>
        <div className="tool-body instrument">
          <div className="label">Input</div>
          <pre>{JSON.stringify(call.input, null, 2)}</pre>
          {result && (
            <>
              <div className="label">Result</div>
              <pre>{result.content}</pre>
            </>
          )}
        </div>
      </details>
      {approval === "pending" && (
        <div className="permit">
          <div className="permit-text">
            <span className="label">Permit · held for you</span>
            <strong>
              Allow <span className="mono">{toolLabel(call.name)}</span>
              {arg ? (
                <>
                  {" "}
                  on <span className="mono">{arg}</span>
                </>
              ) : null}
              ?
            </strong>
            {call.name === "run_shell" && <span className={`small sandbox-note${shellSandbox?.kind && shellSandbox.mode !== "off" ? " inside" : ""}`}>{sandboxNote(shellSandbox)}</span>}
            <span className="muted small">Nothing runs until you decide. Every decision goes in the activity log.</span>
          </div>
          <div className="permit-actions">
            <button className="btn ghost" onClick={() => props.decide(call.id, false)}>
              Decline
            </button>
            <button className="btn ghost" onClick={() => props.decide(call.id, true, call.name)}>
              Always in this chat
            </button>
            <button className="btn primary" onClick={() => props.decide(call.id, true)}>
              Allow
            </button>
          </div>
          {change && (
            <div className="permit-diff">
              <div className="mono small">
                {change.isNew ? "New file" : "Changes"} · <span className="plus">+{change.added}</span> <span className="minus">−{change.removed}</span>
              </div>
              <DiffView lines={change.diff} max={60} />
            </div>
          )}

        </div>
      )}
    </div>
  );
}

const COMMANDS: { cmd: string; desc: string }[] = [
  { cmd: "/create-skill", desc: "turn a workflow into a reusable skill" },
];

function Composer(props: {
  info: Info;
  model: string;
  setModel: (m: string) => void;
  busy: boolean;
  onSend: (t: string, files: string[]) => void;
  onStop: () => void;
  draft: string;
  clearDraft: () => void;
}) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<{ name: string; path?: string; error?: string }[]>([]);
  const [drag, setDrag] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const uploading = files.some((f) => !f.path && !f.error);
  const addFiles = (list: FileList | File[]) => {
    for (const f of Array.from(list)) {
      if (f.size > 100 * 1024 * 1024) {
        setFiles((x) => [...x, { name: f.name, error: "over 100 MB" }]);
        continue;
      }
      setFiles((x) => [...x, { name: f.name }]);
      api
        .upload(f)
        .then((p) => setFiles((x) => x.map((y) => (y.name === f.name && !y.path && !y.error ? { ...y, path: p } : y))))
        .catch((e) => setFiles((x) => x.map((y) => (y.name === f.name && !y.path ? { ...y, error: (e as Error).message } : y))));
    }
  };
  const [menuIdx, setMenuIdx] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 280) + "px";
  }, [text]);
  useEffect(() => {
    if (props.draft) {
      setText(props.draft);
      props.clearDraft();
    }
    ta.current?.focus();
  }, [props.draft]); // eslint-disable-line react-hooks/exhaustive-deps

  const items = useMemo(() => {
    if (!text.startsWith("/") || /\s/.test(text)) return [];
    const all = [
      ...props.info.skills.filter((s) => s.enabled).map((s) => ({ cmd: `/${s.name}`, desc: s.description })),
      ...COMMANDS.filter((c) => !props.info.skills.some((s) => `/${s.name}` === c.cmd)),
    ];
    return all.filter((c) => c.cmd.startsWith(text)).slice(0, 8);
  }, [text, props.info.skills]);

  const ready = files.filter((f) => f.path).map((f) => f.path!);
  const submit = () => {
    if ((!text.trim() && !ready.length) || props.busy || uploading) return;
    props.onSend(text, ready);
    setText("");
    setFiles([]);
  };
  const pick = (cmd: string) => {
    setText(cmd + " ");
    setMenuIdx(0);
    ta.current?.focus();
  };

  return (
    <div
      className={`composer corners ${props.busy ? "busy" : ""} ${drag ? "drag" : ""}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) (e.preventDefault(), setDrag(true));
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDrag(false);
        if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
      }}
    >
      {drag && <div className="drop-hint mono">Drop to attach. Files are copied into the workspace, nothing is uploaded.</div>}
      {!!files.length && (
        <div className="file-chips">
          {files.map((f, i) => (
            <span key={i} className={`file-chip mono ${f.error ? "err" : !f.path ? "loading" : ""}`} title={f.error ?? f.path}>
              <Icon.File /> {f.name}
              {f.error ? ` · ${f.error}` : !f.path ? " · copying" : ""}
              <button title="Remove" onClick={() => setFiles((x) => x.filter((_, j) => j !== i))}>
                <Icon.X />
              </button>
            </span>
          ))}
        </div>
      )}
      {!!items.length && (
        <div className="slash-menu" role="listbox">
          {items.map((c, i) => (
            <button key={c.cmd} role="option" aria-selected={i === menuIdx} className={i === menuIdx ? "on" : ""} onMouseDown={(e) => (e.preventDefault(), pick(c.cmd))}>
              <span className="mono">{c.cmd}</span>
              <span className="muted">{c.desc}</span>
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={ta}
        rows={1}
        value={text}
        placeholder={`Message ${props.info.template.brand.productName}. Type / for skills.`}
        onChange={(e) => {
          setText(e.target.value);
          setMenuIdx(0);
        }}
        onPaste={(e) => {
          if (e.clipboardData.files.length) (e.preventDefault(), addFiles(e.clipboardData.files));
        }}
        onKeyDown={(e) => {
          if (items.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            setMenuIdx((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
            return;
          }
          if (items.length && (e.key === "Tab" || (e.key === "Enter" && text !== items[menuIdx].cmd))) {
            e.preventDefault();
            pick(items[menuIdx].cmd);
            return;
          }
          if (e.key === "Escape" && props.busy) props.onStop();
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <div className="composer-row">
        <button className="icon-btn attach" title="Attach files (PDF, Word, Excel, PowerPoint, text)" onClick={() => picker.current?.click()}>
          <Icon.Clip />
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <label className="model-picker">
          <span className={`sq ${props.info.models.find((m) => m.ref === props.model)?.local ? "inside" : "outside"}`} />
          <span className="mono">{props.info.models.find((m) => m.ref === props.model)?.label ?? props.model}</span>
          <Icon.Chevron />
          <select value={props.model} onChange={(e) => props.setModel(e.target.value)}>
            {props.info.models.map((m) => (
              <option key={m.ref} value={m.ref}>
                {m.label ?? m.ref}
                {m.local ? " (local)" : " (cloud)"}
              </option>
            ))}
          </select>
        </label>
        <div className="spacer" />
        <span className="hints mono">{props.busy ? "esc stop" : "drop files · / skills · ↵ send"}</span>
        {props.busy ? (
          <button className="send stop" onClick={props.onStop} title="Stop (Esc)">
            <Icon.Stop />
          </button>
        ) : (
          <button className="send" onClick={submit} disabled={(!text.trim() && !ready.length) || uploading} title="Send (Enter)">
            <Icon.ArrowUp />
          </button>
        )}
      </div>
    </div>
  );
}

function Rail(props: {
  plan: PlanStep[];
  trace: { id: string; name: string; arg: string; at: number; ms?: number; ok?: boolean; decision?: string }[];
  local: boolean;
  model: string;
  changes: FileChange[];
  onOpen: (path: string) => void;
  onUndo: (path?: string) => void;
  onClose: () => void;
}) {
  const end = useRef<HTMLDivElement>(null);
  const changed = props.changes.filter((c) => c.status !== "unchanged");
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [props.trace]);
  return (
    <aside className="rail">
      <div className="rail-head">
        <span className="label">Plan</span>
        <button className="icon-btn" title="Hide" onClick={props.onClose}>
          <Icon.X />
        </button>
      </div>
      <ol className="plan ruled">
        {props.plan.map((s, i) => (
          <li key={i} className={s.status}>
            <span className="sq" />
            {s.step}
          </li>
        ))}
        {!props.plan.length && <li className="muted small empty">The assistant shows its plan here for work with several steps.</li>}
      </ol>
      <div className="label rule-top custody-head">
        <span>Changed files</span>
        {changed.some((c) => c.restorable) && (
          <button className="link-btn mono" title="Put every file back as it was before this chat" onClick={() => props.onUndo()}>
            Undo all
          </button>
        )}
      </div>
      <div className="changed ruled">
        {changed.map((c) => (
          <div key={c.path} className="changed-row">
            <span className={`st st-${c.status} mono`}>{c.status === "added" ? "A" : c.status === "deleted" ? "D" : "M"}</span>
            <button className="changed-path mono" title={`Preview ${c.path}`} onClick={() => props.onOpen(c.path)}>
              {c.path}
            </button>
            {c.restorable && (
              <button className="icon-btn" title="Undo this file" onClick={() => props.onUndo(c.path)}>
                <Icon.Undo />
              </button>
            )}
          </div>
        ))}
        {!changed.length && <div className="muted small empty">Files the assistant writes show here, with a preview and undo.</div>}
      </div>
      <div className="label rule-top custody-head">
        <span>Custody</span>
        <span>
          {props.trace.length} call{props.trace.length === 1 ? "" : "s"} · {props.trace.filter((t) => custody(t.name).out).length} left this machine
        </span>
      </div>
      <div className="custody-strip" aria-hidden="true">
        {props.trace.map((t) => (
          <span key={t.id} title={`${t.name} ${t.arg}`} className={custody(t.name).out ? "out" : t.ok === false ? "err" : t.ok === undefined ? "run" : ""} />
        ))}
        {!props.trace.length && <span className="none" />}
      </div>
      <div className="label rule-top">Trace</div>
      <div className="trace instrument">
        <div className="trace-mode mono">
          <span>model</span> {props.model}
          <br />
          <span>data</span> {props.local ? "stays on this machine" : "goes to the cloud provider"}
        </div>
        {props.trace.map((t) => (
          <div key={t.id} className={`trace-line mono ${t.ok === false ? "err" : t.ok === undefined ? "run" : ""}`}>
            <span className="t">{clock(t.at)}</span> <span className="n">{t.name}</span> <span className="a">{t.arg}</span>
            <span className="r">
              {t.decision && t.decision !== "auto" ? `${t.decision} ` : ""}
              {t.ok === undefined ? "…" : t.ok ? `ok ${t.ms ?? ""}${t.ms !== undefined ? "ms" : ""}` : "error"}
            </span>
          </div>
        ))}
        {!props.trace.length && <div className="trace-line mono dim">waiting for the first tool call</div>}
        <div ref={end} />
      </div>
    </aside>
  );
}

function SkillsView(props: { onRun: (name: string) => void; onChanged: () => void; onAskToWrite: () => void }) {
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [sel, setSel] = useState<string>();
  const [detail, setDetail] = useState<SkillInfo>();
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ name: "", description: "", body: "" });
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    const s = await api.skills();
    setSkills(s);
    setSel((x) => x ?? s[0]?.name);
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    if (sel) api.skill(sel).then(setDetail).catch(() => setDetail(undefined));
  }, [sel, skills]);

  const update = async (fn: () => Promise<SkillInfo[]>) => {
    setErr("");
    try {
      setSkills(await fn());
      props.onChanged();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const groups: { src: SkillInfo["source"]; label: string }[] = [
    { src: "template", label: "From the template" },
    { src: "user", label: "Yours" },
    { src: "workspace", label: "This workspace" },
  ];

  return (
    <div className="page two-col">
      <aside className="page-side">
        <div className="page-title">
          <h2>Skills</h2>
          <p className="muted small">Step-by-step instructions the assistant loads when a task matches. Run one with /name.</p>
        </div>
        <div className="side-actions">
          <button className="btn primary block" onClick={() => (setCreating(true), setSel(undefined))}>
            <Icon.Plus /> New skill
          </button>
          <button className="btn ghost block" onClick={props.onAskToWrite}>
            Ask {""}the assistant to write one
          </button>
        </div>
        {groups.map((g) => {
          const list = skills.filter((s) => s.source === g.src);
          if (!list.length) return null;
          return (
            <div key={g.src}>
              <div className="label rule-top">{g.label}</div>
              <div className="ruled">
                {list.map((s) => (
                  <button key={s.name} className={`skill-row ${sel === s.name && !creating ? "active" : ""} ${s.enabled ? "" : "off"}`} onClick={() => (setSel(s.name), setCreating(false))}>
                    <span className="mono">/{s.name}</span>
                    <span className={`switch ${s.enabled ? "on" : ""}`} aria-hidden="true" />
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </aside>
      <section className="page-main">
        {err && <div className="notice">{err}</div>}
        {creating ? (
          <div className="card form">
            <h3>New skill</h3>
            <label className="fieldset">
              <span className="label">Name</span>
              <input className="input mono" placeholder="prepare-board-pack" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </label>
            <label className="fieldset">
              <span className="label">When to use it</span>
              <input className="input" placeholder="Use when the user asks for the monthly board pack from the finance folder." value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </label>
            <label className="fieldset">
              <span className="label">Steps</span>
              <textarea className="input mono" rows={12} placeholder={"1. Read every file in finance/ for the month.\n2. …\n3. Write board-pack.md with …"} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} />
            </label>
            <div className="form-foot">
              <button className="btn ghost" onClick={() => setCreating(false)}>
                Cancel
              </button>
              <button
                className="btn primary"
                disabled={!form.name.trim() || !form.description.trim()}
                onClick={() =>
                  update(async () => {
                    const r = await api.createSkill(form);
                    setCreating(false);
                    setSel(form.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""));
                    setForm({ name: "", description: "", body: "" });
                    return r;
                  })
                }
              >
                Save skill
              </button>
            </div>
          </div>
        ) : detail ? (
          <div className="skill-detail">
            <div className="label">{{ template: "From the template", user: "Yours", workspace: "This workspace" }[detail.source]}</div>
            <h2 className="mono-head">/{detail.name}</h2>
            <p className="lede">{detail.description}</p>
            <div className="detail-actions">
              <button className="btn primary" onClick={() => props.onRun(detail.name)} disabled={!detail.enabled}>
                Run in chat <Icon.ArrowRight />
              </button>
              <button className="btn ghost" onClick={() => update(() => api.updateSkill(detail.name, { enabled: !detail.enabled }))}>
                {detail.enabled ? "Turn off" : "Turn on"}
              </button>
              {detail.source !== "template" && (
                <button className="btn ghost danger" onClick={() => update(async () => (setSel(undefined), api.deleteSkill(detail.name)))}>
                  Delete
                </button>
              )}
            </div>
            <div className="instrument skill-body">
              <div className="label">SKILL.md</div>
              <div className="md">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{detail.body ?? ""}</ReactMarkdown>
              </div>
            </div>
            {!!detail.resources.length && (
              <>
                <div className="label rule-top">Resource files</div>
                <ul className="ruled mono small plain">
                  {detail.resources.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              </>
            )}
            <p className="muted small mono path">{detail.file}</p>
          </div>
        ) : (
          <p className="muted">Pick a skill.</p>
        )}
      </section>
    </div>
  );
}

function ActivityView({ currentSession }: { currentSession?: string }) {
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [scope, setScope] = useState<"all" | "chat">(currentSession ? "chat" : "all");
  const load = useCallback(() => api.audit(scope === "chat" ? currentSession : undefined).then(setRows).catch(() => {}), [scope, currentSession]);
  useEffect(() => {
    load();
  }, [load]);
  const counts = useMemo(
    () => ({
      total: rows.length,
      approved: rows.filter((r) => r.decision === "approved").length,
      declined: rows.filter((r) => r.decision === "declined" || r.decision === "denied").length,
      errors: rows.filter((r) => !r.ok).length,
    }),
    [rows],
  );
  return (
    <div className="page">
      <div className="page-title row">
        <div>
          <h2>Activity</h2>
          <p className="muted small">Every tool call, who allowed it and what happened. Written to an append-only log on this machine.</p>
        </div>
        <div className="spacer" />
        <div className="seg small">
          <button className={scope === "chat" ? "on" : ""} disabled={!currentSession} onClick={() => setScope("chat")}>
            This chat
          </button>
          <button className={scope === "all" ? "on" : ""} onClick={() => setScope("all")}>
            All
          </button>
        </div>
        <button className="btn ghost" onClick={load}>
          Refresh
        </button>
      </div>
      <div className="stats">
        <div>
          <span className="stat">{counts.total}</span>
          <span className="label">Tool calls</span>
        </div>
        <div>
          <span className="stat">{counts.approved}</span>
          <span className="label">Approved by you</span>
        </div>
        <div>
          <span className="stat">{counts.declined}</span>
          <span className="label">Declined</span>
        </div>
        <div>
          <span className="stat">{counts.errors}</span>
          <span className="label">Errors</span>
        </div>
      </div>
      <div className="table-wrap">
        <table className="audit">
          <thead>
            <tr>
              <th>Time</th>
              <th>Tool</th>
              <th>Input</th>
              <th>Decision</th>
              <th>Result</th>
              <th className="num">ms</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                <td className="mono nowrap">{new Date(r.ts).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}</td>
                <td className="mono">{r.tool}</td>
                <td className="mono clip" title={JSON.stringify(r.input)}>
                  {JSON.stringify(r.input)}
                </td>
                <td>
                  <span className={`tag ${r.decision}`}>{r.decision === "auto" ? "allowed by policy" : r.decision}</span>
                </td>
                <td className={`mono clip ${r.ok ? "" : "danger-text"}`} title={r.summary}>
                  {r.ok ? r.summary : `error: ${r.summary}`}
                </td>
                <td className="mono num">{r.ms}</td>
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <td colSpan={6} className="muted">
                  No tool calls yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function MemoryView() {
  const [items, setItems] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [add, setAdd] = useState("");
  const [saved, setSaved] = useState("");
  useEffect(() => {
    api.memory().then((m) => (setItems(m.items), setText(m.text)));
  }, []);
  const save = async (next: string) => {
    const m = await api.saveMemory(next);
    setItems(m.items);
    setText(m.text);
    setSaved("Saved");
    setTimeout(() => setSaved(""), 1500);
  };
  return (
    <div className="page narrow">
      <div className="page-title">
        <h2>Memory</h2>
        <p className="muted small">
          Facts the assistant keeps between chats, saved on this machine. It adds to this list when you tell it something worth remembering. Keep secrets out. For notes about a project, put an ENCLAVE.md file in the workspace.
        </p>
      </div>
      <form
        className="add-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (!add.trim()) return;
          save([...items, add.trim()].map((i) => `- ${i}`).join("\n"));
          setAdd("");
        }}
      >
        <input className="input" placeholder="Add a fact, e.g. Our fiscal year ends in June" value={add} onChange={(e) => setAdd(e.target.value)} />
        <button className="btn primary">Add</button>
      </form>
      <ul className="ruled memory-list">
        {items.map((it, i) => (
          <li key={i}>
            <span className="sq" />
            <span className="grow">{it}</span>
            <button className="icon-btn" title="Remove" onClick={() => save(items.filter((_, j) => j !== i).map((x) => `- ${x}`).join("\n"))}>
              <Icon.X />
            </button>
          </li>
        ))}
        {!items.length && <li className="muted">Nothing saved yet.</li>}
      </ul>
      <details className="raw">
        <summary className="label">Edit as text</summary>
        <textarea className="input mono" rows={8} value={text} onChange={(e) => setText(e.target.value)} />
        <div className="form-foot">
          <span className="muted small">{saved}</span>
          <button className="btn primary" onClick={() => save(text)}>
            Save
          </button>
        </div>
      </details>
    </div>
  );
}

const KEY_FIELDS = [
  { key: "ANTHROPIC_API_KEY", label: "Anthropic" },
  { key: "OPENAI_API_KEY", label: "OpenAI" },
  { key: "OPENROUTER_API_KEY", label: "OpenRouter" },
];

/** Shown in Settings when IT manages this machine: what the admin policy locks, read-only. */
function ManagedPanel({ policy: p }: { policy: NonNullable<Info["policy"]> }) {
  const rows: [string, string | undefined][] = [
    ["Template", p.template],
    ["Models", p.models ? p.models + (p.localOnly ? " · local only" : "") : p.localOnly ? "local only" : undefined],
    ["Tools", p.tools && Object.entries(p.tools).map(([k, v]) => `${k === "*" ? "all tools" : k} ${v}`).join(" · ")],
    ["Connectors", p.mcp],
    ["Skills", p.skillsLocked ? "cannot be changed" + (p.userSkills ? "" : " · template skills only") : !p.userSkills ? "template skills only" : undefined],
    ["Workspace", p.workspaceRoots?.join(", ")],
    ["Shell sandbox", p.sandbox],
    ["Activity copied to", p.auditExport],
  ];
  return (
    <section className="managed">
      <div className="managed-head">
        <span className="managed-mark">■</span>
        <span>MANAGED BY YOUR ORGANISATION</span>
      </div>
      <p className="small">{p.message ?? "Some settings are set by your IT team and cannot be changed here."}</p>
      <dl>
        {rows
          .filter(([, v]) => v)
          .map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd className="mono">{v}</dd>
            </div>
          ))}
      </dl>
      <p className="muted small mono">{p.source}</p>
    </section>
  );
}

function Settings(props: { info: Info; theme: Theme; setTheme: (t: Theme) => void; onClose: () => void; onChanged: () => Promise<void> }) {
  const [cfg, setCfg] = useState<Config>();
  const [templates, setTemplates] = useState<{ id: string; name: string; description?: string }[]>([]);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [workspace, setWorkspace] = useState("");
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");

  useEffect(() => {
    api.config().then((c) => {
      setCfg(c);
      setKeys(c.keys ?? {});
      setWorkspace(c.workspace ?? props.info.workspace);
    });
    api.templates().then(setTemplates);
  }, [props.info.workspace]);

  const save = async () => {
    setSaving(true);
    try {
      await api.saveConfig({ ...cfg, keys, workspace });
      await props.onChanged();
      setMsg("Saved");
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Settings</h2>
          <button className="icon-btn" onClick={props.onClose}>
            <Icon.X />
          </button>
        </div>

        {props.info.policy && <ManagedPanel policy={props.info.policy} />}

        <section>
          <h3>Template{props.info.policy?.template && <span className="lock-tag">Locked</span>}</h3>
          <p className="muted small">Sets the assistant's instructions, models, tools, skills and connectors.</p>
          <select
            className="input"
            disabled={!!props.info.policy?.template && !props.info.policy.template.includes(",")}
            value={props.info.template.id}
            onChange={async (e) => {
              await api.switchTemplate(e.target.value);
              await props.onChanged();
            }}
          >
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </section>

        <section>
          <h3>Workspace folder</h3>
          <p className="muted small">Files and commands are limited to this folder.</p>
          <input className="input mono" value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
        </section>

        <section>
          <h3>Appearance</h3>
          <div className="seg">
            {(["system", "light", "dark"] as Theme[]).map((t) => (
              <button key={t} className={props.theme === t ? "on" : ""} onClick={() => props.setTheme(t)}>
                {t === "system" ? "Match system" : t === "light" ? "Light" : "Dark"}
              </button>
            ))}
          </div>
        </section>

        <section>
          <h3>API keys</h3>
          <p className="muted small">Only for cloud models. Stored on this computer. Local models (Ollama, LM Studio, llama.cpp, Enclave OS) need no key.</p>
          {KEY_FIELDS.map((f) => (
            <label key={f.key} className="field">
              <span>{f.label}</span>
              <input className="input mono" type="password" placeholder={f.key} value={keys[f.key] ?? ""} onChange={(e) => setKeys((k) => ({ ...k, [f.key]: e.target.value }))} />
            </label>
          ))}
        </section>

        <section>
          <h3>Tools</h3>
          <div className="ruled tool-list">
            {props.info.tools.map((t) => (
              <div key={t.name} className="tool-row">
                <span className="mono">{t.name}</span>
                <span className={`tag ${t.policy}`}>{t.policy === "ask" ? "asks first" : t.policy === "allow" ? "allowed" : t.policy}</span>
              </div>
            ))}
          </div>
          {Object.entries(props.info.mcpErrors).map(([k, v]) => (
            <div key={k} className="notice">
              Connector {k} failed: {v}
            </div>
          ))}
        </section>

        <div className="modal-foot">
          <span className="muted small">{msg}</span>
          <button className="btn primary" onClick={save} disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}
