import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The fleet dashboard, ported from Enclave OS.
 *
 * It reads and writes a small JSON registry of managed machines: what each box
 * last reported, how healthy that makes it, and the lock/wipe commands waiting
 * for its next check-in. The registry is local to this Harness install; the
 * Enclave OS fleet agent protocol and backup storage are not part of the port.
 */

export const FLEET_STATES = ["degraded", "offline", "locked", "waiting", "healthy", "wiped"] as const;
export type FleetState = (typeof FLEET_STATES)[number];

export const FLEET_ACTIONS = ["lock", "unlock", "wipe"] as const;
export type FleetAction = (typeof FLEET_ACTIONS)[number];

/** A box counts as offline after this long without a heartbeat. */
export const FLEET_OFFLINE_AFTER_MS = 15 * 60_000;
/** How far ahead of this machine's clock a heartbeat may be before it is treated as out of sync. */
export const FLEET_CLOCK_SKEW_MS = 5 * 60_000;
/** The Harness dashboard's own registry file, deliberately not Enclave OS fleetd's `fleet.json`. */
export const FLEET_REGISTRY_FILE = "fleet-dashboard.json";
/** 24 hours of samples at the default 5 minute cadence. */
const FLEET_HISTORY_LEN = 288;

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
  /** SHA-256 of the secret the agent was given at enrolment. Never sent to the app. */
  tokenHash?: string;
}

export interface FleetChannel {
  name: string;
  image: string;
  previousImage?: string;
  percent: number;
}

