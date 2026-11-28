import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api, assetUrl, connect, type AgentEvent, type Config, type Info, type Message, type Part, type SessionSummary } from "./api";
import { Icon } from "./icons";

/** A message as shown in the UI: neutral message + live thinking text. */
type ViewMessage = Message & { thinking?: string; streaming?: boolean };

export default function App() {
  const [status, setStatus] = useState<"connecting" | "ready" | "error">("connecting");
  const [error, setError] = useState("");
  const [info, setInfo] = useState<Info>();
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [current, setCurrent] = useState<string>();
  const [messages, setMessages] = useState<ViewMessage[]>([]);
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [approvals, setApprovals] = useState<Record<string, "pending" | "allowed" | "denied">>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [notice, setNotice] = useState("");

  const refreshSessions = useCallback(() => api.sessions().then(setSessions).catch(() => {}), []);

  const loadInfo = useCallback(async () => {
    const i = await api.info();
    setInfo(i);
    setModel((m) => (m && i.models.some((x) => x.ref === m) ? m : i.defaultModel));
    document.documentElement.style.setProperty("--accent", i.template.brand.accent ?? "#d97757");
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

  const openSession = async (id: string) => {
    if (busy) return;
    const s = await api.session(id);
    setCurrent(s.id);
    setMessages(s.messages);
    if (info?.models.some((m) => m.ref === s.model)) setModel(s.model);
    setApprovals({});
  };

  const newChat = () => {
    if (busy) return;
    setCurrent(undefined);
    setMessages([]);
    setApprovals({});
  };

  const send = async (text: string) => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setNotice("");
    try {
      let id = current;
      if (!id) {
        const s = await api.createSession(model);
        id = s.id;
        setCurrent(id);
      }
      setMessages((m) => [...m, { role: "user", content: [{ type: "text", text }] }]);
      await api.send(id, text, model, (e) => handleEvent(e));
    } catch (e) {
      setNotice((e as Error).message);
    } finally {
      setBusy(false);
      setMessages((m) => m.filter((x) => !(x.streaming && !x.content.length && !x.thinking)).map((x) => ({ ...x, streaming: false })));
      refreshSessions();
    }
  };

  const handleEvent = (e: AgentEvent) => {
    switch (e.type) {
      case "session":
        refreshSessions();
        break;
      case "turn_start":
        setMessages((m) => [...m, { role: "assistant", content: [], thinking: "", streaming: true }]);
        break;
      case "text_delta":
      case "thinking_delta":
        setMessages((m) => {
          const last = m[m.length - 1];
          if (!last?.streaming) return m;
          const next = { ...last };
          if (e.type === "thinking_delta") next.thinking = (next.thinking ?? "") + e.text;
          else {
            const parts = [...next.content];
            const tail = parts[parts.length - 1];
            if (tail?.type === "text") parts[parts.length - 1] = { ...tail, text: tail.text + e.text };
            else parts.push({ type: "text", text: e.text });
            next.content = parts;
          }
          return [...m.slice(0, -1), next];
        });
        break;
      case "message":
        setMessages((m) => {
          const last = m[m.length - 1];
          if (e.message.role === "assistant" && last?.streaming) {
            return [...m.slice(0, -1), { ...e.message, thinking: last.thinking, streaming: false }];
          }
          return [...m, e.message];
        });
        break;
      case "approval_required":
        setApprovals((a) => ({ ...a, [e.id]: "pending" }));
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

  const decide = async (id: string, ok: boolean) => {
    setApprovals((a) => ({ ...a, [id]: ok ? "allowed" : "denied" }));
    await api.approve(id, ok).catch((e) => setNotice((e as Error).message));
  };

  const results = useMemo(() => {
    const map: Record<string, Extract<Part, { type: "tool_result" }>> = {};
    for (const m of messages) for (const p of m.content) if (p.type === "tool_result") map[p.id] = p;
    return map;
  }, [messages]);

  if (status !== "ready" || !info) {
    return (
      <div className="splash">
        <div className="spark">
          <Icon.Spark />
        </div>
        <p>{status === "error" ? `Could not start the engine: ${error}` : "Starting…"}</p>
      </div>
    );
  }

  const brand = info.template.brand;
  const empty = messages.length === 0;

  return (
    <div className={`app ${sidebarOpen ? "" : "collapsed"}`}>
      <aside className="sidebar">
        <div className="sidebar-top">
          <button className="icon-btn" onClick={() => setSidebarOpen((o) => !o)} title="Toggle sidebar">
            <Icon.Sidebar />
          </button>
          <div className="brand">
            {brand.logo ? <img src={assetUrl(brand.logo)} alt="" /> : <Icon.Spark />}
            <span>{brand.productName}</span>
          </div>
        </div>
        <button className="new-chat" onClick={newChat}>
          <span className="plus">
            <Icon.Plus />
          </span>
          New chat
        </button>
        <div className="section-label">Recents</div>
        <nav className="recents">
          {sessions.map((s) => (
            <div key={s.id} className={`recent ${s.id === current ? "active" : ""}`} onClick={() => openSession(s.id)}>
              <span className="title">{s.title}</span>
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
          {!sessions.length && <div className="muted small pad">No chats yet</div>}
        </nav>
        <div className="sidebar-bottom">
          <button className="settings-btn" onClick={() => setSettingsOpen(true)}>
            <Icon.Gear /> Settings
          </button>
          <div className="muted small template-name" title={info.template.description}>
            {info.template.name}
          </div>
        </div>
      </aside>

      <main className="main">
        {!sidebarOpen && (
          <button className="icon-btn floating" onClick={() => setSidebarOpen(true)} title="Open sidebar">
            <Icon.Sidebar />
          </button>
        )}
        {empty ? (
          <div className="welcome">
            <h1>
              <span className="spark-inline">
                <Icon.Spark />
              </span>
              {brand.greeting ?? "How can I help today?"}
            </h1>
            <Composer info={info} model={model} setModel={setModel} busy={busy} onSend={send} onStop={() => current && api.stop(current)} big />
            <div className="suggestions">
              {(brand.suggestions ?? []).map((s) => (
                <button key={s} className="chip" onClick={() => send(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            <Thread messages={messages} results={results} approvals={approvals} decide={decide} busy={busy} productName={brand.productName} />
            <div className="composer-dock">
              {notice && <div className="notice">{notice}</div>}
              <Composer info={info} model={model} setModel={setModel} busy={busy} onSend={send} onStop={() => current && api.stop(current)} />
              <div className="disclaimer">{brand.productName} can make mistakes. Check important work.</div>
            </div>
          </>
        )}
        {empty && notice && <div className="notice floating-notice">{notice}</div>}
      </main>

      {settingsOpen && (
        <Settings
          info={info}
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

function Thread(props: {
  messages: ViewMessage[];
  results: Record<string, Extract<Part, { type: "tool_result" }>>;
  approvals: Record<string, "pending" | "allowed" | "denied">;
  decide: (id: string, ok: boolean) => void;
  busy: boolean;
  productName: string;
}) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [props.messages, props.approvals]);

  return (
    <div className="thread">
      <div className="thread-inner">
        {props.messages.map((m, i) => {
          if (m.role === "user") {
            const text = m.content.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n");
            if (!text) return null; // tool-result turns are shown under their tool calls
            return (
              <div key={i} className="msg user">
                <div className="bubble">{text}</div>
              </div>
            );
          }
          return (
            <div key={i} className="msg assistant">
              {m.thinking ? (
                <details className="thinking" open={m.streaming && !m.content.length}>
                  <summary>
                    <Icon.Clock /> {m.streaming && !m.content.length ? "Thinking…" : "Thought process"}
                  </summary>
                  <div className="thinking-body">{m.thinking}</div>
                </details>
              ) : null}
              {m.content.map((p, j) =>
                p.type === "text" ? (
                  <div key={j} className="md">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{p.text}</ReactMarkdown>
                  </div>
                ) : p.type === "tool_call" ? (
                  <ToolCall key={j} call={p} result={props.results[p.id]} approval={props.approvals[p.id]} decide={props.decide} />
                ) : null,
              )}
              {m.streaming && !m.content.length && !m.thinking && <div className="pulse" />}
            </div>
          );
        })}
        {props.busy && !props.messages[props.messages.length - 1]?.streaming && <div className="msg assistant"><div className="pulse" /></div>}
        <div ref={end} />
      </div>
    </div>
  );
}

function ToolCall(props: {
  call: Extract<Part, { type: "tool_call" }>;
  result?: Extract<Part, { type: "tool_result" }>;
  approval?: "pending" | "allowed" | "denied";
  decide: (id: string, ok: boolean) => void;
}) {
  const { call, result, approval } = props;
  const summary = typeof call.input.command === "string" ? call.input.command : typeof call.input.path === "string" ? call.input.path : typeof call.input.url === "string" ? call.input.url : "";
  const label = call.name.replace(/__/g, " · ").replace(/_/g, " ");
  return (
    <div className={`tool ${result?.isError ? "err" : ""}`}>
      <details>
        <summary>
          <span className={`dot ${result ? (result.isError ? "red" : "green") : "amber"}`} />
          <span className="tool-name">{label}</span>
          {summary && <code className="tool-arg">{summary}</code>}
          <Icon.Chevron />
        </summary>
        <div className="tool-body">
          <div className="tool-label">Input</div>
          <pre>{JSON.stringify(call.input, null, 2)}</pre>
          {result && (
            <>
              <div className="tool-label">Result</div>
              <pre>{result.content}</pre>
            </>
          )}
        </div>
      </details>
      {approval === "pending" && (
        <div className="approval">
          <div>
            <strong>Allow {label}?</strong>
            <div className="muted small">This action needs your approval.</div>
          </div>
          <div className="approval-actions">
            <button className="btn ghost" onClick={() => props.decide(call.id, false)}>
              Deny
            </button>
            <button className="btn primary" onClick={() => props.decide(call.id, true)}>
              Allow
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function Composer(props: {
  info: Info;
  model: string;
  setModel: (m: string) => void;
  busy: boolean;
  onSend: (t: string) => void;
  onStop: () => void;
  big?: boolean;
}) {
  const [text, setText] = useState("");
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 320) + "px";
  }, [text]);
  useEffect(() => {
    ta.current?.focus();
  }, []);

  const submit = () => {
    if (!text.trim() || props.busy) return;
    props.onSend(text);
    setText("");
  };
  const current = props.info.models.find((m) => m.ref === props.model);

  return (
    <div className={`composer ${props.big ? "big" : ""}`}>
      <textarea
        ref={ta}
        rows={1}
        value={text}
        placeholder={`Message ${props.info.template.brand.productName}…`}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <div className="composer-row">
        <div className="muted small workspace" title={props.info.workspace}>
          <Icon.Folder /> {props.info.workspace.split(/[\\/]/).filter(Boolean).pop() ?? props.info.workspace}
        </div>
        <div className="spacer" />
        <label className="model-picker">
          <span>
            {current?.label ?? props.model}
            {current?.local && <span className="badge">local</span>}
          </span>
          <Icon.Chevron />
          <select value={props.model} onChange={(e) => props.setModel(e.target.value)}>
            {props.info.models.map((m) => (
              <option key={m.ref} value={m.ref}>
                {m.label ?? m.ref}
                {m.local ? " (local)" : ""}
              </option>
            ))}
          </select>
        </label>
        {props.busy ? (
          <button className="send stop" onClick={props.onStop} title="Stop">
            <Icon.Stop />
          </button>
        ) : (
          <button className="send" onClick={submit} disabled={!text.trim()} title="Send">
            <Icon.ArrowUp />
          </button>
        )}
      </div>
    </div>
  );
}

const KEY_FIELDS = [
  { key: "ANTHROPIC_API_KEY", label: "Anthropic" },
  { key: "OPENAI_API_KEY", label: "OpenAI" },
  { key: "OPENROUTER_API_KEY", label: "OpenRouter" },
];

function Settings(props: { info: Info; onClose: () => void; onChanged: () => Promise<void> }) {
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

        <section>
          <h3>Template</h3>
          <p className="muted small">The template sets the assistant's prompt, models, tools and connectors.</p>
          <select
            className="input"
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
          <input className="input" value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
        </section>

        <section>
          <h3>API keys</h3>
          <p className="muted small">Stored on this computer only. Local models (Ollama, LM Studio, llama.cpp) need no key.</p>
          {KEY_FIELDS.map((f) => (
            <label key={f.key} className="field">
              <span>{f.label}</span>
              <input
                className="input"
                type="password"
                placeholder={f.key}
                value={keys[f.key] ?? ""}
                onChange={(e) => setKeys((k) => ({ ...k, [f.key]: e.target.value }))}
              />
            </label>
          ))}
        </section>

        <section>
          <h3>Tools</h3>
          <div className="tool-list">
            {props.info.tools.map((t) => (
              <div key={t.name} className="tool-row">
                <code>{t.name}</code>
                <span className={`policy ${t.policy}`}>{t.policy === "ask" ? "asks first" : t.policy}</span>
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
