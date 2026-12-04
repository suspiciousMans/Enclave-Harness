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
  agent?: string;
  thinking?: ThinkingLevel;
}
export interface Project {
  id: string;
  name: string;
  instructions: string;
  /** Working folder: opening the project switches to it. */
  folder?: string;
  /** False = sealed: the project does not see what the assistant remembers about the person. */
  globalMemory?: boolean;
  memories?: number;
  updatedAt: string;
  files: number | { name: string; size: number; updatedAt: string }[];
  chats?: number;
}
export interface GoalStep {
  step: string;
  status: "pending" | "in_progress" | "done";
}
export interface Goal {
  text: string;
  criteria: string[];
  status: "active" | "done" | "blocked" | "stopped" | "limit";
  steps: GoalStep[];
  round: number;
  maxRounds: number;
  maxMinutes: number;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  summary?: string;
  blocker?: string;
  checks: { at: string; ok: boolean; text: string }[];
}
export interface ProjectMemory {
  entries: { id: string; text: string; source: "user" | "assistant" | "learned"; at: string }[];
  globalMemory: boolean;
}
export interface PlanDraft {
  goal: string;
  markdown: string;
  steps: GoalStep[];
  status: "drafting" | "review" | "approved";
  createdAt: string;
  createdMsg?: number;
  approvedAt?: string;
  approvedMsg?: number;
  artifactId?: string;
}
export interface Session extends SessionSummary {
  goal?: Goal;
  plan?: PlanDraft;
  lastCompaction?: { cut: number; summary: string; at: string; tokensAfter?: number };
  /** Prompt-size estimate at load, so the context meter is useful before the next run. */
  context?: number;
  /** True when `context` is a transcript-only estimate, not a provider-reported count. */
  contextApprox?: boolean;
  /** The effective keep-turns value the engine uses, so the meter can tell when a chat is too short. */
  compactKeepTurns?: number;
  /** True when a manual compaction can cut this chat without touching its newest turns. */
  canCompact?: boolean;
  messages: Message[];
}
export interface Timeline {
  turns: { keep: number; title: string; files: string[] }[];
}
export interface ModelInfo {
  id: string;
  /** The pseudo-model "Auto": smart routing picks between the small and the large model. */
  auto?: boolean;
  provider: string;
  label?: string;
  local?: boolean;
  ref: string;
  price?: { input: number; output: number };
  priceLabel?: string;
  context?: number;
  speed?: { firstTokenMs?: number; tokensPerSec?: number; runs: number };
}
export interface FolderListing {
  path: string;
  parent?: string;
  places: { name: string; path: string }[];
  folders: { name: string; path: string; allowed: boolean }[];
}
export interface TreeEntry {
  name: string;
  path: string;
  dir: boolean;
  size?: number;
  mtime?: number;
}
export interface Info {
  version?: string;
  routing?: RoutingView;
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
    updates?: boolean;
  };
}
export interface Config {
  thinking?: ThinkingLevel;
  animation?: AnimationStyle;
  updates?: { check?: boolean; repo?: string };
  guard?: { enabled?: boolean; maxNudges?: number };
  subagents?: { enabled?: boolean; maxParallel?: number; maxPerRun?: number; maxDepth?: number; maxTurns?: number; maxMinutes?: number; maxCostUsd?: number; maxTotalCostUsd?: number };
  context?: { window?: number; compactAt?: number; keepTurns?: number; auto?: boolean } | false;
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
  kind: "skill" | "template" | "chat" | "agent" | "workflow";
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
export interface RoutingView {
  /** On and usable: smart routing is switched on and a small and a large model exist. */
  enabled: boolean;
  wanted: boolean;
  small?: string;
  large?: string;
  settings: { enabled?: boolean; small?: string; large?: string; cloud?: boolean };
}
export interface UsageSummary {
  days: number;
  totals: { calls: number; inputTokens: number; outputTokens: number; cost: number; unpriced: number; localTokens: number; saved: number };
  byDay: { date: string; cost: number; tokens: number; localTokens: number }[];
  byModel: { model: string; local: boolean; calls: number; inputTokens: number; outputTokens: number; cost: number; priced: boolean }[];
  routed: { small: number; large: number; manual: number };
  routing: RoutingView;
}
export interface GitFile {
  path: string;
  status: "M" | "A" | "D" | "R" | "?" | "U";
  staged: boolean;
  unstaged: boolean;
  from?: string;
}
export interface GitCommit {
  hash: string;
  subject: string;
  author: string;
  date: string;
  local: boolean;
}
export interface GitState {
  repo: boolean;
  installed: boolean;
  root?: string;
  branch?: string;
  detached?: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  files: GitFile[];
  branches: string[];
  log: GitCommit[];
}
export interface MemoryEntry {
  id: string;
  text: string;
  scope: "global" | "folder";
  folder?: string;
  source: "user" | "assistant" | "learned";
  at: string;
}
export interface MemoryState {
  text: string;
  items: string[];
  entries: MemoryEntry[];
  workspace: string;
  auto: boolean;
}

export interface CatalogField {
  key: string;
  label: string;
  as: "arg" | "env" | "header";
  placeholder?: string;
  secret?: boolean;
  optional?: boolean;
}
export interface CatalogEntry {
  id: string;
  name: string;
  category: string;
  description: string;
  runner: "npx" | "uvx";
  fields: CatalogField[];
  policy: "ask" | "allow";
  note?: string;
}
export interface McpServerView {
  name: string;
  config: McpServer;
  source: "user" | "template";
  status: "on" | "off" | "error";
  error?: string;
  tools: { name: string; description: string; policy: ToolPolicy }[];
}
export interface McpState {
  catalog: CatalogEntry[];
  servers: McpServerView[];
}

export interface McpServer {
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  policy?: "allow" | "ask" | "deny";
  disabled?: boolean;
  catalog?: string;
  tools?: Record<string, ToolPolicy>;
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
export type FleetState = "healthy" | "degraded" | "offline" | "locked" | "wiped" | "waiting";
export type FleetAction = "lock" | "unlock" | "wipe";
export interface FleetGpu {
  name: string;
  vramTotalMB: number;
  vramUsedMB: number;
  tempC?: number;
  utilPct?: number;
}
export interface FleetPolicy {
  pack: string;
  passed: number;
  total: number;
  failed?: string[];
}
export interface FleetHealth {
  uptimeSec: number;
  cpus: number;
  load1: number;
  memTotalMB: number;
  memAvailMB: number;
  diskTotalGB: number;
  diskFreeGB: number;
  tempC?: number;
  gpus?: FleetGpu[];
  gatewayOk: boolean;
  modelOk: boolean;
  model?: string;
  policy?: FleetPolicy;
  lastBackup?: string;
}
export interface FleetSample {
  t: string;
  load: number;
  mem: number;
  disk: number;
  vram?: number;
}
export interface FleetCommand {
  id: string;
  action: FleetAction;
  message?: string;
  issued: string;
  by?: string;
}
export interface FleetCommandResult {
  id: string;
  action: FleetAction;
  ok: boolean;
  detail?: string;
  time: string;
}
export interface FleetHeartbeat {
  deviceId?: string;
  hostname: string;
  client: string;
  bootedImage: string;
  stagedImage?: string;
  hardware: Record<string, string>;
  failedUnits: string[];
  services: Record<string, string>;
  agentVersion: string;
  time: string;
  health?: FleetHealth;
  locked?: boolean;
  lockReason?: string;
}
export interface FleetDevice {
  id: string;
  client: string;
  channel: string;
  pinnedImage?: string;
  enrolled: string;
  lastSeen: string;
  last: FleetHeartbeat;
  auditEntries: number;
  history: FleetSample[];
  pendingCommands: FleetCommand[];
  commandLog: FleetCommandResult[];
  wiped?: boolean;
  wipedAt?: string;
}
export interface FleetChannel {
  name: string;
  image: string;
  previousImage?: string;
  percent: number;
}
export interface FleetRow {
  id: string;
  client: string;
  hostname: string;
  lastSeen: string;
  health?: FleetHealth;
  staged: boolean;
  state: FleetState;
  reasons: string[];
}
export interface FleetAgentStatus {
  listening: boolean;
  enabled: boolean;
  port: number;
  error?: string;
  addresses: string[];
}

export interface FleetOverview {
  now: string;
  demo: boolean;
  file: string;
  machines: number;
  clients: string[];
  states: FleetState[];
  counts: Record<FleetState, number>;
  updating: number;
  rows: FleetRow[];
  channels: FleetChannel[];
  error?: string;
}
export interface FleetDetail {
  device: FleetDevice;
  state: FleetState;
  reasons: string[];
  demo: boolean;
  queued?: FleetCommand;
  error?: string;
}
export type BackgroundEvent =
  | { type: "task_started"; task: { id: string; name: string }; session: string }
  | { type: "task_done"; task: { id: string; name: string }; session: string; ok: boolean; summary: string }
  | { type: "workflow_run"; run: RunBrief }
  | { type: "notify"; title: string; text: string }
  | { type: "workflow_trigger_error"; text: string };
export interface SkillInfo {
  name: string;
  description: string;
  category?: string;
  source: "starter" | "template" | "user" | "workspace";
  /** Yours, and replaces a skill that ships with the app; deleting it restores the original. */
  overrides?: boolean;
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
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown>; sub?: string }
  | { type: "approval_required"; id: string; name: string; input: Record<string, unknown>; change?: ProposedChange; sub?: string }
  | { type: "tool_result"; id: string; name: string; content: string; isError: boolean; sub?: string }
  | { type: "subagent"; id: string; phase: "start" | "progress" | "end"; kind?: string; label?: string; task?: string; queued?: boolean; turns?: number; status?: "done" | "stopped" | "error" | "limit"; ms?: number }
  | { type: "message"; message: Message }
  | { type: "plan"; steps: PlanStep[] }
  | { type: "plan_ready"; plan: PlanDraft }
  | { type: "hook"; event: string; phase: "start" | "end"; ok?: boolean; decision?: "allow" | "deny" | "ask"; reason?: string; ms?: number; tool?: string }
  | { type: "compaction"; from: number; to: number; tokensBefore: number; tokensAfter: number; summary?: string }
  | { type: "goal"; goal: Goal }
  | { type: "artifact"; artifact: ArtifactSummary }
  | { type: "usage"; inputTokens?: number; outputTokens?: number; sub?: string }
  | { type: "done"; stopReason: string }
  | { type: "notice"; text: string }
  | { type: "guard"; kind: string; text: string }
  | { type: "agent_call"; agent: string; name: string; phase: "start" | "end" }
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

export type PermissionLevel = "readonly" | "ask" | "edits" | "trusted" | "full";
export interface PermissionView {
  level: PermissionLevel;
  hasPassword: boolean;
  levels: { id: PermissionLevel; label: string; text: string; locked: boolean }[];
}

export const api = {
  info: () => req<Info>("GET", "/api/info"),
  templates: () => req<{ id: string; name: string; description?: string }[]>("GET", "/api/templates"),
  switchTemplate: (id: string) => req<Info>("POST", "/api/templates", { id }),
  config: () => req<Config>("GET", "/api/config"),
  saveConfig: (c: Config) => req<{ ok: true }>("PUT", "/api/config", c),
  sessions: () => req<SessionSummary[]>("GET", "/api/sessions"),
  session: (id: string) => req<Session>("GET", `/api/sessions/${id}`),
  createSession: (model: string, project?: string, agent?: string, thinking?: ThinkingLevel) =>
    req<Session>("POST", "/api/sessions", { model, project: project || undefined, agent: agent || undefined, thinking }),
  notices: (model?: string) => req<{ version: string; notices: Notice[] }>("GET", `/api/notices${model ? `?model=${encodeURIComponent(model)}` : ""}`),
  dismissNotice: (id: string) => req<{ ok: true }>("POST", "/api/notices/dismiss", { id }),
  checkUpdates: () => req<{ version: string; available: { version: string; url: string } | null; enabled: boolean }>("POST", "/api/notices/check"),
  agents: () => req<AgentDef[]>("GET", "/api/agents"),
  agentStarters: () => req<AgentDraft[]>("GET", "/api/agents/starters"),
  createAgent: (raw: AgentDraft & { starter?: number }) => req<AgentDef>("POST", "/api/agents", raw),
  agent: (id: string) => req<AgentDetail & { memory: AgentDef["memory"] }>("GET", `/api/agents/${id}`),
  updateAgent: (id: string, patch: AgentDraft) => req<AgentDef>("PUT", `/api/agents/${id}`, patch),
  deleteAgent: (id: string) => req<{ ok: true }>("DELETE", `/api/agents/${id}`),
  duplicateAgent: (id: string) => req<AgentDef>("POST", `/api/agents/${id}/duplicate`),
  restoreAgent: (id: string, version: number) => req<AgentDef>("POST", `/api/agents/${id}/restore`, { version }),
  exportAgent: (id: string) => req<unknown>("GET", `/api/agents/${id}/export`),
  importAgent: (bundle: unknown) => req<AgentDef>("POST", "/api/agents/import", bundle),
  clearAgentMemory: (id: string) => req<{ ok: true }>("DELETE", `/api/agents/${id}/memory`),
  async addAgentFile(id: string, file: File) {
    const data = await fileToBase64(file);
    return req<{ name: string }>("POST", `/api/agents/${id}/files`, { name: file.name, data });
  },
  removeAgentFile: (id: string, name: string) => req<unknown>("DELETE", `/api/agents/${id}/files/${encodeURIComponent(name)}`),
  workflows: () => req<Workflow[]>("GET", "/api/workflows"),
  workflowStarters: () => req<Partial<Workflow>[]>("GET", "/api/workflows/starters"),
  createWorkflow: (raw: Partial<Workflow> & { starter?: number }) => req<Workflow>("POST", "/api/workflows", raw),
  updateWorkflow: (id: string, patch: Partial<Workflow>) => req<Workflow>("PUT", `/api/workflows/${id}`, patch),
  deleteWorkflow: (id: string) => req<{ ok: true }>("DELETE", `/api/workflows/${id}`),
  runWorkflow: (id: string, inputs: Record<string, string>) => req<WorkflowRun>("POST", `/api/workflows/${id}/run`, { inputs }),
  workflowRuns: (id: string) => req<RunBrief[]>("GET", `/api/workflows/${id}/runs`),
  allRuns: () => req<RunBrief[]>("GET", "/api/workflows/runs"),
  workflowRun: (id: string, run: string) => req<WorkflowRun>("GET", `/api/workflows/${id}/runs/${run}`),
  answerRun: (id: string, run: string, ok: boolean) => req<{ ok: true }>("POST", `/api/workflows/${id}/runs/${run}/answer`, { ok }),
  stopRun: (id: string, run: string) => req<{ ok: boolean }>("POST", `/api/workflows/${id}/runs/${run}/stop`),
  rerun: (id: string, run: string) => req<WorkflowRun>("POST", `/api/workflows/${id}/runs/${run}/rerun`),
  exportWorkflow: (id: string) => req<unknown>("GET", `/api/workflows/${id}/export`),
  importWorkflow: (bundle: unknown) => req<Workflow>("POST", "/api/workflows/import", bundle),
  moveSession: (id: string, project: string | null) => req<Session>("PUT", `/api/sessions/${id}`, { project }),
  projects: () => req<Project[]>("GET", "/api/projects"),
  project: (id: string) => req<Project & { files: { name: string; size: number; updatedAt: string }[] }>("GET", `/api/projects/${id}`),
  createProject: (name: string, instructions = "", folder?: string) => req<Project>("POST", "/api/projects", { name, instructions, folder }),
  updateProject: (id: string, patch: { name?: string; instructions?: string; folder?: string | null; globalMemory?: boolean }) => req<Project>("PUT", `/api/projects/${id}`, patch),
  projectMemory: (id: string) => req<ProjectMemory>("GET", `/api/projects/${id}/memory`),
  addProjectMemory: (id: string, text: string) => req<ProjectMemory>("POST", `/api/projects/${id}/memory`, { text }),
  updateProjectMemory: (id: string, entry: string, text: string) => req<ProjectMemory>("PUT", `/api/projects/${id}/memory/${encodeURIComponent(entry)}`, { text }),
  deleteProjectMemory: (id: string, entry: string) => req<ProjectMemory>("DELETE", `/api/projects/${id}/memory/${encodeURIComponent(entry)}`),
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
  hooks: () =>
    req<{ hooks: { event: string; type?: string; command?: string; url?: string; tools?: string[]; timeoutMs?: number }[]; file: string; failures: AuditEntry[] }>(
      "GET",
      "/api/hooks",
    ),
  sendPlan: (id: string, text: string, model: string, onEvent: (e: AgentEvent) => void, files: string[] = [], thinking?: ThinkingLevel) =>
    stream(`/api/sessions/${id}/plan`, { text, model, files, thinking }, onEvent),
  approvePlan: (id: string) => req<Session>("POST", `/api/sessions/${id}/plan/approve`, {}),
  editPlan: (id: string, markdown: string, steps: PlanStep[]) => req<Session>("PATCH", `/api/sessions/${id}/plan`, { markdown, steps }),
  discardPlan: (id: string) => req<{ ok: true }>("DELETE", `/api/sessions/${id}/plan`),
  rewind: (id: string, keep: number, files = true, artifacts = true) =>
    req<{ session: Session; files: string[]; warnings: string[]; artifacts: number }>("POST", `/api/sessions/${id}/rewind`, { keep, files, artifacts }),
  compact: (id: string, keepTurns?: number) =>
    req<{ compaction: { cut: number; summary: string; tokensBefore: number; tokensAfter: number }; session: Session }>("POST", `/api/sessions/${id}/compact`, { keepTurns }),
  timeline: (id: string) => req<Timeline>("GET", `/api/sessions/${id}/timeline`),
  fleet: () => req<FleetOverview>("GET", "/api/fleet"),
  fleetDevice: (id: string) => req<FleetDetail>("GET", `/api/fleet/devices/${encodeURIComponent(id)}`),
  fleetCommand: (id: string, action: FleetAction, message?: string, confirm?: string) =>
    req<FleetDetail>("POST", `/api/fleet/devices/${encodeURIComponent(id)}/command`, { action, message, confirm }),
  fleetAgent: () => req<FleetAgentStatus>("GET", "/api/fleet/agent"),
  setFleetAgent: (enabled: boolean, port?: number) => req<FleetAgentStatus>("POST", "/api/fleet/agent", { enabled, port }),
  fleetEnrollToken: (client: string) => req<{ token: string }>("POST", "/api/fleet/enroll-token", { client }),
  seedFleetDemo: () => req<FleetOverview>("POST", "/api/fleet/demo"),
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
  btw: (id: string, question: string, model?: string) => req<{ answer: string; running: boolean }>("POST", `/api/sessions/${id}/btw`, { question, model }),
  stop: (id: string) => req<{ ok: true }>("POST", `/api/sessions/${id}/stop`),
  permissions: () => req<PermissionView>("GET", "/api/permissions"),
  setPermission: (level: PermissionLevel, password?: string) => req<PermissionView>("POST", "/api/permissions", { level, password }),
  setPermissionPassword: (next: string, current?: string) => req<PermissionView>("POST", "/api/permissions/password", { next, current }),
  clearPermissionPassword: (current?: string) => req<PermissionView>("DELETE", "/api/permissions/password", { current }),
  stopSubagent: (id: string, sub: string) => req<{ ok: boolean }>("POST", `/api/sessions/${id}/stop-subagent`, { id: sub }),
  skills: () => req<SkillInfo[]>("GET", "/api/skills"),
  skill: (name: string) => req<SkillInfo>("GET", `/api/skills/${encodeURIComponent(name)}`),
  createSkill: (s: { name: string; description: string; body: string }) => req<SkillInfo[]>("POST", "/api/skills", s),
  updateSkill: (name: string, patch: Partial<Pick<SkillInfo, "enabled" | "description" | "body">>) =>
    req<SkillInfo[]>("PUT", `/api/skills/${encodeURIComponent(name)}`, patch),
  copySkill: (name: string, as?: string) => req<SkillInfo[]>("POST", `/api/skills/${encodeURIComponent(name)}/copy`, { name: as }),
  deleteSkill: (name: string) => req<SkillInfo[]>("DELETE", `/api/skills/${encodeURIComponent(name)}`),
  memory: () => req<MemoryState>("GET", "/api/memory"),
  saveMemory: (text: string) => req<MemoryState>("PUT", "/api/memory", { text }),
  addMemory: (text: string, scope: "global" | "folder") => req<MemoryState>("POST", "/api/memory", { text, scope }),
  editMemory: (id: string, patch: { text?: string; scope?: "global" | "folder" }) => req<MemoryState>("PATCH", `/api/memory/${id}`, patch),
  removeMemory: (id: string) => req<MemoryState>("DELETE", `/api/memory/${id}`),
  clearMemory: () => req<MemoryState>("DELETE", "/api/memory"),
  memoryAuto: (on: boolean) => req<MemoryState>("PATCH", "/api/memory/auto", { on }),
  mcp: () => req<McpState>("GET", "/api/mcp"),
  testMcp: (b: { catalog?: { id: string; values: Record<string, string> }; config?: McpServer; name?: string }) => req<{ ok: boolean; tools?: { name: string; description: string }[]; error?: string }>("POST", "/api/mcp/test", b),
  saveMcp: (name: string, b: { catalog?: { id: string; values: Record<string, string> }; config?: McpServer }) => req<McpState>("PUT", `/api/mcp/${encodeURIComponent(name)}`, b),
  patchMcp: (name: string, b: { disabled?: boolean; policy?: ToolPolicy; tool?: { name: string; policy: ToolPolicy } }) => req<McpState>("PATCH", `/api/mcp/${encodeURIComponent(name)}`, b),
  removeMcp: (name: string) => req<McpState>("DELETE", `/api/mcp/${encodeURIComponent(name)}`),
  usage: (days: number) => req<UsageSummary>("GET", `/api/usage?days=${days}`),
  setRouting: (r: { enabled: boolean; small?: string; large?: string; cloud?: boolean }) => req<RoutingView>("PUT", "/api/routing", r),
  git: () => req<GitState>("GET", "/api/git"),
  gitDiff: (path?: string) => req<{ lines: DiffLine[]; truncated: boolean }>("GET", `/api/git/diff${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  gitInit: () => req<GitState>("POST", "/api/git/init", {}),
  gitCommit: (message: string, paths?: string[]) => req<{ hash: string; state: GitState }>("POST", "/api/git/commit", { message, paths }),
  gitBranch: (name: string) => req<GitState>("POST", "/api/git/branch", { name }),
  gitSwitch: (name: string) => req<GitState>("POST", "/api/git/switch", { name }),
  gitDiscard: (path: string) => req<{ result: string; state: GitState }>("POST", "/api/git/discard", { path }),
  gitUndo: () => req<{ subject: string; state: GitState }>("POST", "/api/git/undo-commit", {}),
  gitMessage: (paths?: string[]) => req<{ text: string }>("POST", "/api/git/message", { paths }),
  gitReview: (paths?: string[]) => req<{ text: string }>("POST", "/api/git/review", { paths }),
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
  folders: (path?: string) => req<FolderListing>("GET", `/api/folders${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  tree: (path = "") => req<{ entries: TreeEntry[]; truncated: boolean }>("GET", `/api/tree${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  open: (path: string, reveal = false) => req<{ ok: true }>("POST", "/api/open", { path, reveal }),
  openHooks: () => req<{ ok: true }>("POST", "/api/hooks/open", {}),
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
  send: (id: string, text: string, model: string, onEvent: (e: AgentEvent) => void, files: string[] = [], thinking?: ThinkingLevel) =>
    stream(`/api/sessions/${id}/messages`, { text, model, files, thinking }, onEvent),
  /** Start goal mode: the assistant plans and works toward the goal on its own, streaming the same events. */
  sendGoal: (id: string, text: string, model: string, onEvent: (e: AgentEvent) => void, thinking?: ThinkingLevel) =>
    stream(`/api/sessions/${id}/goal`, { text, model, thinking }, onEvent),
  clearGoal: (id: string) => req<{ ok: true }>("DELETE", `/api/sessions/${id}/goal`),
};

/** POST and read the server-sent events of a run. */
async function stream(path: string, body: unknown, onEvent: (e: AgentEvent) => void): Promise<void> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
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
}

export type ThinkingLevel = "off" | "low" | "medium" | "high" | "max";
export const THINKING_LEVELS: ThinkingLevel[] = ["off", "low", "medium", "high", "max"];
export type AnimationStyle = "shred" | "ledger" | "seal" | "minimal";

export interface Notice {
  id: string;
  level: "update" | "new" | "warn" | "info";
  title: string;
  body?: string;
  action?: { label: string; url?: string; settings?: string };
  sticky?: boolean;
}

export type ToolPolicy = "allow" | "ask" | "deny";
export interface AgentDef {
  id: string;
  name: string;
  role: string;
  avatar: { glyph: string; color: string };
  persona: string;
  greeting?: string;
  starters?: string[];
  model?: string;
  fallbackModels?: string[];
  thinking?: ThinkingLevel;
  tools: { mode: "inherit" | "only"; policies: Record<string, ToolPolicy> };
  skills?: string[];
  connectors?: string[];
  mcp?: string[];
  memory: "own" | "shared" | "off";
  project?: string;
  style?: "auto" | "brief" | "detailed" | "bullets" | "formal" | "friendly";
  limits?: { maxTurns?: number; maxCostUsd?: number; maxMinutes?: number };
  canCall?: string[];
  tags?: string[];
  createdAt: string;
  updatedAt: string;
  version: number;
  files?: number;
}
export type AgentDraft = Partial<Omit<AgentDef, "id" | "createdAt" | "updatedAt" | "version">>;
export interface AgentDetail extends AgentDef {
  knowledge: { name: string; size: number; updatedAt: string }[];
  history: { version: number; updatedAt: string; name: string }[];
  memory: AgentDef["memory"];
  memoryText?: string;
}

export type StepKind = "agent" | "tool" | "branch" | "approval" | "save" | "notify";
export interface WorkflowStep {
  id: string;
  kind: StepKind;
  name?: string;
  agent?: string;
  prompt?: string;
  model?: string;
  tool?: string;
  input?: Record<string, unknown>;
  when?: { value: string; op: "contains" | "not_contains" | "equals" | "matches" | "empty" | "not_empty"; arg?: string };
  then?: string;
  else?: string;
  message?: string;
  path?: string;
  content?: string;
  append?: boolean;
}
export type WorkflowTrigger =
  | { kind: "manual" }
  | { kind: "schedule"; schedule: string }
  | { kind: "folder"; path: string; pattern?: string }
  | { kind: "email"; folder?: string; from?: string; subject?: string }
  | { kind: "hook"; token?: string };
export interface Workflow {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  trigger: WorkflowTrigger;
  inputs: { name: string; label?: string; default?: string; long?: boolean }[];
  steps: WorkflowStep[];
  layout?: Record<string, { x: number; y: number }>;
  createdAt: string;
  updatedAt: string;
  version: number;
  when?: string;
  lastRun?: RunBrief;
}
export type StepStatus = "pending" | "running" | "done" | "failed" | "skipped" | "waiting";
export interface RunBrief {
  id: string;
  workflow: string;
  name: string;
  status: "running" | "waiting" | "done" | "failed" | "stopped";
  trigger: { kind: string; detail?: string };
  startedAt: string;
  endedAt?: string;
  error?: string;
  pending?: { step: string; kind: "approval" | "tool"; message: string; tool?: string; input?: Record<string, unknown> };
  steps: { id: string; status: StepStatus; session?: string; error?: string; output?: string; startedAt?: string; endedAt?: string }[];
}
export interface WorkflowRun extends RunBrief {
  inputs: Record<string, string>;
  vars: Record<string, string>;
}

async function fileToBase64(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}
