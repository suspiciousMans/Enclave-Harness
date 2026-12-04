import { Fragment, createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  api,
  assetUrl,
  connect,
  type AgentEvent,
  type AuditEntry,
  type Config,
  type ConnectorSettings,
  type DriveRoot,
  type SharingSettings,
  type BrowserSettings,
  type SharingState,
  type ShelfItem,
  type Goal,
  type Project,
  type ProjectMemory,
  type VoiceSettings,
  type VoiceStatus,
  type ArtifactSummary,
  type FileChange,
  type McpServer,
  type ProposedChange,
  type Info,
  type ModelInfo,
  type Message,
  type Part,
  type PlanStep,
  type PlanDraft,
  type Timeline as TimelineData,
  type Session,
  type SessionSummary,
  type SkillInfo,
  type AgentDef,
  type RunBrief,
  type ThinkingLevel,
  type AnimationStyle,
} from "./api";
import { NoticeBell } from "./Notices";
import { AgentAvatar, AgentPicker, PermissionPassword, PermissionPicker, PermissionSlider, ThinkingPicker, THINKING_LABELS } from "./Pickers";
import { AgentsView } from "./Agents";
import { WorkflowsView } from "./Workflows";
import { Icon } from "./icons";
import { checkForUpdate, type UpdateState } from "./updates";
import { activity, animation, Anim, AnimationPicker, LiveWorking } from "./Working";
import { ScheduleView } from "./Schedules";
import { FleetView } from "./Fleet";
import { MemoryView } from "./Memory";
import { ConnectorsView } from "./Connectors";
import { UsageView } from "./Usage";
import { ChangesView } from "./Changes";
import { GoalCard } from "./Goal";
import { PlanCard } from "./Plan";
import { Timeline } from "./Timeline";
import { applySubEvent, SubagentCard, SubagentContext, type Subs } from "./Subagents";
import { Splitter } from "./Splitter";
import { AsideCards, QueuePanel, type Aside, type QueuedPrompt } from "./Queue";
import { FileTree, FolderPicker } from "./Folders";
import { Onboarding, needsOnboarding } from "./Onboarding";
import { notify, onQuickEntry } from "./desktop";
import { blobToBase64, startRecording, type Recording } from "./voice";

/** Edit and retry, reachable from any entry in the ledger. */
const ChatActions = createContext<{ edit: (m: Message) => void; retry: (m: Message) => void; rawBase?: string }>({ edit: () => {}, retry: () => {} });
import { ArtifactPane, artifactLabel, DiffView, PREVIEWABLE, PreviewContext, PreviewPane } from "./Preview";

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
type ViewMessage = Message & { thinking?: string; streaming?: boolean; guards?: string[]; thinkStart?: number; thinkEnd?: number };

const DEFAULT_KEEP_TURNS = 4;

/** Mirrors safeCut in the core: a compaction needs more user turns than it would keep, and a cut after the first. */
function canCompactChat(messages: Message[], keepTurns: number): boolean {
  const keep = Math.max(1, keepTurns);
  const turns: number[] = [];
  messages.forEach((m, i) => {
    if (m.role !== "user" || m.content.some((p) => p.type === "tool_result")) return;
    if (m.content.some((p) => p.type === "text" && (!p.hidden || /^\[(goal|guard)\]/.test(p.text)))) turns.push(i);
  });
  return turns.length > keep && turns[turns.length - keep] > 0;
}
type View = "chat" | "agents" | "workflows" | "skills" | "connectors" | "usage" | "changes" | "scheduled" | "fleet" | "activity" | "memory" | "team";
type Theme = "system" | "light" | "dark";

const VIEWS: { id: View; label: string }[] = [
  { id: "chat", label: "Chat" },
  { id: "agents", label: "Agents" },
  { id: "workflows", label: "Workflows" },
  { id: "skills", label: "Skills" },
  { id: "connectors", label: "Connectors" },
  { id: "scheduled", label: "Scheduled" },
  { id: "fleet", label: "Fleet" },
  { id: "activity", label: "Activity" },
  { id: "changes", label: "Changes" },
  { id: "usage", label: "Usage" },
  { id: "memory", label: "Memory" },
  { id: "team", label: "Team" },
];

// Horizontal offset per slice, in em: the same strip-cut shred as the Enclave site's hero.
const SHRED = [-0.015, 0.035, -0.05, 0.025, -0.035, 0.05, -0.02, 0.04];

