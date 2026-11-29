// Client for the local Enclave engine (packages/core/src/server.ts).

export type Part =
  | { type: "text"; text: string; hidden?: boolean; skill?: string; files?: string[] }
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; id: string; content: string; isError?: boolean }
  | { type: "image"; path: string; mediaType: string };
export interface Message {
  role: "user" | "assistant";
  content: Part[];
}
export interface SessionSummary {
  id: string;
  title: string;
  template: string;
  model: string;
  updatedAt: string;
  pinned?: boolean;
  source?: string;
  project?: string;
}
export interface Project {
  id: string;
  name: string;
  instructions: string;
  updatedAt: string;
  files: number | { name: string; size: number; updatedAt: string }[];
  chats?: number;
}
export interface Session extends SessionSummary {
  messages: Message[];
}
export interface ModelInfo {
  id: string;
  provider: string;
  label?: string;
  local?: boolean;
  ref: string;
  price?: { input: number; output: number };
  priceLabel?: string;
  speed?: { firstTokenMs?: number; tokensPerSec?: number; runs: number };
}
export interface Info {
  template: {
    id: string;
    name: string;
    description?: string;
    brand: { productName: string; tagline?: string; accent?: string; logo?: string; greeting?: string; suggestions?: string[] };
  };
  models: ModelInfo[];
  defaultModel: string;
  tools: { name: string; description: string; policy: string }[];
  skills: { name: string; description: string; source: string; enabled: boolean }[];
  mcpErrors: Record<string, string>;
  workspace: string;
  platform: string;
  /** How shell commands are confined; kind is null when this machine has no sandbox. */
  sandbox?: { mode: "auto" | "required" | "off"; network: boolean; kind: string | null };
  connectors?: { name: string; source: "user" | "template"; target: string; tools: number; error?: string }[];
  builtinConnectors?: { name: "email" | "calendar" | "drive"; on: boolean; tools: string[]; allowed: boolean; preset: boolean }[];
  recentWorkspaces?: string[];
  scheduler?: boolean;
  voice?: VoiceStatus;
  browser?: { available: boolean; path: string | null; allowed: boolean };
  /** Prefix for workspace files on the preview route, e.g. image thumbnails. */
  rawBase?: string;
  /** Set when IT manages this machine with an admin policy file. */
  policy?: {
    source: string;
    message?: string;
    template?: string;
    models?: string;
    localOnly: boolean;
    tools?: Record<string, string>;
    mcp?: string;
    skillsLocked: boolean;
    userSkills: boolean;
    workspaceRoots?: string[];
    sandbox?: string;
    auditExport?: string;
    sharing?: string;
    connectors?: string;
  };
}
export interface Config {
  defaultTemplate?: string;
  workspace?: string;
  keys?: Record<string, string>;
  disabledSkills?: string[];
  theme?: "system" | "light" | "dark";
  instructions?: string;
  mcp?: Record<string, McpServer>;
  connectors?: ConnectorSettings;
  voice?: VoiceSettings;
  sharing?: SharingSettings;
  browser?: BrowserSettings;
  recentWorkspaces?: string[];
}
export interface VoiceStatus {
  speak: string | null;
  transcribe: { kind: string; detail: string } | null;
  whisperBinary: string | null;
  model: string | null;
  needsModel: boolean;
  hint?: string;
  download?: { name: string; progress: number; error?: string };
  models?: Record<string, { file: string; mb: number; note: string }>;
}
export interface VoiceSettings {
  transcribeUrl?: string;
  transcribeModel?: string;
  whisperModel?: string;
  language?: string;
  voice?: string;
  rate?: number;
}
export interface BrowserSettings {
  path?: string;
  headless?: boolean;
}
export interface SharingSettings {
  enabled?: boolean;
  name?: string;
  teamCode?: string;
  peers?: string[];
}
export interface ShelfItem {
  id: string;
  kind: "skill" | "template" | "chat";
  title: string;
  description?: string;
  by: string;
  at: string;
  size: number;
}
export interface SharingState {
  enabled: boolean;
  settings: SharingSettings;
  name?: string;
  port?: number;
  addresses: string[];
  error?: string;
  peers: { id: string; name: string; address: string; port: number; manual?: boolean }[];
  shelf: ShelfItem[];
}
export interface ConnectorSettings {
  email?: { enabled?: boolean; user?: string; imapHost?: string; imapPort?: number; smtpHost?: string; smtpPort?: number; from?: string };
  calendar?: { enabled?: boolean; feeds?: string[]; caldavUrl?: string; user?: string };
  drive?: { enabled?: boolean; folders?: string[] };
}
export interface DriveRoot {
  name: string;
  path: string;
  kind: string;
}
export interface McpServer {
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  policy?: "allow" | "ask" | "deny";
}
export interface ScheduledTask {
  id: string;
  name: string;
  prompt: string;
  schedule: string;
  when: string;
  model?: string;
  enabled: boolean;
  allowTools?: string[];
  createdAt: string;
  nextRun?: string;
  lastRun?: { at: string; session: string; ok: boolean; summary: string };
}
export type BackgroundEvent =
  | { type: "task_started"; task: { id: string; name: string }; session: string }
  | { type: "task_done"; task: { id: string; name: string }; session: string; ok: boolean; summary: string };
