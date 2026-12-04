import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FLEET_OFFLINE_AFTER_MS, FleetStore, assessDevice, fleetOverview, type FleetDevice, type FleetHealth } from "./fleet.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-fleet-"));
const now = new Date("2026-12-02T12:00:00.000Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();

const health = (over: Partial<FleetHealth> = {}): FleetHealth => ({
  uptimeSec: 86_400,
  cpus: 8,
  load1: 0.5,
  memTotalMB: 16_384,
  memAvailMB: 8_000,
  diskTotalGB: 500,
  diskFreeGB: 250,
  tempC: 50,
  gpus: [],
  gatewayOk: true,
  modelOk: true,
  model: "qwen2.5-7b-instruct-q4_k_m.gguf",
  policy: { pack: "baseline", passed: 2, total: 2 },
  ...over,
});

const device = (over: Partial<FleetDevice> = {}): FleetDevice => ({
  id: "dev-aaaaaaaaaaaa",
  client: "northside",
  channel: "stable",
  enrolled: hoursAgo(24 * 30),
  lastSeen: hoursAgo(0.05),
  auditEntries: 3,
  history: [],
  pendingCommands: [],
  commandLog: [],
  last: {
    deviceId: "dev-aaaaaaaaaaaa",
    hostname: "front-desk",
    client: "northside",
    bootedImage: "ghcr.io/acme/enclave-os:1",
    hardware: { ENCLAVE_ACCEL: "cuda" },
    failedUnits: [],
    services: { "enclave-gateway": "active" },
    agentVersion: "0.2.0",
    time: hoursAgo(0.05),
    health: health(),
  },
  ...over,
});

test("fleet: assesses wiped, waiting, offline, locked, degraded and healthy machines", () => {
  assert.deepEqual(assessDevice(device({ wiped: true, wipedAt: now.toISOString() }), now).state, "wiped");
  assert.deepEqual(assessDevice(device({ lastSeen: "" }), now).state, "waiting");

  const offline = assessDevice(device({ lastSeen: hoursAgo(3) }), now);
  assert.equal(offline.state, "offline");
  assert.match(offline.reasons[0], /no report for 3 hours/);

  const future = assessDevice(device({ lastSeen: new Date(now.getTime() + 3_600_000).toISOString() }), now);
  assert.equal(future.state, "offline");
  assert.match(future.reasons[0], /in the future/);
  assert.equal(assessDevice(device({ lastSeen: new Date(now.getTime() + 60_000).toISOString() }), now).state, "healthy");

  const locked = assessDevice(device({ last: { ...device().last, locked: true, lockReason: "Stolen" } }), now);
  assert.equal(locked.state, "locked");
  assert.deepEqual(locked.reasons, ["locked: Stolen"]);

  const reasons = assessDevice(
    device({
      last: {
        ...device().last,
        failedUnits: ["enclave-backup.service"],
        health: health({
          gatewayOk: false,
          modelOk: false,
          diskTotalGB: 100,
          diskFreeGB: 5,
          memTotalMB: 16_000,
          memAvailMB: 400,
          tempC: 93,
          gpus: [{ name: "RTX", vramTotalMB: 8_000, vramUsedMB: 7_000, tempC: 91 }],
          policy: { pack: "hipaa", passed: 10, total: 12, failed: ["backup", "encryption"] },
        }),
      },
    }),
    now,
  );
  assert.equal(reasons.state, "degraded");
  assert.ok(reasons.reasons.includes("1 failed unit(s): enclave-backup.service"));
  assert.ok(reasons.reasons.includes("gateway not answering"));
  assert.ok(reasons.reasons.includes("local model not answering"));
  assert.ok(reasons.reasons.includes("disk over 90% full"));
  assert.ok(reasons.reasons.includes("memory nearly exhausted"));
  assert.ok(reasons.reasons.includes("running hot (93 C)"));
  assert.ok(reasons.reasons.includes("GPU running hot (91 C)"));
  assert.ok(reasons.reasons.includes("policy hipaa: backup, encryption"));

  assert.equal(assessDevice(device(), now).state, "healthy");
});

test("fleet: offline threshold is 15 minutes, not a truncated heartbeat", () => {
  const justInside = new Date(now.getTime() - FLEET_OFFLINE_AFTER_MS + 1_000).toISOString();
  const justOutside = new Date(now.getTime() - FLEET_OFFLINE_AFTER_MS - 1_000).toISOString();
  assert.equal(assessDevice(device({ lastSeen: justInside }), now).state, "healthy");
  assert.equal(assessDevice(device({ lastSeen: justOutside }), now).state, "offline");
});

test("fleet: overview counts states, clients, staged updates and orders by urgency", () => {
  const healthy = device({ id: "dev-111111111111", client: "beta" });
  const locked = device({ id: "dev-222222222222", client: "alpha", last: { ...device().last, locked: true } });
  const offline = device({ id: "dev-333333333333", client: "alpha", lastSeen: hoursAgo(30) });
  const degraded = device({ id: "dev-444444444444", client: "beta", last: { ...device().last, health: health({ gatewayOk: false }) } });
  const updating = device({ id: "dev-555555555555", client: "beta", last: { ...device().last, stagedImage: "ghcr.io/acme/enclave-os:2" } });
  const registry = {
    version: 1 as const,
    devices: Object.fromEntries([healthy, locked, offline, degraded, updating].map((d) => [d.id, d])),
    channels: { stable: { name: "stable", image: "img", percent: 100 } },
    window: ["02:00", "05:00"] as [string, string],
  };
  const view = fleetOverview(registry, now);
  assert.equal(view.machines, 5);
  assert.deepEqual(view.clients, ["alpha", "beta"]);
  assert.deepEqual(view.counts, { healthy: 2, degraded: 1, offline: 1, locked: 1, wiped: 0, waiting: 0 });
  assert.deepEqual(view.rows.map((r) => r.state), ["degraded", "offline", "locked", "healthy", "healthy"]);
  assert.equal(view.updating, 1);
  assert.deepEqual(view.states, ["degraded", "offline", "locked", "healthy"]);
});

test("fleet: demo seeds six machines, can be reloaded, and never replaces real ones", () => {
  const file = path.join(tmp(), "fleet-dashboard.json");
  const store = new FleetStore(file);
  const view = store.seedDemo(now);
  assert.equal(view.machines, 6);
  assert.equal(view.demo, true);
  assert.deepEqual(view.counts, { healthy: 3, degraded: 1, offline: 1, locked: 1, wiped: 0, waiting: 0 });
  assert.equal(view.updating, 1);
  assert.deepEqual(view.clients, ["harbor-law", "northside"]);
  assert.equal(fs.existsSync(file), true);
  const detail = store.view("dev-a81c22d9e013", now);
  assert.equal(detail?.state, "degraded");
  assert.equal(detail?.demo, true);
  assert.ok((detail?.device.history.length ?? 0) > 90, "a day of samples");
  assert.equal(detail?.device.last.hostname, "records-room");

  const reopened = new FleetStore(file);
  assert.equal(reopened.overview(now).machines, 6);
  assert.equal(reopened.overview(now).demo, true);

  // Two hours later every live box has gone quiet; loading the demo again makes them fresh.
  const later = new Date(now.getTime() + 2 * 3_600_000);
  assert.equal(reopened.overview(later).counts.offline, 6, "the demo's heartbeat times are frozen when it is loaded");
  const again = reopened.seedDemo(later);
  assert.equal(again.machines, 6);
  assert.equal(again.demo, true);
  assert.deepEqual(again.counts, view.counts, "the reloaded demo shows the same mix of states");
  assert.equal(again.rows.find((r) => r.id === "dev-a81c22d9e013")?.lastSeen, new Date(later.getTime() - 4 * 60_000).toISOString());
  assert.equal(again.rows.find((r) => r.id === "dev-77d0e5b6c2f1")?.state, "offline", "the deliberately stale box stays stale");

  // A machine added to the demo registry is refused, not silently deleted by the reload.
  const mixed = JSON.parse(fs.readFileSync(file, "utf8"));
  mixed.devices["dev-real"] = device({ id: "dev-real" });
  fs.writeFileSync(file, JSON.stringify(mixed));
  assert.throws(() => new FleetStore(file).seedDemo(now), /not part of the demo/);
  assert.equal(new FleetStore(file).overview(now).machines, 7, "the added machine is still there");

  const real = path.join(tmp(), "fleet-dashboard.json");
  fs.writeFileSync(real, JSON.stringify({ version: 1, devices: { [device().id]: device() }, channels: {} }));
  assert.throws(() => new FleetStore(real).seedDemo(now), /not the demo/);
  assert.equal(new FleetStore(real).overview(now).machines, 1, "the real machine is left alone");
});

test("fleet: queueing validates actions, confirms wipes, and persists commands", () => {
  const file = path.join(tmp(), "fleet-dashboard.json");
  const store = new FleetStore(file);
  store.seedDemo(now);

  assert.throws(() => store.queue("nope", "lock"), /unknown device/);
  assert.throws(() => store.queue("dev-3f2a91c04b7e", "reboot"), /lock \| unlock \| wipe/);
  assert.throws(() => store.queue("dev-3f2a91c04b7e", "wipe"), /confirm with the device id/);
  assert.throws(() => store.queue("dev-3f2a91c04b7e", "wipe", "", "", "wrong"), /confirm with the device id/);

  const lock = store.queue("dev-3f2a91c04b7e", "lock", "Lost laptop", "operator");
  assert.match(lock.id, /^cmd-[0-9a-f]{12}$/);
  assert.equal(lock.action, "lock");
  assert.equal(lock.message, "Lost laptop");
  assert.equal(lock.by, "operator");
  assert.equal(store.get("dev-3f2a91c04b7e")?.pendingCommands.length, 1);

  // A newer lock/unlock replaces the older one, but a queued wipe is kept.
  const wipe = store.queue("dev-3f2a91c04b7e", "wipe", "", "operator", "dev-3f2a91c04b7e");
  assert.throws(() => store.queue("dev-3f2a91c04b7e", "wipe", "", "operator", "dev-3f2a91c04b7e"), /already queued/);
  store.queue("dev-3f2a91c04b7e", "unlock", "", "operator");
  const pending = store.get("dev-3f2a91c04b7e")!.pendingCommands;
  assert.deepEqual(pending.map((c) => c.action).sort(), ["unlock", "wipe"]);
  assert.ok(pending.some((c) => c.id === wipe.id));

  const reopened = new FleetStore(file);
  assert.equal(reopened.get("dev-3f2a91c04b7e")?.pendingCommands.length, 2);

  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.devices["dev-3f2a91c04b7e"].wiped = true;
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.throws(() => new FleetStore(file).queue("dev-3f2a91c04b7e", "lock"), /device was wiped/);
});

test("fleet API: overview, demo, machine detail and confirmed commands", async () => {
  const { startServer } = await import("./server.js");
  const templates = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../templates");
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ workspace: dir, updates: { check: false } }));
  const srv = await startServer({ port: 0, templatePaths: [templates], dataDir: dir, noScheduler: true, token: "app-token" });
  const call = async (method: string, p: string, b?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${srv.port}${p}`, { method, headers: { "content-type": "application/json", authorization: "Bearer app-token" }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, data: (await r.json().catch(() => ({}))) as any };
  };
  try {
    const empty = await call("GET", "/api/fleet");
    assert.equal(empty.status, 200);
    assert.equal(empty.data.machines, 0);
    assert.equal(empty.data.demo, false);
    assert.match(empty.data.file, /fleet-dashboard\.json$/);

    const demo = await call("POST", "/api/fleet/demo");
    assert.equal(demo.status, 200);
    assert.equal(demo.data.machines, 6);
    assert.equal(demo.data.demo, true);
    assert.equal(demo.data.counts.degraded, 1);
    assert.equal(demo.data.rows[0].device, undefined, "the overview is a summary, not every history");
    assert.equal(demo.data.rows[0].history, undefined);
    // Loading the demo again replaces the made-up boxes so they are seen just now; a registry that is not the demo is still refused.
    const again = await call("POST", "/api/fleet/demo");
    assert.equal(again.status, 200, "a demo registry can be reloaded");
    assert.equal(again.data.machines, 6);
    assert.equal(again.data.demo, true);

    const registryFile = path.join(dir, "fleet-dashboard.json");
    const saved = fs.readFileSync(registryFile, "utf8");
    const real = JSON.parse(saved);
    delete real.demo;
    fs.writeFileSync(registryFile, JSON.stringify(real));
    assert.equal((await call("POST", "/api/fleet/demo")).status, 400, "demo never overwrites real machines");
    fs.writeFileSync(registryFile, saved);

    const detail = await call("GET", "/api/fleet/devices/dev-a81c22d9e013");
    assert.equal(detail.status, 200);
    assert.equal(detail.data.state, "degraded");
    assert.equal(detail.data.demo, true);
    assert.equal(detail.data.device.last.hostname, "records-room");
    assert.equal((await call("GET", "/api/fleet/devices/not-a-device")).status, 404);
    assert.equal((await call("GET", "/api/fleet/devices/__proto__")).status, 404);
    assert.equal((await call("GET", "/api/fleet/devices/constructor")).status, 404);

    // A broken registry is reported on both pages, and commands are refused; restoring the file recovers.
    fs.writeFileSync(registryFile, "{not json");
    assert.match((await call("GET", "/api/fleet")).data.error ?? "", /fleet-dashboard\.json/);
    assert.match((await call("GET", "/api/fleet/devices/dev-a81c22d9e013")).data.error ?? "", /fleet-dashboard\.json/);
    assert.equal((await call("POST", "/api/fleet/devices/dev-a81c22d9e013/command", { action: "lock" })).status, 400);
    fs.writeFileSync(registryFile, saved);

    const lock = await call("POST", "/api/fleet/devices/dev-a81c22d9e013/command", { action: "lock", message: "Checking in" });
    assert.equal(lock.status, 200);
    assert.equal(lock.data.queued.action, "lock");
    assert.equal(lock.data.queued.by, "admin");
    assert.equal(lock.data.device.pendingCommands.length, 1);
    assert.equal((await call("POST", "/api/fleet/devices/dev-a81c22d9e013/command", { action: "wipe" })).status, 400);
    assert.equal((await call("POST", "/api/fleet/devices/dev-a81c22d9e013/command", { action: "wipe", confirm: "dev-a81c22d9e013" })).status, 200);
    assert.equal((await call("GET", "/api/fleet/devices/dev-a81c22d9e013")).data.device.pendingCommands.length, 2);
    assert.equal((await call("POST", "/api/fleet/devices/dev-a81c22d9e013/command", { action: "erase" })).status, 400);
  } finally {
    await srv.close();
  }
});

test("fleet: a corrupt registry is reported, preserved, and never replaced by demo data", () => {
  const file = path.join(tmp(), "fleet-dashboard.json");
  fs.writeFileSync(file, "{not json");
  const store = new FleetStore(file);
  const view = store.overview(now);
  assert.equal(view.machines, 0);
  assert.match(view.error ?? "", /fleet-dashboard\.json/);
  assert.throws(() => store.seedDemo(now), /could not be read/);
  assert.throws(() => store.queue("anything", "lock"), /could not be read/);
  assert.equal(fs.readFileSync(file, "utf8"), "{not json", "the unreadable file is left for a person to fix");
});

test("fleet: a machine view carries a registry read error instead of presenting stale data as current", () => {
  const file = path.join(tmp(), "fleet-dashboard.json");
  const store = new FleetStore(file);
  store.seedDemo(now);
  fs.writeFileSync(file, "{not json");
  const view = store.view("dev-3f2a91c04b7e", now);
  assert.ok(view, "the last-known machine is still available");
  assert.match(view.error ?? "", /fleet-dashboard\.json/);
  assert.throws(() => store.queue("dev-3f2a91c04b7e", "lock"), /could not be read/);
});

test("fleet: a parseable but invalid registry is not treated as empty", () => {
  const file = path.join(tmp(), "fleet-dashboard.json");
  fs.writeFileSync(file, JSON.stringify({ devices: [] }));
  const store = new FleetStore(file);
  assert.match(store.overview(now).error ?? "", /devices must be an object/);
  assert.throws(() => store.seedDemo(now), /could not be read/);
});

test("fleet: an Enclave OS fleetd store is refused, not displayed or overwritten", () => {
  const file = path.join(tmp(), "fleet-dashboard.json");
  const source = {
    enroll_tokens: { abc: "pilot" },
    devices: {
      "dev-419ba1fbc1a5": {
        id: "dev-419ba1fbc1a5",
        client: "pilot",
        channel: "stable",
        token_hash: "secret-hash",
        enrolled: now.toISOString(),
        last_seen: now.toISOString(),
        last_heartbeat: { hostname: "enclave", client: "pilot" },
        history: [],
      },
    },
    channels: { stable: { name: "stable", image: "img", percent: 100 } },
    window: ["02:00", "05:00"],
  };
  const before = JSON.stringify(source, null, 2);
  fs.writeFileSync(file, before);
  const store = new FleetStore(file);
  const view = store.overview(now);
  assert.match(view.error ?? "", /Enclave OS fleetd store/);
  assert.equal(view.machines, 0, "a fleetd store is not a dashboard registry");
  assert.throws(() => store.seedDemo(now), /could not be read/);
  assert.throws(() => store.queue("dev-419ba1fbc1a5", "lock"), /could not be read/);
  assert.equal(fs.readFileSync(file, "utf8"), before, "the fleetd store is left untouched");
});

test("fleet: the registry reloads when another tool writes it", () => {
  const file = path.join(tmp(), "fleet-dashboard.json");
  const store = new FleetStore(file);
  assert.equal(store.overview(now).machines, 0);
  const raw = {
    version: 1,
    devices: { "dev-999999999999": device({ id: "dev-999999999999", client: "added", lastSeen: now.toISOString() }) },
    channels: { stable: { name: "stable", image: "img", percent: 100 } },
  };
  fs.writeFileSync(file, JSON.stringify(raw));
  const view = store.overview(now);
  assert.equal(view.machines, 1);
  assert.deepEqual(view.clients, ["added"]);
  assert.equal(store.view("dev-999999999999", now)?.state, "healthy");
});

test("fleet: malformed health and dangerous keys cannot crash or fake a machine", () => {
  const file = path.join(tmp(), "fleet-dashboard.json");
  const devices = Object.fromEntries([
    ["dev-real", { ...device({ id: "dev-real", lastSeen: now.toISOString() }), last: { hostname: "real", health: {}, failedUnits: null } }],
    ["__proto__", { id: "__proto__", client: "evil", lastSeen: now.toISOString() }],
    ["constructor", { id: "constructor", client: "evil", lastSeen: now.toISOString() }],
  ]);
  const channels = Object.fromEntries([["__proto__", { name: "__proto__", image: "x", percent: 100 }]]);
  fs.writeFileSync(file, JSON.stringify({ version: 1, devices, channels }));
  const store = new FleetStore(file);
  const view = store.overview(now);
  assert.equal(view.machines, 1);
  assert.equal(view.rows[0].health?.load1, 0);
  assert.equal(store.get("__proto__"), undefined);
  assert.equal(store.get("constructor"), undefined);
  assert.throws(() => store.queue("__proto__", "lock"), /unknown device/);
});

test("fleet: a save refuses to overwrite an external edit", () => {
  const file = path.join(tmp(), "fleet-dashboard.json");
  const store = new FleetStore(file);
  store.seedDemo(now);
  const before = store.get("dev-3f2a91c04b7e")!.pendingCommands.length;
  const original = (store as unknown as { save: (reg: unknown) => void }).save.bind(store);
  (store as unknown as { save: (reg: unknown) => void }).save = (reg) => {
    fs.writeFileSync(file, "external writer");
    original(reg);
  };
  assert.throws(() => store.queue("dev-3f2a91c04b7e", "lock"), /changed while/);
  assert.equal(fs.readFileSync(file, "utf8"), "external writer");
  assert.equal(store.get("dev-3f2a91c04b7e")?.pendingCommands.length, before);
});

test("fleet: a failed save does not leave a phantom command in memory", () => {
  const file = path.join(tmp(), "fleet-dashboard.json");
  const store = new FleetStore(file);
  store.seedDemo(now);
  const before = store.get("dev-3f2a91c04b7e")!.pendingCommands.length;
  (store as unknown as { save: () => void }).save = () => {
    throw new Error("disk full");
  };
  assert.throws(() => store.queue("dev-3f2a91c04b7e", "lock"), /disk full/);
  assert.equal(store.get("dev-3f2a91c04b7e")?.pendingCommands.length, before);
});

test("fleet agent: enrols, checks in, receives lock then wipe over HTTP, and reports back", async () => {
  const { createFleetAgentServer } = await import("./fleet-agent.js");
  const dir = tmp();
  const store = new FleetStore(path.join(dir, "fleet-dashboard.json"));
  const srv = createFleetAgentServer(store, path.join(dir, "audit"));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const post = async (p: string, b: unknown, auth?: string) => {
    const res = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: `Device ${auth}` } : {}) }, body: typeof b === "string" ? b : JSON.stringify(b) });
    return { status: res.status, json: (await res.json()) as any };
  };
  try {
    assert.equal((await post("/v1/enroll", { token: "nope", hostname: "x" })).status, 403);
    const token = store.newEnrollToken("northside");
    const enrolled = await post("/v1/enroll", { token, hostname: "front-desk" });
    assert.equal(enrolled.status, 200);
    const { device_id: id, secret } = enrolled.json;
    assert.equal((await post("/v1/enroll", { token, hostname: "again" })).status, 403, "a token works once");
    assert.equal((await post("/v1/heartbeat", {}, `${id}:wrong`)).status, 401);
    assert.equal(store.get(id)?.hasOwnProperty("tokenHash"), false, "the secret hash never leaves the store");

    const auth = `${id}:${secret}`;
    const hb = { hostname: "front-desk", client: "northside", booted_image: "img:1", failed_units: [], services: { gw: "active" }, time: new Date().toISOString(), health: { uptime_sec: 5, cpus: 4, load1: 0.2, mem_total_mb: 1000, mem_avail_mb: 500, disk_total_gb: 100, disk_free_gb: 50, gateway_ok: true, model_ok: true, gpus: [{ name: "g", vram_total_mb: 100, vram_used_mb: 10 }] } };
    const first = await post("/v1/heartbeat", hb, auth);
    assert.deepEqual(first.json.commands, []);
    assert.equal(store.get(id)?.last.health?.gpus?.[0]?.vramTotalMB, 100);
    assert.equal(store.view(id)?.state, "healthy");

    const lock = store.queue(id, "lock", "Call the office.", "admin");
    const second = await post("/v1/heartbeat", hb, auth);
    assert.equal(second.json.commands[0].id, lock.id);
    assert.equal(second.json.commands[0].action, "lock");
    const third = await post("/v1/heartbeat", { ...hb, locked: true, lock_reason: "Call the office.", acks: [{ id: lock.id, action: "lock", ok: true, time: new Date().toISOString() }] }, auth);
    assert.deepEqual(third.json.commands, []);
    assert.equal(store.view(id)?.state, "locked");
    assert.equal(store.get(id)?.commandLog[0]?.ok, true);

    const wipe = store.queue(id, "wipe", "", "admin", id);
    const wipeAck = await post("/v1/heartbeat", { ...hb, acks: [{ id: wipe.id, action: "wipe", ok: true, detail: "wipe started", time: new Date().toISOString() }] }, auth);
    assert.deepEqual(wipeAck.json.commands, []);
    assert.equal(store.view(id)?.state, "wiped");

    const audit = await post("/v1/audit", `{"a":1}\nnot json\n{"b":2}\n`, auth);
    assert.equal(audit.json.stored, 2);
    assert.equal(store.get(id)?.auditEntries, 2);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