export interface FleetRegistry {
  version: 1;
  demo?: boolean;
  devices: Record<string, FleetDevice>;
  channels: Record<string, FleetChannel>;
  /** One-time enrolment tokens not yet used: SHA-256 of the token, to the client it enrols for. */
  enrollTokens?: Record<string, string>;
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

export interface FleetOverview {
  now: string;
  demo: boolean;
  machines: number;
  clients: string[];
  states: FleetState[];
  counts: Record<FleetState, number>;
  updating: number;
  rows: FleetRow[];
  channels: FleetChannel[];
  /** Set when the registry exists but could not be read; the UI must not treat it as empty. */
  error?: string;
}

export interface FleetDeviceView {
  device: FleetDevice;
  state: FleetState;
  reasons: string[];
  /** True when this machine belongs to the seeded demo fleet. */
  demo: boolean;
  /** Set when the registry could not be read; the machine shown may be stale. */
  error?: string;
}

const blankHeartbeat = (): FleetHeartbeat => ({
  hostname: "",
  client: "",
  bootedImage: "",
  hardware: {},
  failedUnits: [],
  services: {},
  agentVersion: "",
  time: "",
});

const defaultChannels = (): Record<string, FleetChannel> => ({
  stable: { name: "stable", image: "", percent: 100 },
  candidate: { name: "candidate", image: "", percent: 100 },
  edge: { name: "edge", image: "", percent: 100 },
});

const defaultRegistry = (): FleetRegistry => ({
  version: 1,
  devices: {},
  channels: defaultChannels(),
});

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const iso = (d: Date) => d.toISOString();
const at = (now: Date, ms: number) => iso(new Date(now.getTime() + ms));
const min = (n: number) => n * 60_000;
const hour = (n: number) => n * 3_600_000;
const day = (n: number) => n * 86_400_000;
const round1 = (n: number) => Math.round(n * 10) / 10;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** `%` used by a memory figure, 0 when the box did not report a total. */
function memUsedPct(h: FleetHealth): number {
  return h.memTotalMB > 0 ? (100 * (h.memTotalMB - h.memAvailMB)) / h.memTotalMB : 0;
}

/** `%` used on the /var filesystem, 0 when the box did not report a total. */
function diskUsedPct(h: FleetHealth): number {
  return h.diskTotalGB > 0 ? (100 * (h.diskTotalGB - h.diskFreeGB)) / h.diskTotalGB : 0;
}

/** `%` of all GPU memory in use, 0 when there are no GPUs. */
function vramUsedPct(h: FleetHealth): number {
  let total = 0;
  let used = 0;
  for (const g of h.gpus ?? []) {
    total += g.vramTotalMB;
    used += g.vramUsedMB;
  }
  return total > 0 ? (100 * used) / total : 0;
}

const sample = (h: FleetHealth, time: string): FleetSample => ({
  t: time,
  load: h.load1,
  mem: round1(memUsedPct(h)),
  disk: round1(diskUsedPct(h)),
  vram: round1(vramUsedPct(h)),
});

/**
 * The state shown on the dashboard, and why. This is the same ordering of
 * checks as Enclave OS: wiped, never seen, offline, locked, unhealthy, healthy.
 */
export function assessDevice(device: FleetDevice, now = new Date()): { state: FleetState; reasons: string[] } {
  if (device.wiped) {
    const when = device.wipedAt ? new Date(device.wipedAt) : undefined;
    return { state: "wiped", reasons: [when && !Number.isNaN(when.getTime()) ? `wiped ${when.toISOString().slice(0, 16).replace("T", " ")}` : "wiped"] };
  }
  if (!device.lastSeen || Number.isNaN(Date.parse(device.lastSeen))) return { state: "waiting", reasons: [] };
  const elapsed = now.getTime() - Date.parse(device.lastSeen);
  // A report from the future means the box's clock is wrong; it must not look freshly seen forever.
  if (elapsed < -FLEET_CLOCK_SKEW_MS) return { state: "offline", reasons: ["last report is dated in the future (machine clock out of sync)"] };
  if (elapsed > FLEET_OFFLINE_AFTER_MS) {
    const how = elapsed >= day(2) ? `${Math.floor(elapsed / day(1))} days` : elapsed >= hour(2) ? `${Math.floor(elapsed / hour(1))} hours` : `${Math.floor(elapsed / min(1))} min`;
    return { state: "offline", reasons: [`no report for ${how}`] };
  }
  if (device.last.locked) return { state: "locked", reasons: [device.last.lockReason ? `locked: ${device.last.lockReason}` : "locked"] };

  const why: string[] = [];
  if (device.last.failedUnits.length) why.push(`${device.last.failedUnits.length} failed unit(s): ${device.last.failedUnits.join(", ")}`);
  const h = device.last.health;
  if (h) {
    if (!h.gatewayOk) why.push("gateway not answering");
    if (!h.modelOk) why.push("local model not answering");
    if (h.diskTotalGB > 0 && h.diskFreeGB / h.diskTotalGB < 0.1) why.push("disk over 90% full");
    if (h.memTotalMB > 0 && h.memAvailMB / h.memTotalMB < 0.05) why.push("memory nearly exhausted");
    if ((h.tempC ?? 0) >= 90) why.push(`running hot (${Math.round(h.tempC ?? 0)} C)`);
    for (const g of h.gpus ?? []) if ((g.tempC ?? 0) >= 90) why.push(`GPU running hot (${Math.round(g.tempC ?? 0)} C)`);
    const p = h.policy;
    if (p && p.passed < p.total) why.push(`policy ${p.pack}: ${p.failed?.length ? p.failed.join(", ") : `${p.passed} of ${p.total} checks pass`}`);
  }
  return why.length ? { state: "degraded", reasons: why } : { state: "healthy", reasons: [] };
}

const stateRank = new Map<FleetState, number>(FLEET_STATES.map((s, i) => [s, i]));

/** The overview page's data: counts, filters, rows and release channels. */
export function fleetOverview(registry: FleetRegistry, now = new Date()): FleetOverview {
  const counts: Record<FleetState, number> = { healthy: 0, degraded: 0, offline: 0, locked: 0, wiped: 0, waiting: 0 };
  const clients = new Set<string>();
  const rows: FleetRow[] = [];
  let updating = 0;
  const devices = Object.values(registry.devices).sort((a, b) => `${a.client}\0${a.id}`.localeCompare(`${b.client}\0${b.id}`));
  for (const device of devices) {
    const { state, reasons } = assessDevice(device, now);
    counts[state]++;
    clients.add(device.client);
    if (device.last.stagedImage) updating++;
    rows.push({
      id: device.id,
      client: device.client,
      hostname: device.last.hostname,
      lastSeen: device.lastSeen,
      health: device.last.health,
      staged: !!device.last.stagedImage,
      state,
      reasons,
    });
  }
  rows.sort((a, b) => (stateRank.get(a.state) ?? 99) - (stateRank.get(b.state) ?? 99));
  return {
    now: iso(now),
    demo: !!registry.demo,
    machines: devices.length,
    clients: [...clients].filter(Boolean).sort(),
    states: FLEET_STATES.filter((s) => counts[s] > 0),
    counts,
    updating,
    rows,
    channels: Object.values(registry.channels).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

function fleetDeviceView(device: FleetDevice, now = new Date(), demo = false): FleetDeviceView {
  const { state, reasons } = assessDevice(device, now);
  return { device, state, reasons, demo };
}

const num = (value: unknown, fallback = 0): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const text = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
const mapOfStrings = (value: unknown): Record<string, string> =>
  value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
const dangerousKey = (key: string) => key === "__proto__" || key === "constructor" || key === "prototype";

/**
 * Enclave OS fleetd stores its own snake_case state in `fleet.json`. The Harness
 * dashboard uses a separate file, but a copied or mis-pointed store must never
 * be displayed as waiting machines or overwritten by a dashboard command.
 */
function looksLikeFleetdStore(raw: Record<string, unknown>): boolean {
  if (Object.hasOwn(raw, "enroll_tokens") || Object.hasOwn(raw, "window")) return true;
  const devices = raw.devices;
  if (!devices || typeof devices !== "object" || Array.isArray(devices)) return false;
  return Object.values(devices).some(
    (d) => !!d && typeof d === "object" && (Object.hasOwn(d, "token_hash") || Object.hasOwn(d, "last_seen") || Object.hasOwn(d, "last_heartbeat")),
  );
}

function normalizeHealth(raw: unknown): FleetHealth | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const h = raw as Record<string, unknown>;
  const gpus: FleetGpu[] = Array.isArray(h.gpus)
    ? h.gpus
        .filter((g): g is Record<string, unknown> => !!g && typeof g === "object")
        .map((g) => ({
          name: text(g.name, "GPU"),
          vramTotalMB: num(g.vramTotalMB),
          vramUsedMB: num(g.vramUsedMB),
          ...(num(g.tempC) ? { tempC: num(g.tempC) } : {}),
          ...(num(g.utilPct) ? { utilPct: num(g.utilPct) } : {}),
        }))
    : [];
  const p = h.policy && typeof h.policy === "object" ? (h.policy as Record<string, unknown>) : undefined;
  return {
    uptimeSec: num(h.uptimeSec),
    cpus: num(h.cpus),
    load1: num(h.load1),
    memTotalMB: num(h.memTotalMB),
    memAvailMB: num(h.memAvailMB),
    diskTotalGB: num(h.diskTotalGB),
    diskFreeGB: num(h.diskFreeGB),
    ...(num(h.tempC) ? { tempC: num(h.tempC) } : {}),
    gpus,
    gatewayOk: h.gatewayOk === true,
    modelOk: h.modelOk === true,
    ...(typeof h.model === "string" && h.model ? { model: h.model } : {}),
    ...(p
      ? {
          policy: {
            pack: text(p.pack, "policy"),
            passed: num(p.passed),
            total: num(p.total),
            ...(strings(p.failed).length ? { failed: strings(p.failed) } : {}),
          },
        }
      : {}),
    ...(typeof h.lastBackup === "string" && h.lastBackup ? { lastBackup: h.lastBackup } : {}),
  };
}

function normalizeCommand(raw: unknown): FleetCommand | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const c = raw as Record<string, unknown>;
  if (!(FLEET_ACTIONS as readonly string[]).includes(text(c.action))) return undefined;
  return {
    id: text(c.id, "cmd-unknown"),
    action: text(c.action) as FleetAction,
    ...(typeof c.message === "string" && c.message ? { message: c.message } : {}),
    issued: text(c.issued),
    ...(typeof c.by === "string" && c.by ? { by: c.by } : {}),
  };
}

function normalizeResult(raw: unknown): FleetCommandResult | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const c = raw as Record<string, unknown>;
  if (!(FLEET_ACTIONS as readonly string[]).includes(text(c.action))) return undefined;
  return { id: text(c.id, "cmd-unknown"), action: text(c.action) as FleetAction, ok: c.ok === true, ...(typeof c.detail === "string" && c.detail ? { detail: c.detail } : {}), time: text(c.time) };
}

