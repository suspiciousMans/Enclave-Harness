import crypto from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Session } from "./sessions.js";

/**
 * Team sharing on the local network, with no server: each person's app keeps a shelf of things
 * they chose to share (skills, templates, chats). Apps with the same team code find each other by
 * a UDP broadcast and fetch from each other's shelves directly. Everything on the wire is
 * encrypted with a key made from the team code, and every request must prove it knows the code,
 * so someone else on the same Wi-Fi sees only noise. Sharing is off until switched on.
 */
export interface SharingSettings {
  enabled?: boolean;
  /** How teammates see you, e.g. "Ann (Finance)". */
  name?: string;
  /** The shared secret. Anyone with it can see the team's shelves. */
  teamCode?: string;
  /** Addresses to ask directly (host:port) when broadcast is blocked on the network. */
  peers?: string[];
  port?: number;
}

export type ShareKind = "skill" | "template" | "chat" | "agent" | "workflow";

export interface ShelfItem {
  id: string;
  kind: ShareKind;
  title: string;
  description?: string;
  by: string;
  at: string;
  size: number;
}

/** What travels: the files of a skill or template folder, or a chat's messages. */
export interface SharePayload {
  item: ShelfItem;
  files?: Record<string, string>;
  chat?: Pick<Session, "title" | "model" | "messages">;
}

export interface Peer {
  id: string;
  name: string;
  address: string;
  port: number;
  lastSeen: number;
  manual?: boolean;
}

export const DISCOVERY_PORT = 47820;
export const DEFAULT_SHARE_PORT = 47821;
const MAX_ITEM_BYTES = 20 * 1024 * 1024;

/** A random team code people can read out: four groups of four letters and digits. */
export function newTeamCode(): string {
  const abc = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(16);
  return [...bytes].map((b) => abc[b % abc.length]).join("").replace(/(.{4})(?!$)/g, "$1-");
}

export function teamKey(code: string): Buffer {
  const norm = code.trim().toLowerCase().replace(/[\s-]+/g, "");
  if (norm.length < 8) throw new Error("The team code is too short; use at least 8 letters or digits.");
  return crypto.scryptSync(norm, "enclave-team-v1", 32);
}

/** A tag in the broadcast so apps on other teams ignore it; it reveals nothing about the code. */
export const teamTag = (key: Buffer) => crypto.createHmac("sha256", key).update("tag").digest("hex").slice(0, 16);

export function seal(key: Buffer, data: unknown): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(data), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}

export function open<T>(key: Buffer, sealed: string): T {
  const b = Buffer.from(sealed, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  try {
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8")) as T;
  } catch {
    throw new Error("Could not read the reply: the team codes do not match.");
  }
}

/** Proof of the code for one request: HMAC of the path and a timestamp. */
export const proof = (key: Buffer, pathname: string, ts: number) => crypto.createHmac("sha256", key).update(`${pathname}\n${ts}`).digest("hex");

function checkProof(key: Buffer, pathname: string, header: string | undefined): boolean {
  const [ts, mac] = String(header ?? "").split(":");
  const t = Number(ts);
  if (!t || Math.abs(Date.now() - t) > 120_000 || !mac) return false;
  const want = Buffer.from(proof(key, pathname, t), "hex");
  const got = Buffer.from(mac, "hex");
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/** All files of a folder as base64, refusing anything large. */
export function readFolder(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  let total = 0;
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) {
        const buf = fs.readFileSync(path.join(dir, r));
        if ((total += buf.length) > MAX_ITEM_BYTES) throw new Error("This is over 20 MB, too large to share.");
        out[r] = buf.toString("base64");
      }
    }
  };
  walk("");
  return out;
}

/** Writes shared files into a new folder, refusing paths that would leave it. */
export function writeFolder(dir: string, files: Record<string, string>) {
  for (const [rel, b64] of Object.entries(files)) {
    const full = path.resolve(dir, rel);
    const back = path.relative(dir, full);
    if (back.startsWith("..") || path.isAbsolute(back)) throw new Error(`refusing a shared file outside its folder: ${rel}`);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Buffer.from(b64, "base64"));
  }
}