export interface SkillInfo {
  name: string;
  description: string;
  source: "template" | "user" | "workspace";
  enabled: boolean;
  resources: string[];
  file: string;
  body?: string;
}
export interface AuditEntry {
  ts: string;
  session?: string;
  template: string;
  model: string;
  tool: string;
  input: Record<string, unknown>;
  decision: "auto" | "approved" | "declined" | "denied";
  ok: boolean;
  ms: number;
  summary: string;
}
export type DiffLine = { op: " " | "-" | "+" | "…"; text: string };
export interface ProposedChange {
  path: string;
  isNew: boolean;
  added: number;
  removed: number;
  diff: DiffLine[];
}
export interface FileChange {
  path: string;
  status: "added" | "modified" | "deleted" | "unchanged";
  at: string;
  restorable: boolean;
}
export type Preview = { path: string; mtime: number; raw: string } & (
  | { kind: "web" | "image" }
  | { kind: "pdf"; pages: string[] }
  | { kind: "document"; html: string }
  | { kind: "slides"; slides: { title: string; body: string[]; notes?: string }[] }
  | { kind: "sheets"; sheets: { name: string; rows: string[][]; truncated: boolean }[] }
  | { kind: "markdown"; text: string }
  | { kind: "code"; text: string; language: string }
  | { kind: "none"; reason: string }
);
export type ArtifactType = "html" | "svg" | "markdown" | "code" | "csv";
export interface ArtifactSummary {
  id: string;
  title: string;
  type: ArtifactType;
  language?: string;
  version: number;
  updatedAt: string;
}
export interface Artifact extends Omit<ArtifactSummary, "version" | "updatedAt"> {
  versions: { content: string; at: string }[];
  raw: string;
}
export type PlanStep = { step: string; status: "pending" | "in_progress" | "done" };
export type AgentEvent =
  | { type: "session"; session: { id: string; title: string } }
  | { type: "turn_start" }
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown> }
  | { type: "approval_required"; id: string; name: string; input: Record<string, unknown>; change?: ProposedChange }
  | { type: "tool_result"; id: string; name: string; content: string; isError: boolean }
  | { type: "message"; message: Message }
  | { type: "plan"; steps: PlanStep[] }
  | { type: "artifact"; artifact: ArtifactSummary }
  | { type: "usage"; inputTokens?: number; outputTokens?: number }
  | { type: "done"; stopReason: string }
  | { type: "error"; error: string };

let base = "";
let token = "";

const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** In the desktop app, ask Rust for the sidecar engine's port and token. In a browser, use VITE_ENGINE_URL. */
export async function connect(): Promise<void> {
  if (inTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    const [port, t] = await invoke<[number, string]>("engine_info");
    base = `http://127.0.0.1:${port}`;
    token = t;
  } else {
    base = import.meta.env.VITE_ENGINE_URL ?? "http://127.0.0.1:4317";
    token = import.meta.env.VITE_ENGINE_TOKEN ?? "";
  }
}

export const assetUrl = (p: string) => `${base}${p}${token ? `?t=${encodeURIComponent(token)}` : ""}`;

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data as T;
}