function normalize(device: FleetDevice): FleetDevice {
  const raw = device as unknown as Record<string, unknown>;
  const rawLast = raw.last && typeof raw.last === "object" ? (raw.last as Record<string, unknown>) : {};
  const hb: FleetHeartbeat = {
    ...blankHeartbeat(),
    deviceId: typeof rawLast.deviceId === "string" ? rawLast.deviceId : undefined,
    hostname: text(rawLast.hostname),
    client: text(rawLast.client),
    bootedImage: text(rawLast.bootedImage),
    stagedImage: typeof rawLast.stagedImage === "string" && rawLast.stagedImage ? rawLast.stagedImage : undefined,
    hardware: mapOfStrings(rawLast.hardware),
    failedUnits: strings(rawLast.failedUnits),
    services: mapOfStrings(rawLast.services),
    agentVersion: text(rawLast.agentVersion),
    time: text(rawLast.time),
    health: normalizeHealth(rawLast.health),
    locked: rawLast.locked === true,
    ...(typeof rawLast.lockReason === "string" && rawLast.lockReason ? { lockReason: rawLast.lockReason } : {}),
  };
  const history: FleetSample[] = Array.isArray(raw.history)
    ? raw.history
        .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
        .map((s) => ({ t: text(s.t), load: num(s.load), mem: num(s.mem), disk: num(s.disk), ...(num(s.vram) ? { vram: num(s.vram) } : {}) }))
    : [];
  const pendingCommands = Array.isArray(raw.pendingCommands) ? raw.pendingCommands.map(normalizeCommand).filter((c): c is FleetCommand => !!c) : [];
  const commandLog = Array.isArray(raw.commandLog) ? raw.commandLog.map(normalizeResult).filter((c): c is FleetCommandResult => !!c) : [];
  return {
    id: text(raw.id),
    client: text(raw.client),
    channel: text(raw.channel, "stable"),
    ...(typeof raw.pinnedImage === "string" && raw.pinnedImage ? { pinnedImage: raw.pinnedImage } : {}),
    enrolled: text(raw.enrolled),
    lastSeen: text(raw.lastSeen),
    last: hb,
    auditEntries: num(raw.auditEntries),
    history,
    pendingCommands,
    commandLog,
    wiped: raw.wiped === true,
    ...(typeof raw.wipedAt === "string" && raw.wipedAt ? { wipedAt: raw.wipedAt } : {}),
    ...(typeof raw.tokenHash === "string" && raw.tokenHash ? { tokenHash: raw.tokenHash } : {}),
  };
}