/** The shelf: what this person shares, as snapshots taken when they shared them. */
export class Shelf {
  constructor(readonly dir: string) {}
  private get index() {
    return path.join(this.dir, "shelf.json");
  }
  list(): ShelfItem[] {
    try {
      return JSON.parse(fs.readFileSync(this.index, "utf8")) as ShelfItem[];
    } catch {
      return [];
    }
  }
  add(p: Omit<SharePayload, "item"> & { item: Omit<ShelfItem, "id" | "at" | "size"> }): ShelfItem {
    const id = crypto.randomBytes(6).toString("hex");
    const raw = JSON.stringify({ files: p.files, chat: p.chat });
    const item: ShelfItem = { ...p.item, id, at: new Date().toISOString(), size: raw.length };
    fs.mkdirSync(path.join(this.dir, "items"), { recursive: true });
    fs.writeFileSync(path.join(this.dir, "items", `${id}.json`), JSON.stringify({ item, files: p.files, chat: p.chat }));
    // Sharing the same thing again replaces the older copy.
    const list = this.list().filter((x) => !(x.kind === item.kind && x.title === item.title));
    for (const old of this.list()) if (!list.some((x) => x.id === old.id)) fs.rmSync(path.join(this.dir, "items", `${old.id}.json`), { force: true });
    fs.writeFileSync(this.index, JSON.stringify([item, ...list], null, 2));
    return item;
  }
  remove(id: string) {
    if (!/^[a-f0-9]{12}$/.test(id)) throw new Error("bad item id");
    fs.rmSync(path.join(this.dir, "items", `${id}.json`), { force: true });
    fs.writeFileSync(this.index, JSON.stringify(this.list().filter((x) => x.id !== id), null, 2));
  }
  payload(id: string): SharePayload | undefined {
    if (!/^[a-f0-9]{12}$/.test(id)) return undefined;
    const f = path.join(this.dir, "items", `${id}.json`);
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as SharePayload) : undefined;
  }
}

const lanAddresses = () =>
  Object.values(os.networkInterfaces())
    .flat()
    .filter((i): i is os.NetworkInterfaceInfo => !!i && i.family === "IPv4" && !i.internal);

/** Broadcast addresses of this machine's networks, e.g. 192.168.1.255. */
function broadcastAddresses(): string[] {
  const out = new Set<string>(["255.255.255.255"]);
  for (const i of lanAddresses()) {
    const ip = i.address.split(".").map(Number);
    const mask = i.netmask.split(".").map(Number);
    out.add(ip.map((b, k) => (b & mask[k]) | (~mask[k] & 255)).join("."));
  }
  return [...out];
}

/**
 * The running side of sharing: serves the shelf to teammates and listens for them. Start it when
 * sharing is on; stop it when it is turned off. One per engine.
 */
export class TeamSharing {
  readonly peers = new Map<string, Peer>();
  private server?: http.Server;
  private udp?: dgram.Socket;
  private beacon?: NodeJS.Timeout;
  private key: Buffer;
  private tag: string;
  readonly instance = crypto.randomBytes(4).toString("hex");
  port = 0;
  error?: string;

  constructor(
    readonly shelf: Shelf,
    readonly settings: SharingSettings,
  ) {
    this.key = teamKey(settings.teamCode ?? "");
    this.tag = teamTag(this.key);
  }

  get name() {
    return this.settings.name?.trim() || os.userInfo().username || os.hostname();
  }