function Shredded({ word }: { word: string }) {
  const n = SHRED.length;
  const cut = "0.02em";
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
  const [onboarding, setOnboarding] = useState(needsOnboarding);
  // Runs belong to chats, not to the screen: any number can be going, and switching chats leaves them running.
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const busyRef = useRef(new Set<string>());
  const [starting, setStarting] = useState(false);
  const [needs, setNeeds] = useState<Set<string>>(new Set());
  const markBusy = (id: string, on: boolean) => {
    if (on) busyRef.current.add(id);
    else busyRef.current.delete(id);
    setBusyIds(new Set(busyRef.current));
  };
  /** Waiting prompts per chat (key "" is a chat that has no id yet). */
  const [queues, setQueues] = useState<Record<string, { items: QueuedPrompt[]; paused: boolean }>>({});
  const queuesRef = useRef(queues);
  const updateQueue = (key: string, fn: (q: { items: QueuedPrompt[]; paused: boolean }) => { items: QueuedPrompt[]; paused: boolean }) => {
    queuesRef.current = { ...queuesRef.current, [key]: fn(queuesRef.current[key] ?? { items: [], paused: false }) };
    setQueues(queuesRef.current);
  };
  const [asides, setAsides] = useState<Aside[]>([]);
  const asideNo = useRef(0);
  const [approvals, setApprovals] = useState<Record<string, "pending" | "allowed" | "denied">>({});
  const [alwaysAllow, setAlwaysAllow] = useState<Set<string>>(new Set());
  const [plan, setPlan] = useState<PlanStep[]>([]);
  const [sessionPlan, setSessionPlan] = useState<PlanDraft>();
  // Goal mode: the goal of the open chat, and whether the next message starts one. Plan mode reviews first.
  const [goal, setGoal] = useState<Goal>();
  const [goalNext, setGoalNext] = useState(false);
  const [planNext, setPlanNext] = useState(false);
  const [timeline, setTimeline] = useState<TimelineData>();
  /** The last request's input tokens: how full the model's window is right now. */
  const [contextUsed, setContextUsed] = useState(0);
  const [contextApprox, setContextApprox] = useState(false);
  /** The effective keep-turns setting the engine uses for manual compaction. */
  const [compactKeepTurns, setCompactKeepTurns] = useState(DEFAULT_KEEP_TURNS);
  /** Where the model's view was last summarized, for the divider in the transcript. */
  const [summaryAt, setSummaryAt] = useState<number>();
  /** Hydrate every derived context field from one session response. */
  const applySessionContext = (s: Session) => {
    setContextUsed(s.context ?? s.lastCompaction?.tokensAfter ?? 0);
    setContextApprox(!!s.contextApprox);
    setCompactKeepTurns(s.compactKeepTurns ?? DEFAULT_KEEP_TURNS);
    setSummaryAt(s.lastCompaction?.cut);
  };
  const resetSessionContext = () => {
    setContextUsed(0);
    setContextApprox(false);
    setCompactKeepTurns(DEFAULT_KEEP_TURNS);
    setSummaryAt(undefined);
  };
  const [subs, setSubs] = useState<Subs>({});
  const [trace, setTrace] = useState<{ id: string; name: string; arg: string; at: number; ms?: number; ok?: boolean; decision?: string }[]>([]);
  const [tokens, setTokens] = useState<{ in: number; out: number; cost?: number }>({ in: 0, out: 0, cost: 0 });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [agents, setAgents] = useState<AgentDef[]>([]);
  const [agentId, setAgentId] = useState("");
  const [defaultThinking, setDefaultThinking] = useState<ThinkingLevel>("medium");
  const [thinking, setThinking] = useState<ThinkingLevel>("medium");
  const [liveRun, setLiveRun] = useState<RunBrief>();
  const [noticeKey, setNoticeKey] = useState(0);
  const loadAgents = useCallback(() => api.agents().then(setAgents).catch(() => {}), []);
  const loadPrefs = useCallback(
    () =>
      api
        .config()
        .then((c) => {
          animation.set(c.animation ?? "shred");
          const t = c.thinking ?? "medium";
          setDefaultThinking(t);
          return t;
        })
        .catch(() => "medium" as ThinkingLevel),
    [],
  );
  const [railOpen, setRailOpen] = useState(() => typeof window === "undefined" || window.innerWidth > 1240);
  const [notice, setNotice] = useState("");
  const [draft, setDraft] = useState("");
  const [previewPath, setPreviewPathState] = useState<string>();
  const [artifactId, setArtifactId] = useState<string>();
  const [artifactVersion, setArtifactVersion] = useState<number>();
  const [artifacts, setArtifacts] = useState<ArtifactSummary[]>([]);
  const [artRev, setArtRev] = useState(0);
  // One side pane at a time: a workspace file or an artifact.
  const setPreviewPath = (p: string | undefined | ((x: string | undefined) => string | undefined)) => {
    setArtifactId(undefined);
    setPreviewPathState(p);
  };
  const openArtifact = useCallback((id: string, version?: number) => (setPreviewPathState(undefined), setArtifactId(id), setArtifactVersion(version)), []);
  const [previewRev, setPreviewRev] = useState(0);
  const [sideTab, setSideTab] = useState<"chats" | "files">(() => (store.get("enclave-side-tab") === "files" ? "files" : "chats"));
  const [drawer, setDrawer] = useState(false);
  const [picking, setPicking] = useState<{ onPick: (dir: string) => void }>();
  const [changes, setChanges] = useState<FileChange[]>([]);
  const [follow, setFollowState] = useState(() => store.get("enclave-follow") !== "0");
  const setFollow = (on: boolean) => (setFollowState(on), store.set("enclave-follow", on ? "1" : "0"));
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<{ keep: number; no: number }>();
  const [renaming, setRenaming] = useState<string>();
  const [schedKey, setSchedKey] = useState(0);
  // The project the sidebar shows; new chats start in it. "" is all chats.
  const [projects, setProjects] = useState<Project[]>([]);
  const [project, setProjectState] = useState(() => store.get("enclave-project") ?? "");
  const setProject = (id: string) => (setProjectState(id), store.set("enclave-project", id));
  const [projectOpen, setProjectOpen] = useState<string>();
  const refreshProjects = useCallback(() => api.projects().then(setProjects).catch(() => {}), []);
  const messagesRef = useRef<ViewMessage[]>([]);
  const [found, setFound] = useState<(SessionSummary & { snippet?: string })[]>();
  const searchBox = useRef<HTMLInputElement>(null);
  const callInputs = useRef(new Map<string, Record<string, unknown>>());
  const currentRef = useRef<string | undefined>(undefined);
  const followRef = useRef(follow);
  followRef.current = follow;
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
          await refreshProjects();
          await loadAgents();
          setThinking(await loadPrefs());
          setStatus("ready");
          return;
        } catch (e) {
          setError((e as Error).message);
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      setStatus("error");
    })();
  }, [loadInfo, refreshSessions, refreshProjects, loadAgents, loadPrefs]);

  const refreshChanges = useCallback((id: string | undefined = currentRef.current) => {
    if (!id) return setChanges([]);
    api.changes(id).then(setChanges).catch(() => {});
  }, []);
  currentRef.current = current;
  const busy = starting || (!!current && busyIds.has(current));
  const anyBusy = starting || busyIds.size > 0;
  const curKey = current ?? "";
  const queue = queues[curKey]?.items ?? [];
  const queuePaused = queues[curKey]?.paused ?? false;
  const setQueue = (items: QueuedPrompt[]) => updateQueue(curKey, (q) => ({ ...q, items }));
  const setQueuePaused = (paused: boolean, key = curKey) => updateQueue(key, (q) => ({ ...q, paused }));
  messagesRef.current = messages;

  // Scheduled runs finish in the background: refresh the chat list and say so.
  useEffect(() => {
    if (status !== "ready") return;
    return api.events((e) => {
      if (e.type === "workflow_run") {
        setLiveRun(e.run);
        if (e.run.status === "waiting" && e.run.pending) notify(`${e.run.name} needs you`, e.run.pending.message.slice(0, 160));
        if (e.run.status === "failed") notify(`Workflow failed: ${e.run.name}`, e.run.error ?? "");
        return;
      }
      if (e.type === "notify") return notify(e.title, e.text);
      if (e.type === "workflow_trigger_error") return setNotice(e.text);
      refreshSessions();
      if (e.type === "task_done") {
        setSchedKey((k) => k + 1);
        notify(`${e.ok ? "Done" : "Failed"}: ${e.task.name}`, e.summary);
      }
    });
  }, [status, refreshSessions]);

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

  const approvePlan = async () => {
    if (!current || busy) return;
    const s = await api.approvePlan(current).catch((e) => (setNotice((e as Error).message), undefined));
    if (!s) return;
    setSessionPlan(s.plan);
    void send("Implement the approved plan.", []);
  };

  const savePlan = async (markdown: string, steps: PlanStep[]) => {
    if (!current) return;
    const s = await api.editPlan(current, markdown, steps).catch((e) => (setNotice((e as Error).message), undefined));
    if (s) setSessionPlan(s.plan);
  };

  const discardPlan = async () => {
    if (!current || busy) return;
    await api.discardPlan(current).catch((e) => setNotice((e as Error).message));
    setSessionPlan(undefined);
    setPlan([]);
  };

  /** Put the chat, its artifacts and the files it touched back to a turn, and leave that request in the composer. */
  const rewindTo = async (keep: number, title: string, opts: { files: boolean; artifacts: boolean } = { files: true, artifacts: true }) => {
    if (!current || busy) return;
    try {
      const r = await api.rewind(current, keep, opts.files, opts.artifacts);
      setMessages(r.session.messages);
      setSessionPlan(r.session.plan);
      setGoal(r.session.goal);
      resetRun();
      applySessionContext(r.session);
      setDraft(title);
      refreshChanges(current);
      api.artifacts(current).then(setArtifacts).catch(() => setArtifacts([]));
      api.timeline(current).then(setTimeline).catch(() => {});
      setPreviewRev((n) => n + 1);
      setNotice(`Rewound to turn: ${title}. ${r.files.length ? `${r.files.length} file${r.files.length === 1 ? "" : "s"} restored.` : "No files needed restoring."}${r.warnings.length ? ` ${r.warnings.join("; ")}` : ""} The request is back in the composer.`);
    } catch (e) {
      setNotice((e as Error).message);
    }
  };

  const compactNow = async () => {
    if (!current || busy) return;
    try {
      const r = await api.compact(current);
      setContextUsed(r.compaction.tokensAfter);
      setContextApprox(true);
      setSummaryAt(r.compaction.cut);
      setNotice(`Summarized ${r.compaction.cut} earlier messages for the model. The chat itself is unchanged.`);
    } catch (e) {
      setNotice((e as Error).message);
    }
  };

  const exportChat = async (id: string) => {
    const r = await api.exportChat(id).catch((e) => (setNotice((e as Error).message), undefined));
    if (r) {
      setPreviewPath(r.path);
      setNotice(`Saved ${r.path}`);
    }
  };

  /** Index of the message in the chat, counting the hidden turns the engine keeps. */
  const indexOf = (m: Message) => messagesRef.current.indexOf(m as ViewMessage);
  const visibleText = (m: Message) => m.content.filter((p) => p.type === "text" && !p.hidden).map((p) => (p as { text: string }).text).join("\n");
  const filesOf = (m: Message) => m.content.flatMap((p) => (p.type === "text" && p.files ? p.files : []));
  const chatActions = {
    edit: (m: Message) => {
      const i = indexOf(m);
      if (i < 0 || busy) return;
      const no = messagesRef.current.slice(0, i + 1).filter((x) => x.role === "user" && x.content.some((p) => p.type === "text" && !p.hidden)).length;
      setEditing({ keep: i, no });
      setDraft(visibleText(m));
    },
    retry: async (m: Message) => {
      const i = indexOf(m);
      if (i < 0 || busy || !current) return;
      const s = await api.truncate(current, i).catch(() => undefined);
      if (s) {
        setSessionPlan(s.plan);
        applySessionContext(s);
      }
      setMessages((x) => x.slice(0, i));
      resetRun();
      sendRef.current(visibleText(m), filesOf(m));
    },
    rawBase: info?.rawBase ? api.rawUrl(info.rawBase) : undefined,
  };

  const resetRun = () => {
    setSubs({});
    setApprovals({});
    setPlan([]);
    setTrace([]);
    setTokens({ in: 0, out: 0, cost: 0 });
    setAlwaysAllow(new Set());
  };

  const latest = useRef({
    messages: [] as ViewMessage[],
    approvals: {} as Record<string, "pending" | "allowed" | "denied">,
    plan: [] as PlanStep[],
    trace: [] as { id: string; name: string; arg: string; at: number; ms?: number; ok?: boolean; decision?: string }[],
    tokens: { in: 0, out: 0, cost: 0 } as { in: number; out: number; cost?: number },
    goal: undefined as Goal | undefined,
    sessionPlan: undefined as PlanDraft | undefined,
    contextUsed: 0,
    contextApprox: false,
    compactKeepTurns: DEFAULT_KEEP_TURNS,
    summaryAt: undefined as number | undefined,
    always: new Set<string>(),
    model: "",
    agentId: "",
    thinking: "medium" as ThinkingLevel,
  });
  latest.current = { messages, approvals, plan, trace, tokens, goal, sessionPlan, contextUsed, contextApprox, compactKeepTurns, summaryAt, always: alwaysAllow, model, agentId, thinking };
  type Snap = typeof latest.current;
  const bgRuns = useRef(new Map<string, { snap: Snap; events: AgentEvent[] }>());

  /** Leaving a chat that is still working: keep its screen state, and collect what it does meanwhile. */
  const leave = () => {
    const id = currentRef.current;
    if (!id || !busyRef.current.has(id) || bgRuns.current.has(id)) return;
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    const { text, thinking } = pending.current;
    pending.current = { text: "", thinking: "" };
    const events: AgentEvent[] = [];
    if (thinking) events.push({ type: "thinking_delta", text: thinking });
    if (text) events.push({ type: "text_delta", text });
    bgRuns.current.set(id, { snap: { ...latest.current, always: new Set(latest.current.always) }, events });
    if (Object.values(latest.current.approvals).includes("pending")) setNeeds((n) => new Set(n).add(id));
  };

  const openSession = async (id: string) => {
    if (id === currentRef.current && view === "chat" && busyRef.current.has(id)) return;
    leave();
    setAsides([]);
    const bg = bgRuns.current.get(id);
    if (bg) {
      // Still working in the background: put its screen back and replay what it did while away.
      bgRuns.current.delete(id);
      const sn = bg.snap;
      setView("chat");
      currentRef.current = id;
      setCurrent(id);
      setGoal(sn.goal);
      setSessionPlan(sn.sessionPlan);
      setContextUsed(sn.contextUsed);
      setContextApprox(sn.contextApprox);
      setCompactKeepTurns(sn.compactKeepTurns);
      setSummaryAt(sn.summaryAt);
      setMessages(sn.messages);
      setApprovals(sn.approvals);
      setPlan(sn.plan);
      setTrace(sn.trace);
      setTokens(sn.tokens);
      setAlwaysAllow(sn.always);
      alwaysRef.current = sn.always;
      setAgentId(sn.agentId);
      setThinking(sn.thinking);
      if (sn.model) setModel(sn.model);
      setNeeds((n) => (n.has(id) ? new Set([...n].filter((x) => x !== id)) : n));
      refreshChanges(id);
      api.artifacts(id).then(setArtifacts).catch(() => setArtifacts([]));
      api.timeline(id).then(setTimeline).catch(() => setTimeline(undefined));
      for (const e of bg.events) handleEvent(e);
      return;
    }
    const s = await api.session(id);
    // A chat in a project with a working folder is shown in that folder.
    const pf = s.project ? projects.find((x) => x.id === s.project)?.folder : undefined;
    if (pf && info && pf.toLowerCase() !== info.workspace.toLowerCase()) {
      await api.saveConfig({ workspace: pf }).then(
        () => loadInfo(),
        (e) => setNotice((e as Error).message),
      );
    }
    setView("chat");
    setCurrent(s.id);
    setGoal(s.goal);
    setSessionPlan(s.plan);
    applySessionContext(s);
    setMessages(s.messages);
    if (project && s.project !== project) setProject(s.project ?? "");
    refreshChanges(s.id);
    setArtifactId(undefined);
    api.artifacts(s.id).then(setArtifacts).catch(() => setArtifacts([]));
    api.timeline(s.id).then(setTimeline).catch(() => setTimeline(undefined));
    if (info?.models.some((m) => m.ref === s.model)) setModel(s.model);
    setAgentId(s.agent ?? "");
    setThinking(s.thinking ?? agents.find((a) => a.id === s.agent)?.thinking ?? defaultThinking);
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
    leave();
    setAsides([]);
    setView("chat");
    currentRef.current = undefined;
    setCurrent(undefined);
    setGoal(undefined);
    setSessionPlan(undefined);
    setTimeline(undefined);
    setPlanNext(false);
    resetSessionContext();
    setMessages([]);
    setChanges([]);
    setArtifacts([]);
    setArtifactId(undefined);
    resetRun();
  };

  /** Agents are fixed for a chat: picking another one starts a new chat with it. */
  const pickAgent = (id: string, fresh = false) => {
    if (busy) return;
    if (!fresh && current && id !== agentId) newChat();
    setAgentId(id);
    const a = agents.find((x) => x.id === id);
    setThinking(a?.thinking ?? defaultThinking);
    if (a?.model && info?.models.some((m) => m.ref === a.model)) setModel(a.model);
    setView("chat");
  };

  /** "/btw question": answered on the side, even mid-run; nothing is added to the chat or the run. */
  const askAside = async (question: string) => {
    const id = ++asideNo.current;
    setAsides((a) => [...a.slice(-2), { id, question }]);
    try {
      let sid = current;
      if (!sid) {
        const s = await api.createSession(model, project, agentId || undefined, thinking);
        sid = s.id;
        setCurrent(sid);
        applySessionContext(s);
      }
      const r = await api.btw(sid, question, model);
      setAsides((a) => a.map((x) => (x.id === id ? { ...x, answer: r.answer || "(no answer)" } : x)));
    } catch (e) {
      setAsides((a) => a.map((x) => (x.id === id ? { ...x, error: (e as Error).message } : x)));
    }
  };

  const send = async (text: string, files: string[] = [], fromQueue = false) => {
    const btw = text.match(/^\/btw(?:\s+([\s\S]*))?$/i);
    if (btw) {
      if (!btw[1]?.trim()) return setNotice("Ask after /btw, for example: /btw which file did you just change?");
      return void askAside(btw[1].trim());
    }
    if (!text.trim() && !files.length) return;
    if (busy && !fromQueue) {
      // A run is going: the prompt waits its turn in the queue.
      updateQueue(curKey, (q) => ({ ...q, items: [...q.items, { id: `q${Date.now()}${q.items.length}`, text, files }] }));
      return;
    }
    if (!queue.length) setQueuePaused(false);
    if (!text.trim()) text = files.length === 1 ? "Summarize this file." : "Summarize these files.";
    setView("chat");
    setStarting(true);
    setNotice("");
    // Goal mode: "/goal <outcome>", or the Goal switch on. Anything else is a normal message (or a reply to a goal that stopped to ask).
    const gm = text.match(/^\/goal\s+([\s\S]+)$/i);
    const pm = text.match(/^\/plan\s+([\s\S]+)$/i);
    const asGoal = !!gm || goalNext;
    const asPlan = !asGoal && (!!pm || planNext);
    const goalText = (gm ? gm[1] : text).trim() + (asGoal && files.length ? `\n\nAttached files: ${files.join(", ")}` : "");
    const planText = (pm ? pm[1] : text).trim();
    if (asGoal) setGoalNext(false);
    if (asPlan) setPlanNext(false);
    if (asPlan && sessionPlan?.status !== "review")
      setSessionPlan({ goal: planText, markdown: "", steps: [], status: "drafting", createdAt: new Date().toISOString(), createdMsg: messages.length });
    let id = current;
    try {
      if (id && editing) {
        // Editing an earlier message: drop it and everything after, then send the new text.
        const s = await api.truncate(id, editing.keep);
        setSessionPlan(s.plan);
        applySessionContext(s);
        setMessages((m) => m.slice(0, editing.keep));
        setEditing(undefined);
        resetRun();
      }
      if (!id) {
        const s = await api.createSession(model, project, agentId || undefined, thinking);
        id = s.id;
        currentRef.current = id;
        setCurrent(id);
        applySessionContext(s);
      }
      setMessages((m) => [...m, { role: "user", content: [...(files.length && !asGoal ? [{ type: "text" as const, text: "", hidden: true, files }] : []), { type: "text", text: asGoal ? `/goal ${goalText}` : asPlan ? `/plan ${planText}` : text }] }]);
      lastReply.current = "";
      markBusy(id, true);
    } catch (e) {
      setNotice((e as Error).message);
      setQueuePaused(true);
      setStarting(false);
      return;
    }
    setStarting(false);
    await runStream(id, asGoal ? { goal: goalText } : asPlan ? { plan: planText, files } : { text, files });
  };

  /** One run in one chat. Events reach the screen only while that chat is open; otherwise they are collected for when it is. */
  const runStream = async (id: string, what: { text: string; files: string[] } | { goal: string } | { plan: string; files: string[] }) => {
    const onEvent = (e: AgentEvent) => {
      const bg = bgRuns.current.get(id);
      if (!bg) return currentRef.current === id ? handleEvent(e) : undefined;
      const last = bg.events[bg.events.length - 1];
      if (last && (e.type === "text_delta" || e.type === "thinking_delta") && last.type === e.type) last.text += e.text;
      else bg.events.push(e.type === "text_delta" || e.type === "thinking_delta" ? { ...e } : e);
      if (e.type === "approval_required") {
        if (bg.snap.always.has(e.name)) api.approve(e.id, true).catch(() => {});
        else {
          setNeeds((n) => new Set(n).add(id));
          notify("Needs your OK", `${e.name.replace(/_/g, " ")} is waiting for you in another chat.`);
        }
      }
    };
    try {
      if ("goal" in what) await api.sendGoal(id, what.goal, model, onEvent, thinking);
      else if ("plan" in what) await api.sendPlan(id, what.plan, model, onEvent, what.files, thinking);
      else await api.send(id, what.text, model, onEvent, what.files, thinking);
      if (autoSpeak.get() && lastReply.current && currentRef.current === id) speech.say(`auto-${id}-${Date.now()}`, lastReply.current).catch(() => {});
    } catch (e) {
      if (currentRef.current === id && !bgRuns.current.has(id)) setNotice((e as Error).message);
      setQueuePaused(true, id);
    } finally {
      markBusy(id, false);
      if (bgRuns.current.has(id)) {
        // It finished while another chat was open: the saved chat is complete, so opening it later just loads it.
        bgRuns.current.delete(id);
        setNeeds((n) => (n.has(id) ? new Set([...n].filter((x) => x !== id)) : n));
        notify("Chat finished", "A chat you left running has finished.");
      } else if (currentRef.current === id) {
        flush();
        setMessages((m) => m.filter((x) => !(x.streaming && !x.content.length && !x.thinking)).map((x) => ({ ...x, streaming: false })));
      }
      refreshSessions();
      if (currentRef.current === id) api.timeline(id).then(setTimeline).catch(() => {});
      drain(id);
    }
  };

  /** Start the next waiting prompt of a chat, unless Stop or an error paused its queue. */
  const drain = (id: string) => {
    const q = queuesRef.current[id];
    if (!q || q.paused || !q.items.length || busyRef.current.has(id)) return;
    const [next, ...rest] = q.items;
    updateQueue(id, (x) => ({ ...x, items: rest }));
    if (currentRef.current === id) return void sendRef.current(next.text, next.files, true);
    // The chat is not on screen: run it there, from its saved state.
    void (async () => {
      try {
        const s = await api.session(id);
        const user: ViewMessage = { role: "user", content: [...(next.files.length ? [{ type: "text" as const, text: "", hidden: true, files: next.files }] : []), { type: "text", text: next.text }] };
        bgRuns.current.set(id, {
          snap: { ...latest.current, messages: [...s.messages, user], approvals: {}, plan: [], trace: [], tokens: { in: 0, out: 0, cost: 0 }, goal: s.goal, sessionPlan: s.plan, contextUsed: s.context ?? 0, contextApprox: !!s.contextApprox, compactKeepTurns: s.compactKeepTurns ?? DEFAULT_KEEP_TURNS, summaryAt: s.lastCompaction?.cut, always: new Set(), model: s.model, agentId: s.agent ?? "", thinking: s.thinking ?? latest.current.thinking },
          events: [],
        });
        markBusy(id, true);
        await runStream(id, { text: next.text, files: next.files });
      } catch {
        setQueuePaused(true, id);
      }
    })();
  };

  const lastReply = useRef("");
  const sendRef = useRef(send);
  sendRef.current = send;
  const stopRun = () => {
    if (queue.length) setQueuePaused(true);
    // Anything still held for approval is declined with the run.
    setApprovals((a) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v === "pending" ? "denied" : v])));
    if (current) api.stop(current).catch((e) => setNotice(`Could not stop: ${(e as Error).message}`));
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
      if (thinking && !next.thinkStart) next.thinkStart = Date.now();
      if (text && next.thinkStart && !next.thinkEnd) next.thinkEnd = Date.now();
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
    if (e.type === "subagent" || ((e.type === "tool_call" || e.type === "tool_result" || e.type === "approval_required") && e.sub)) setSubs((x) => applySubEvent(x, e));
    switch (e.type) {
      case "session":
        refreshSessions();
        break;
      case "turn_start":
        activity.set("Thinking");
        setMessages((m) => [...m, { role: "assistant", content: [], thinking: "", streaming: true }]);
        break;
      case "notice":
        setNotice(e.text);
        // The engine moved to the project's working folder for this chat.
        if (/^Working in /.test(e.text)) loadInfo();
        break;
      case "guard":
        // The engine caught a loop or a made-up tool, file or claim: note it on the reply.
        activity.set("Getting back on track");
        setMessages((m) => {
          const i = m.map((x) => x.role).lastIndexOf("assistant");
          if (i < 0) return m;
          const x = m[i];
          return [...m.slice(0, i), { ...x, guards: [...(x.guards ?? []), e.text] }, ...m.slice(i + 1)];
        });
        break;
      case "agent_call":
        activity.set(e.phase === "start" ? `${e.name} is working on it` : "Thinking");
        break;
      case "subagent":
        if (e.phase === "start") activity.set(`${e.label ?? "A subagent"} is working on it`);
        else if (e.phase === "end") activity.set("Thinking");
        break;
      case "text_delta":
      case "thinking_delta":
        // Tokens can arrive hundreds of times a second; collect them and paint once per frame.
        if (e.type === "text_delta") pending.current.text += e.text;
        else pending.current.thinking += e.text;
        if (!frame.current) frame.current = requestAnimationFrame(flush);
        break;
      case "message":
        if (e.message.role === "assistant") {
          const t = e.message.content.map((p) => (p.type === "text" && !p.hidden ? p.text : "")).join("\n").trim();
          if (t) lastReply.current = t;
        }
        setMessages((m) => {
          const last = m[m.length - 1];
          if (e.message.role === "assistant" && last?.streaming) return [...m.slice(0, -1), { ...e.message, thinking: last.thinking, guards: last.guards, thinkStart: last.thinkStart, thinkEnd: last.thinkEnd ?? (last.thinkStart ? Date.now() : undefined), streaming: false }];
          // The server's copy of the user turn carries the hidden skill text; swap it in for the optimistic one.
          if (e.message.role === "user" && last?.role === "user" && !last.content.some((p) => p.type === "tool_result")) return [...m.slice(0, -1), e.message];
          return [...m, e.message];
        });
        break;
      case "tool_call":
        activity.set(`Running ${e.name.replace(/_/g, " ")}`);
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
        } else {
          setApprovals((a) => ({ ...a, [e.id]: "pending" }));
          notify("Needs your OK", `${e.name.replace(/_/g, " ")} is waiting for you to allow or decline it.`);
        }
        break;
      case "artifact":
        setArtifacts((list) => [...list.filter((a) => a.id !== e.artifact.id), e.artifact]);
        setArtRev((n) => n + 1);
        openArtifact(e.artifact.id);
        break;
      case "plan":
        setPlan(e.steps);
        setSessionPlan((p) => (p ? { ...p, steps: e.steps } : p));
        break;
      case "plan_ready":
        setSessionPlan(e.plan);
        setPlan(e.plan.steps);
        setNotice("The plan is ready for review. Edit it or approve it to let the assistant build it.");
        break;
      case "hook": {
        if (e.phase === "end") {
          const label = `hook:${e.event}${e.tool ? ` ${e.tool}` : ""}`;
          setTrace((t) => [...t, { id: `hook-${Date.now()}-${t.length}`, name: label, arg: e.reason ?? "", at: Date.now(), ms: e.ms, ok: e.ok, decision: e.decision === "deny" ? "denied" : e.decision }]);
          if (!e.ok || e.decision === "deny") setNotice(`Hook ${e.event}${e.reason ? `: ${e.reason}` : " failed"}.`);
        } else activity.set(`Hook ${e.event}`);
        break;
      }
      case "compaction":
        setContextUsed(e.tokensAfter);
        setContextApprox(true);
        setSummaryAt(e.from);
        setNotice(`${e.from} earlier messages were summarized for the model (${fmt(e.tokensBefore)} → ${fmt(e.tokensAfter)} tokens). The chat itself is unchanged.`);
        break;
      case "goal":
        setGoal(e.goal);
        break;
      case "usage":
        // A subagent's prompt is not this chat's context; its tokens still count toward cost.
        if (!e.sub) {
          setContextUsed(e.inputTokens ?? 0);
          setContextApprox(false);
        }
        setTokens((t) => {
          const c = turnCost(info?.models.find((m) => m.ref === model), e.inputTokens, e.outputTokens);
          return { in: t.in + (e.inputTokens ?? 0), out: t.out + (e.outputTokens ?? 0), cost: t.cost === undefined || c === undefined ? undefined : t.cost + c };
        });
        break;
      case "error":
        setNotice(e.error);
        if (e.error !== "Stopped") setQueuePaused(true);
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

  const subCtx = useMemo(
    () => ({
      subs,
      stop: (id: string) => {
        if (current) api.stopSubagent(current, id).catch((e) => setNotice((e as Error).message));
      },
      renderStep: (call: Extract<Part, { type: "tool_call" }>, result?: Extract<Part, { type: "tool_result" }>) => <ToolCall call={call} result={result} approval={approvals[call.id]} decide={decide} />,
      pending: (id: string) => approvals[id] === "pending",
    }),
    // decide only reads state through setters and refs
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [subs, approvals, current],
  );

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
  useEffect(
    () =>
      onQuickEntry(() => {
        newChatRef.current();
        setTimeout(() => document.querySelector<HTMLTextAreaElement>(".composer-dock textarea")?.focus(), 50);
      }),
    [],
  );
  const exportRef = useRef(exportChat);
  exportRef.current = exportChat;
  const changesRef = useRef(changes);
  changesRef.current = changes;
  const openPreview = useCallback((p: string) => (setArtifactId(undefined), setPreviewPathState(p.replace(/^\.\//, ""))), []);
  const paneApi = useMemo(() => ({ file: openPreview, artifact: openArtifact }), [openPreview, openArtifact]);

  useEffect(() => setDrawer(false), [current, previewPath, artifactId, view]);

  const switchWorkspace = async (w: string) => {
    setPicking(undefined);
    if (anyBusy) return setNotice("Wait for running chats to finish before switching folders.");
    const ok = await api.saveConfig({ workspace: w }).then(
      () => true,
      (e) => (setNotice((e as Error).message), false),
    );
    if (!ok) return;
    newChat();
    setPreviewPath(undefined);
    await loadInfo();
    await refreshSessions();
  };

  const enabledSkills = useMemo(() => (info?.skills ?? []).filter((s) => s.enabled).map((s) => s.name), [info]);

  if (status !== "ready" || !info) {
    return (
      <div className="splash">
        <Icon.Mark size={40} />
        {status !== "error" && <Anim size="lg" />}
        <p className="mono">{status === "error" ? `Could not start the engine: ${error}` : "Starting the local engine…"}</p>
      </div>
    );
  }

  const brand = info.template.brand;
  const currentModel = info.models.find((m) => m.ref === model);
  const canCompactNow = canCompactChat(messages, compactKeepTurns);
  const local = !!currentModel?.local;
  const runSkill = (name: string) => {
    setView("chat");
    setDraft(`/${name} `);
  };

  return (
    <div className={`shell ${previewPath || artifactId ? "shell-preview" : ""} ${railOpen && current && !previewPath && !artifactId ? "rail-open" : ""}`}>
      {picking && <FolderPicker start={info.workspace} current={info.workspace} onPick={picking.onPick} onClose={() => setPicking(undefined)} />}
      {onboarding && <Onboarding info={info} onDone={() => setOnboarding(false)} onChanged={() => void loadInfo()} />}
      <header className="topbar">
        <div className="brand">
          {brand.logo ? <img src={assetUrl(brand.logo)} alt="" /> : <Icon.Mark />}
          <span className="wordmark">{brand.productName}</span>
        </div>
        {view === "chat" && (
          <button className={`icon-btn drawer-btn ${drawer ? "on" : ""}`} title="Chats and files" aria-label="Chats and files" aria-expanded={drawer} onClick={() => setDrawer((d) => !d)}>
            <Icon.Panel />
          </button>
        )}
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
        <NoticeBell model={model} onOpenSettings={() => setSettingsOpen(true)} refreshKey={noticeKey} />
        <div
          className={`boundary ${local ? "inside" : "outside"}`}
          title={currentModel?.auto ? "Easy tasks stay on this machine; hard ones go to the cloud model" : local ? "This model runs on this machine or your network" : "This model runs at a cloud provider"}
        >
          <span className="sq" />
          {currentModel?.auto ? "Auto · local + cloud" : local ? "Local model" : "Cloud model"}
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
        <PreviewContext.Provider value={paneApi}>
        <div className={`chat-layout ${previewPath || artifactId ? "with-preview" : railOpen ? "" : "no-rail"} ${drawer ? "drawer" : ""}`}>
          {drawer && <div className="drawer-scrim" onClick={() => setDrawer(false)} />}
          <Splitter cssVar="--side-w" pane="left" fallback={250} min={190} max={() => Math.min(440, window.innerWidth - 640)} label="Resize chat list" className="side-split" />
          <aside className="sidebar">
            <button className="btn primary block" onClick={newChat}>
              <Icon.Plus /> New chat
            </button>
            <div className="seg side-tabs" role="tablist" aria-label="Sidebar">
              {(["chats", "files"] as const).map((t) => (
                <button key={t} role="tab" aria-selected={sideTab === t} className={sideTab === t ? "on" : ""} onClick={() => (setSideTab(t), store.set("enclave-side-tab", t))}>
                  {t === "chats" ? "Chats" : "Files"}
                </button>
              ))}
            </div>
            {sideTab === "files" && (
              <FileTree
                root={info.workspace}
                rev={previewRev}
                active={previewPath}
                onOpen={openPreview}
                onAttach={(p) => setDraft(`\u0001${p} `)}
              />
            )}
            <label className="search-box" hidden={sideTab === "files"}>
              <Icon.Search />
              <input ref={searchBox} placeholder="Search chats" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setQuery("")} />
              <kbd className="mono">{navigator.platform.startsWith("Mac") ? "⌘K" : "Ctrl K"}</kbd>
            </label>
            {sideTab === "chats" && (
              <>
            <ProjectPicker
              projects={projects}
              current={project}
              onPick={async (id) => {
                setProject(id);
                // A project with a working folder opens in it.
                const f = projects.find((x) => x.id === id)?.folder;
                if (f && f.toLowerCase() !== info.workspace.toLowerCase() && !busy) return switchWorkspace(f);
                newChat();
              }}
              onOpen={(id) => (setDrawer(false), setProjectOpen(id))}
              onCreate={async (name) => {
                const p = await api.createProject(name).catch((e) => (setNotice((e as Error).message), undefined));
                if (!p) return;
                await refreshProjects();
                setProject(p.id);
                newChat();
                setProjectOpen(p.id);
              }}
            />
            <div className="label">{found ? `${found.length} found` : project ? "Chats in this project" : "Recent chats"}</div>
            <nav className="recents ruled">
              {(found ?? sessions.filter((s) => !project || s.project === project)).map((s) => (
                <div key={s.id} className={`recent ${s.id === current ? "active" : ""} ${s.pinned ? "pinned" : ""}`} onClick={() => renaming !== s.id && openSession(s.id)}>
                  {s.pinned && <span className="pin-mark" title="Pinned">■</span>}
                  {busyIds.has(s.id) && <span className={`run-dot ${needs.has(s.id) ? "needs" : ""}`} title={needs.has(s.id) ? "Waiting for your OK" : "Working"} />}
                  <span className="title" onDoubleClick={(ev) => (ev.stopPropagation(), setRenaming(s.id))} title="Double-click to rename">
                    {renaming === s.id ? (
                      <input
                        className="rename"
                        autoFocus
                        defaultValue={s.title}
                        onClick={(ev) => ev.stopPropagation()}
                        onBlur={(ev) => (api.renameSession(s.id, ev.currentTarget.value).then(refreshSessions), setRenaming(undefined))}
                        onKeyDown={(ev) => {
                          if (ev.key === "Enter") ev.currentTarget.blur();
                          if (ev.key === "Escape") setRenaming(undefined);
                        }}
                      />
                    ) : (
                      s.title
                    )}
                    {(s as { snippet?: string }).snippet ? <span className="snippet">{(s as { snippet?: string }).snippet}</span> : null}
                  </span>
                  <span className="when mono">{new Date(s.updatedAt).toLocaleDateString([], { month: "short", day: "numeric" })}</span>
                  <button
                    className="del"
                    title={s.pinned ? "Unpin" : "Pin to the top"}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      api.pinSession(s.id, !s.pinned).then(refreshSessions);
                    }}
                  >
                    <Icon.Pin />
                  </button>
                  {!!projects.length && (
                    <span className="del move" title="Move to a project">
                      <Icon.Folder />
                      <select
                        aria-label={`Move ${s.title} to a project`}
                        value={s.project ?? ""}
                        onClick={(ev) => ev.stopPropagation()}
                        onChange={(ev) => api.moveSession(s.id, ev.target.value || null).then(() => (refreshSessions(), refreshProjects()), (e) => setNotice((e as Error).message))}
                      >
                        <option value="">No project</option>
                        {projects.map((x) => (
                          <option key={x.id} value={x.id}>
                            {x.name}
                          </option>
                        ))}
                      </select>
                    </span>
                  )}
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
              {!(found ?? sessions.filter((s) => !project || s.project === project)).length && <div className="muted small pad">{found ? "No chats match" : project ? "No chats in this project yet. New chats start here." : "No chats yet"}</div>}
            </nav>
              </>
            )}
            <WorkspaceSwitcher
              info={info}
              onSwitch={switchWorkspace}
              onChoose={() => setPicking({ onPick: switchWorkspace })}
              onMore={() => setSettingsOpen(true)}
            />
          </aside>

          <main className="main">
            {messages.length === 0 ? (
              <Welcome info={info} model={currentModel?.label ?? model} local={local} auto={!!currentModel?.auto} onPick={send} onSkill={runSkill} agent={agents.find((a) => a.id === agentId)} />
            ) : (
              <ChatActions.Provider value={chatActions}>
              <SubagentContext.Provider value={subCtx}>
              <Thread
                messages={messages}
                results={results}
                approvals={approvals}
                decide={decide}
                busy={busy}
                productName={brand.productName}
                skills={enabledSkills}
                summaryAt={summaryAt}
              />
              </SubagentContext.Provider>
              </ChatActions.Provider>
            )}
            <div className="composer-dock">
              {notice && <div className="notice">{notice}</div>}
              {sessionPlan && current && (
                <PlanCard key={sessionPlan.createdAt} plan={sessionPlan} busy={busy} onApprove={approvePlan} onSave={savePlan} onDiscard={discardPlan} />
              )}
              {goal && current && (
                <GoalCard
                  goal={goal}
                  busy={busy}
                  waiting={Object.values(approvals).includes("pending")}
                  onStop={() => api.stop(current)}
                  onClear={() => api.clearGoal(current).then(() => setGoal(undefined), (e) => setNotice((e as Error).message))}
                />
              )}
              <HeldBanner approvals={approvals} />
              <AsideCards items={asides} onClose={(id) => setAsides((a) => a.filter((x) => x.id !== id))} />
              <QueuePanel items={queue} paused={queuePaused} busy={busy} onChange={setQueue} onResume={() => (setQueuePaused(false), setTimeout(() => drain(curKey), 0))} />
              <Composer
                info={info}
                model={model}
                setModel={setModel}
                busy={busy}
                onSend={send}
                extra={
                  <>
                    <button
                      type="button"
                      className={`btn ghost goal-switch ${goalNext ? "on" : ""}`}
                      aria-pressed={goalNext}
                      disabled={busy}
                      title="Goal mode: say what you want done and the assistant plans it, works through it on its own, checks its work, and asks before changing anything"
                      onClick={() => (setGoalNext((v) => !v), setPlanNext(false))}
                    >
                      Goal
                    </button>
                    <button
                      type="button"
                      className={`btn ghost goal-switch ${planNext ? "on" : ""}`}
                      aria-pressed={planNext}
                      disabled={busy}
                      title="Plan mode: the assistant researches read-only, shows you the plan, and changes nothing until you approve it"
                      onClick={() => (setPlanNext((v) => !v), setGoalNext(false))}
                    >
                      Plan
                    </button>
                    <AgentPicker agents={agents} value={agentId} onChange={pickAgent} onManage={() => setView("agents")} />
                    <ThinkingPicker value={thinking} onChange={setThinking} />
                    {(!sessionPlan || sessionPlan.status === "approved") && <PermissionPicker />}
                  </>
                }
                onStop={stopRun}
                draft={draft}
                clearDraft={() => setDraft("")}
                editing={editing?.no}
                cancelEdit={() => (setEditing(undefined), setDraft(""))}
                placeholder={planNext ? "Describe what you want planned. Nothing changes until you approve." : goalNext ? "Describe the outcome you want. It plans and works on its own." : goal && (goal.status === "blocked" || goal.status === "limit" || goal.status === "stopped") ? "Reply to let the goal carry on…" : undefined}
              />
              <div className="dock-foot mono">
                <span>
                  {sessionPlan && sessionPlan.status !== "approved" ? (
                    <span title="Plan mode: research tools only until you approve">research only · </span>
                  ) : null}
                  {project && projects.find((p) => p.id === project) ? <>project <strong>{projects.find((p) => p.id === project)!.name}</strong> · </> : null}
                  {current && currentModel?.context && contextUsed > 0 ? (
                    <button
                      className={`context-meter ${contextUsed / currentModel.context >= 0.9 ? "full" : contextUsed / currentModel.context >= 0.75 ? "warm" : ""}`}
                      title={`The model is using about ${fmt(contextUsed)} of its ${fmt(currentModel.context)} token window${contextApprox ? " (estimated from the transcript until the next run reports an exact count)" : ""}. ${canCompactNow ? "Click to summarize earlier turns now." : `This chat needs more turns before it can be compacted; it keeps the last ${compactKeepTurns}.`}`}
                      aria-describedby={!canCompactNow ? "context-note" : undefined}
                      onClick={compactNow}
                      disabled={busy || !contextUsed || !canCompactNow}
                    >
                      context {contextApprox ? "~" : ""}{contextUsed / currentModel.context < 0.005 ? "<1" : Math.min(100, Math.round((contextUsed / currentModel.context) * 100))}%
                    </button>
                  ) : null}
                  {current && currentModel?.context && contextUsed > 0 && !canCompactNow ? (
                    <span id="context-note" className="context-note">needs more turns · keeps last {compactKeepTurns}</span>
                  ) : null}
                  {info.workspace}
                </span>
                <span className="nowrap">
                  {tokens.in ? `${fmt(tokens.in)} in · ${fmt(tokens.out)} out · ${tokens.cost !== undefined ? `${money(tokens.cost)} · ` : ""}` : ""}
                  {currentModel?.auto ? "easy tasks stay here, hard ones go to the cloud" : local ? "stays on this machine" : "goes to a cloud provider"}
                </span>
              </div>
            </div>
          </main>

          {artifactId && current ? (
            <>
              <Splitter cssVar="--preview-w" pane="right" fallback={520} min={320} max={() => Math.max(320, window.innerWidth - 250 - 400)} label="Resize preview" className="right-split" />
              <ArtifactPane
                session={current}
                id={artifactId}
                list={artifacts}
                rev={artRev}
                version={artifactVersion}
                onPick={(id) => openArtifact(id)}
                onSaved={(p) => setNotice(`Saved ${p}`)}
                onClose={() => setArtifactId(undefined)}
              />
            </>
          ) : previewPath ? (
            <>
              <Splitter cssVar="--preview-w" pane="right" fallback={520} min={320} max={() => Math.max(320, window.innerWidth - 250 - 400)} label="Resize preview" className="right-split" />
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
            <>
            <button className="rail-scrim" type="button" aria-label="Close plan panel" onClick={() => setRailOpen(false)} />
            <Splitter cssVar="--rail-w" pane="right" fallback={320} min={240} max={() => Math.min(560, window.innerWidth - 250 - 400)} label="Resize plan and trace" className="right-split rail-split" />
            <Rail plan={sessionPlan?.steps.length ? sessionPlan.steps : plan} trace={trace} timeline={timeline} busy={busy} onRewind={rewindTo} local={local} auto={!!currentModel?.auto} model={currentModel?.label ?? model} changes={changes} onOpen={openPreview} onUndo={undo} onClose={() => setRailOpen(false)} />
            </>
          ) : (
            <button className="rail-toggle icon-btn" title="Show plan and trace" onClick={() => setRailOpen(true)}>
              <Icon.Panel />
            </button>
          )}
        </div>
        </PreviewContext.Provider>
      )}

      {view === "agents" && <AgentsView info={info} onChanged={loadAgents} onChat={(id) => (newChat(), pickAgent(id, true))} />}
      {view === "workflows" && <WorkflowsView info={info} agents={agents} liveRun={liveRun} onOpenChat={openSession} />}
      {view === "skills" && <SkillsView onRun={runSkill} onChanged={loadInfo} onAskToWrite={() => send("/create-skill Help me turn a workflow I repeat into a skill.")} />}
      {view === "activity" && <ActivityView currentSession={current} />}
      {view === "connectors" && <ConnectorsView />}
      {view === "changes" && <ChangesView workspace={info.workspace} />}
      {view === "usage" && <UsageView info={info} onChanged={loadInfo} />}
      {view === "memory" && <MemoryView />}
      {view === "team" && (
        <TeamView
          sessions={sessions}
          info={info}
          onOpenSettings={() => setSettingsOpen(true)}
          onImported={async (r) => {
            await loadInfo();
            await refreshSessions();
            if (r.session) openSession(r.session);
          }}
        />
      )}
      {view === "scheduled" && <ScheduleView info={info} refreshKey={schedKey} onOpenChat={openSession} />}
      {view === "fleet" && <FleetView />}

      {projectOpen && (
        <ProjectPanel
          id={projectOpen}
          workspace={info.workspace}
          onClose={() => (setProjectOpen(undefined), refreshProjects())}
          onDeleted={() => {
            setProjectOpen(undefined);
            setProject("");
            refreshProjects();
            refreshSessions();
          }}
        />
      )}
      {settingsOpen && (
        <Settings
          info={info}
          theme={theme}
          setTheme={setTheme}
          onClose={() => setSettingsOpen(false)}
          onChanged={async () => {
            await loadInfo();
            await refreshSessions();
            if (current) {
              const sid = current;
              const s = await api.session(sid).catch(() => undefined);
              // The save may finish after the person closed Settings and moved to another chat.
              if (s && currentRef.current === sid) applySessionContext(s);
            }
            const t = await loadPrefs();
            if (!current) setThinking(agents.find((a) => a.id === agentId)?.thinking ?? t);
            setNoticeKey((k) => k + 1);
          }}
        />
      )}
    </div>
  );
}

const turnCost = (m: ModelInfo | undefined, i = 0, o = 0): number | undefined => (!m ? undefined : m.local ? 0 : m.price ? (i * m.price.input + o * m.price.output) / 1e6 : undefined);
const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const money =(d: number) => (d === 0 ? "free" : d < 0.01 ? "<$0.01" : `$${d.toFixed(2)}`);
const speedText = (s: ModelInfo["speed"]) => {
  if (!s?.runs) return "not measured yet";
  const b: string[] = [];
  if (s.tokensPerSec) b.push(`${s.tokensPerSec} tok/s`);
  if (s.firstTokenMs !== undefined) b.push(`${s.firstTokenMs < 1000 ? `${Math.round(s.firstTokenMs)} ms` : `${(s.firstTokenMs / 1000).toFixed(1)} s`} first token`);
  return b.join(" · ");
};

/** The composer's model switcher: local or cloud, price and measured speed for each model. */
function ModelSwitcher(props: { models: ModelInfo[]; value: string; onChange: (ref: string) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const cur = props.models.find((m) => m.ref === props.value);
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", off);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  return (
    <div className="model-switch" ref={box}>
      <button
        className="model-picker"
        onClick={() => setOpen(!open)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={cur ? [cur.priceLabel, speedText(cur.speed)].filter(Boolean).join(" · ") : undefined}
      >
        <span className={`sq ${cur?.local ? "inside" : "outside"}`} />
        <span className="mono">{cur?.label ?? props.value}</span>
        <Icon.Chevron />
      </button>
      {open && (
        <div className="model-menu" role="listbox">
          {props.models.map((m) => (
            <button
              key={m.ref}
              role="option"
              aria-selected={m.ref === props.value}
              className={m.ref === props.value ? "on" : ""}
              onClick={() => {
                props.onChange(m.ref);
                setOpen(false);
              }}
            >
              <span className={`sq ${m.local ? "inside" : "outside"}`} />
              <span className="mm-main">
                <span className="mm-name">{m.label ?? m.ref}</span>
                <span className="mm-meta mono">
                  {m.auto ? m.priceLabel : m.local ? "local · free" : m.price ? `cloud · ${usd(m.price.input)} in / ${usd(m.price.output)} out per M` : "cloud"}
                </span>
              </span>
              <span className="mm-speed mono">{speedText(m.speed)}</span>
            </button>
          ))}
          <div className="mm-foot mono">Prices are per million tokens. Speed is measured on this machine from your own chats.</div>
        </div>
      )}
    </div>
  );
}

const fmt = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function Welcome({ info, model, local, auto, onPick, onSkill, agent }: { info: Info; model: string; local: boolean; auto?: boolean; onPick: (s: string) => void; onSkill: (n: string) => void; agent?: AgentDef }) {
  const brand = info.template.brand;
  if (agent)
    return (
      <div className="welcome">
        <div className="welcome-inner">
          <div className="label">Agent · {agent.role}</div>
          <h1 className="agent-hello">
            <AgentAvatar agent={agent} size={44} /> {agent.name}
          </h1>
          <p className="lede">{agent.greeting || "What should we work on?"}</p>
          <dl className="plate corners">
            <div>
              <dt className="label">Model</dt>
              <dd className="mono clip" title={model}>{model}</dd>
            </div>
            <div>
              <dt className="label">Data</dt>
              <dd className={`mono ${local ? "inside-text" : "warn-text"}`}>
                <span className={`sq ${local ? "inside" : "outside"}`} />
                <span className="clip-text">{auto ? "easy tasks stay here, hard ones go to the cloud" : local ? "stays on this machine" : "goes to a cloud provider"}</span>
              </dd>
            </div>
            <div>
              <dt className="label">Thinking</dt>
              <dd className="mono">{THINKING_LABELS[agent.thinking ?? "medium"]}</dd>
            </div>
            <div>
              <dt className="label">Tools</dt>
              <dd className="mono clip">{agent.tools.mode === "only" ? `${Object.keys(agent.tools.policies).length} picked` : "standard, with limits"}</dd>
            </div>
          </dl>
          {!!agent.starters?.length && (
            <>
              <div className="label rule-top">Start with</div>
              <div className="ruled suggestions">
                {agent.starters.map((s, i) => (
                  <button key={s} className="row-btn" onClick={() => onPick(s)}>
                    <span className="mono idx">{String(i + 1).padStart(2, "0")}</span>
                    <span className="grow">{s}</span>
                    <Icon.ArrowRight />
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    );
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
            <dd className="mono clip" title={model}>{model}</dd>
          </div>
          <div>
            <dt className="label">Data</dt>
            <dd className={`mono ${local ? "inside-text" : "warn-text"}`}>
              <span className={`sq ${local ? "inside" : "outside"}`} />
              <span className="clip-text">{auto ? "easy tasks stay here, hard ones go to the cloud" : local ? "stays on this machine" : "goes to a cloud provider"}</span>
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

/**
 * The model's reasoning: streams live beside the working animation, folds away when the answer starts.
 * Open or closed is remembered, so people who never want to see it can keep it shut.
 */
function Thinking(props: { text: string; live: boolean; start?: number; end?: number }) {
  const [pref, setPref] = useState(() => store.get("enclave-think-open") !== "0");
  const [open, setOpen] = useState(props.live && pref);
  const body = useRef<HTMLDivElement>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!props.live) return setOpen(false);
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [props.live]);
  useEffect(() => {
    const el = body.current;
    if (el && props.live) el.scrollTop = el.scrollHeight;
  }, [props.text, props.live]);
  const secs = props.start ? Math.max(1, Math.round(((props.end ?? Date.now()) - props.start) / 1000)) : undefined;
  const lastLine = props.text.trim().split("\n").filter(Boolean).pop() ?? "";
  return (
    <details
      className={`thinking ${props.live ? "live" : ""}`}
      open={open}
      onToggle={(e) => {
        const o = (e.currentTarget as HTMLDetailsElement).open;
        setOpen(o);
        if (props.live) (setPref(o), store.set("enclave-think-open", o ? "1" : "0"));
      }}
    >
      <summary>
        {props.live ? <Anim /> : <span className="think-sq" aria-hidden="true" />}
        <span className="label">{props.live ? "Thinking" : "Reasoning"}</span>
        {secs !== undefined && <span className="mono think-time">{secs}s</span>}
        {!open && props.live && <span className="think-peek">{lastLine}</span>}
        <span className="think-toggle mono">{open ? "hide" : "show"}</span>
      </summary>
      <div className="thinking-body" ref={body}>
        {props.text}
      </div>
    </details>
  );
}

type Results = Record<string, Extract<Part, { type: "tool_result" }>>;
type Approvals = Record<string, "pending" | "allowed" | "denied">;

/** Shown by the composer while any action waits for an answer, wherever the chat is scrolled to. */
function HeldBanner({ approvals }: { approvals: Approvals }) {
  const n = Object.values(approvals).filter((v) => v === "pending").length;
  useEffect(() => {
    if (!n) return;
    const was = document.title;
    document.title = `(${n}) Needs your OK · ${was.replace(/^\(\d+\) Needs your OK · /, "")}`;
    return () => void (document.title = was);
  }, [n]);
  if (!n) return null;
  return (
    <button
      className="held-banner mono"
      onClick={() => document.querySelector(".tool.wait .permit")?.scrollIntoView({ block: "center", behavior: "smooth" })}
    >
      <span className="rec-dot" /> {n === 1 ? "An action is waiting for your OK" : `${n} actions are waiting for your OK`} · show
    </button>
  );
}

function Thread(props: {
  messages: ViewMessage[];
  results: Results;
  approvals: Approvals;
  decide: (id: string, ok: boolean, always?: string) => void;
  busy: boolean;
  productName: string;
  skills: string[];
  summaryAt?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // Follow the output only while the reader is at the bottom; scrolling up to read stops it.
  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [props.messages, props.approvals]);
  // A held action must never sit out of sight: jump to the bottom when one arrives.
  const holdKey = Object.entries(props.approvals).filter(([, v]) => v === "pending").map(([k]) => k).join(",");
  useEffect(() => {
    const el = box.current;
    if (holdKey && el) {
      stick.current = true;
      el.scrollTop = el.scrollHeight;
    }
  }, [holdKey]);

  // One record per exchange: a visible user turn, then everything the assistant did until the next one
  // (text, tool calls, and the hidden tool-result turns in between) folds into a single numbered entry.
  const groups: { role: "user" | "assistant"; ms: ViewMessage[]; at: number }[] = [];
  for (const [at, m] of props.messages.entries()) {
    const userVisible = m.role === "user" && m.content.some((p) => p.type === "text" && !p.hidden);
    if (userVisible) groups.push({ role: "user", ms: [m], at });
    else if (m.role === "assistant" && (m.content.length || m.thinking || m.streaming)) {
      const g = groups[groups.length - 1];
      if (g?.role === "assistant") g.ms.push(m);
      else groups.push({ role: "assistant", ms: [m], at });
    }
  }
  const dividerAt = props.summaryAt === undefined ? -1 : groups.findIndex((g) => g.at >= props.summaryAt!);
  const last = props.messages[props.messages.length - 1];
  const waiting = props.busy && !last?.streaming && groups[groups.length - 1]?.role !== "assistant";
  return (
    <div className="thread" ref={box} onScroll={(e) => {
      const el = e.currentTarget;
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    }}>
      <div className="ledger">
        {groups.map((g, i) => (
          <Fragment key={i}>
            {i === dividerAt && (
              <div className="context-divider mono small" role="note">
                Earlier turns summarized for the model · this chat is unchanged
              </div>
            )}
            <Entry no={i + 1} role={g.role} ms={g.ms} prev={groups[i - 1]?.ms[0]} last={i === groups.length - 1} busy={props.busy && i === groups.length - 1} results={props.results} approvals={props.approvals} decide={props.decide} productName={props.productName} skills={props.skills} />
          </Fragment>
        ))}
        {waiting && (
          <article className="entry assistant">
            <div className="gutter mono">
              <span className="no">{String(groups.length + 1).padStart(2, "0")}</span>
              <span className="who">{props.productName}</span>
            </div>
            <div className="body">
              <LiveWorking />
            </div>
          </article>
        )}
      </div>
    </div>
  );
}

type EntryProps = {
  no: number;
  prev?: ViewMessage;
  last: boolean;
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
  function Entry({ no, role, ms, prev, last, busy, results, approvals, decide, productName, skills }: EntryProps) {
    const num = String(no).padStart(2, "0");
    const actions = useContext(ChatActions);
    if (role === "user") {
      const m = ms[0];
      const shown = m.content.filter((p) => p.type === "text" && !p.hidden) as { text: string }[];
      const typed = shown.map((p) => p.text).join("\n");
      const skill =
        (m.content.find((p) => p.type === "text" && p.skill) as { skill?: string } | undefined)?.skill ??
        skills.find((s) => typed === `/${s}` || typed.startsWith(`/${s} `)) ??
        (/^\/goal\s/i.test(typed) ? "goal" : undefined);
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
                {files.map((f) =>
                  /\.(png|jpe?g|gif|webp)$/i.test(f) && actions.rawBase ? (
                    <img key={f} className="thumb" src={`${actions.rawBase}/${f.split("/").map(encodeURIComponent).join("/")}`} alt={f} title={f} />
                  ) : (
                    <span key={f} className="file-chip mono" title={f}>
                      <Icon.File /> {f.replace(/^attachments\//, "")}
                    </span>
                  ),
                )}
              </div>
            )}
            {!busy && (
              <div className="entry-actions">
                <button className="copy-btn mono" title="Edit this message and send it again" onClick={() => actions.edit(m)}>
                  Edit
                </button>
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
              {m.thinking ? <Thinking text={m.thinking} live={!!m.streaming && !m.content.length} start={m.thinkStart} end={m.thinkEnd} /> : null}
              {m.content.map((p, j) =>
                p.type === "text" ? (
                  <div key={j} className="md">
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={MD_COMPONENTS}>
                      {p.text}
                    </ReactMarkdown>
                  </div>
                ) : p.type === "tool_call" && p.name === "artifact" ? (
                  <ArtifactCard key={j} call={p} result={results[p.id]} />
                ) : p.type === "tool_call" && p.name === "spawn_subagent" ? (
                  <SubagentCard key={j} call={p} result={results[p.id]} />
                ) : p.type === "tool_call" && p.name !== "update_plan" && !p.name.startsWith("goal_") ? (
                  <ToolCall key={j} call={p} result={results[p.id]} approval={approvals[p.id]} decide={decide} />
                ) : null,
              )}
              {m.guards?.map((g, j) => (
                <div key={`g${j}`} className="guard-note" role="note" title="The guard caught this and put the assistant back on track">
                  <span className="guard-mark" aria-hidden="true">↺</span>
                  <span className="label">Back on track</span>
                  <span>{g}</span>
                </div>
              ))}
            </div>
          ))}
          {!streaming && last && !busy && prev && (
            <button className="copy-btn mono retry" title="Ask again from your last message" onClick={() => actions.retry(prev)}>
              <Icon.Reload /> Retry
            </button>
          )}
          {!streaming && <CopyButton text={() => replyText(ms)} label="Copy reply" />}
          {!streaming && <ReadAloudButton id={`reply-${no}`} text={() => replyText(ms)} />}
          {busy && !(tail.streaming && (tail.content.some((p) => p.type === "text") || (tail.thinking && !tail.content.length))) && !Object.values(approvals).includes("pending") && <LiveWorking />}
        </div>
      </article>
    );
  },
  (a, b) => {
    if (a.no !== b.no || a.role !== b.role || a.busy !== b.busy || a.last !== b.last || a.prev !== b.prev || a.ms.length !== b.ms.length || a.productName !== b.productName || a.skills !== b.skills) return false;
    for (let i = 0; i < b.ms.length; i++) if (a.ms[i] !== b.ms[i]) return false;
    for (const m of b.ms) for (const p of m.content) if (p.type === "tool_call" && (a.results[p.id] !== b.results[p.id] || a.approvals[p.id] !== b.approvals[p.id])) return false;
    // The working indicator hides while any permit is open.
    if (b.busy && Object.values(a.approvals).includes("pending") !== Object.values(b.approvals).includes("pending")) return false;
    return true;
  },
);

const replyText = (ms: Message[]) => ms.flatMap((m) => m.content.map((p) => (p.type === "text" && !p.hidden ? p.text : ""))).filter(Boolean).join("\n\n");

/** An artifact in the ledger: a titled card that opens it beside the chat. */
function ArtifactCard({ call, result }: { call: Extract<Part, { type: "tool_call" }>; result?: Extract<Part, { type: "tool_result" }> }) {
  const pane = useContext(PreviewContext);
  const m = result && !result.isError ? /artifact "(.*)" \(id: ([\w-]+), version (\d+)\)/.exec(result.content) : null;
  const title = m?.[1] ?? String(call.input.title ?? call.input.id ?? "Artifact");
  const type = String(call.input.type ?? "");
  if (result?.isError) return <div className="tool err"><div className="art-card mono small">Artifact failed: {result.content.replace(/^Error: /, "")}</div></div>;
  return (
    <button className={`art-card ${m ? "" : "pending"}`} disabled={!m} onClick={() => m && pane.artifact(m[2], Number(m[3]))}>
      <span className="art-icon">▣</span>
      <span className="art-text">
        <strong>{title}</strong>
        <span className="mono small muted">
          {m ? `${type ? artifactLabel({ type: type as never, language: call.input.language as string | undefined }) + " · " : call.input.action === "update" ? "Changed · " : ""}version ${m[3]}` : call.input.action === "update" ? "Updating…" : "Making…"}
        </span>
      </span>
      {m && <span className="mono small art-open">Open</span>}
    </button>
  );
}

/** One voice at a time across the app: which reply is being read, so its button can offer Stop. */
const speech = {
  id: "" as string,
  subs: new Set<() => void>(),
  set(id: string) {
    this.id = id;
    this.subs.forEach((f) => f());
  },
  async say(id: string, text: string) {
    this.set(id);
    try {
      await api.speak(text);
    } finally {
      if (this.id === id) this.set("");
    }
  },
  stop() {
    this.set("");
    api.stopSpeaking().catch(() => {});
  },
};
const autoSpeak = { get: () => store.get("enclave-autospeak") === "1", set: (on: boolean) => store.set("enclave-autospeak", on ? "1" : "0") };

function ReadAloudButton({ id, text }: { id: string; text: () => string }) {
  const [, tick] = useState(0);
  const [err, setErr] = useState("");
  useEffect(() => {
    const f = () => tick((n) => n + 1);
    speech.subs.add(f);
    return () => void speech.subs.delete(f);
  }, []);
  const on = speech.id === id;
  return (
    <button
      className={`copy-btn mono ${on ? "on" : ""}`}
      title={err || (on ? "Stop reading" : "Read this reply aloud, using this computer's voice")}
      onClick={() => (on ? speech.stop() : speech.say(id, text()).catch((e) => setErr((e as Error).message)))}
    >
      <Icon.Speaker /> {on ? "Stop" : err ? "No voice" : "Read aloud"}
    </button>
  );
}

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

/** Where a tool's data goes. Only traffic that leaves the machine is called out in colour. */
const custody = (name: string): { label: string; out: boolean } =>
  name === "fetch_url" || name.startsWith("browser_")
    ? { label: name.startsWith("browser_") ? "browser" : "outbound", out: true }
    : name === "email_send"
      ? { label: "sends mail", out: true }
    : /^(email|calendar|drive)_/.test(name)
      ? { label: "connector", out: false }
    : name === "analyze_data"
      ? { label: "sandbox", out: false }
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
      ? `Runs in the ${s.kind === "appcontainer" ? "Windows AppContainer" : s.kind} sandbox: it can change only the workspace, cannot read your home folder${s.network ? "" : ", and has no network"}.`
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
  const pane = useContext(PreviewContext);
  const openPreview = pane.file;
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
  { cmd: "/goal", desc: "set a goal: it plans and works on its own, then checks its work" },
  { cmd: "/btw", desc: "ask a quick side question without interrupting the task" },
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
  editing?: number;
  cancelEdit?: () => void;
  extra?: ReactNode;
  placeholder?: string;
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
  // Voice input: record, then the engine transcribes on this machine and the text joins the draft.
  const rec = useRef<Recording | undefined>(undefined);
  const [listening, setListening] = useState<"off" | "on" | "busy">("off");
  const [level, setLevel] = useState(0);
  const [voiceErr, setVoiceErr] = useState("");
  const [secs, setSecs] = useState(0);
  useEffect(() => {
    if (listening !== "on") return;
    const started = Date.now();
    const t = setInterval(() => (setLevel(rec.current?.level() ?? 0), setSecs(Math.floor((Date.now() - started) / 1000))), 100);
    return () => clearInterval(t);
  }, [listening]);
  useEffect(() => () => rec.current?.cancel(), []);
  const voiceReady = !!props.info.voice?.transcribe;
  const toggleMic = async () => {
    setVoiceErr("");
    if (listening === "busy") return;
    if (listening === "on") {
      setListening("busy");
      try {
        const wav = await rec.current!.stop();
        rec.current = undefined;
        const { text: said } = await api.transcribe(await blobToBase64(wav));
        if (said) setText((t) => (t && !/\s$/.test(t) ? t + " " : t) + said);
        else setVoiceErr("Heard nothing. Try again a little closer to the microphone.");
      } catch (e) {
        setVoiceErr((e as Error).message);
      } finally {
        setListening("off");
        ta.current?.focus();
      }
      return;
    }
    if (!voiceReady) return setVoiceErr(props.info.voice?.hint ?? "Voice input is not set up. See Settings > Voice.");
    try {
      rec.current = await startRecording();
      setListening("on");
    } catch (e) {
      setVoiceErr(/denied|NotAllowed/i.test(String(e)) ? "The microphone is blocked. Allow it for this app in your system's privacy settings." : (e as Error).message);
    }
  };
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 280) + "px";
  }, [text]);
  useEffect(() => {
    if (props.draft) {
      // A leading \u0001 means "add to what is typed" (used by the file browser); otherwise the draft replaces it.
      const add = props.draft.startsWith("\u0001");
      setText((t) => (add ? (t && !/\s$/.test(t) ? t + " " : t) + props.draft.slice(1) : props.draft));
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
    if ((!text.trim() && !ready.length) || uploading) return;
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
      {props.editing !== undefined && (
        <div className="edit-banner mono small">
          <span>Editing message {String(props.editing).padStart(2, "0")}. Sending replaces it and everything after it.</span>
          <button className="link-btn mono" onClick={() => (setText(""), props.cancelEdit?.())}>
            Cancel
          </button>
        </div>
      )}
      {listening !== "off" && (
        <div className="voice-bar mono small">
          <span className="rec-dot" />
          {listening === "on" ? (
            <>
              <span>Listening {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, "0")}</span>
              <span className="meter">
                <span style={{ width: `${Math.min(100, Math.round(level * 160))}%` }} />
              </span>
              <span className="muted">click the mic or press ↵ to finish · esc cancels</span>
            </>
          ) : (
            <span>Transcribing on this computer…</span>
          )}
        </div>
      )}
      {voiceErr && (
        <div className="voice-bar err mono small">
          <span>{voiceErr}</span>
          <button className="link-btn mono" onClick={() => setVoiceErr("")}>
            Dismiss
          </button>
        </div>
      )}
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
        placeholder={props.placeholder ?? `Message ${props.info.template.brand.productName}. Type / for skills.`}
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
          if (listening === "on" && (e.key === "Escape" || e.key === "Enter")) {
            e.preventDefault();
            if (e.key === "Enter") toggleMic();
            else (rec.current?.cancel(), (rec.current = undefined), setListening("off"));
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
        <button
          className={`icon-btn mic ${listening !== "off" ? "on" : ""} ${voiceReady ? "" : "dim"}`}
          title={listening === "on" ? "Finish and transcribe" : voiceReady ? "Speak instead of typing (transcribed on this computer)" : props.info.voice?.hint ?? "Voice input is not set up"}
          aria-pressed={listening === "on"}
          onClick={toggleMic}
        >
          <Icon.Mic />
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
        <ModelSwitcher models={props.info.models} value={props.model} onChange={props.setModel} />
        {props.extra}
        <div className="spacer" />
        <span className="hints mono">{props.busy ? "↵ queue · /btw ask aside · esc stop" : "drop files · / skills · /btw · ↵ send"}</span>
        {props.busy ? (
          <>
            {(text.trim() || ready.length > 0) && (
              <button className="send queue-add" onClick={submit} disabled={uploading} title={text.trim().startsWith("/btw") ? "Ask on the side (Enter)" : "Add to the queue (Enter)"}>
                <Icon.ArrowUp />
              </button>
            )}
            <button className="send stop" onClick={props.onStop} title="Stop (Esc)">
              <Icon.Stop />
            </button>
          </>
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
  timeline?: TimelineData;
  busy?: boolean;
  onRewind: (keep: number, title: string, opts: { files: boolean; artifacts: boolean }) => void;
  local: boolean;
  auto?: boolean;
  model: string;
  changes: FileChange[];
  onOpen: (path: string) => void;
  onUndo: (path?: string) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"plan" | "timeline" | "trace">("plan");
  const end = useRef<HTMLDivElement>(null);
  const changed = props.changes.filter((c) => c.status !== "unchanged");
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [props.trace, tab]);
  return (
    <aside className="rail">
      <div className="rail-head">
        <div className="seg rail-tabs" role="tablist" aria-label="Plan, timeline and trace">
          {(["plan", "timeline", "trace"] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>
              {t === "plan" ? "Plan" : t === "timeline" ? "Timeline" : "Trace"}
            </button>
          ))}
        </div>
        <button className="icon-btn" title="Hide" onClick={props.onClose}>
          <Icon.X />
        </button>
      </div>
      {tab === "plan" && (
        <ol className="plan ruled">
          {props.plan.map((s, i) => (
            <li key={i} className={s.status}>
              <span className="sq" />
              {s.step}
            </li>
          ))}
          {!props.plan.length && <li className="muted small empty">The assistant shows its plan here for work with several steps.</li>}
        </ol>
      )}
      {tab === "timeline" && <Timeline data={props.timeline} busy={props.busy} onRewind={props.onRewind} />}
      {tab === "trace" && (
        <>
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
              <span>data</span> {props.auto ? "stays here for easy tasks, goes to the cloud for hard ones" : props.local ? "stays on this machine" : "goes to the cloud provider"}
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
        </>
      )}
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
    </aside>
  );
}

function SkillsView(props: { onRun: (name: string) => void; onChanged: () => void; onAskToWrite: () => void }) {
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [sel, setSel] = useState<string>();
  const [detail, setDetail] = useState<SkillInfo>();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ description: "", body: "" });
  const [q, setQ] = useState("");
  const [form, setForm] = useState({ name: "", description: "", body: "" });
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    const order = ["starter", "template", "user", "workspace"];
    const s = (await api.skills()).sort((a, b) => order.indexOf(a.source) - order.indexOf(b.source) || (a.category ?? "~").localeCompare(b.category ?? "~") || a.name.localeCompare(b.name));
    setSkills(s);
    setSel((x) => x ?? s[0]?.name);
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    setEditing(false);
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
    { src: "starter", label: "Starter library" },
    { src: "template", label: "From the template" },
    { src: "user", label: "Yours" },
    { src: "workspace", label: "This workspace" },
  ];
  const needle = q.trim().toLowerCase();
  const shown = skills.filter((s) => !needle || s.name.includes(needle) || s.description.toLowerCase().includes(needle) || (s.category ?? "").toLowerCase().includes(needle));
  const builtin = detail && (detail.source === "starter" || detail.source === "template");

  return (
    <div className="page two-col">
      <Splitter cssVar="--page-side-w" pane="left" fallback={320} min={240} max={() => Math.min(520, window.innerWidth - 480)} label="Resize list" className="page-split" />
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
          <input className="input" placeholder="Search skills" aria-label="Search skills" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        {groups.map((g) => {
          const list = shown.filter((s) => s.source === g.src);
          if (!list.length) return null;
          const cats = [...new Set(list.map((s) => s.category ?? ""))].sort((a, b) => (a || "~").localeCompare(b || "~"));
          return (
            <div key={g.src}>
              <div className="label rule-top">{g.label}</div>
              {cats.map((c) => (
                <div key={c}>
                  {cats.length > 1 && c && <div className="label sub">{c}</div>}
                  <div className="ruled">
                    {list
                      .filter((s) => (s.category ?? "") === c)
                      .map((s) => (
                        <button key={s.name} className={`skill-row ${sel === s.name && !creating ? "active" : ""} ${s.enabled ? "" : "off"}`} onClick={() => (setSel(s.name), setCreating(false))}>
                          <span className="mono">/{s.name}</span>
                          <span className={`switch ${s.enabled ? "on" : ""}`} aria-hidden="true" />
                        </button>
                      ))}
                  </div>
                </div>
              ))}
            </div>
          );
        })}
        {!shown.length && <div className="muted small pad">No skills match.</div>}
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
            <div className="label">
              {{ starter: "Starter library", template: "From the template", user: detail.overrides ? "Yours · replaces the built-in" : "Yours", workspace: "This workspace" }[detail.source]}
              {detail.category ? ` · ${detail.category}` : ""}
            </div>
            <h2 className="mono-head">/{detail.name}</h2>
            {editing ? (
              <div className="card form">
                <label className="fieldset">
                  <span className="label">When to use it</span>
                  <input className="input" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
                </label>
                <label className="fieldset">
                  <span className="label">Steps</span>
                  <textarea className="input mono" rows={14} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
                </label>
                <div className="form-foot">
                  <button className="btn ghost" onClick={() => setEditing(false)}>
                    Cancel
                  </button>
                  <button className="btn primary" disabled={!draft.description.trim()} onClick={() => update(async () => (setEditing(false), api.updateSkill(detail.name, draft)))}>
                    Save changes
                  </button>
                </div>
              </div>
            ) : (
              <>
                <p className="lede">{detail.description}</p>
                <div className="detail-actions">
                  <button className="btn primary" onClick={() => props.onRun(detail.name)} disabled={!detail.enabled}>
                    Run in chat <Icon.ArrowRight />
                  </button>
                  {builtin ? (
                    <button className="btn ghost" title="Makes a copy of your own that you can change. It replaces the built-in one in your list; delete it to go back." onClick={() => update(async () => api.copySkill(detail.name))}>
                      Edit a copy
                    </button>
                  ) : (
                    <button className="btn ghost" onClick={() => (setDraft({ description: detail.description, body: detail.body ?? "" }), setEditing(true))}>
                      Edit
                    </button>
                  )}
                  <button className="btn ghost" title="Save under a new name, keeping this one as it is" onClick={() => update(async () => api.copySkill(detail.name, `${detail.name}-copy`).then((r) => (setSel(`${detail.name}-copy`), r)))}>
                    Duplicate
                  </button>
                  <button className="btn ghost" onClick={() => update(() => api.updateSkill(detail.name, { enabled: !detail.enabled }))}>
                    {detail.enabled ? "Turn off" : "Turn on"}
                  </button>
                  {!builtin && (
                    <button className="btn ghost danger" onClick={() => update(async () => (setSel(undefined), api.deleteSkill(detail.name)))}>
                      {detail.overrides ? "Restore original" : "Delete"}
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
              </>
            )}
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

const KIND_LABEL: Record<ShelfItem["kind"], string> = { skill: "Skill", template: "Template", chat: "Chat", agent: "Agent", workflow: "Workflow" };
const ago = (iso: string) => {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
};

/** Team: teammates on this network and what they share; your own shelf and what to put on it. */
function TeamView(props: { sessions: SessionSummary[]; info: Info; onOpenSettings: () => void; onImported: (r: { kind: string; name: string; session?: string }) => void }) {
  const [st, setSt] = useState<SharingState>();
  const [err, setErr] = useState("");
  const [shelves, setShelves] = useState<Record<string, { name: string; items: ShelfItem[] } | { error: string }>>({});
  const [done, setDone] = useState<Record<string, string>>({});
  const [kind, setKind] = useState<ShelfItem["kind"]>("skill");
  const [ref, setRef] = useState("");
  const [templates, setTemplates] = useState<{ id: string; name: string }[]>([]);
  const [agentsList, setAgentsList] = useState<{ id: string; name: string }[]>([]);
  const [flows, setFlows] = useState<{ id: string; name: string }[]>([]);
  const load = useCallback(() => api.sharing().then(setSt, (e) => setErr((e as Error).message)), []);
  useEffect(() => {
    load();
    api.templates().then(setTemplates).catch(() => {});
    api.agents().then(setAgentsList).catch(() => {});
    api.workflows().then(setFlows).catch(() => {});
    const t = setInterval(load, 8000);
    return () => clearInterval(t);
  }, [load]);
  useEffect(() => {
    for (const p of st?.peers ?? [])
      if (!shelves[p.id]) api.peerShelf(p.id).then((x) => setShelves((s) => ({ ...s, [p.id]: x })), (e) => setShelves((s) => ({ ...s, [p.id]: { error: (e as Error).message } })));
  }, [st?.peers]); // eslint-disable-line react-hooks/exhaustive-deps
  const options =
    kind === "skill"
      ? props.info.skills.map((x) => ({ id: x.name, label: x.name }))
      : kind === "template"
        ? templates.map((t) => ({ id: t.id, label: t.name }))
        : kind === "agent"
          ? agentsList.map((a) => ({ id: a.id, label: a.name }))
          : kind === "workflow"
            ? flows.map((w) => ({ id: w.id, label: w.name }))
            : props.sessions.slice(0, 40).map((x) => ({ id: x.id, label: x.title }));
  return (
    <div className="page narrow">
      <div className="page-title">
        <h2>Team</h2>
        <p className="muted small">Share skills, templates and chats with colleagues on the same network. Apps with the same team code find each other; nothing goes through a server, and everything sent is encrypted with the code.</p>
      </div>
      {err && <div className="notice">{err}</div>}
      {st && !st.enabled ? (
        <div className="empty-state">
          <p>{st.error ? <span className="err-text">{st.error}</span> : "Team sharing is off."}</p>
          <button className="btn primary" onClick={props.onOpenSettings}>
            Turn it on in Settings
          </button>
        </div>
      ) : st ? (
        <>
          <div className="team-status mono small">
            <span className="sq inside" /> Sharing as <strong>{st.name}</strong> · {st.addresses.join(", ") || `port ${st.port}`}
            {st.error && <div className="err-text">{st.error}</div>}
          </div>
          <h3 className="label">Teammates</h3>
          {!st.peers.length && <p className="muted small">Looking for teammates on this network… Anyone with the same team code shows up here.</p>}
          {st.peers.map((p) => {
            const sh = shelves[p.id];
            return (
              <section key={p.id} className="peer">
                <div className="peer-head">
                  <strong>{sh && "name" in sh ? sh.name : p.name}</strong> <span className="mono small muted">{p.address}</span>
                  <button className="link-btn mono small" onClick={() => setShelves((s) => ({ ...s, [p.id]: undefined as never }))}>
                    Refresh
                  </button>
                </div>
                {!sh ? (
                  <p className="muted small">Loading…</p>
                ) : "error" in sh ? (
                  <p className="err-text small">{sh.error}</p>
                ) : (
                  <div className="ruled tool-list">
                    {sh.items.map((it) => (
                      <div key={it.id} className="tool-row">
                        <span className="tag">{KIND_LABEL[it.kind]}</span>
                        <span className="grow">
                          <strong>{it.title}</strong>
                          <br />
                          <span className="small muted">
                            {it.description ? `${it.description} · ` : ""}
                            {ago(it.at)}
                          </span>
                        </span>
                        {done[it.id] ? (
                          <span className="small muted">{done[it.id]}</span>
                        ) : (
                          <button
                            className="btn ghost"
                            onClick={() =>
                              api.importShared(p.id, it.id).then(
                                (r) => (setDone((d) => ({ ...d, [it.id]: `Added as ${r.name}` })), props.onImported(r)),
                                (e) => setDone((d) => ({ ...d, [it.id]: (e as Error).message })),
                              )
                            }
                          >
                            Add to mine
                          </button>
                        )}
                      </div>
                    ))}
                    {!sh.items.length && <div className="muted small pad">Nothing shared yet.</div>}
                  </div>
                )}
              </section>
            );
          })}
        </>
      ) : (
        <p className="muted">Loading…</p>
      )}
      {st && (
        <>
          <h3 className="label">Your shelf</h3>
          <p className="muted small">Teammates can copy these. Each is a snapshot from when you shared it; share again to update it.</p>
          <div className="add-row">
            <select className="input" value={kind} onChange={(e) => (setKind(e.target.value as ShelfItem["kind"]), setRef(""))}>
              <option value="skill">Skill</option>
              <option value="template">Template</option>
              <option value="chat">Chat</option>
              <option value="agent">Agent</option>
              <option value="workflow">Workflow</option>
            </select>
            <select className="input" value={ref} onChange={(e) => setRef(e.target.value)}>
              <option value="">Choose…</option>
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
            <button className="btn primary" disabled={!ref} onClick={() => api.share(kind, ref).then(() => (setRef(""), load()), (e) => setErr((e as Error).message))}>
              Share
            </button>
          </div>
          <div className="ruled tool-list">
            {st.shelf.map((it) => (
              <div key={it.id} className="tool-row">
                <span className="tag">{KIND_LABEL[it.kind]}</span>
                <span className="grow">
                  <strong>{it.title}</strong> <span className="small muted">{ago(it.at)}</span>
                </span>
                <button className="icon-btn" title="Stop sharing" onClick={() => api.unshare(it.id).then(load)}>
                  <Icon.Trash />
                </button>
              </div>
            ))}
            {!st.shelf.length && <div className="muted small pad">You are not sharing anything.</div>}
          </div>
        </>
      )}
    </div>
  );
}

/** Settings for team sharing: on or off, your name, and the team code. */
function SharingSettingsPanel(props: { value: SharingSettings; setValue: (v: SharingSettings) => void; locked: boolean }) {
  const v = props.value;
  if (props.locked)
    return (
      <section>
        <h3>
          Team sharing<span className="lock-tag">Off by policy</span>
        </h3>
      </section>
    );
  return (
    <section>
      <h3>Team sharing</h3>
      <p className="muted small">Swap skills, templates and chats with colleagues on this network. Everyone uses the same team code; give it out in person or by message.</p>
      <label className="check">
        <input type="checkbox" checked={!!v.enabled} onChange={(e) => props.setValue({ ...v, enabled: e.target.checked })} /> Share on this network
      </label>
      <label className="field">
        <span>Your name</span>
        <input className="input" placeholder="How teammates see you" value={v.name ?? ""} onChange={(e) => props.setValue({ ...v, name: e.target.value })} />
      </label>
      <div className="field-row">
        <label className="field">
          <span>Team code</span>
          <input className="input mono" placeholder="abcd-efgh-jkmn-pqrs" value={v.teamCode ?? ""} onChange={(e) => props.setValue({ ...v, teamCode: e.target.value })} />
        </label>
        <button className="btn ghost" onClick={() => api.teamCode().then((r) => props.setValue({ ...v, teamCode: r.code }))}>
          New code
        </button>
      </div>
      <label className="field">
        <span>Other addresses</span>
        <input className="input mono" placeholder="optional, e.g. 10.0.4.21:47821 (when the network blocks discovery)" value={(v.peers ?? []).join(", ")} onChange={(e) => props.setValue({ ...v, peers: e.target.value.split(/[\s,]+/).filter(Boolean) })} />
      </label>
    </section>
  );
}

const KEY_FIELDS = [
  { key: "ANTHROPIC_API_KEY", label: "Anthropic" },
  { key: "OPENAI_API_KEY", label: "OpenAI" },
  { key: "OPENROUTER_API_KEY", label: "OpenRouter" },
  { key: "NVIDIA_API_KEY", label: "NVIDIA" },
];

/** Projects in the sidebar: pick one to see its chats, open it to edit its instructions and files. */
function ProjectPicker(props: { projects: Project[]; current: string; onPick: (id: string) => void; onOpen: (id: string) => void; onCreate: (name: string) => void }) {
  const [adding, setAdding] = useState(false);
  const cur = props.projects.find((p) => p.id === props.current);
  return (
    <div className="project-picker">
      <div className="label">Projects</div>
      <div className="ruled">
        <button className={`proj-row ${!props.current ? "on" : ""}`} onClick={() => props.onPick("")}>
          <span className="grow">All chats</span>
        </button>
        {props.projects.map((p) => (
          <button key={p.id} className={`proj-row ${p.id === props.current ? "on" : ""}`} onClick={() => props.onPick(p.id)} onDoubleClick={() => props.onOpen(p.id)} title={p.instructions || p.name}>
            <span className="sq" />
            <span className="grow">{p.name}</span>
            <span className="mono small muted" title={`${typeof p.files === "number" ? p.files : p.files.length} files · ${p.chats ?? 0} chats${p.memories ? ` · ${p.memories} remembered` : ""}${p.folder ? ` · works in ${p.folder}` : ""}`}>
              {p.folder ? "▸ " : ""}
              {typeof p.files === "number" ? p.files : p.files.length}f · {p.chats ?? 0}c
            </span>
          </button>
        ))}
        {adding ? (
          <input
            className="input rename"
            autoFocus
            placeholder="Project name"
            onBlur={() => setAdding(false)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setAdding(false);
              if (e.key === "Enter" && e.currentTarget.value.trim()) (props.onCreate(e.currentTarget.value.trim()), setAdding(false));
            }}
          />
        ) : (
          <button className="proj-row add mono small" onClick={() => setAdding(true)}>
            <Icon.Plus /> New project
          </button>
        )}
      </div>
      {cur && (
        <button className="link-btn mono small proj-edit" onClick={() => props.onOpen(cur.id)}>
          Instructions, folder, memory and files for {cur.name} →
        </button>
      )}
    </div>
  );
}

/** A project's name, standing instructions, working folder, own memory and shared files. */
function ProjectPanel(props: { id: string; workspace: string; onClose: () => void; onDeleted: () => void }) {
  const [p, setP] = useState<Project & { files: { name: string; size: number; updatedAt: string }[] }>();
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [folder, setFolder] = useState("");
  const [sealed, setSealed] = useState(false);
  const [mem, setMem] = useState<ProjectMemory["entries"]>([]);
  const [fact, setFact] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [msg, setMsg] = useState("");
  const [drag, setDrag] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => {
    api
      .project(props.id)
      .then((x) => (setP(x), setName(x.name), setInstructions(x.instructions), setFolder(x.folder ?? ""), setSealed(x.globalMemory === false)))
      .catch((e) => setMsg((e as Error).message));
    api.projectMemory(props.id).then((m) => setMem(m.entries)).catch(() => {});
  }, [props.id]);
  const add = async (list: FileList | File[]) => {
    for (const f of Array.from(list)) {
      setMsg(`Adding ${f.name}…`);
      const files = await api.addProjectFile(props.id, f).catch((e) => (setMsg((e as Error).message), undefined));
      if (files) setP((x) => x && { ...x, files }), setMsg("");
    }
  };
  const memory = (run: Promise<ProjectMemory>) => run.then((m) => (setMem(m.entries), setMsg("")), (e) => setMsg((e as Error).message));
  const save = async () => {
    await api.updateProject(props.id, { name, instructions, folder: folder.trim() || null, globalMemory: !sealed }).then(
      () => props.onClose(),
      (e) => setMsg((e as Error).message),
    );
  };
  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      {choosing && <FolderPicker start={folder || props.workspace} current={folder || props.workspace} onPick={(d) => (setFolder(d), setChoosing(false))} onClose={() => setChoosing(false)} />}
      <div className="modal project-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Project</h2>
          <button className="icon-btn" aria-label="Close" onClick={props.onClose}>
            <Icon.X />
          </button>
        </div>
        {!p ? (
          <p className="muted">{msg || "Loading…"}</p>
        ) : (
          <>
            <section>
              <label className="field">
                <span>Name</span>
                <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
              </label>
            </section>
            <section>
              <h3>Instructions</h3>
              <p className="muted small">Every chat in this project follows these: who it is for, tone, what to always or never do.</p>
              <textarea className="input" rows={4} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="For the Acme rebrand. Write in Acme's voice: plain, warm, no jargon. Prices are in the price list file." />
            </section>
            <section>
              <h3>Working folder</h3>
              <p className="muted small">Chats in this project work in this folder. Opening the project switches to it. Leave empty to use whichever folder is open.</p>
              <div className="folder-row">
                <input className="input mono" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="No folder: uses the open one" aria-label="Working folder" />
                <button className="btn ghost" onClick={() => setChoosing(true)}>
                  <Icon.Folder /> Choose…
                </button>
                {folder && (
                  <button className="link-btn mono small" onClick={() => setFolder("")}>
                    Clear
                  </button>
                )}
              </div>
            </section>
            <section>
              <h3>Memory</h3>
              <p className="muted small">Facts the assistant keeps for this project only. It adds them as you work; edit or remove any.</p>
              <div className="ruled tool-list">
                {mem.map((e) => (
                  <ProjectFact key={e.id} e={e} onSave={(text) => memory(api.updateProjectMemory(props.id, e.id, text))} onDelete={() => memory(api.deleteProjectMemory(props.id, e.id))} />
                ))}
                {!mem.length && <div className="muted small pad">Nothing yet.</div>}
              </div>
              <form
                className="folder-row"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  if (fact.trim()) memory(api.addProjectMemory(props.id, fact.trim())).then(() => setFact(""));
                }}
              >
                <input className="input" value={fact} onChange={(e) => setFact(e.target.value)} placeholder="Add a fact, e.g. The client prefers email over calls" aria-label="Add a fact" />
                <button className="btn ghost" type="submit" disabled={!fact.trim()}>
                  Add
                </button>
              </form>
              <label className="check-row">
                <input type="checkbox" checked={!sealed} onChange={(e) => setSealed(!e.target.checked)} />
                <span>
                  Also use what the assistant remembers about me everywhere
                  <span className="muted small"> · turn off to keep this project sealed (client work, confidential topics)</span>
                </span>
              </label>
            </section>
            <section
              className={drag ? "drop-on" : ""}
              onDragOver={(e) => e.dataTransfer.types.includes("Files") && (e.preventDefault(), setDrag(true))}
              onDragLeave={() => setDrag(false)}
              onDrop={(e) => (e.preventDefault(), setDrag(false), add(e.dataTransfer.files))}
            >
              <h3>Files</h3>
              <p className="muted small">Shared by every chat in the project. Small text files are given to the assistant whole; PDFs, Word, Excel and slides it reads or searches when needed. Kept on this computer.</p>
              <div className="ruled tool-list">
                {p.files.map((f) => (
                  <div key={f.name} className="tool-row">
                    <span className="grow">
                      <Icon.File /> <span className="mono">{f.name}</span> <span className="muted small mono">{Math.max(1, Math.round(f.size / 1024))} KB</span>
                    </span>
                    <button className="icon-btn" title="Remove from the project" aria-label={`Remove ${f.name}`} onClick={() => api.removeProjectFile(p.id, f.name).then((files) => setP({ ...p, files }))}>
                      <Icon.Trash />
                    </button>
                  </div>
                ))}
                {!p.files.length && <div className="muted small pad">No files yet. Drop files here.</div>}
              </div>
              <button className="btn ghost" onClick={() => picker.current?.click()}>
                <Icon.Clip /> Add files
              </button>
              <input ref={picker} type="file" multiple hidden onChange={(e) => (e.target.files && add(e.target.files), (e.target.value = ""))} />
            </section>
            <div className="modal-foot">
              <button className="link-btn mono small danger" onClick={() => api.deleteProject(p.id).then(props.onDeleted)} title="The chats stay, outside any project">
                Delete project
              </button>
              <span className="spacer" />
              <span className="muted small">{msg}</span>
              <button className="btn primary" onClick={save}>
                Save
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** One remembered fact: click the text to edit it. */
function ProjectFact(props: { e: ProjectMemory["entries"][number]; onSave: (text: string) => void; onDelete: () => void }) {
  const [editing, setEditing] = useState(false);
  return (
    <div className="tool-row">
      {editing ? (
        <input
          className="input grow"
          autoFocus
          defaultValue={props.e.text}
          aria-label="Edit fact"
          onBlur={(ev) => (ev.currentTarget.value.trim() && ev.currentTarget.value !== props.e.text && props.onSave(ev.currentTarget.value), setEditing(false))}
          onKeyDown={(ev) => (ev.key === "Enter" && ev.currentTarget.blur()) || (ev.key === "Escape" && setEditing(false))}
        />
      ) : (
        <button className="grow fact-text" title="Click to edit" onClick={() => setEditing(true)}>
          {props.e.text}
          {props.e.source === "learned" && <span className="tag learned">Learned</span>}
        </button>
      )}
      <button className="icon-btn" title="Forget this" aria-label="Forget this fact" onClick={props.onDelete}>
        <Icon.Trash />
      </button>
    </div>
  );
}

/** Folder name and a quick switch between recent workspaces: each folder is its own project. */
function WorkspaceSwitcher({ info, onSwitch, onChoose, onMore }: { info: Info; onSwitch: (w: string) => void; onChoose: () => void; onMore: () => void }) {
  const [open, setOpen] = useState(false);
  const name = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
  const recents = (info.recentWorkspaces ?? []).filter((w) => w !== info.workspace);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => (document.removeEventListener("mousedown", away), document.removeEventListener("keydown", esc));
  }, [open]);
  return (
    <div className="ws-switch" ref={box}>
      {open && (
        <div className="ws-menu">
          <div className="label">Recent folders</div>
          {recents.map((w) => (
            <button key={w} className="ws-item" title={w} onClick={() => (setOpen(false), onSwitch(w))}>
              <Icon.Folder /> <span>{name(w)}</span>
              <span className="mono small muted">{w}</span>
            </button>
          ))}
          {!recents.length && <p className="muted small">Folders you open show here.</p>}
          <button className="ws-item more" onClick={() => (setOpen(false), onChoose())}>
            Choose another folder…
          </button>
          <button className="ws-item more" onClick={() => (setOpen(false), onMore())}>
            Project notes and settings…
          </button>
        </div>
      )}
      <button className="ws-current" onClick={() => setOpen((o) => !o)} title={info.workspace}>
        <Icon.Folder />
        <span className="grow">
          <strong>{name(info.workspace)}</strong>
          <span className="mono small muted">{info.template.name}</span>
        </span>
        <Icon.Chevron />
      </button>
    </div>
  );
}

type BuiltinName = "email" | "calendar" | "drive";
const CONNECTOR_INFO: Record<BuiltinName, { title: string; blurb: string }> = {
  email: { title: "Email", blurb: "Search, read and draft mail over IMAP; send over SMTP. Use an app password." },
  calendar: { title: "Calendar", blurb: "Read events and find free time from .ics feeds or a CalDAV calendar; add events." },
  drive: { title: "Drive", blurb: "Google Drive, OneDrive, Dropbox or iCloud Drive folders synced to this computer." },
};

/** Email, calendar and drive, run by the engine on this computer. Passwords are kept with the API keys. */
function BuiltinConnectors(props: {
  info: Info;
  value: ConnectorSettings;
  setValue: (v: ConnectorSettings) => void;
  keys: Record<string, string>;
  setKeys: (f: (k: Record<string, string>) => Record<string, string>) => void;
}) {
  const [open, setOpen] = useState<BuiltinName>();
  const [result, setResult] = useState<Partial<Record<BuiltinName, { ok: boolean; message: string } | "testing">>>({});
  const [drives, setDrives] = useState<DriveRoot[]>();
  const [hint, setHint] = useState<{ imapHost?: string; smtpHost?: string }>();
  useEffect(() => {
    api.detectConnectors().then((d) => setDrives(d.drive)).catch(() => setDrives([]));
  }, []);
  const v = props.value;
  const set = <K extends BuiltinName>(k: K, patch: NonNullable<ConnectorSettings[K]>) => props.setValue({ ...v, [k]: { ...(v[k] ?? {}), ...patch } });
  const status = new Map((props.info.builtinConnectors ?? []).map((c) => [c.name, c]));
  const test = async (name: BuiltinName) => {
    setResult((r) => ({ ...r, [name]: "testing" }));
    const r = await api.testConnector(name, v[name] ?? {}, props.keys[`connector.${name}`]).catch((e) => ({ ok: false, message: (e as Error).message }));
    setResult((x) => ({ ...x, [name]: r }));
  };
  const on = (name: BuiltinName) => (name === "drive" ? v.drive?.enabled === true || !!v.drive?.folders?.length : !!v[name] && v[name]!.enabled !== false);
  const email = v.email ?? {};
  const cal = v.calendar ?? {};
  const folders = v.drive?.folders ?? [];
  return (
    <section>
      <h3>Connectors</h3>
      <p className="muted small">Your mail, calendar and drive, reached from this computer. Nothing goes through Enclave's servers. Reading runs without asking; sending, drafting and adding events ask first.</p>
      <div className="ruled tool-list">
        {(["email", "calendar", "drive"] as BuiltinName[]).map((name) => {
          const st = status.get(name);
          const r = result[name];
          const locked = st && !st.allowed;
          return (
            <div key={name} className={`builtin-conn ${open === name ? "open" : ""}`}>
              <div className="tool-row connector">
                <span className={`sq ${st?.on ? "ok" : ""}`} />
                <span className="grow">
                  <span className="mono">{CONNECTOR_INFO[name].title}</span>
                  {locked && <span className="lock-tag">Off by policy</span>}
                  <br />
                  <span className="small muted">{st?.on ? `${st.tools.length} tools · ${st.tools.join(", ")}` : CONNECTOR_INFO[name].blurb}</span>
                </span>
                {!locked && (
                  <button className="btn ghost" onClick={() => setOpen((o) => (o === name ? undefined : name))}>
                    {open === name ? "Done" : on(name) ? "Edit" : "Set up"}
                  </button>
                )}
              </div>
              {open === name && (
                <div className="conn-form">
                  {name === "email" && (
                    <>
                      <label className="field">
                        <span>Address</span>
                        <input
                          className="input mono"
                          placeholder="you@company.com"
                          value={email.user ?? ""}
                          onChange={(e) => set("email", { user: e.target.value, enabled: true })}
                          onBlur={(e) => e.target.value.includes("@") && api.detectConnectors(e.target.value).then((d) => setHint(d.email)).catch(() => {})}
                        />
                      </label>
                      <label className="field">
                        <span>App password</span>
                        <input className="input mono" type="password" placeholder="connector.email" value={props.keys["connector.email"] ?? ""} onChange={(e) => props.setKeys((k) => ({ ...k, "connector.email": e.target.value }))} />
                      </label>
                      <div className="field-row">
                        <label className="field">
                          <span>IMAP server</span>
                          <input className="input mono" placeholder={hint?.imapHost ?? "imap.company.com"} value={email.imapHost ?? ""} onChange={(e) => set("email", { imapHost: e.target.value })} />
                        </label>
                        <label className="field narrow">
                          <span>Port</span>
                          <input className="input mono" placeholder="993" value={email.imapPort ?? ""} onChange={(e) => set("email", { imapPort: Number(e.target.value) || undefined })} />
                        </label>
                      </div>
                      <div className="field-row">
                        <label className="field">
                          <span>SMTP server</span>
                          <input className="input mono" placeholder={hint?.smtpHost ?? "smtp.company.com"} value={email.smtpHost ?? ""} onChange={(e) => set("email", { smtpHost: e.target.value })} />
                        </label>
                        <label className="field narrow">
                          <span>Port</span>
                          <input className="input mono" placeholder="465" value={email.smtpPort ?? ""} onChange={(e) => set("email", { smtpPort: Number(e.target.value) || undefined })} />
                        </label>
                      </div>
                      <p className="muted small">Gmail, Outlook, iCloud, Yahoo and Fastmail fill in the servers from the address. They need an app password, made in your account's security settings.</p>
                    </>
                  )}
                  {name === "calendar" && (
                    <>
                      <label className="field">
                        <span>Calendar addresses</span>
                        <textarea
                          className="input mono"
                          rows={3}
                          placeholder={"https://calendar.google.com/calendar/ical/…/basic.ics\nwebcal://p01-caldav.icloud.com/published/…\n~/Calendars/team.ics"}
                          value={(cal.feeds ?? []).join("\n")}
                          onChange={(e) => set("calendar", { feeds: e.target.value.split("\n"), enabled: true })}
                        />
                      </label>
                      <p className="muted small">One per line. Google: Settings › your calendar › Secret address in iCal format. Outlook: Settings › Calendar › Shared calendars › Publish.</p>
                      <label className="field">
                        <span>CalDAV calendar (to add events)</span>
                        <input className="input mono" placeholder="https://caldav.fastmail.com/dav/calendars/user/you@fastmail.com/Default/" value={cal.caldavUrl ?? ""} onChange={(e) => set("calendar", { caldavUrl: e.target.value, enabled: true })} />
                      </label>
                      <div className="field-row">
                        <label className="field">
                          <span>CalDAV user</span>
                          <input className="input mono" value={cal.user ?? ""} onChange={(e) => set("calendar", { user: e.target.value })} />
                        </label>
                        <label className="field">
                          <span>Password</span>
                          <input className="input mono" type="password" value={props.keys["connector.calendar"] ?? ""} onChange={(e) => props.setKeys((k) => ({ ...k, "connector.calendar": e.target.value }))} />
                        </label>
                      </div>
                      <p className="muted small">Without CalDAV, new events are saved as .ics files in the workspace for you to open.</p>
                    </>
                  )}
                  {name === "drive" && (
                    <>
                      <label className="check">
                        <input type="checkbox" checked={on("drive")} onChange={(e) => set("drive", { enabled: e.target.checked })} /> Let the assistant read these folders
                      </label>
                      <div className="ruled">
                        {(drives ?? []).map((d) => (
                          <label key={d.path} className="check drive-row">
                            <input
                              type="checkbox"
                              checked={!folders.length || folders.includes(d.path)}
                              onChange={(e) => {
                                const all = folders.length ? folders : (drives ?? []).map((x) => x.path);
                                set("drive", { folders: e.target.checked ? [...new Set([...all, d.path])] : all.filter((f) => f !== d.path) });
                              }}
                            />
                            <span>{d.name}</span> <span className="mono small muted">{d.path}</span>
                          </label>
                        ))}
                        {folders
                          .filter((f) => !(drives ?? []).some((d) => d.path === f))
                          .map((f) => (
                            <label key={f} className="check drive-row">
                              <input type="checkbox" checked onChange={() => set("drive", { folders: folders.filter((x) => x !== f) })} /> <span className="mono small">{f}</span>
                            </label>
                          ))}
                        {drives && !drives.length && !folders.length && <p className="muted small pad">No Google Drive, OneDrive, Dropbox or iCloud Drive folder found. Add a folder below.</p>}
                      </div>
                      <input
                        className="input mono"
                        placeholder="Add a folder path and press Enter"
                        onKeyDown={(e) => {
                          const val = e.currentTarget.value.trim();
                          if (e.key === "Enter" && val) {
                            const base = folders.length ? folders : (drives ?? []).map((x) => x.path);
                            set("drive", { folders: [...new Set([...base, val])], enabled: true });
                            e.currentTarget.value = "";
                          }
                        }}
                      />
                    </>
                  )}
                  <div className="conn-actions">
                    <button className="btn ghost" onClick={() => test(name)} disabled={r === "testing"}>
                      {r === "testing" ? "Checking…" : "Test"}
                    </button>
                    {r && r !== "testing" && <span className={`small ${r.ok ? "" : "err-text"}`}>{r.message}</span>}
                    <span className="spacer" />
                    {on(name) && (
                      <button className="link-btn mono small" onClick={() => props.setValue({ ...v, [name]: { ...(v[name] ?? {}), enabled: false } })}>
                        Turn off
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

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

/** Voice: what this computer can do, the speech model, and reading replies aloud. */
function VoiceSettingsPanel(props: { value: VoiceSettings; setValue: (v: VoiceSettings) => void }) {
  const [st, setSt] = useState<VoiceStatus>();
  const [auto, setAuto] = useState(autoSpeak.get());
  const refresh = useCallback(() => api.voice().then(setSt).catch(() => {}), []);
  useEffect(() => void refresh(), [refresh]);
  const downloading = st?.download && !st.download.error && st.download.progress < 1;
  useEffect(() => {
    if (!downloading) return;
    const t = setInterval(refresh, 700);
    return () => clearInterval(t);
  }, [downloading, refresh]);
  const v = props.value;
  return (
    <section>
      <h3>Voice</h3>
      <p className="muted small">Speak instead of typing, and hear replies. Both run on this computer; no audio is sent anywhere.</p>
      <div className="ruled tool-list">
        <div className="tool-row">
          <span className="grow">
            <span className="mono">Voice input</span>
            <br />
            <span className="small muted">
              {st?.transcribe ? `Ready · ${st.transcribe.kind === "server" ? `Whisper server ${st.transcribe.detail}` : st.transcribe.kind === "whisper.cpp" ? `whisper.cpp · ${st.transcribe.detail}` : st.transcribe.detail}` : st?.hint ?? "Checking…"}
            </span>
          </span>
          <span className={`tag ${st?.transcribe ? "allow" : "ask"}`}>{st?.transcribe ? "ready" : "set up"}</span>
        </div>
        {st?.needsModel && (
          <div className="tool-row">
            <span className="grow small">
              {downloading ? `Downloading ${st.download!.name}… ${Math.round(st.download!.progress * 100)}%` : st.download?.error ? <span className="err-text">Download failed: {st.download.error}</span> : "whisper.cpp is installed. Download a speech model (once) to turn on voice input."}
            </span>
            {!downloading &&
              Object.entries(st.models ?? {}).map(([k, m]) => (
                <button key={k} className="btn ghost" title={m.note} onClick={() => api.downloadVoiceModel(k).then(refresh)}>
                  {k} · {m.mb} MB
                </button>
              ))}
          </div>
        )}
        <div className="tool-row">
          <span className="grow">
            <span className="mono">Read aloud</span>
            <br />
            <span className="small muted">{st?.speak ? `${st.speak}` : "No speech engine found. On Linux: install speech-dispatcher or espeak-ng."}</span>
          </span>
          <label className="check">
            <input type="checkbox" checked={auto} onChange={(e) => (autoSpeak.set(e.target.checked), setAuto(e.target.checked))} /> Read every reply
          </label>
        </div>
      </div>
      <label className="field">
        <span>Whisper server</span>
        <input className="input mono" placeholder="optional, e.g. http://127.0.0.1:8178/inference" value={v.transcribeUrl ?? ""} onChange={(e) => props.setValue({ ...v, transcribeUrl: e.target.value || undefined })} />
      </label>
      <div className="field-row">
        <label className="field">
          <span>Voice</span>
          <input className="input mono" placeholder="system default" value={v.voice ?? ""} onChange={(e) => props.setValue({ ...v, voice: e.target.value || undefined })} />
        </label>
        <label className="field narrow">
          <span>Speed</span>
          <input className="input mono" placeholder="1.0" value={v.rate ?? ""} onChange={(e) => props.setValue({ ...v, rate: Number(e.target.value) || undefined })} />
        </label>
      </div>
    </section>
  );
}

/** Browser control: which browser, and whether its window shows. */
function BrowserSettingsPanel(props: { info: Info; value: BrowserSettings; setValue: (v: BrowserSettings) => void }) {
  const b = props.info.browser;
  const v = props.value;
  return (
    <section>
      <h3>Browser{b && !b.allowed && <span className="lock-tag">Off by policy</span>}</h3>
      <p className="muted small">For web tasks the assistant uses its own window of a browser on this computer, with a separate profile: your own browser, logins and history are not touched. Clicking and typing ask first.</p>
      <div className="ruled tool-list">
        <div className="tool-row">
          <span className="grow small">{b?.path ? <span className="mono">{b.path}</span> : "No Chrome, Edge, Brave or Chromium found. Install one, or give its path below."}</span>
          <span className={`tag ${b?.available ? "allow" : "ask"}`}>{b?.available ? "ready" : "not found"}</span>
        </div>
      </div>
      <label className="field">
        <span>Browser program</span>
        <input className="input mono" placeholder="found automatically" value={v.path ?? ""} onChange={(e) => props.setValue({ ...v, path: e.target.value || undefined })} />
      </label>
      <label className="check">
        <input type="checkbox" checked={!!v.headless} onChange={(e) => props.setValue({ ...v, headless: e.target.checked })} /> Work without showing the browser window
      </label>
    </section>
  );
}

function Settings(props: { info: Info; theme: Theme; setTheme: (t: Theme) => void; onClose: () => void; onChanged: () => Promise<void> }) {
  const [cfg, setCfg] = useState<Config>();
  const [templates, setTemplates] = useState<{ id: string; name: string; description?: string }[]>([]);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [workspace, setWorkspace] = useState("");
  const [pickingFolder, setPickingFolder] = useState(false);
  const [instructions, setInstructions] = useState("");
  const [mcp, setMcp] = useState<Record<string, McpServer>>({});
  const [connectors, setConnectors] = useState<ConnectorSettings>({});
  const [voice, setVoice] = useState<VoiceSettings>({});
  const [sharing, setSharing] = useState<SharingSettings>({});
  const [browser, setBrowser] = useState<BrowserSettings>({});
  const [anim, setAnim] = useState<AnimationStyle>("shred");
  const [think, setThink] = useState<ThinkingLevel>("medium");
  const [updateCheck, setUpdateCheck] = useState(true);
  const [guardOn, setGuardOn] = useState(true);
  const [subOn, setSubOn] = useState(true);
  const [subParallel, setSubParallel] = useState(3);
  const [subMax, setSubMax] = useState(8);
  const [ctxAuto, setCtxAuto] = useState(true);
  const [ctxAt, setCtxAt] = useState(75);
  const [ctxKeep, setCtxKeep] = useState(4);
  const [notes, setNotes] = useState<string>();
  const [hooks, setHooks] = useState<{ event: string; type?: string; command?: string; url?: string; tools?: string[]; timeoutMs?: number }[]>([]);
  const [hooksFile, setHooksFile] = useState("");
  const [hookFailures, setHookFailures] = useState<AuditEntry[]>([]);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");

  useEffect(() => {
    api.config().then((c) => {
      setCfg(c);
      setKeys(c.keys ?? {});
      setWorkspace(c.workspace ?? props.info.workspace);
      setInstructions(c.instructions ?? "");
      setMcp(c.mcp ?? {});
      setConnectors(c.connectors ?? {});
      setVoice(c.voice ?? {});
      setSharing(c.sharing ?? {});
      setBrowser(c.browser ?? {});
      setAnim(c.animation ?? "shred");
      setThink(c.thinking ?? "medium");
      setUpdateCheck(c.updates?.check !== false);
      setGuardOn(c.guard?.enabled !== false);
      setSubOn(c.subagents?.enabled !== false);
      setSubParallel(c.subagents?.maxParallel ?? 3);
      setSubMax(c.subagents?.maxPerRun ?? 8);
      const cc = c.context;
      setCtxAuto(cc !== false && (typeof cc !== "object" || cc.auto !== false));
      setCtxAt(typeof cc === "object" && typeof cc.compactAt === "number" ? Math.round(cc.compactAt * 100) : 75);
      setCtxKeep(typeof cc === "object" && typeof cc.keepTurns === "number" ? cc.keepTurns : 4);
    });
    api.templates().then(setTemplates);
    api.notes().then((n) => setNotes(n.text)).catch(() => setNotes(""));
    api.hooks().then((h) => (setHooks(h.hooks), setHooksFile(h.file), setHookFailures(h.failures ?? []))).catch(() => {});
  }, [props.info.workspace]);

  const save = async () => {
    setSaving(true);
    try {
      await api.saveConfig({ ...cfg, keys, workspace, instructions, mcp, connectors, voice, sharing, browser, animation: anim, thinking: think, updates: { ...cfg?.updates, check: updateCheck }, guard: { ...cfg?.guard, enabled: guardOn }, subagents: { ...cfg?.subagents, enabled: subOn, maxParallel: subParallel, maxPerRun: subMax }, context: { ...(typeof cfg?.context === "object" ? cfg.context : {}), auto: ctxAuto, compactAt: ctxAt / 100, keepTurns: ctxKeep } });
      if (notes !== undefined && workspace === props.info.workspace) await api.saveNotes(notes);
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
          <h3>Lifecycle hooks</h3>
          <p className="muted small">Commands, HTTP calls or model checks that run at fixed points in a run. They are configuration, not model output; an admin policy can narrow or turn them off.</p>
          {hooks.length ? (
            <div className="ruled">
              {hooks.map((h, i) => (
                <div key={i} className="changed-row hook-row">
                  <span className="mono small">{h.event}</span>
                  <span className="mono small muted">{h.type ?? "command"}</span>
                  {!!h.tools?.length && <span className="mono small muted hook-scope">only {h.tools.join(", ")}</span>}
                  <span className="mono small clip" title={h.command ?? h.url ?? "prompt model"}>
                    {h.command ?? h.url ?? "prompt model"}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="muted small">None in force.</p>
          )}
          {hooksFile && (
            <button className="link-btn mono small" onClick={() => api.openHooks().catch((e) => setMsg((e as Error).message))}>
              Open hooks.yaml
            </button>
          )}
          {hooksFile && <span className="mono small muted"> {hooksFile}</span>}
          {!!hookFailures.length && (
            <>
              <p className="muted small rule-top">Recent failures</p>
              <div className="ruled">
                {hookFailures.slice(0, 5).map((f, i) => (
                  <div key={i} className="changed-row hook-row">
                    <span className="mono small">{f.tool.replace(/^hook:/, "")}</span>
                    <span className="mono small muted">{new Date(f.ts).toLocaleString()}</span>
                    <span className="mono small clip" title={f.summary}>
                      {f.summary || "failed"}
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>

        <section>
          <h3>Context</h3>
          <p className="muted small">Long chats are summarized for the model while the full transcript stays in the chat. The composer meter shows the estimate against the model's window.</p>
          <label className="check">
            <input type="checkbox" checked={ctxAuto} onChange={(e) => setCtxAuto(e.target.checked)} /> Summarize long chats automatically
          </label>
          <div className={`setting-row${ctxAuto ? "" : " off"}`}>
            <label className="small">
              Summarize at
              <input className="input" type="number" min={10} max={95} value={ctxAt} disabled={!ctxAuto} onChange={(e) => setCtxAt(Math.max(10, Math.min(95, Number(e.target.value) || 75)))} />%
            </label>
            <label className="small">
              Keep recent turns
              <input className="input" type="number" min={1} max={20} value={ctxKeep} disabled={!ctxAuto} onChange={(e) => setCtxKeep(Math.max(1, Math.min(20, Number(e.target.value) || 4)))} />
            </label>
          </div>
        </section>

        <section>
          <h3>Template{props.info.policy?.template && <span className="lock-tag">Locked</span>}</h3>
          <p className="muted small">Sets the assistant's instructions, models, tools, skills and connectors.</p>
          <select
            className="input"
            disabled={!!props.info.policy?.template && !props.info.policy.template.includes(",")}
            value={props.info.template.id}
            onChange={async (e) => {
              try {
                await api.switchTemplate(e.target.value);
                await props.onChanged();
              } catch (err) {
                setMsg((err as Error).message);
              }
            }}
          >
            {!templates.some((t) => t.id === props.info.template.id) && <option value={props.info.template.id}>{props.info.template.name} (from a folder)</option>}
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
          <div className="row-gap">
            <input className="input mono" list="recent-ws" value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
            <button className="btn" type="button" onClick={() => setPickingFolder(true)}>
              Browse…
            </button>
          </div>
          {pickingFolder && <FolderPicker start={workspace} current={workspace} onPick={(d) => (setWorkspace(d), setPickingFolder(false))} onClose={() => setPickingFolder(false)} />}
          <datalist id="recent-ws">
            {(props.info.recentWorkspaces ?? []).map((w) => (
              <option key={w} value={w} />
            ))}
          </datalist>
        </section>

        <section>
          <h3>Your instructions</h3>
          <p className="muted small">Added to every chat, in every folder. For example: answer in British English, keep replies short, our company is Acme Ltd.</p>
          <textarea className="input" rows={3} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="How you want the assistant to work" />
        </section>

        <section>
          <h3>Project notes</h3>
          <p className="muted small">
            Context for this folder only, kept in <span className="mono">ENCLAVE.md</span> in the workspace: what the project is, people, terms, where things are.
          </p>
          <textarea className="input mono" rows={5} value={notes ?? ""} disabled={notes === undefined || workspace !== props.info.workspace} onChange={(e) => setNotes(e.target.value)} placeholder={"# Project\nWhat this folder is for, who it is for, and anything the assistant should know."} />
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
          <p className="muted small rule-top">Working animation</p>
          <AnimationPicker value={anim} onChange={(a) => (setAnim(a), animation.set(a))} />
        </section>

        <section>
          <h3>Thinking</h3>
          <p className="muted small">How much the model reasons before answering, for new chats. Change it for one chat from the bar under the message box. More thinking is slower and costs more on cloud models.</p>
          <div className="seg">
            {(["off", "low", "medium", "high", "max"] as ThinkingLevel[]).map((t) => (
              <button key={t} className={think === t ? "on" : ""} onClick={() => setThink(t)}>
                {THINKING_LABELS[t]}
              </button>
            ))}
          </div>
        </section>

        <section>
          <h3>Permissions</h3>
          <p className="muted small">How much the assistant may do without asking. Read only refuses every change; Ask first follows the template; the higher stops let it edit files, then run sandboxed commands, by itself. Full access never asks, needs a password, and goes back to Trusted when the app restarts. Your organisation's policy still applies at every level.</p>
          <PermissionSlider />
          <PermissionPassword />
        </section>

        <section>
          <h3>Keep the assistant on track</h3>
          <p className="muted small">Catches the model when it repeats the same step, calls a tool that does not exist, guesses a file path, says it saved a file it never wrote, or gets stuck repeating text, and steers it back. Runs on this computer with no extra model calls.</p>
          <label className="check">
            <input type="checkbox" checked={guardOn} onChange={(e) => setGuardOn(e.target.checked)} /> Watch for loops and made-up answers
          </label>
        </section>

        <section>
          <h3>Subagents</h3>
          <p className="muted small">The assistant can hand a broad search, a long read or an independent part of a job to a helper with its own fresh context, then use only its short report. Helpers that only read can run side by side. Each one shows in the chat with its own Stop button, and anything that asks your permission still asks.</p>
          <label className="check">
            <input type="checkbox" checked={subOn} onChange={(e) => setSubOn(e.target.checked)} /> Let the assistant start subagents by itself
          </label>
          <div className={`setting-row${subOn ? "" : " off"}`}>
            <label className="small">
              At the same time
              <input className="input" type="number" min={1} max={8} value={subParallel} disabled={!subOn} onChange={(e) => setSubParallel(Math.max(1, Math.min(8, Number(e.target.value) || 1)))} />
            </label>
            <label className="small">
              Most per request
              <input className="input" type="number" min={1} max={40} value={subMax} disabled={!subOn} onChange={(e) => setSubMax(Math.max(1, Math.min(40, Number(e.target.value) || 1)))} />
            </label>
          </div>
        </section>

        <section>
          <h3>Updates{props.info.policy?.updates === false && <span className="lock-tag">Off by policy</span>}</h3>
          <p className="muted small">Checks GitHub for a newer version twice a day. Only the version list is fetched; nothing about you is sent.</p>
          <label className="check">
            <input type="checkbox" checked={updateCheck && props.info.policy?.updates !== false} disabled={props.info.policy?.updates === false} onChange={(e) => setUpdateCheck(e.target.checked)} /> Tell me when a new version is out
          </label>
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

        <VoiceSettingsPanel value={voice} setValue={setVoice} />

        <SharingSettingsPanel value={sharing} setValue={setSharing} locked={props.info.policy?.sharing === "off"} />

        <BrowserSettingsPanel info={props.info} value={browser} setValue={setBrowser} />

        <BuiltinConnectors info={props.info} value={connectors} setValue={setConnectors} keys={keys} setKeys={setKeys} />

        <section>
          <h3>MCP servers</h3>
          <p className="muted small">Databases, Slack, GitHub and other tools are in the Connectors tab: add from a list, test, and choose what the assistant may do with each tool.</p>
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