function normalizeRegistry(raw: Partial<FleetRegistry> | undefined): FleetRegistry {
  const out = defaultRegistry();
  if (!raw || typeof raw !== "object") return out;
  out.version = 1;
  out.demo = !!raw.demo;
  if (raw.enrollTokens && typeof raw.enrollTokens === "object" && !Array.isArray(raw.enrollTokens)) {
    const tokens = Object.fromEntries(Object.entries(raw.enrollTokens).filter((e): e is [string, string] => typeof e[1] === "string" && !dangerousKey(e[0])));
    if (Object.keys(tokens).length) out.enrollTokens = tokens;
  }
  for (const [name, c] of Object.entries(raw.channels ?? {})) {
    if (!c || typeof c !== "object" || dangerousKey(name)) continue;
    out.channels[name] = {
      name: text(c.name, name),
      image: text(c.image),
      previousImage: typeof c.previousImage === "string" && c.previousImage ? c.previousImage : undefined,
      percent: clamp(num(c.percent), 0, 100),
    };
  }
  for (const [id, d] of Object.entries(raw.devices ?? {})) {
    if (!d || typeof d !== "object" || dangerousKey(id)) continue;
    const device = normalize({ ...(d as FleetDevice), id: text((d as FleetDevice).id, id) || id });
    if (!dangerousKey(device.id)) out.devices[device.id] = device;
  }
  return out;
}

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** What an Enclave OS fleet agent asks for next: the lock/unlock/wipe commands waiting for it. */
export interface FleetDesired {
  commands: Array<{ id: string; action: FleetAction; message?: string; issued: string; by?: string }>;
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The agent's snake_case health block, as the dashboard stores it. */
function healthFromAgent(raw: unknown): FleetHealth | undefined {
  const h = rec(raw);
  if (!Object.keys(h).length) return undefined;
  const p = rec(h.policy);
  return normalizeHealth({
    uptimeSec: h.uptime_sec,
    cpus: h.cpus,
    load1: h.load1,
    memTotalMB: h.mem_total_mb,
    memAvailMB: h.mem_avail_mb,
    diskTotalGB: h.disk_total_gb,
    diskFreeGB: h.disk_free_gb,
    tempC: h.temp_c,
    gpus: Array.isArray(h.gpus)
      ? h.gpus.map((g) => {
          const x = rec(g);
          return { name: x.name, vramTotalMB: x.vram_total_mb, vramUsedMB: x.vram_used_mb, tempC: x.temp_c, utilPct: x.util_pct };
        })
      : [],
    gatewayOk: h.gateway_ok,
    modelOk: h.model_ok,
    model: h.model,
    policy: Object.keys(p).length ? p : undefined,
    lastBackup: h.last_backup && h.last_backup !== "0001-01-01T00:00:00Z" ? h.last_backup : undefined,
  });
}

/**
 * Enclave OS fleet agents run, and report, one lock/unlock/wipe command at a
 * time; this reads the results they send back with a heartbeat.
 */
function acksFromAgent(raw: unknown): FleetCommandResult[] {
  return (Array.isArray(raw) ? raw : []).map((a) => normalizeResult(a)).filter((a): a is FleetCommandResult => !!a);
}

/**
 * A small JSON-file registry. A fleet is hundreds of boxes, not millions, so a
 * single file with an atomic rename is enough; it is also easy to inspect.
 */
export class FleetStore {
  private reg: FleetRegistry = defaultRegistry();
  private loadError?: string;
  /** The bytes last read or written, so a save can refuse to clobber an external edit. */
  private lastRaw?: string;