  async start(host = "0.0.0.0") {
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", (e: NodeJS.ErrnoException) => {
        // The usual port is taken (another app, or a second engine): take any free one.
        if (e.code === "EADDRINUSE" && this.settings.port === undefined) this.server!.listen(0, host, resolve);
        else reject(e);
      });
      this.server!.listen(this.settings.port ?? DEFAULT_SHARE_PORT, host, resolve);
    });
    this.port = (this.server.address() as { port: number }).port;
    for (const a of this.settings.peers ?? []) {
      const [address, port] = a.trim().split(":");
      if (address) this.peers.set(`manual:${a}`, { id: `manual:${a}`, name: a, address, port: Number(port) || DEFAULT_SHARE_PORT, lastSeen: Date.now(), manual: true });
    }
    try {
      await this.listen();
    } catch (e) {
      // Discovery is a convenience; direct addresses still work without it.
      this.error = `Finding teammates automatically is unavailable here (${(e as Error).message}). Add their addresses instead.`;
    }
  }

  private listen() {
    return new Promise<void>((resolve, reject) => {
      const s = dgram.createSocket({ type: "udp4", reuseAddr: true });
      this.udp = s;
      s.on("error", (e) => reject(e));
      s.on("message", (msg, rinfo) => {
        const m = /^ENCLAVE1 ([0-9a-f]{16}) ([0-9a-f]{8}) (\d+) (.*)$/.exec(msg.toString("utf8").slice(0, 300));
        if (!m || m[1] !== this.tag || m[2] === this.instance) return;
        const name = m[4].slice(0, 80);
        const isNew = !this.peers.has(m[2]);
        this.peers.set(m[2], { id: m[2], name, address: rinfo.address, port: Number(m[3]), lastSeen: Date.now() });
        // Answer a newcomer at once so both sides list each other without waiting for the next beat.
        if (isNew) this.announce(rinfo.address);
      });
      s.bind(DISCOVERY_PORT, () => {
        s.setBroadcast(true);
        this.announce();
        this.beacon = setInterval(() => {
          this.announce();
          for (const [k, p] of this.peers) if (!p.manual && Date.now() - p.lastSeen > 45_000) this.peers.delete(k);
        }, 15_000);
        this.beacon.unref();
        resolve();
      });
    });
  }

  private announce(to?: string) {
    const msg = Buffer.from(`ENCLAVE1 ${this.tag} ${this.instance} ${this.port} ${this.name.replace(/\s+/g, " ")}`);
    for (const addr of to ? [to] : broadcastAddresses()) this.udp?.send(msg, DISCOVERY_PORT, addr, () => {});
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const reply = (status: number, data: unknown) => res.writeHead(status, { "content-type": "text/plain" }).end(status === 200 ? seal(this.key, data) : String(data));
    if (req.method !== "GET" || !url.pathname.startsWith("/enclave-share/v1/")) return reply(404, "not found");
    if (!checkProof(this.key, url.pathname, req.headers["x-enclave-proof"] as string | undefined)) return reply(403, "forbidden");
    const [, , , what, id] = url.pathname.split("/");
    if (what === "shelf") return reply(200, { name: this.name, items: this.shelf.list() });
    if (what === "items" && id) {
      const p = this.shelf.payload(id);
      return p ? reply(200, p) : reply(404, "not found");
    }
    reply(404, "not found");
  }

  private async get<T>(peer: Pick<Peer, "address" | "port">, pathname: string): Promise<T> {
    const ts = Date.now();
    const host = peer.address.includes(":") ? `[${peer.address}]` : peer.address;
    const r = await fetch(`http://${host}:${peer.port}${pathname}`, { headers: { "x-enclave-proof": `${ts}:${proof(this.key, pathname, ts)}` }, signal: AbortSignal.timeout(8000) }).catch((e) => {
      throw new Error(`Could not reach ${peer.address}: ${(e as Error).cause ? ((e as Error).cause as Error).message : (e as Error).message}`);
    });
    if (r.status === 403) throw new Error("That teammate uses a different team code.");
    if (!r.ok) throw new Error(`${peer.address} answered ${r.status}`);
    return open<T>(this.key, await r.text());
  }

  peerList(): Peer[] {
    return [...this.peers.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private peer(id: string): Peer {
    const p = this.peers.get(id);
    if (!p) throw new Error("That teammate is no longer on the network.");
    return p;
  }

  async shelfOf(id: string): Promise<{ name: string; items: ShelfItem[] }> {
    const p = this.peer(id);
    const r = await this.get<{ name: string; items: ShelfItem[] }>(p, "/enclave-share/v1/shelf");
    if (p.manual) p.name = r.name;
    return r;
  }

  fetchItem(peerId: string, itemId: string): Promise<SharePayload> {
    if (!/^[a-f0-9]{12}$/.test(itemId)) throw new Error("bad item id");
    return this.get<SharePayload>(this.peer(peerId), `/enclave-share/v1/items/${itemId}`);
  }

  async stop() {
    clearInterval(this.beacon);
    this.udp?.close();
    await new Promise((r) => (this.server ? this.server.close(r) : r(undefined)));
    this.server?.closeAllConnections?.();
  }
}