export const api = {
  info: () => req<Info>("GET", "/api/info"),
  templates: () => req<{ id: string; name: string; description?: string }[]>("GET", "/api/templates"),
  switchTemplate: (id: string) => req<Info>("POST", "/api/templates", { id }),
  config: () => req<Config>("GET", "/api/config"),
  saveConfig: (c: Config) => req<{ ok: true }>("PUT", "/api/config", c),
  sessions: () => req<SessionSummary[]>("GET", "/api/sessions"),
  session: (id: string) => req<Session>("GET", `/api/sessions/${id}`),
  createSession: (model: string, project?: string) => req<Session>("POST", "/api/sessions", { model, project: project || undefined }),
  moveSession: (id: string, project: string | null) => req<Session>("PUT", `/api/sessions/${id}`, { project }),
  projects: () => req<Project[]>("GET", "/api/projects"),
  project: (id: string) => req<Project & { files: { name: string; size: number; updatedAt: string }[] }>("GET", `/api/projects/${id}`),
  createProject: (name: string, instructions = "") => req<Project>("POST", "/api/projects", { name, instructions }),
  updateProject: (id: string, patch: { name?: string; instructions?: string }) => req<Project>("PUT", `/api/projects/${id}`, patch),
  deleteProject: (id: string) => req<{ ok: true }>("DELETE", `/api/projects/${id}`),
  async addProjectFile(id: string, file: File) {
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return req<{ name: string; size: number; updatedAt: string }[]>("POST", `/api/projects/${id}/files`, { name: file.name, data: btoa(bin) });
  },
  removeProjectFile: (id: string, name: string) => req<{ name: string; size: number; updatedAt: string }[]>("DELETE", `/api/projects/${id}/files/${encodeURIComponent(name)}`),
  deleteSession: (id: string) => req<{ ok: true }>("DELETE", `/api/sessions/${id}`),
  renameSession: (id: string, title: string) => req<Session>("PUT", `/api/sessions/${id}`, { title }),
  pinSession: (id: string, pinned: boolean) => req<Session>("PUT", `/api/sessions/${id}`, { pinned }),
  truncate: (id: string, keep: number) => req<Session>("POST", `/api/sessions/${id}/truncate`, { keep }),
  schedules: () => req<ScheduledTask[]>("GET", "/api/schedules"),
  addSchedule: (t: { name: string; prompt: string; schedule: string; allowTools?: string[]; model?: string }) => req<ScheduledTask>("POST", "/api/schedules", t),
  updateSchedule: (id: string, patch: Partial<ScheduledTask>) => req<ScheduledTask>("PUT", `/api/schedules/${id}`, patch),
  deleteSchedule: (id: string) => req<{ ok: true }>("DELETE", `/api/schedules/${id}`),
  runSchedule: (id: string) => req<{ ok: true }>("POST", `/api/schedules/${id}/run`),
  checkSchedule: (schedule: string) => req<{ ok: boolean; when?: string; next?: string[]; error?: string }>("PUT", "/api/schedules", { schedule }),
  notes: () => req<{ text: string; file: string }>("GET", "/api/notes"),
  saveNotes: (text: string) => req<{ ok: true }>("PUT", "/api/notes", { text }),
  /** Background events (scheduled runs). Reconnects on its own; returns a stop function. */
  events(onEvent: (e: BackgroundEvent) => void): () => void {
    let stop = false;
    let ctl: AbortController | undefined;
    (async () => {
      while (!stop) {
        try {
          ctl = new AbortController();
          const res = await fetch(`${base}/api/events`, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: ctl.signal });
          const reader = res.body!.getReader();
          const dec = new TextDecoder();
          let buf = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n\n")) >= 0) {
              const line = buf.slice(0, i).split("\n").find((l) => l.startsWith("data: "));
              buf = buf.slice(i + 2);
              if (line) onEvent(JSON.parse(line.slice(6)));
            }
          }
        } catch {
          /* engine restarting */
        }
        if (!stop) await new Promise((r) => setTimeout(r, 3000));
      }
    })();
    return () => {
      stop = true;
      ctl?.abort();
    };
  },
  stop: (id: string) => req<{ ok: true }>("POST", `/api/sessions/${id}/stop`),
  skills: () => req<SkillInfo[]>("GET", "/api/skills"),
  skill: (name: string) => req<SkillInfo>("GET", `/api/skills/${encodeURIComponent(name)}`),
  createSkill: (s: { name: string; description: string; body: string }) => req<SkillInfo[]>("POST", "/api/skills", s),
  updateSkill: (name: string, patch: Partial<Pick<SkillInfo, "enabled" | "description" | "body">>) =>
    req<SkillInfo[]>("PUT", `/api/skills/${encodeURIComponent(name)}`, patch),
  deleteSkill: (name: string) => req<SkillInfo[]>("DELETE", `/api/skills/${encodeURIComponent(name)}`),
  memory: () => req<{ text: string; items: string[] }>("GET", "/api/memory"),
  saveMemory: (text: string) => req<{ text: string; items: string[] }>("PUT", "/api/memory", { text }),
  audit: (session?: string, limit = 300) => req<AuditEntry[]>("GET", `/api/audit?limit=${limit}${session ? `&session=${session}` : ""}`),
  /** Upload a file into the workspace's attachments/ folder; returns its workspace path. */
  async upload(file: File): Promise<string> {
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return (await req<{ path: string }>("POST", "/api/files", { name: file.name, data: btoa(bin) })).path;
  },
  preview: (path: string, since?: number) => req<Preview | { unchanged: true; mtime: number }>("GET", `/api/preview?path=${encodeURIComponent(path)}${since ? `&since=${since}` : ""}`),
  /** Full URL of a workspace file for an iframe or image (the preview route has its own token). */
  rawUrl: (raw: string) => base + raw,
  open: (path: string, reveal = false) => req<{ ok: true }>("POST", "/api/open", { path, reveal }),
  search: (q: string) => req<(SessionSummary & { snippet?: string })[]>("GET", `/api/search?q=${encodeURIComponent(q)}`),
  changes: (id: string) => req<FileChange[]>("GET", `/api/sessions/${id}/changes`),
  change: (id: string, path: string) => req<{ path: string; existedBefore: boolean; exists: boolean; diff?: DiffLine[] }>("GET", `/api/sessions/${id}/changes?path=${encodeURIComponent(path)}`),
  undo: (id: string, path?: string) => req<{ restored: string[]; changes: FileChange[] }>("POST", `/api/sessions/${id}/undo`, { path }),
  artifacts: (id: string) => req<ArtifactSummary[]>("GET", `/api/sessions/${id}/artifacts`),
  artifact: (id: string, aid: string) => req<Artifact>("GET", `/api/sessions/${id}/artifacts/${aid}`),
  saveArtifact: (id: string, aid: string, version?: number) => req<{ path: string }>("POST", `/api/sessions/${id}/artifacts/${aid}/save`, { version }),
  exportChat: (id: string) => req<{ path: string }>("POST", `/api/sessions/${id}/export`),
  detectConnectors: (email?: string) => req<{ drive: DriveRoot[]; email?: { imapHost?: string; smtpHost?: string } }>("GET", `/api/connectors/detect${email ? `?email=${encodeURIComponent(email)}` : ""}`),
  testConnector: (name: string, settings?: unknown, password?: string) => req<{ ok: boolean; message: string }>("POST", "/api/connectors/test", { name, settings, password }),
  voice: () => req<VoiceStatus>("GET", "/api/voice"),
  speak: (text: string) => req<{ ok: true }>("POST", "/api/voice/speak", { text }),
  stopSpeaking: () => req<{ ok: true }>("POST", "/api/voice/stop"),
  transcribe: (data: string) => req<{ text: string }>("POST", "/api/voice/transcribe", { data }),
  downloadVoiceModel: (name: string) => req<{ download: VoiceStatus["download"] }>("POST", "/api/voice/model", { name }),
  sharing: () => req<SharingState>("GET", "/api/sharing"),
  teamCode: () => req<{ code: string }>("POST", "/api/sharing/code"),
  share: (kind: ShelfItem["kind"], ref: string) => req<ShelfItem>("POST", "/api/sharing/share", { kind, ref }),
  unshare: (id: string) => req<ShelfItem[]>("DELETE", `/api/sharing/shelf/${id}`),
  peerShelf: (peer: string) => req<{ name: string; items: ShelfItem[] }>("GET", `/api/sharing/peers/${encodeURIComponent(peer)}`),
  importShared: (peer: string, id: string) => req<{ kind: string; name: string; session?: string }>("POST", "/api/sharing/import", { peer, id }),
  approve: (callId: string, approve: boolean) => req<{ ok: true }>("POST", `/api/approvals/${callId}`, { approve }),

  /** Send a message and stream agent events (SSE over fetch). */
  async send(id: string, text: string, model: string, onEvent: (e: AgentEvent) => void, files: string[] = []): Promise<void> {
    const res = await fetch(`${base}/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ text, model, files }),
    });
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error ?? `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const line = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (line) onEvent(JSON.parse(line.slice(6)));
      }
    }
  },
};