  constructor(readonly file: string) {
    this.refresh();
  }

  /**
   * Read the registry again, so a machine copied in or edited by another tool
   * appears without restarting the engine. A file that exists but cannot be
   * read is reported and kept as it is; it is never replaced by an empty one.
   */
  private refresh() {
    try {
      if (!fs.statSync(this.file).isFile()) throw new Error("the registry is not a file");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        this.reg = defaultRegistry();
        this.loadError = undefined;
        this.lastRaw = undefined;
      } else {
        this.loadError = `${this.file}: ${(e as Error).message}`;
      }
      return;
    }
    try {
      const rawText = fs.readFileSync(this.file, "utf8");
      const raw = JSON.parse(rawText) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the registry is not a fleet JSON object");
      if (looksLikeFleetdStore(raw as Record<string, unknown>)) {
        throw new Error("this is an Enclave OS fleetd store, not a Harness dashboard registry; keep it for fleetd and use a separate data folder");
      }
      const shape = raw as Partial<FleetRegistry>;
      if (shape.devices !== undefined && (!shape.devices || typeof shape.devices !== "object" || Array.isArray(shape.devices))) throw new Error("devices must be an object");
      if (shape.channels !== undefined && (!shape.channels || typeof shape.channels !== "object" || Array.isArray(shape.channels))) throw new Error("channels must be an object");
      this.reg = normalizeRegistry(shape);
      this.loadError = undefined;
      this.lastRaw = rawText;
    } catch (e) {
      this.loadError = `${this.file}: ${(e as Error).message}`;
    }
  }

  private save(reg: FleetRegistry) {
    const serialized = JSON.stringify(reg, null, 2);
    // Optimistic check: an agent or another tool may have written the registry since this action read it.
    const current = fs.existsSync(this.file) ? fs.readFileSync(this.file, "utf8") : undefined;
    if (current !== this.lastRaw) throw new Error("the fleet registry changed while this action was being saved; refresh and try again");
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, serialized, { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      this.lastRaw = serialized;
    } catch (e) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* the original file is still the one that matters */
      }
      throw e;
    }
  }

  /** The registry's path, and the reason it could not be read if it could not. */
  get error(): string | undefined {
    return this.loadError;
  }

  private assertWritable() {
    if (this.loadError) throw new Error(`the fleet registry could not be read; fix or move ${this.file} first (${this.loadError})`);
  }

  get(id: string): FleetDevice | undefined {
    this.refresh();
    const d = Object.hasOwn(this.reg.devices, id) ? this.reg.devices[id] : undefined;
    if (!d) return undefined;
    const { tokenHash: _secret, ...open } = clone(d);
    return open;
  }

  overview(now = new Date()): FleetOverview {
    this.refresh();
    const view = fleetOverview(this.reg, now);
    return this.error ? { ...view, error: this.error } : view;
  }

  /** One machine, ready for its detail page. A registry read error travels with it. */
  view(id: string, now = new Date()): FleetDeviceView | undefined {
    const d = this.get(id);
    if (!d) return undefined;
    const view = fleetDeviceView(d, now, this.reg.demo);
    return this.error ? { ...view, error: this.error } : view;
  }

  /**
   * Fill an empty registry with six made-up machines, for trying the dashboard.
   * Mirrors `enclave-fleetd seed-demo`. A registry the demo created (its `demo`
   * flag) is replaced with a fresh set, so the boxes are seen just now again
   * after they drift offline; a registry without that flag, or one that also
   * holds a machine the demo did not create, is never replaced.
   */
  seedDemo(now = new Date()): FleetOverview {
    this.refresh();
    this.assertWritable();
    const existing = Object.keys(this.reg.devices);
    if (existing.length && !this.reg.demo) throw new Error("the fleet registry holds machines that are not the demo; demo data never overwrites them");
    const reg = defaultRegistry();
    reg.demo = true;
    const image = "ghcr.io/suspiciousmans/enclave-os-client-northside:2026-11-28";
    const previous = "ghcr.io/suspiciousmans/enclave-os-client-northside:2026-11-14";
    reg.channels.stable = { name: "stable", image, previousImage: previous, percent: 50 };

    type Box = {
      id: string;
      host: string;
      client: string;
      load: number;
      cpus: number;
      mem: number;
      avail: number;
      disk: number;
      free: number;
      temp: number;
      gpu?: FleetGpu;
      model: string;
      failed: string[];
      seenMin: number;
      locked?: string;
      staged?: boolean;
      policy: FleetPolicy;
    };
    const hip = (passed: number, total: number, failed?: string[]): FleetPolicy => ({ pack: "hipaa-lockdown", passed, total, failed });
    const boxes: Box[] = [
      { id: "dev-3f2a91c04b7e", host: "front-desk", client: "northside", load: 0.8, cpus: 16, mem: 65536, avail: 41200, disk: 1863, free: 1210, temp: 54, gpu: { name: "NVIDIA RTX 4090", vramTotalMB: 24564, vramUsedMB: 21100, tempC: 61, utilPct: 34 }, model: "qwen2.5-32b-instruct-q4_k_m.gguf", failed: [], seenMin: 2, staged: true, policy: hip(12, 12) },
      { id: "dev-a81c22d9e013", host: "records-room", client: "northside", load: 3.9, cpus: 8, mem: 32768, avail: 2100, disk: 931, free: 61, temp: 72, gpu: { name: "NVIDIA RTX 4060", vramTotalMB: 8188, vramUsedMB: 6900, tempC: 70, utilPct: 88 }, model: "qwen2.5-7b-instruct-q4_k_m.gguf", failed: ["enclave-backup.service"], seenMin: 4, policy: hip(11, 12, ["backup"]) },
      { id: "dev-77d0e5b6c2f1", host: "exam-2", client: "northside", load: 0, cpus: 8, mem: 16384, avail: 9000, disk: 476, free: 300, temp: 0, model: "", failed: [], seenMin: 3 * 24 * 60, policy: hip(12, 12) },
      { id: "dev-c4419ab03d55", host: "billing-laptop", client: "northside", load: 0.1, cpus: 8, mem: 16384, avail: 12000, disk: 476, free: 380, temp: 45, model: "", failed: [], seenMin: 3, locked: "Reported stolen 2026-11-27. Call IT on 555-0100.", policy: hip(12, 12) },
      { id: "dev-19e8f70a6b2c", host: "partner-office", client: "harbor-law", load: 1.2, cpus: 32, mem: 131072, avail: 70000, disk: 3726, free: 2900, temp: 58, gpu: { name: "AMD Radeon PRO W7900", vramTotalMB: 49136, vramUsedMB: 44800, tempC: 66, utilPct: 21 }, model: "Llama-3.3-70B-Instruct-Q4_K_M.gguf", failed: [], seenMin: 1, policy: { pack: "baseline", passed: 2, total: 2 } },
      { id: "dev-5b03e1d8a9f4", host: "intake-1", client: "harbor-law", load: 0.4, cpus: 12, mem: 65536, avail: 50000, disk: 931, free: 880, temp: 49, model: "qwen2.5-14b-instruct-q4_k_m.gguf", failed: [], seenMin: 1.5, policy: { pack: "baseline", passed: 2, total: 2 } },
    ];

    boxes.forEach((b, i) => {
      const lastSeen = at(now, -min(b.seenMin));
      const health: FleetHealth = {
        uptimeSec: 86400 * (i + 2) + 3600 * i,
        cpus: b.cpus,
        load1: b.load,
        memTotalMB: b.mem,
        memAvailMB: b.avail,
        diskTotalGB: b.disk,
        diskFreeGB: b.free,
        tempC: b.temp || undefined,
        gpus: b.gpu ? [b.gpu] : [],
        gatewayOk: true,
        modelOk: !!b.model,
        model: b.model || undefined,
        policy: b.policy,
        lastBackup: at(now, -hour(6 + i)),
      };
      const d: FleetDevice = {
        id: b.id,
        client: b.client,
        channel: "stable",
        enrolled: at(now, -day(30 + i * 7)),
        lastSeen,
        auditEntries: 1200 + 731 * i,
        history: [],
        pendingCommands: [],
        commandLog: [],
        last: {
          deviceId: b.id,
          hostname: b.host,
          client: b.client,
          bootedImage: `ghcr.io/suspiciousmans/enclave-os-client-${b.client}:2026-11-14`,
          hardware: { ENCLAVE_ACCEL: b.gpu ? (b.gpu.name.startsWith("NVIDIA") ? "cuda" : "rocm") : "cpu" },
          failedUnits: b.failed,
          services: { "enclave-gateway": "active", "enclave-hwdetect": "active", "enclave-health": "inactive" },
          agentVersion: "0.2.0",
          time: lastSeen,
          health,
          ...(b.locked ? { locked: true, lockReason: b.locked } : {}),
        },
      };
      if (b.staged) d.last.stagedImage = image;
      if (b.locked) d.commandLog = [{ id: "cmd-1a2b3c4d5e6f", action: "lock", ok: true, time: at(now, -hour(26)) }];
      // 24 h of samples every 15 minutes, shaped like a quiet work day.
      const samples = Math.floor(FLEET_HISTORY_LEN / 3);
      for (let j = 0; j < samples; j++) {
        const t = at(now, -min(5) * (samples - j) * 3);
        const wave = ((j * 7 + i * 13) % 40) / 40;
        const hh = clone(health);
        hh.load1 = b.load * (0.4 + wave * 1.2);
        hh.memAvailMB = Math.round(b.avail + (b.mem - b.avail) * 0.3 * (1 - wave));
        if (hh.gpus?.length) hh.gpus[0].vramUsedMB = Math.round(hh.gpus[0].vramUsedMB * (0.85 + 0.15 * wave));
        d.history.push(sample(hh, t));
      }
      reg.devices[d.id] = d;
    });

    // A machine someone added to a demo registry is not demo data; a reload must not delete it.
    const extra = existing.filter((id) => !Object.hasOwn(reg.devices, id));
    if (extra.length) throw new Error(`the demo registry also holds machines that are not part of the demo (${extra.slice(0, 3).join(", ")}); remove them from ${this.file} before reloading the demo`);

    this.save(reg);
    this.reg = reg;
    return this.overview(now);
  }

  /**
   * Queue a lock, unlock or wipe for a machine. It stays in the registry until
   * a fleet agent collects it. A newer lock/unlock replaces an older one; a
   * queued wipe stays.
   */
  queue(id: string, action: string, message = "", by = "", confirm = ""): FleetCommand {
    this.refresh();
    this.assertWritable();
    if (!(FLEET_ACTIONS as readonly string[]).includes(action)) throw new Error("action: lock | unlock | wipe");
    const next = clone(this.reg);
    const d = Object.hasOwn(next.devices, id) ? next.devices[id] : undefined;
    if (!d) throw new Error("unknown device");
    if (d.wiped) throw new Error("device was wiped");
    if (action === "wipe" && confirm !== id) throw new Error(`to wipe, confirm with the device id ${id}`);
    if (action === "wipe" && d.pendingCommands.some((c) => c.action === "wipe")) throw new Error("a wipe is already queued for this device");
    if (action !== "wipe") d.pendingCommands = d.pendingCommands.filter((c) => c.action === "wipe");
    const command: FleetCommand = {
      id: `cmd-${randomBytes(6).toString("hex")}`,
      action: action as FleetAction,
      ...(message.trim() ? { message: message.trim() } : {}),
      issued: iso(new Date()),
      ...(by ? { by } : {}),
    };
    d.pendingCommands.push(command);
    // Save the complete next state before adopting it, so a failed write does not leave a phantom command in memory.
    this.save(next);
    this.reg = next;
    return clone(command);
  }

  /**
   * A one-time token to put on a box (`/var/lib/enclave-fleet/enroll-token`).
   * Only its hash is kept; the token is shown once, here.
   */
  newEnrollToken(client: string): string {
    this.refresh();
    this.assertWritable();
    const name = client.trim();
    if (!name) throw new Error("client required");
    const token = randomBytes(24).toString("hex");
    const next = clone(this.reg);
    next.enrollTokens = { ...(next.enrollTokens ?? {}), [sha(token)]: name };
    this.save(next);
    this.reg = next;
    return token;
  }

  /** A box enrolling with a token: it gets an id and a secret, and the token is spent. */
  enroll(token: string, hostname = "", now = new Date()): { deviceId: string; secret: string; client: string } {
    this.refresh();
    this.assertWritable();
    const key = sha(token);
    const client = this.reg.enrollTokens && Object.hasOwn(this.reg.enrollTokens, key) ? this.reg.enrollTokens[key] : undefined;
    if (!client) throw new Error("invalid or used enroll token");
    const next = clone(this.reg);
    delete next.enrollTokens![key];
    if (!Object.keys(next.enrollTokens!).length) delete next.enrollTokens;
    const id = `dev-${randomBytes(6).toString("hex")}`;
    const secret = randomBytes(24).toString("hex");
    next.devices[id] = normalize({
      id,
      client,
      channel: "stable",
      enrolled: iso(now),
      lastSeen: "",
      auditEntries: 0,
      history: [],
      pendingCommands: [],
      commandLog: [],
      last: { ...blankHeartbeat(), hostname: text(hostname).slice(0, 255), client },
      tokenHash: sha(secret),
    });
    this.save(next);
    this.reg = next;
    return { deviceId: id, secret, client };
  }

  /** True when this id and secret are an enrolled box's. */
  authenticate(id: string, secret: string): boolean {
    this.refresh();
    const d = Object.hasOwn(this.reg.devices, id) ? this.reg.devices[id] : undefined;
    return !!d?.tokenHash && sameHash(d.tokenHash, sha(secret));
  }

  /**
   * Record an agent's heartbeat (its snake_case JSON, as Enclave OS sends it)
   * and return the commands still waiting for it. Results the box reports
   * clear the matching command; a wipe that ran marks the machine wiped.
   */
  recordHeartbeat(id: string, raw: unknown, now = new Date()): FleetDesired {
    this.refresh();
    this.assertWritable();
    const next = clone(this.reg);
    const d = Object.hasOwn(next.devices, id) ? next.devices[id] : undefined;
    if (!d) throw new Error("unknown device");
    const hb = rec(raw);
    const health = healthFromAgent(hb.health);
    const parsed = new Date(text(hb.time));
    d.last = {
      ...blankHeartbeat(),
      deviceId: id,
      hostname: text(hb.hostname, d.last.hostname),
      client: text(hb.client, d.client),
      bootedImage: text(hb.booted_image),
      ...(text(hb.staged_image) ? { stagedImage: text(hb.staged_image) } : {}),
      hardware: mapOfStrings(hb.hardware),
      failedUnits: strings(hb.failed_units),
      services: mapOfStrings(hb.services),
      agentVersion: text(hb.agent_version),
      time: Number.isNaN(parsed.getTime()) ? iso(now) : iso(parsed),
      ...(health ? { health } : {}),
      locked: hb.locked === true,
      ...(text(hb.lock_reason) ? { lockReason: text(hb.lock_reason) } : {}),
    };
    d.lastSeen = iso(now);
    if (health) d.history = [...d.history, sample(health, iso(now))].slice(-288);
    for (const r of acksFromAgent(hb.acks)) {
      d.pendingCommands = d.pendingCommands.filter((c) => c.id !== r.id);
      d.commandLog = [...d.commandLog, r].slice(-50);
      if (r.action === "wipe" && r.ok) {
        d.wiped = true;
        d.wipedAt = r.time || iso(now);
      }
    }
    this.save(next);
    this.reg = next;
    // A wiped box gets nothing more.
    return { commands: d.wiped ? [] : clone(d.pendingCommands) };
  }

  /** Note audit lines a box shipped, for the machine's "collected" count. */
  addAudit(id: string, n: number) {
    this.refresh();
    this.assertWritable();
    const next = clone(this.reg);
    const d = Object.hasOwn(next.devices, id) ? next.devices[id] : undefined;
    if (!d || n <= 0) return;
    d.auditEntries += n;
    this.save(next);
    this.reg = next;
  }
}
