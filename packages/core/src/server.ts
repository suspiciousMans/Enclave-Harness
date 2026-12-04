import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { Harness } from "./harness.js";
import { PERMISSION_LEVELS, LEVEL_INFO, PermissionError, PermissionGate, isPermissionLevel } from "./permissions.js";
import { cleanConfig, readConfig, writeConfig, type UserConfig } from "./config.js";
import { appDataDir, sessionsDir, userTemplatesDir } from "./paths.js";
import { SessionStore, sessionMarkdown, titleFrom, sessionContext, noteUsage, type Session } from "./sessions.js";
import { mimeFor, preview } from "./preview.js";
import { lineDiff } from "./changes.js";
import { confine } from "./tools/builtin.js";
import { listFolders, listTree } from "./folders.js";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { newGoal, type GoalStep } from "./goals.js";
import { newPlan, type PlanDraft } from "./plans.js";
import { isTurnBoundary, keepTurnsFor, windowFor } from "./context.js";
import { truncateSession } from "./truncate.js";
import { rewindSession } from "./rewind.js";
import { copySkill, createSkill, deleteSkill, starterSkillsDir } from "./skills.js";
import { listTemplates, loadTemplate, type McpServerConfig } from "./template.js";
import { GitError, gitBranch, gitCommit, gitDiff, gitDiscard, gitInit, gitState, gitSwitch, gitUndoCommit } from "./git.js";
import { mcpToolName, testMcpServer } from "./tools/mcp.js";
import { sandboxKind } from "./sandbox.js";
import { Scheduler, TaskStore, describeSchedule, type ScheduledTask } from "./scheduler.js";
import { loadPolicy, policySummary, templateAllowed } from "./policy.js";
import { priceLabel } from "./models.js";
import { NoticeCenter, type UpdateSettings } from "./notices.js";
import { VERSION } from "./version.js";
import { CATALOG, fromCatalog, BUILTIN_CONNECTORS, detectDriveFolders, emailPreset, testConnector, type BuiltinConnector } from "./connectors/index.js";
import { connectorAllowed } from "./policy.js";
import { downloadWhisperModel, speak, stopSpeaking, transcribe, voiceStatus, WHISPER_MODELS, type VoiceSettings } from "./voice.js";
import { newTeamCode, readFolder, Shelf, TeamSharing, writeFolder, type ShareKind, type SharePayload } from "./sharing.js";
import { parseSkill, skillSlug } from "./skills.js";
import YAML from "yaml";
import { findBrowser } from "./browser.js";
import { isThinkingLevel, type AgentEvent } from "./types.js";
import { body, HttpError, send } from "./http-util.js";
import { createStudio } from "./studio.js";
import { FLEET_REGISTRY_FILE, FleetStore } from "./fleet.js";
import { FLEET_AGENT_DEFAULT_PORT, createFleetAgentServer } from "./fleet-agent.js";

/** The session as the app sees it, with the context meter and manual-compaction readiness. */
function withContext(s: Session, keepTurns: number) {
  return { ...s, ...sessionContext(s, keepTurns) };
}

/** The effective manual-compaction setting for this server's harness. */
function effectiveKeepTurns(harness: Harness | undefined): number {
  return keepTurnsFor(harness?.contextSettings);
}

export interface ServerOptions {
  port: number;
  host?: string;
  /** Required as `Authorization: Bearer <token>` when set. The desktop app passes a random one. */
  token?: string;
  templatePaths: string[];
  template?: string;
  workspace?: string;
  dataDir?: string;
  /** Address team sharing listens on (default all networks; tests use 127.0.0.1). */
  shareHost?: string;
  /** Let fleet agents check in on this port (overrides the saved setting; tests and `enclave serve --fleet-port`). */
  fleetPort?: number;
  /** Address the fleet agent listener binds to (default all networks). */
  fleetHost?: string;
  /** Leave scheduled tasks off (tests, or a second engine on the same data folder). */
  noScheduler?: boolean;
}

/**
 * Local HTTP + Server-Sent Events API over the harness. The desktop GUI talks to this,
 * and it is the same surface a remote or Enclave OS deployment can expose.
 */
export async function startServer(opts: ServerOptions) {
  const base = opts.dataDir ?? appDataDir();
  const store = new SessionStore(sessionsDir(base));
  const fleet = new FleetStore(path.join(base, FLEET_REGISTRY_FILE));
  let cfg: UserConfig = readConfig(base);
  // The permission level lives here, not in the harness, so it survives reloads. Only the routes below change it.
  const gate = new PermissionGate(cfg.permissions);
  const permissionsView = () => ({ level: gate.level, hasPassword: gate.hasPassword, levels: PERMISSION_LEVELS.map((id) => ({ id, ...LEVEL_INFO[id], locked: id === "full" })) });
  const savePermissions = () => {
    cfg = { ...cfg, permissions: gate.toSettings() };
    writeConfig(cfg, base);
  };
  const searchPaths = () => [...(cfg.templatePaths ?? []), userTemplatesDir(base), ...opts.templatePaths];

  // Read once: the admin policy cannot change under a running engine.
  const policy = loadPolicy();
  const skillsLocked = policy?.skills?.create === false;
  let harness: Harness | undefined;
  // A folder given on the command line holds until the person picks another one in the app.
  let forcedWorkspace = opts.workspace;
  // The template as it was asked for (an id or a folder path), so a reload finds it again.
  let templateRef = "";
  const loadHarness = async (ref: string) => {
    // Build the new one before closing the old, so a bad template or setting leaves the engine working.
    const next = await Harness.create(loadTemplate(policy?.template ?? ref, searchPaths()), {
      policy: policy ?? null,
      workspace: forcedWorkspace ?? cfg.workspace,
      keys: cfg.keys,
      dataDir: base,
      disabledSkills: cfg.disabledSkills,
      starterSkills: starterSkillsDir(searchPaths()),
      instructions: cfg.instructions,
      mcp: cfg.mcp,
      connectors: cfg.connectors,
      browser: cfg.browser,
      guard: cfg.guard,
      subagents: cfg.subagents,
      context: cfg.context,
      memoryAuto: cfg.memoryAuto,
      routing: cfg.routing,
      permissions: gate,
    });
    const old = harness;
    harness = next;
    templateRef = ref;
    await old?.close();
    return harness;
  };
  await loadHarness(opts.template ?? cfg.defaultTemplate ?? "default");

  /** Make `w` the workspace (as the folder picker does). Returns false when it already is. Throws if the policy or the folder refuses it. */
  const useWorkspace = async (w: string) => {
    if (path.resolve(w).toLowerCase() === path.resolve(harness!.workspace).toLowerCase()) return false;
    const prev = cfg;
    const prevForced = forcedWorkspace;
    forcedWorkspace = undefined;
    cfg = { ...cfg, workspace: w, recentWorkspaces: [w, ...(cfg.recentWorkspaces ?? []).filter((x) => x !== w)].slice(0, 8) };
    try {
      await loadHarness(templateRef);
    } catch (e) {
      cfg = prev;
      forcedWorkspace = prevForced;
      throw new HttpError(400, (e as Error).message);
    }
    writeConfig(cfg, base);
    return true;
  };

  // Background events for the app (scheduled runs starting and finishing), over one SSE stream.
  const listeners = new Set<http.ServerResponse>();
  const broadcast = (e: unknown) => {
    for (const r of listeners) r.write(`data: ${JSON.stringify(e)}\n\n`);
  };

  const tasks = new TaskStore(path.join(base, "schedules.json"));
  const runTask = async (t: ScheduledTask) => {
    const h = harness!;
    const s = store.create(h.template.id, t.model ?? info().defaultModel, `⏱ ${t.name}`);
    s.source = `schedule:${t.id}`;
    s.messages.push(h.userMessage(t.prompt));
    store.save(s);
    broadcast({ type: "task_started", task: { id: t.id, name: t.name }, session: s.id });
    const ac = new AbortController();
    running.set(s.id, ac);
    let error = "";
    try {
      await h.run(s.messages, {
        model: s.model,
        signal: ac.signal,
        sessionId: s.id,
        emit: (e) => {
          if (e.type === "message") store.save(s);
          if (e.type === "usage" && !e.sub && noteUsage(s, e.inputTokens)) store.save(s);
          if (e.type === "error") error = e.error;
        },
        // Nobody is there to ask: only tools the task allows may run without approval.
        approve: async (call) => !!t.allowTools?.includes(call.name),
      });
    } catch (e) {
      error = (e as Error).message;
    } finally {
      running.delete(s.id);
      store.save(s);
    }
    const last = [...s.messages].reverse().find((m) => m.role === "assistant" && m.content.some((p) => p.type === "text" && p.text.trim()));
    const text = last?.content.map((p) => (p.type === "text" ? p.text : "")).join(" ").replace(/\s+/g, " ").trim() ?? "";
    const r = { session: s.id, ok: !error, summary: (error || text || "Finished with no reply.").slice(0, 280) };
    broadcast({ type: "task_done", task: { id: t.id, name: t.name }, ...r });
    return r;
  };
  const studio = createStudio({ base, harness: () => harness!, store, broadcast, noTriggers: opts.noScheduler, defaultModel: () => info().defaultModel });
  const scheduler = new Scheduler(tasks, runTask);
  if (!opts.noScheduler) scheduler.start();
  const taskView = (t: ScheduledTask) => ({ ...t, when: describeSchedule(t.schedule) });

  const notices = new NoticeCenter(path.join(base, "notices.json"));
  const updateSettings = (): UpdateSettings =>
    policy?.updates === false ? { check: false } : { repo: harness!.template.updates?.repo, ...(cfg.updates ?? {}) };
  const voice = (): VoiceSettings => ({ ...(harness!.template.voice ?? {}), ...(cfg.voice ?? {}) });
  let modelDownload: { name: string; progress: number; error?: string } | undefined;

  // Team sharing on the local network: runs only while switched on (and not off by policy).
  const shelf = new Shelf(path.join(base, "shared"));
  // Fleet agent listener: only while switched on. It serves the agent protocol and nothing else.
  let fleetAgent: http.Server | undefined;
  let fleetAgentPort = 0;
  let fleetAgentError = "";
  const stopFleetAgent = async () => {
    const f = fleetAgent;
    fleetAgent = undefined;
    fleetAgentPort = 0;
    if (f) await new Promise((r) => (f.closeAllConnections?.(), f.close(r)));
  };
  const startFleetAgent = async () => {
    await stopFleetAgent();
    fleetAgentError = "";
    const want = opts.fleetPort ?? (cfg.fleetAgent?.enabled ? (cfg.fleetAgent.port ?? FLEET_AGENT_DEFAULT_PORT) : undefined);
    if (want === undefined) return;
    const srv = createFleetAgentServer(fleet, path.join(base, "fleet-audit"));
    try {
      await new Promise<void>((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(want, opts.fleetHost ?? "0.0.0.0", () => resolve());
      });
      fleetAgent = srv;
      const a = srv.address();
      fleetAgentPort = typeof a === "object" && a ? a.port : want;
    } catch (e) {
      fleetAgentError = `Could not listen on port ${want}: ${(e as Error).message}`;
    }
  };
  const fleetAgentView = () => ({ listening: !!fleetAgent, port: fleetAgentPort || cfg.fleetAgent?.port || FLEET_AGENT_DEFAULT_PORT, enabled: !!cfg.fleetAgent?.enabled || opts.fleetPort !== undefined, error: fleetAgentError || undefined, addresses: lanAddresses() });
  const lanAddresses = () =>
    Object.values(os.networkInterfaces())
      .flatMap((l) => l ?? [])
      .filter((i) => i.family === "IPv4" && !i.internal)
      .map((i) => i.address);
  let team: TeamSharing | undefined;
  let teamError = "";
  const sharingAllowed = policy?.sharing !== false;
  const startSharing = async () => {
    await team?.stop();
    team = undefined;
    teamError = "";
    const s = cfg.sharing;
    if (!sharingAllowed || !s?.enabled || !s.teamCode) return;
    try {
      const t = new TeamSharing(shelf, s);
      await t.start(opts.shareHost);
      team = t;
    } catch (e) {
      teamError = (e as Error).message;
    }
  };
  await startSharing();

  /** A snapshot of a skill, template or chat for the shelf. */
  const snapshot = (kind: ShareKind, ref: string): Omit<SharePayload, "item"> & { title: string; description?: string } => {
    const h = harness!;
    if (kind === "skill") {
      const sk = h.skills.find((x) => x.name === ref);
      if (!sk) throw new HttpError(404, "skill not found");
      return { title: sk.name, description: sk.description, files: sk.dir ? readFolder(sk.dir) : { "SKILL.md": fs.readFileSync(sk.file).toString("base64") } };
    }
    if (kind === "template") {
      const t = listTemplates(searchPaths()).find((x) => x.id === ref);
      if (!t) throw new HttpError(404, "template not found");
      return { title: t.name, description: t.description ?? `Template ${t.id}`, files: readFolder(t.dir) };
    }
    if (kind === "agent") {
      const ag = h.agents.get(ref);
      if (!ag) throw new HttpError(404, "agent not found");
      return { title: ag.name, description: ag.role || "Custom agent", files: { "agent.json": Buffer.from(JSON.stringify(h.agents.exportAgent(ref))).toString("base64") } };
    }
    if (kind === "workflow") {
      const w = studio.workflows.get(ref);
      if (!w) throw new HttpError(404, "workflow not found");
      const { id: _i, createdAt: _c, updatedAt: _u, version: _v, ...def } = w;
      void _i, _c, _u, _v;
      return { title: w.name, description: w.description || `${w.steps.length} steps`, files: { "workflow.json": Buffer.from(JSON.stringify(def)).toString("base64") } };
    }
    const sess = store.get(ref);
    if (!sess) throw new HttpError(404, "chat not found");
    // Images stay behind as paths; their data lives in the sender's workspace.
    const messages = sess.messages.map((m) => ({ ...m, native: undefined, content: m.content.map((p) => (p.type === "image" ? { ...p, data: undefined } : p)) }));
    return { title: sess.title, description: `${messages.filter((m) => m.role === "user").length} messages · ${sess.model}`, chat: { title: sess.title, model: sess.model, messages } };
  };

  /** Puts a teammate's item into this person's skills, templates or chats. */
  const install = (p: SharePayload): { kind: ShareKind; name: string; session?: string } => {
    const h = harness!;
    const free = (dir: string, want: string) => {
      let n = want;
      for (let i = 2; fs.existsSync(path.join(dir, n)); i++) n = `${want}-${i}`;
      return n;
    };
    if (p.item.kind === "skill" && p.files) {
      const main = p.files["SKILL.md"] ?? Object.entries(p.files).find(([k]) => k.endsWith(".md"))?.[1];
      if (!main) throw new HttpError(400, "the shared skill has no instructions");
      const meta = parseSkill(Buffer.from(main, "base64").toString("utf8"), p.item.title);
      const dir = h.userSkillsDir;
      const name = free(dir, skillSlug(meta.name) || "shared-skill");
      writeFolder(path.join(dir, name), p.files["SKILL.md"] ? p.files : { "SKILL.md": main });
      h.reloadSkills();
      return { kind: "skill", name };
    }
    if (p.item.kind === "template" && p.files?.["harness.yaml"]) {
      const raw = YAML.parse(Buffer.from(p.files["harness.yaml"], "base64").toString("utf8")) ?? {};
      const dir = userTemplatesDir(base);
      fs.mkdirSync(dir, { recursive: true });
      const id = free(dir, String(raw.id ?? "shared-template").replace(/[^\w-]/g, "-"));
      raw.id = id;
      // A folder path to its base template only made sense on the sender's machine; keep the id.
      if (typeof raw.extends === "string" && /[\\/]/.test(raw.extends)) raw.extends = raw.extends.split(/[\\/]/).filter(Boolean).pop();
      writeFolder(path.join(dir, id), { ...p.files, "harness.yaml": Buffer.from(YAML.stringify(raw)).toString("base64") });
      return { kind: "template", name: id };
    }
    if (p.item.kind === "agent" && p.files?.["agent.json"]) {
      const a = h.agents.importAgent(JSON.parse(Buffer.from(p.files["agent.json"], "base64").toString("utf8")));
      return { kind: "agent", name: a.name };
    }
    if (p.item.kind === "workflow" && p.files?.["workflow.json"]) {
      const def = JSON.parse(Buffer.from(p.files["workflow.json"], "base64").toString("utf8"));
      // A shared workflow arrives switched off, with a fresh hook token, for its new owner to check.
      const w = studio.workflows.create({ ...def, enabled: false, trigger: def?.trigger?.kind === "hook" ? { kind: "hook" } : def?.trigger });
      return { kind: "workflow", name: w.name };
    }
    if (p.item.kind === "chat" && p.chat) {
      const sess = store.create(h.template.id, p.chat.model, `${p.chat.title} (from ${p.item.by})`.slice(0, 120));
      sess.messages = p.chat.messages;
      sess.source = `shared:${p.item.by}`;
      store.save(sess);
      return { kind: "chat", name: sess.title, session: sess.id };
    }
    throw new HttpError(400, "the shared item is incomplete");
  };

  const pendingApprovals = new Map<string, (ok: boolean) => void>();
  const running = new Map<string, AbortController>();

  const routingView = () => {
    const h = harness!;
    const t = h.tiers;
    const ref = (m?: { provider: string; id: string }) => (m ? `${m.provider}/${m.id}` : undefined);
    return { enabled: h.routingOn, wanted: !!cfg.routing?.enabled, small: ref(t.small), large: ref(t.large), settings: cfg.routing ?? {} };
  };

  /** What the local runtimes have installed, asked at most every 30 s and never waiting long. */
  let localCache: { at: number; models: { id: string; provider: string; label: string; local: true; ref: string; context?: number; speed: unknown; priceLabel: string }[] } = { at: 0, models: [] };
  const localModels = async () => {
    if (Date.now() - localCache.at < 30_000) return localCache.models;
    const out: typeof localCache.models = [];
    await Promise.all(
      ["ollama", "lmstudio", "llamacpp"].map(async (id) => {
        const p = harness!.providers.get(id);
        if (!p?.listModels) return;
        try {
          const names = await Promise.race([p.listModels(), new Promise<string[]>((_, no) => setTimeout(() => no(new Error("slow")), 1500))]);
          const ctx = typeof harness!.contextSettings === "object" ? harness!.contextSettings.window : undefined;
          for (const n of names)
            out.push({ id: n, provider: id, label: `${n} (${id})`, local: true, ref: `${id}/${n}`, context: windowFor(id, undefined, ctx), speed: harness!.stats.speed(`${id}/${n}`), priceLabel: "free, on this machine" });
        } catch {
          /* runtime not running: nothing to add */
        }
      }),
    );
    localCache = { at: Date.now(), models: out };
    return out;
  };

  /** The default model, unless it belongs to a local runtime that is running without it: then the first model that is installed. */
  const installedOrDefault = (ref: string) => {
    const runtime = ref.split("/")[0];
    if (!["ollama", "lmstudio", "llamacpp"].includes(runtime)) return ref;
    const mine = localCache.models.filter((m) => m.provider === runtime);
    return mine.length && !mine.some((m) => m.ref === ref) ? mine[0].ref : ref;
  };

  const info = () => {
    const h = harness!;
    const t = h.template;
    const ctxWindow = typeof h.contextSettings === "object" ? h.contextSettings.window : undefined;
    return {
      version: VERSION,
      template: { id: t.id, name: t.name, description: t.description, brand: { ...t.brand, logo: t.brand.logo ? "/api/logo" : undefined } },
      models: [
        ...(h.routingOn
          ? [{
              id: "auto",
              provider: "auto",
              label: "Auto",
              ref: "auto",
              auto: true,
              context: windowFor(h.tiers.large?.provider ?? h.model().provider, h.tiers.large?.context, ctxWindow),
              priceLabel: "easy tasks on the small model, hard ones on the large",
            }]
          : []),
        ...t.models.map((m) => {
          const ref = `${m.provider}/${m.id}`;
          return {
            ...m,
            ref,
            context: windowFor(m.provider, m.context, ctxWindow),
            speed: h.stats.speed(ref),
            priceLabel: priceLabel(m),
          };
        }),
      ],
      defaultModel: h.routingOn ? "auto" : installedOrDefault(`${h.model().provider}/${h.model().id}`),
      routing: routingView(),
      tools: [...h.tools.values()].map((x) => ({ name: x.spec.name, description: x.spec.description, policy: x.policy })),
      skills: h.skills.map((s) => ({ name: s.name, description: s.description, source: s.source, enabled: s.enabled })),
      mcpErrors: h.mcpErrors,
      workspace: h.workspace,
      platform: process.platform,
      policy: policySummary(policy),
      connectors: Object.entries(h.template.mcp).map(([name, c]) => ({
        name,
        source: cfg.mcp?.[name] ? "user" : "template",
        target: c.url ?? [c.command, ...(c.args ?? [])].join(" "),
        tools: [...h.tools.keys()].filter((k) => k.startsWith(name.replace(/[^a-zA-Z0-9_-]/g, "_") + "__")).length,
        error: h.mcpErrors[name],
      })),
      builtinConnectors: BUILTIN_CONNECTORS.map((name) => ({
        name,
        on: h.connectors.some((c) => c.name === name),
        tools: h.connectors.find((c) => c.name === name)?.tools ?? [],
        allowed: connectorAllowed(policy, name),
        preset: !!h.template.connectors?.[name],
      })),
      recentWorkspaces: (cfg.recentWorkspaces ?? []).filter((w) => fs.existsSync(w)),
      rawBase: `/raw/${previewToken}`,
      scheduler: !opts.noScheduler,
      voice: voiceStatus(base, voice()),
      browser: { available: !!harness!.browser, path: findBrowser({ ...(t.browser ?? {}), ...(cfg.browser ?? {}) }) ?? null, allowed: policy?.browser !== false },
      sandbox: { ...h.sandbox, kind: sandboxKind() ?? null },
    };
  };

  const previewToken = randomBytes(18).toString("hex");
  const serveRaw = (url: URL, res: http.ServerResponse) => {
    const [, , tok, ...rest] = url.pathname.split("/");
    if (tok !== previewToken) return send(res, 401, { error: "unauthorized" });
    try {
      let full = confine(harness!.workspace, decodeURIComponent(rest.join("/")) || ".");
      if (fs.existsSync(full) && fs.statSync(full).isDirectory()) full = path.join(full, "index.html");
      if (!fs.existsSync(full)) return send(res, 404, { error: "not found" });
      res.writeHead(200, { "content-type": mimeFor(full), "cache-control": "no-store", "x-content-type-options": "nosniff" });
      fs.createReadStream(full).pipe(res);
    } catch (e) {
      send(res, 400, { error: (e as Error).message });
    }
  };

  // An artifact version as a page of its own. The CSP keeps it offline: inline code runs, nothing loads from the network.
  const serveArtifact = (url: URL, res: http.ServerResponse) => {
    const [, , tok, session, id, v] = url.pathname.split("/");
    if (tok !== previewToken) return send(res, 401, { error: "unauthorized" });
    const art = harness!.artifacts.get(session, id);
    const ver = art?.versions[(Number(v) || art.versions.length) - 1];
    if (!art || !ver) return send(res, 404, { error: "not found" });
    const type = art.type === "html" ? "text/html; charset=utf-8" : art.type === "svg" ? "image/svg+xml" : "text/plain; charset=utf-8";
    res.writeHead(200, {
      "content-type": type,
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:",
    });
    res.end(ver.content);
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    const url = new URL(req.url ?? "/", "http://localhost");
    // Workspace files for the preview pane: /raw/<preview token>/<path>. The token only opens this
    // route, so a previewed web page cannot use it to call the API; relative links keep working.
    if (url.pathname.startsWith("/raw/")) return serveRaw(url, res);
    if (url.pathname.startsWith("/art/")) return serveArtifact(url, res);
    // The local workflow hook checks its own per-workflow token, not the app's.
    if (url.pathname.startsWith("/hooks/")) return studio.hook(req, res, url).catch((e) => send(res, e instanceof HttpError ? e.status : 500, { error: (e as Error).message }));
    // <img> tags cannot send headers, so the logo also accepts the token as ?t=.
    const authed = req.headers.authorization === `Bearer ${opts.token}` || (url.pathname === "/api/logo" && url.searchParams.get("t") === opts.token);
    if (opts.token && !authed) return send(res, 401, { error: "unauthorized" });

    const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
    try {
      if (parts[0] !== "api") return send(res, 404, { error: "not found" });
      const [, a, b, c, d, e2] = parts;

      if (a === "health") return send(res, 200, { ok: true });
      if ((a === "agents" || a === "workflows") && (await studio.handle(req, res, parts))) return;
      if (a === "notices") {
        if (req.method === "GET") {
          // The update check runs in the background; this answers with what is known now.
          void notices.checkForUpdate(updateSettings());
          return send(res, 200, { version: notices.version, notices: notices.list(await harness!.health(url.searchParams.get("model") ?? undefined)) });
        }
        if (b === "dismiss" && req.method === "POST") {
          const { id } = await body(req);
          notices.dismiss(String(id ?? ""));
          return send(res, 200, { ok: true });
        }
        if (b === "check" && req.method === "POST") {
          const r = await notices.checkForUpdate(updateSettings(), true);
          return send(res, 200, { version: notices.version, available: r ?? null, enabled: updateSettings().check !== false });
        }
      }
      if (a === "info" && req.method === "GET") {
        // Models installed in a local runtime (Ollama, LM Studio, llama.cpp) join the list, so the app can pick them.
        const all = await localModels();
        const i = info();
        const listed = new Set(i.models.map((m) => (m as { ref?: string }).ref));
        const found = all.filter((m) => !listed.has(m.ref));
        return send(res, 200, found.length ? { ...i, models: [...i.models, ...found] } : i);
      }
      if (a === "logo" && req.method === "GET") {
        const logo = harness!.template.brand.logo;
        if (!logo || !fs.existsSync(logo)) return send(res, 404, { error: "no logo" });
        const type = logo.endsWith(".svg") ? "image/svg+xml" : logo.endsWith(".png") ? "image/png" : "application/octet-stream";
        res.writeHead(200, { "content-type": type });
        return void res.end(fs.readFileSync(logo));
      }

      if (a === "templates" && req.method === "GET") return send(res, 200, listTemplates(searchPaths()).filter((t) => templateAllowed(policy, t.id)));
      if (a === "templates" && req.method === "POST") {
        const { id } = await body(req);
        if (!templateAllowed(policy, id)) return send(res, 403, { error: "Your organisation's policy locks the template." });
        await loadHarness(id);
        cfg = { ...cfg, defaultTemplate: id };
        writeConfig(cfg, base);
        return send(res, 200, info());
      }

      if (a === "config" && req.method === "GET") {
        const masked = Object.fromEntries(Object.entries(cfg.keys ?? {}).map(([k, v]) => [k, v ? `…${v.slice(-4)}` : ""]));
        const { permissions: _p, ...rest } = cfg;
        return send(res, 200, { ...rest, keys: masked });
      }
      if (a === "permissions") {
        if (!b && req.method === "GET") return send(res, 200, permissionsView());
        try {
          const { level, password, current, next } = await body(req);
          if (!b && req.method === "POST") {
            if (!isPermissionLevel(level)) throw new HttpError(400, `level is one of ${PERMISSION_LEVELS.join(", ")}`);
            gate.set(level, typeof password === "string" ? password : undefined);
            savePermissions();
            return send(res, 200, permissionsView());
          }
          if (b === "password" && req.method === "POST") {
            gate.setPassword(String(next ?? ""), typeof current === "string" ? current : undefined);
            savePermissions();
            return send(res, 200, permissionsView());
          }
          if (b === "password" && req.method === "DELETE") {
            gate.clearPassword(typeof current === "string" ? current : undefined);
            savePermissions();
            return send(res, 200, permissionsView());
          }
        } catch (e) {
          if (e instanceof PermissionError) throw new HttpError(403, e.message);
          throw e;
        }
      }
      if (a === "config" && req.method === "PUT") {
        const raw = await body(req);
        delete raw?.permissions;
        const next = cleanConfig(raw);
        for (const [k, v] of Object.entries(raw ?? {})) if (k !== "keys" && v !== null && !(k in next)) throw new HttpError(400, `the setting "${k}" has the wrong shape`);
        if (next.workspace && !fs.statSync(next.workspace, { throwIfNoEntry: false })?.isDirectory()) throw new HttpError(400, `There is no folder at ${next.workspace}.`);
        const keys = { ...(cfg.keys ?? {}) };
        for (const [k, v] of Object.entries(next.keys ?? {})) {
          if (v === "") delete keys[k];
          else if (!v.startsWith("…")) keys[k] = v;
        }
        const prev = cfg;
        const prevForced = forcedWorkspace;
        if (next.workspace) forcedWorkspace = undefined;
        cfg = { ...cfg, ...next, keys };
        if (next.workspace) cfg.recentWorkspaces = [next.workspace, ...(cfg.recentWorkspaces ?? []).filter((w) => w !== next.workspace)].slice(0, 8);
        try {
          await loadHarness(templateRef);
        } catch (e) {
          cfg = prev;
          forcedWorkspace = prevForced;
          throw new HttpError(400, (e as Error).message);
        }
        writeConfig(cfg, base);
        if (JSON.stringify(prev.sharing ?? {}) !== JSON.stringify(cfg.sharing ?? {})) await startSharing();
        return send(res, 200, { ok: true, sharingError: teamError || undefined });
      }

      if (a === "skills") {
        const h = harness!;
        h.reloadSkills();
        const builtin = h.builtinSkillNames;
        const view = (s: (typeof h.skills)[number]) => ({
          name: s.name,
          description: s.description,
          category: s.category,
          source: s.source,
          /** A skill of yours that replaces one shipped with the app: deleting it restores the original. */
          overrides: s.source !== "starter" && s.source !== "template" && builtin.has(s.name),
          enabled: s.enabled,
          resources: s.resources,
          file: s.file,
        });
        if (!b && req.method === "GET") return send(res, 200, h.skills.map(view));
        const locked = () => send(res, 403, { error: "Your organisation's policy does not allow changing skills." });
        if (!b && req.method === "POST") {
          if (skillsLocked) return locked();
          const { name, description, body: text, category } = await body(req);
          createSkill(h.userSkillsDir, { name, description, body: text ?? "", category });
          h.reloadSkills();
          return send(res, 200, h.skills.map(view));
        }
        const s = h.skills.find((x) => x.name === b);
        if (!s) return send(res, 404, { error: "skill not found" });
        if (req.method === "GET") return send(res, 200, { ...view(s), body: s.body });
        if (req.method === "POST" && c === "copy") {
          // Copy into the user's own skills so it can be edited. Same name = replaces the original in the list.
          if (skillsLocked || policy?.skills?.userSkills === false) return locked();
          const { name: newName } = await body(req);
          copySkill(s, h.userSkillsDir, typeof newName === "string" && newName.trim() ? newName : undefined);
          h.reloadSkills();
          return send(res, 200, h.skills.map(view));
        }
        if (req.method === "PUT") {
          const next = await body(req);
          if (typeof next.enabled === "boolean") {
            const set = new Set(cfg.disabledSkills ?? []);
            next.enabled ? set.delete(s.name) : set.add(s.name);
            cfg = { ...cfg, disabledSkills: [...set] };
            writeConfig(cfg, base);
            h.reloadSkills(cfg.disabledSkills);
          }
          if (typeof next.body === "string" || typeof next.description === "string") {
            if (skillsLocked) return locked();
            if (s.source === "template" || s.source === "starter") return send(res, 400, { error: "built-in skills are read-only; make your own copy to edit" });
            createSkill(s.dir ? path.dirname(s.dir) : path.dirname(s.file), { name: s.name, description: next.description ?? s.description, body: next.body ?? s.body }, true);
            h.reloadSkills();
          }
          return send(res, 200, h.skills.map(view));
        }
        if (req.method === "DELETE") {
          if (skillsLocked) return locked();
          deleteSkill(s);
          h.reloadSkills();
          return send(res, 200, h.skills.map(view));
        }
      }

      if (a === "folders" && req.method === "GET") {
        // The "choose a folder" dialog: folders on this computer.
        return send(res, 200, listFolders(url.searchParams.get("path") ?? undefined, policy));
      }
      if (a === "tree" && req.method === "GET") {
        // The file browser: one level of the workspace.
        try {
          return send(res, 200, listTree(harness!.workspace, url.searchParams.get("path") ?? ""));
        } catch (e) {
          throw new HttpError(400, (e as Error).message);
        }
      }
      if (a === "preview" && req.method === "GET") {
        const rel = url.searchParams.get("path") ?? "";
        // The pane polls with ?since=<mtime>; an unchanged file costs one stat, not a conversion.
        const since = Number(url.searchParams.get("since"));
        if (since) {
          const full = confine(harness!.workspace, rel);
          const m = fs.existsSync(full) ? fs.statSync(full).mtimeMs : 0;
          if (m === since) return send(res, 200, { unchanged: true, mtime: m });
        }
        const p = await preview(harness!.workspace, rel);
        return send(res, 200, { ...p, raw: `/raw/${previewToken}/${rel.split("/").map(encodeURIComponent).join("/")}` });
      }
      if (a === "open" && req.method === "POST") {
        // Open a workspace file in its default app, or show it in the file manager.
        const { path: rel, reveal } = await body(req);
        const full = confine(harness!.workspace, rel);
        const target = reveal && process.platform !== "darwin" && process.platform !== "win32" ? path.dirname(full) : full;
        const [cmd, args] =
          process.platform === "darwin" ? ["open", reveal ? ["-R", full] : [full]] : process.platform === "win32" ? ["explorer.exe", reveal ? [`/select,${full}`] : [full]] : ["xdg-open", [target]];
        spawn(cmd, args, { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
        return send(res, 200, { ok: true });
      }
      if (a === "notes") {
        // The workspace's ENCLAVE.md: instructions and context for every chat in this folder.
        const f = path.join(harness!.workspace, "ENCLAVE.md");
        if (req.method === "GET") return send(res, 200, { text: fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "", file: f });
        if (req.method === "PUT") {
          const { text } = await body(req);
          if (text !== undefined && typeof text !== "string") throw new HttpError(400, "text must be text");
          if (String(text ?? "").trim()) fs.writeFileSync(f, String(text));
          else fs.rmSync(f, { force: true });
          return send(res, 200, { ok: true });
        }
      }
      if (a === "events" && req.method === "GET") {
        res.socket?.setNoDelay(true);
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(": connected\n\n");
        listeners.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
        req.on("close", () => (clearInterval(ping), listeners.delete(res)));
        return;
      }
      if (a === "schedules") try {
        if (!b && req.method === "GET") return send(res, 200, tasks.list().map(taskView));
        if (!b && req.method === "POST") return send(res, 200, taskView(tasks.add(await body(req))));
        if (!b && req.method === "PUT") {
          // Check a schedule as it is typed: its description and the next three times.
          const { schedule } = await body(req);
          if (typeof schedule !== "string" || !schedule.trim()) return send(res, 200, { ok: false, error: "type a schedule" });
          try {
            const { nextRun } = await import("./scheduler.js");
            const times: string[] = [];
            let d = new Date();
            for (let i = 0; i < 3; i++) (d = nextRun(schedule, d, i ? d : undefined)), times.push(d.toISOString());
            return send(res, 200, { ok: true, when: describeSchedule(schedule), next: times });
          } catch (e) {
            return send(res, 200, { ok: false, error: (e as Error).message });
          }
        }
        if (b && !c && req.method === "PUT") return send(res, 200, taskView(tasks.update(b, await body(req))));
        if (b && !c && req.method === "DELETE") return tasks.remove(b), send(res, 200, { ok: true });
        if (b && c === "run" && req.method === "POST") {
          if (!tasks.get(b)) return send(res, 404, { error: "task not found" });
          scheduler.runNow(b).catch(() => {});
          return send(res, 202, { ok: true });
        }
      } catch (e) {
        if (e instanceof HttpError) throw e;
        const m = (e as Error).message;
        throw new HttpError(m === "task not found" ? 404 : 400, m);
      }
      if (a === "fleet") {
        const now = new Date();
        try {
          if (!b && req.method === "GET") return send(res, 200, { ...fleet.overview(now), file: fleet.file });
          if (b === "agent" && !c && req.method === "GET") return send(res, 200, fleetAgentView());
          if (b === "agent" && !c && req.method === "POST") {
            const { enabled, port } = await body(req);
            if (typeof enabled !== "boolean") return send(res, 400, { error: "enabled: true | false" });
            if (port !== undefined && !(Number.isInteger(port) && port >= 1 && port <= 65535)) return send(res, 400, { error: "port: 1 to 65535" });
            cfg = { ...cfg, fleetAgent: { enabled, ...(port !== undefined ? { port } : cfg.fleetAgent?.port ? { port: cfg.fleetAgent.port } : {}) } };
            writeConfig(cfg, base);
            await startFleetAgent();
            return send(res, 200, fleetAgentView());
          }
          if (b === "enroll-token" && !c && req.method === "POST") {
            const { client } = await body(req);
            return send(res, 200, { token: fleet.newEnrollToken(String(client ?? "")) });
          }
          if (b === "demo" && !c && req.method === "POST") return send(res, 200, { ...fleet.seedDemo(now), file: fleet.file });
          if (b === "devices" && c && !d && req.method === "GET") {
            const view = fleet.view(c, now);
            return view ? send(res, 200, view) : send(res, 404, { error: "unknown device" });
          }
          if (b === "devices" && c && d === "command" && req.method === "POST") {
            const { action, message, confirm } = await body(req);
            const command = fleet.queue(c, String(action ?? ""), typeof message === "string" ? message : "", "admin", typeof confirm === "string" ? confirm : "");
            return send(res, 200, { ...fleet.view(c, now), queued: command });
          }
        } catch (e) {
          const m = (e as Error).message;
          return send(res, /unknown device/.test(m) ? 404 : 400, { error: m });
        }
        return send(res, 404, { error: "not found" });
      }
      if (a === "git") {
        const h = harness!;
        const ws = h.workspace;
        const log = (tool: string, input: Record<string, unknown>, ok: boolean, started: number) =>
          h.audit.append({ ts: new Date().toISOString(), template: h.template.id, model: "-", tool, input, decision: "approved", ok, ms: Date.now() - started, summary: "" });
        // Every git action reports its own error text; a refusal is a 400 the app can show.
        const act = async <T,>(tool: string, input: Record<string, unknown>, fn: () => Promise<T>) => {
          const t0 = Date.now();
          try {
            const r = await fn();
            log(tool, input, true, t0);
            return r;
          } catch (e) {
            log(tool, input, false, t0);
            throw new HttpError(400, (e as Error).message);
          }
        };
        const state = () => gitState(ws).catch((e) => ({ repo: false, installed: !/not installed/.test((e as Error).message), files: [], branches: [], log: [], error: (e as Error).message }));
        if (!b && req.method === "GET") return send(res, 200, await state());
        if (b === "diff" && req.method === "GET") {
          try {
            const d = await gitDiff(ws, url.searchParams.get("path") ?? undefined);
            return send(res, 200, { lines: d.lines, truncated: d.truncated });
          } catch (e) {
            throw new HttpError(400, (e as Error).message);
          }
        }
        if (req.method === "POST") {
          const input = await body(req);
          if (b === "init") return await act("git_init", {}, () => gitInit(ws)), send(res, 200, await state());
          if (b === "commit") {
            const paths = Array.isArray(input.paths) ? input.paths.filter((p: unknown): p is string => typeof p === "string") : undefined;
            const r = await act("git_commit", { message: String(input.message ?? "").slice(0, 200), files: paths?.length ?? "all" }, () => gitCommit(ws, String(input.message ?? ""), paths));
            return send(res, 200, { ...r, state: await state() });
          }
          if (b === "branch") return await act("git_branch", { name: input.name }, () => gitBranch(ws, String(input.name ?? ""))), send(res, 200, await state());
          if (b === "switch") return await act("git_switch", { name: input.name }, () => gitSwitch(ws, String(input.name ?? ""))), send(res, 200, await state());
          if (b === "discard") {
            const r = await act("git_discard", { path: input.path }, () => gitDiscard(ws, String(input.path ?? "")));
            return send(res, 200, { result: r, state: await state() });
          }
          if (b === "undo-commit") {
            const r = await act("git_undo_commit", {}, () => gitUndoCommit(ws));
            return send(res, 200, { ...r, state: await state() });
          }
          if (b === "message" || b === "review") {
            try {
              const paths = Array.isArray(input.paths) ? input.paths.filter((p: unknown): p is string => typeof p === "string") : [];
              let text = "";
              if (paths.length) for (const p of paths.slice(0, 30)) text += `### ${p}\n${(await gitDiff(ws, p)).lines.map((l) => (l.op === "…" ? `@@ ${l.text}` : l.op + l.text)).join("\n")}\n\n`;
              else text = (await gitDiff(ws)).text;
              if (!text.trim()) throw new GitError("There are no changes to look at.");
              const out = b === "message" ? await h.suggestCommitMessage(text) : await h.reviewDiff(text);
              return send(res, 200, { text: out });
            } catch (e) {
              throw new HttpError(e instanceof GitError ? 400 : 502, (e as Error).message);
            }
          }
        }
      }
      if (a === "usage" && req.method === "GET") {
        const days = Math.min(365, Math.max(1, Number(url.searchParams.get("days")) || 30));
        return send(res, 200, { ...harness!.usage.summary(days), routing: routingView() });
      }
      if (a === "routing") {
        if (req.method === "GET") return send(res, 200, routingView());
        if (req.method === "PUT") {
          const { enabled, small, large, cloud } = await body(req);
          const ok = (v: unknown) => typeof v === "string" && v.length < 200;
          cfg = { ...cfg, routing: { enabled: !!enabled, ...(ok(small) && small ? { small } : {}), ...(ok(large) && large ? { large } : {}), ...(typeof cloud === "boolean" ? { cloud } : {}) } };
          writeConfig(cfg, base);
          harness!.routing = cfg.routing!;
          return send(res, 200, routingView());
        }
      }
      if (a === "mcp") {
        const secretKey = /token|key|secret|pass|auth/i;
        const mask = (v: string) => `…${v.slice(-4)}`;
        const maskCfg = (c: McpServerConfig): McpServerConfig => ({
          ...c,
          ...(c.env ? { env: Object.fromEntries(Object.entries(c.env).map(([k, v]) => [k, secretKey.test(k) && v ? mask(v) : v])) } : {}),
          ...(c.headers ? { headers: Object.fromEntries(Object.entries(c.headers).map(([k, v]) => [k, v ? mask(v) : v])) } : {}),
          args: c.args?.map((x) => (/^[a-z]+:\/\/[^/]*:[^/]*@/i.test(x) ? x.replace(/:\/\/([^:/]*):[^@]*@/, "://$1:…@") : x)),
        });
        const view = () => {
          const h = harness!;
          const names = Object.keys(h.template.mcp);
          // A server switched off is dropped by the admin policy filter only if not allowed; it stays in cfg.mcp.
          for (const n of Object.keys(cfg.mcp ?? {})) if (!names.includes(n) && cfg.mcp![n].disabled) names.push(n);
          return {
            catalog: CATALOG,
            servers: names.map((name) => {
              const c = h.template.mcp[name] ?? cfg.mcp![name];
              const offered = h.mcpOffered[name] ?? [];
              return {
                name,
                config: maskCfg(c),
                source: cfg.mcp?.[name] ? "user" : "template",
                status: c.disabled ? "off" : h.mcpErrors[name] ? "error" : h.mcpOffered[name] ? "on" : "off",
                error: h.mcpErrors[name],
                tools: offered.map((t) => ({ ...t, policy: h.tools.get(mcpToolName(name, t.name))?.policy ?? c.tools?.[t.name] ?? c.policy ?? "ask" })),
              };
            }),
          };
        };
        // Real secrets for a config the person edited: a masked value ("…abcd") keeps what was saved.
        const unmask = (name: string, c: McpServerConfig): McpServerConfig => {
          const old = cfg.mcp?.[name] ?? harness!.template.mcp[name];
          const fix = (now?: Record<string, string>, was?: Record<string, string>) => now && Object.fromEntries(Object.entries(now).map(([k, v]) => [k, v.startsWith("…") && was?.[k] ? was[k] : v]));
          return { ...c, ...(c.env ? { env: fix(c.env, old?.env) } : {}), ...(c.headers ? { headers: fix(c.headers, old?.headers) } : {}), ...(c.args && old?.args ? { args: c.args.map((x, i) => (x.includes(":…@") && old.args![i] ? old.args![i] : x)) } : {}) };
        };
        const apply = async () => {
          writeConfig(cfg, base);
          await loadHarness(templateRef);
          return send(res, 200, view());
        };
        if (!b && req.method === "GET") return send(res, 200, view());
        if (b === "test" && req.method === "POST") {
          const { config, name, catalog } = await body(req);
          try {
            const c = catalog ? fromCatalog(CATALOG.find((e) => e.id === catalog.id) ?? (() => { throw new Error("unknown catalog entry"); })(), catalog.values ?? {}) : unmask(String(name ?? ""), config ?? {});
            return send(res, 200, { ok: true, tools: await testMcpServer(c) });
          } catch (e) {
            return send(res, 200, { ok: false, error: (e as Error).message });
          }
        }
        if (b && b !== "test") {
          const name = b.replace(/[^\w-]/g, "_");
          if (req.method === "PUT") {
            const { config, catalog } = await body(req);
            let c: McpServerConfig;
            try {
              c = catalog ? fromCatalog(CATALOG.find((e) => e.id === catalog.id) ?? (() => { throw new Error("unknown catalog entry"); })(), catalog.values ?? {}) : unmask(name, config ?? {});
            } catch (e) {
              throw new HttpError(400, (e as Error).message);
            }
            if (!c.url && !c.command) throw new HttpError(400, "Give a command to run or an address (https://…).");
            if (policy?.mcp === false || (Array.isArray(policy?.mcp) && !policy!.mcp.includes(name))) throw new HttpError(403, "Your organisation's policy does not allow this connector.");
            cfg = { ...cfg, mcp: { ...(cfg.mcp ?? {}), [name]: { ...(cfg.mcp?.[name]?.tools ? { tools: cfg.mcp[name].tools } : {}), ...c } } };
            return apply();
          }
          if (req.method === "PATCH") {
            // Switch off or on, or set what the assistant may do with a tool. A template's server is copied to the user's list first.
            const cur = cfg.mcp?.[name] ?? harness!.template.mcp[name];
            if (!cur) throw new HttpError(404, "no such connector");
            const { disabled, policy: pol, tool } = await body(req);
            const next: McpServerConfig = { ...cur };
            if (typeof disabled === "boolean") next.disabled = disabled || undefined;
            if (tool && typeof tool.name === "string" && ["allow", "ask", "deny"].includes(tool.policy)) next.tools = { ...(cur.tools ?? {}), [tool.name]: tool.policy };
            else if (["allow", "ask", "deny"].includes(pol)) (next.policy = pol), delete next.tools;
            cfg = { ...cfg, mcp: { ...(cfg.mcp ?? {}), [name]: next } };
            return apply();
          }
          if (req.method === "DELETE") {
            if (!cfg.mcp?.[name]) throw new HttpError(404, "Only connectors you added can be removed. Switch a template's connector off instead.");
            const { [name]: _gone, ...rest } = cfg.mcp;
            cfg = { ...cfg, mcp: rest };
            return apply();
          }
        }
      }
      if (a === "connectors") {
        if (b === "detect" && req.method === "GET") {
          const email = url.searchParams.get("email");
          return send(res, 200, { drive: detectDriveFolders(), email: email ? emailPreset(email) : undefined });
        }
        if (b === "test" && req.method === "POST") {
          // Settings as typed (not yet saved) can be tried; a password left masked uses the saved one.
          const { name, settings, password } = await body(req);
          if (!BUILTIN_CONNECTORS.includes(name)) return send(res, 400, { error: "unknown connector" });
          if (!connectorAllowed(policy, name)) return send(res, 403, { error: "Your organisation's policy turns this connector off." });
          const all = settings && typeof settings === "object" ? { ...harness!.connectorSettings, [name]: { ...harness!.template.connectors?.[name as BuiltinConnector], ...settings } } : harness!.connectorSettings;
          const secret = (k: string) => (typeof password === "string" && password && !password.startsWith("…") ? password : harness!.secret(k));
          try {
            return send(res, 200, { ok: true, message: await testConnector(name as BuiltinConnector, all, secret) });
          } catch (e) {
            return send(res, 200, { ok: false, message: (e as Error).message });
          }
        }
      }
      if (a === "voice") {
        if (!b && req.method === "GET") return send(res, 200, { ...voiceStatus(base, voice()), download: modelDownload, models: WHISPER_MODELS });
        if (b === "speak" && req.method === "POST") {
          const { text } = await body(req);
          if (typeof text !== "string") throw new HttpError(400, "text is required");
          // Answers when the speech ends or is stopped, so the app knows when to take down its Stop button.
          try {
            await speak(text, voice());
          } catch (e) {
            throw new HttpError(422, (e as Error).message);
          }
          return send(res, 200, { ok: true });
        }
        if (b === "stop" && req.method === "POST") return stopSpeaking(), send(res, 200, { ok: true });
        if (b === "transcribe" && req.method === "POST") {
          const { data } = await body(req);
          if (typeof data !== "string" || !data) throw new HttpError(400, "data (base64 WAV) is required");
          const wav = Buffer.from(data, "base64");
          if (wav.subarray(0, 4).toString() !== "RIFF") throw new HttpError(400, "send 16 kHz mono WAV audio");
          try {
            return send(res, 200, { text: await transcribe(wav, base, voice()) });
          } catch (e) {
            throw new HttpError(422, (e as Error).message);
          }
        }
        if (b === "model" && req.method === "POST") {
          const { name } = await body(req);
          if (!(name in WHISPER_MODELS)) throw new HttpError(400, "unknown model");
          if (modelDownload && !modelDownload.error && modelDownload.progress < 1) return send(res, 202, { download: modelDownload });
          modelDownload = { name, progress: 0 };
          downloadWhisperModel(base, name, (p) => (modelDownload!.progress = Math.min(0.999, p)))
            .then(() => (modelDownload!.progress = 1))
            .catch((e) => (modelDownload!.error = (e as Error).message));
          return send(res, 202, { download: modelDownload });
        }
      }
      if (a === "projects") {
        const ps = harness!.projects;
        const counts = () => {
          const n: Record<string, number> = {};
          for (const x of store.list()) if (x.project) n[x.project] = (n[x.project] ?? 0) + 1;
          return n;
        };
        if (!b && req.method === "GET") {
          const n = counts();
          return send(res, 200, ps.list().map((p) => ({ ...p, chats: n[p.id] ?? 0 })));
        }
        if (!b && req.method === "POST") {
          try {
            return send(res, 200, ps.create(await body(req)));
          } catch (e) {
            throw new HttpError(400, (e as Error).message);
          }
        }
        const p = b ? ps.get(b) : undefined;
        if (!p) return send(res, 404, { error: "project not found" });
        if (!c && req.method === "GET") return send(res, 200, { ...p, files: ps.files(p.id), chats: counts()[p.id] ?? 0, memories: ps.memory(p.id).list().length });
        if (!c && req.method === "PUT") {
          try {
            return send(res, 200, ps.update(p.id, await body(req)));
          } catch (e) {
            throw new HttpError(400, (e as Error).message);
          }
        }
        if (!c && req.method === "DELETE") {
          // The chats stay; they just leave the project.
          for (const x of store.list()) if (x.project === p.id) {
            const full = store.get(x.id);
            if (full) delete full.project, store.save(full);
          }
          ps.remove(p.id);
          return send(res, 200, { ok: true });
        }
        if (c === "memory") {
          // The project's own memory: facts that apply to this project only.
          const mem = ps.memory(p.id);
          const view = () => ({ entries: mem.list(), globalMemory: p.globalMemory !== false });
          if (!d && req.method === "GET") return send(res, 200, view());
          try {
            if (!d && req.method === "POST") {
              const { text } = await body(req);
              mem.add(String(text ?? ""), { source: "user" });
            } else if (d && req.method === "PUT") {
              const { text } = await body(req);
              mem.update(decodeURIComponent(d), { text: String(text ?? "") });
            } else if (d && req.method === "DELETE") mem.remove(decodeURIComponent(d));
            else if (!d && req.method === "DELETE") mem.clear();
            else return send(res, 404, { error: "not found" });
          } catch (e) {
            throw new HttpError(400, (e as Error).message);
          }
          return send(res, 200, view());
        }
        if (c === "files" && !d && req.method === "POST") {
          const { name, data } = await body(req);
          if (typeof name !== "string" || typeof data !== "string") throw new HttpError(400, "name and base64 data are required");
          ps.addFile(p.id, name, Buffer.from(data, "base64"));
          return send(res, 200, ps.files(p.id));
        }
        if (c === "files" && d && req.method === "DELETE") return ps.removeFile(p.id, decodeURIComponent(d)), send(res, 200, ps.files(p.id));
        if (c === "files" && d && req.method === "POST" && e2 === "copy") {
          // Copy a workspace file onto the project shelf.
          const name = ps.addFile(p.id, path.basename(decodeURIComponent(d)), fs.readFileSync(confine(harness!.workspace, decodeURIComponent(d))));
          return send(res, 200, { name, files: ps.files(p.id) });
        }
      }
      if (a === "sharing") {
        if (!sharingAllowed) return send(res, 403, { error: "Your organisation's policy turns team sharing off." });
        if (!b && req.method === "GET")
          return send(res, 200, {
            enabled: !!team,
            settings: cfg.sharing ?? {},
            name: team?.name,
            port: team?.port,
            addresses: team ? Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === "IPv4" && !i.internal).map((i) => `${i!.address}:${team!.port}`) : [],
            error: teamError || team?.error,
            peers: team?.peerList() ?? [],
            shelf: shelf.list(),
          });
        if (b === "code" && req.method === "POST") return send(res, 200, { code: newTeamCode() });
        if (b === "share" && req.method === "POST") {
          const { kind, ref } = await body(req);
          if (!["skill", "template", "chat", "agent", "workflow"].includes(kind) || typeof ref !== "string") throw new HttpError(400, "kind (skill, template, chat, agent or workflow) and ref are required");
          const snap = snapshot(kind, ref);
          const item = shelf.add({ item: { kind, title: snap.title, description: snap.description, by: team?.name ?? cfg.sharing?.name ?? os.userInfo().username }, files: snap.files, chat: snap.chat });
          return send(res, 200, item);
        }
        if (b === "shelf" && c && req.method === "DELETE") return shelf.remove(c), send(res, 200, shelf.list());
        if (!team) return send(res, 409, { error: "Team sharing is off. Turn it on in Settings." });
        if (b === "peers" && c && req.method === "GET") {
          try {
            return send(res, 200, await team.shelfOf(decodeURIComponent(c)));
          } catch (e) {
            throw new HttpError(502, (e as Error).message);
          }
        }
        if (b === "import" && req.method === "POST") {
          const { peer, id } = await body(req);
          let p: SharePayload;
          try {
            p = await team.fetchItem(String(peer), String(id));
          } catch (e) {
            throw new HttpError(502, (e as Error).message);
          }
          return send(res, 200, install(p));
        }
      }
      if (a === "search" && req.method === "GET") return send(res, 200, store.search(url.searchParams.get("q") ?? ""));

      if (a === "files" && req.method === "POST") {
        // An attachment from the app: saved into the workspace's attachments/ folder.
        const { name, data } = await body(req);
        if (typeof name !== "string" || typeof data !== "string") return send(res, 400, { error: "name and base64 data are required" });
        return send(res, 200, { path: harness!.attach(name, Buffer.from(data, "base64")) });
      }
      if (a === "memory") {
        const mem = harness!.memory;
        const view = () => ({ text: mem.read(), items: mem.items(), entries: mem.list(), workspace: harness!.workspace, auto: harness!.memoryAuto });
        if (req.method === "GET" && !b) return send(res, 200, view());
        if (req.method === "PUT" && !b) {
          const { text } = await body(req);
          mem.write(String(text ?? ""));
          return send(res, 200, view());
        }
        // Single entries: add, edit (text or scope), remove; and the learning switch.
        if (req.method === "POST" && !b) {
          const { text, scope } = await body(req);
          try {
            mem.add(String(text ?? ""), { scope: scope === "folder" ? "folder" : "global", folder: harness!.workspace, source: "user" });
          } catch (e) {
            throw new HttpError(400, (e as Error).message);
          }
          return send(res, 200, view());
        }
        if (req.method === "PATCH" && b === "auto") {
          const { on } = await body(req);
          harness!.memoryAuto = !!on;
          cfg.memoryAuto = !!on;
          writeConfig(cfg, base);
          return send(res, 200, view());
        }
        if (b && req.method === "PATCH") {
          const { text, scope } = await body(req);
          try {
            mem.update(b, { text: typeof text === "string" ? text : undefined, scope: scope === "folder" || scope === "global" ? scope : undefined, folder: harness!.workspace });
          } catch (e) {
            throw new HttpError(404, (e as Error).message);
          }
          return send(res, 200, view());
        }
        if (b && req.method === "DELETE") {
          try {
            mem.remove(b);
          } catch (e) {
            throw new HttpError(404, (e as Error).message);
          }
          return send(res, 200, view());
        }
        if (!b && req.method === "DELETE") {
          mem.clear();
          return send(res, 200, view());
        }
      }

      if (a === "audit" && req.method === "GET") {
        const limit = Number(url.searchParams.get("limit")) || 200;
        return send(res, 200, harness!.audit.read({ limit, session: url.searchParams.get("session") ?? undefined }));
      }

      if (a === "approvals" && b && req.method === "POST") {
        const { approve } = await body(req);
        const fn = pendingApprovals.get(b);
        if (!fn) return send(res, 404, { error: "no pending approval" });
        pendingApprovals.delete(b);
        fn(!!approve);
        return send(res, 200, { ok: true });
      }

      if (a === "hooks" && b === "open" && req.method === "POST") {
        const file = path.join(base, "hooks.yaml");
        if (!fs.existsSync(file)) fs.writeFileSync(file, "# Lifecycle hooks for this machine. See README.md.\n[]\n");
        const [cmd, args] = process.platform === "darwin" ? ["open", [file]] : process.platform === "win32" ? ["explorer.exe", [file]] : ["xdg-open", [file]];
        spawn(cmd, args, { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
        return send(res, 200, { ok: true });
      }
      if (a === "hooks" && req.method === "GET") {
        return send(res, 200, {
          hooks: harness!.hooks,
          file: path.join(base, "hooks.yaml"),
          policy: policySummary(policy)?.hooks,
          sandbox: !!policy?.hooksSandbox,
          failures: harness!.audit
            .read({ limit: 300 })
            .filter((e) => e.tool.startsWith("hook:") && !e.ok)
            .slice(0, 20),
        });
      }

      if (a === "sessions") {
        if (!b && req.method === "GET") {
          const pr = url.searchParams.get("project");
          return send(res, 200, pr ? store.list().filter((x) => x.project === pr) : store.list());
        }
        if (!b && req.method === "POST") {
          const { model, project, agent, thinking } = await body(req);
          const ag = typeof agent === "string" ? harness!.agents.get(agent) : undefined;
          // A chat with an agent starts on the agent's model and thinking level.
          const s = store.create(harness!.template.id, model ?? ag?.model ?? info().defaultModel);
          if (typeof project === "string" && harness!.projects.get(project)) s.project = project;
          if (ag) s.agent = ag.id;
          if (isThinkingLevel(thinking ?? ag?.thinking ?? cfg.thinking)) s.thinking = thinking ?? ag?.thinking ?? cfg.thinking;
          store.save(s);
          return send(res, 200, withContext(s, effectiveKeepTurns(harness)));
        }
        const s = b ? store.get(b) : undefined;
        if (!s) return send(res, 404, { error: "session not found" });
        if (!c && req.method === "GET") return send(res, 200, withContext(s, effectiveKeepTurns(harness)));
        if (!c && req.method === "DELETE") return store.delete(s.id), send(res, 200, { ok: true });
        if (c === "plan" && !d) {
          if (req.method === "GET") return send(res, 200, s.plan ?? null);
          if (req.method === "PATCH") {
            if (running.has(s.id)) return send(res, 409, { error: "already running" });
            if (!s.plan || s.plan.status !== "review") return send(res, 400, { error: "There is no plan waiting for review." });
            const { markdown, steps } = await body(req);
            if (typeof markdown === "string" && markdown.trim()) s.plan.markdown = markdown.trim();
            if (Array.isArray(steps)) {
              const cleaned: GoalStep[] = steps
                .map((x): GoalStep | undefined => {
                  if (typeof x === "string") return x.trim() ? { step: x.trim(), status: "pending" } : undefined;
                  if (!x || typeof x !== "object") return undefined;
                  const o = x as { step?: unknown; status?: unknown };
                  const step = String(o.step ?? "").trim();
                  if (!step) return undefined;
                  return { step, status: o.status === "done" || o.status === "in_progress" ? o.status : "pending" };
                })
                .filter((x): x is GoalStep => !!x);
              if (!cleaned.length) return send(res, 400, { error: "Give at least one step." });
              s.plan.steps = cleaned;
            }
            if (s.plan.artifactId) {
              try {
                harness!.artifacts.update(s.id, s.plan.artifactId, { content: s.plan.markdown, title: "Plan", msg: s.messages.length });
              } catch {
                /* the artifact may have been removed */
              }
            }
            store.save(s);
            return send(res, 200, s);
          }
          if (req.method === "DELETE") {
            if (running.has(s.id)) return send(res, 409, { error: "Stop the run first." });
            delete s.plan;
            store.save(s);
            return send(res, 200, { ok: true });
          }
          if (req.method === "POST") {
            const { text, model, thinking, files } = await body(req);
            if (running.has(s.id)) return send(res, 409, { error: "already running" });
            if (typeof text !== "string" || !text.trim()) return send(res, 400, { error: "Say what you want planned." });
            if (s.plan?.status === "review")
              return send(res, 409, { error: "A plan is already waiting for review. Approve, edit or discard it first." });
            if (model) s.model = model;
            if (isThinkingLevel(thinking)) s.thinking = thinking;
            if (!s.messages.length) s.title = titleFrom(text);
            s.plan = newPlan(text);
            s.plan.createdMsg = s.messages.length;
            s.messages.push(harness!.userMessage(text, Array.isArray(files) ? files.map(String) : []));
            store.save(s);
            res.socket?.setNoDelay(true);
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
            const emit = (e: AgentEvent | { type: "session"; session: unknown }) => res.write(`data: ${JSON.stringify(e)}\n\n`);
            emit({ type: "session", session: { id: s.id, title: s.title } });
            const ac = new AbortController();
            running.set(s.id, ac);
            req.on("close", () => {
              if (!res.writableEnded) ac.abort();
            });
            try {
              await harness!.run(s.messages, {
                model: s.model,
                thinking: s.thinking,
                agent: s.agent && harness!.agents.get(s.agent) ? s.agent : undefined,
                signal: ac.signal,
                sessionId: s.id,
                project: s.project,
                plan: s.plan,
                contextUsed: s.contextUsed,
                compaction: s.lastCompaction ? { cut: s.lastCompaction.cut, summary: s.lastCompaction.summary, tokensAfter: s.lastCompaction.tokensAfter } : undefined,
                emit: (e: AgentEvent) => {
                  emit(e);
                  if (e.type === "compaction") {
                    s.lastCompaction = { cut: e.from, summary: e.summary ?? "", at: new Date().toISOString(), tokensAfter: e.tokensAfter };
                    delete s.contextUsed;
                    store.save(s);
                  } else if (e.type === "usage" && !e.sub && noteUsage(s, e.inputTokens)) {
                    store.save(s);
                  } else if (e.type === "message" || e.type === "plan_ready" || e.type === "plan") store.save(s);
                },
                approve: (call: { id: string }) =>
                  new Promise<boolean>((resolve) => {
                    if (ac.signal.aborted) return resolve(false);
                    const done = (ok: boolean) => {
                      pendingApprovals.delete(call.id);
                      resolve(ok);
                    };
                    pendingApprovals.set(call.id, done);
                    ac.signal.addEventListener("abort", () => done(false), { once: true });
                  }),
              });
            } catch (e) {
              emit({ type: "error", error: ac.signal.aborted ? "Stopped" : (e as Error).message });
            } finally {
              running.delete(s.id);
              store.save(s);
              res.end();
            }
            return;
          }
        }
        if (c === "plan" && d === "approve" && req.method === "POST") {
          if (running.has(s.id)) return send(res, 409, { error: "Stop the run first." });
          if (!s.plan || s.plan.status !== "review") return send(res, 400, { error: "There is no plan waiting for review." });
          s.plan.status = "approved";
          s.plan.approvedAt = new Date().toISOString();
          s.plan.approvedMsg = s.messages.length;
          store.save(s);
          return send(res, 200, s);
        }
        if (c === "artifacts") {
          if (!d && req.method === "GET") return send(res, 200, harness!.artifacts.list(s.id));
          const art = d ? harness!.artifacts.get(s.id, d) : undefined;
          if (!art) return send(res, 404, { error: "artifact not found" });
          if (!e2 && req.method === "GET") return send(res, 200, { ...art, raw: `/art/${previewToken}/${s.id}/${art.id}` });
          if (e2 === "save" && req.method === "POST") {
            const { version } = await body(req);
            if (version !== undefined && !art.versions[Number(version) - 1]) return send(res, 404, { error: "no such version" });
            return send(res, 200, { path: harness!.artifacts.saveToWorkspace(s.id, art.id, harness!.workspace, Number(version) || undefined) });
          }
        }
        if (c === "changes" && req.method === "GET") {
          const rel = url.searchParams.get("path");
          if (!rel) return send(res, 200, harness!.checkpoints.list(s.id));
          const orig = harness!.checkpoints.original(s.id, rel);
          const full = confine(harness!.workspace, rel);
          const after = fs.existsSync(full) ? fs.readFileSync(full) : undefined;
          const text = (b?: Buffer) => (b && !b.subarray(0, 8000).includes(0) && b.length < 2_000_000 ? b.toString("utf8") : undefined);
          const [bt, at] = [text(orig), text(after)];
          const diff = (orig ? bt !== undefined : true) && (after ? at !== undefined : true) ? lineDiff(bt ?? "", at ?? "").slice(0, 2000) : undefined;
          return send(res, 200, { path: rel, existedBefore: !!orig?.length, exists: !!after, diff });
        }
        if (c === "undo" && req.method === "POST") {
          const { path: rel } = await body(req);
          return send(res, 200, { restored: harness!.checkpoints.restore(s.id, typeof rel === "string" ? rel : undefined), changes: harness!.checkpoints.list(s.id) });
        }
        if (c === "export" && req.method === "POST") {
          // Saved into the workspace so it can be previewed, shared or attached like any other file.
          const name = (s.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "").trim().slice(0, 60) || "chat") + ".md";
          const rel = `exports/${name}`;
          const full = confine(harness!.workspace, rel);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, sessionMarkdown(s, harness!.template.brand.productName));
          return send(res, 200, { path: rel });
        }
        if (!c && req.method === "PUT") {
          const { title, pinned, project } = await body(req);
          if (project === null || project === "") delete s.project;
          else if (typeof project === "string") {
            if (!harness!.projects.get(project)) return send(res, 404, { error: "project not found" });
            s.project = project;
          }
          if (typeof title === "string" && title.trim()) s.title = title.trim().slice(0, 120);
          if (typeof pinned === "boolean") s.pinned = pinned;
          store.save(s);
          return send(res, 200, s);
        }
        if (c === "truncate" && req.method === "POST") {
          // Edit or retry: drop everything from message `keep` on, then the app sends again.
          if (running.has(s.id)) return send(res, 409, { error: "already running" });
          const { keep } = await body(req);
          const n = Number(keep);
          if (!Number.isInteger(n) || n < 0 || n > s.messages.length) return send(res, 400, { error: "bad keep" });
          truncateSession(s, n, { checkpoints: harness!.checkpoints, artifacts: harness!.artifacts });
          store.save(s);
          return send(res, 200, withContext(s, effectiveKeepTurns(harness)));
        }
        if (c === "rewind" && req.method === "POST") {
          if (running.has(s.id)) return send(res, 409, { error: "Stop the run before rewinding." });
          const { keep, files = true, artifacts = true } = await body(req);
          const n = Number(keep);
          if (!Number.isInteger(n) || n < 0 || n > s.messages.length) return send(res, 400, { error: "bad keep" });
          if (!isTurnBoundary(s.messages, n)) return send(res, 400, { error: "that is not the start of a turn" });
          let restored: string[] = [];
          let warnings: string[] = [];
          let droppedArtifacts = 0;
          try {
            ({ files: restored, warnings, artifacts: droppedArtifacts } = rewindSession(s, n, harness!, { files: files !== false, artifacts: artifacts !== false }));
          } catch (e) {
            return send(res, 409, { error: (e as Error).message });
          }
          store.save(s);
          return send(res, 200, { session: withContext(s, effectiveKeepTurns(harness)), files: restored, warnings, artifacts: droppedArtifacts });
        }
        if (c === "compact" && req.method === "POST") {
          if (running.has(s.id)) return send(res, 409, { error: "Stop the run before compacting." });
          const { keepTurns } = await body(req);
          try {
            const r = await harness!.compact(s.messages, {
              sessionId: s.id,
              keepTurns: Number(keepTurns) || undefined,
              current: s.lastCompaction ? { cut: s.lastCompaction.cut, summary: s.lastCompaction.summary } : undefined,
              reported: s.contextUsed ?? s.lastCompaction?.tokensAfter,
            });
            s.lastCompaction = { cut: r.cut, summary: r.summary, at: new Date().toISOString(), tokensAfter: r.tokensAfter };
            delete s.contextUsed;
            store.save(s);
            return send(res, 200, { compaction: r, session: s });
          } catch (e) {
            return send(res, 400, { error: (e as Error).message });
          }
        }
        if (c === "timeline" && req.method === "GET") {
          const snapshots = harness!.checkpoints.timeline(s.id);
          const turns: { keep: number; title: string; files: string[] }[] = [];
          s.messages.forEach((m, i) => {
            if (m.role !== "user" || !m.content.some((p) => p.type === "text" && !p.hidden)) return;
            const text = m.content.map((p) => (p.type === "text" && !p.hidden ? p.text : "")).join(" ").trim();
            turns.push({ keep: i, title: text.slice(0, 90) || "(message)", files: [] });
          });
          for (const [rel, list] of Object.entries(snapshots))
            for (const snap of list) {
              for (let t = turns.length - 1; t >= 0; t--) {
                if (turns[t].keep > snap.msg) continue;
                if (!turns[t].files.includes(rel)) turns[t].files.push(rel);
                break;
              }
            }
          return send(res, 200, { turns, snapshots });
        }
        if (c === "btw" && req.method === "POST") {
          // A side question: answered from the chat so far, even mid-run, and kept out of the chat and the run.
          const { question, model } = await body(req);
          if (typeof question !== "string" || !question.trim()) return send(res, 400, { error: "ask a question" });
          const ac = new AbortController();
          req.on("close", () => !res.writableEnded && ac.abort());
          const answer = await harness!.aside(s.messages, question, { model: typeof model === "string" && model ? model : s.model, signal: ac.signal });
          return send(res, 200, { answer, running: running.has(s.id) });
        }
        if (c === "stop" && req.method === "POST") {
          running.get(s.id)?.abort();
          return send(res, 200, { ok: true });
        }
        if (c === "stop-subagent" && req.method === "POST") {
          // One subagent only: the run that started it carries on with a note that it was stopped.
          if (!running.has(s.id)) return send(res, 409, { error: "nothing is running" });
          const { id } = await body(req);
          return send(res, 200, { ok: harness!.stopSubagent(String(id ?? "")) });
        }
        if ((c === "messages" || c === "goal") && req.method === "POST") {
          const { text, model, files, thinking, maxRounds } = await body(req);
          if (running.has(s.id)) return send(res, 409, { error: "already running" });
          if (c === "goal" && !String(text ?? "").trim()) return send(res, 400, { error: "Say what the goal is." });
          // A chat in a project with a working folder runs in that folder (when nothing else is mid-run).
          let movedTo: string | undefined;
          const pr = s.project ? harness!.projects.get(s.project) : undefined;
          if (pr?.folder && running.size === 0 && fs.statSync(pr.folder, { throwIfNoEntry: false })?.isDirectory() && (await useWorkspace(pr.folder))) movedTo = pr.folder;
          if (model) s.model = model;
          if (isThinkingLevel(thinking)) s.thinking = thinking;
          if (!s.messages.length) s.title = titleFrom(text);
          // Goal mode: a new goal, or the person's answer to a goal that stopped to ask (or ran out of rounds).
          const resume = c === "messages" && s.goal && (s.goal.status === "blocked" || s.goal.status === "limit" || s.goal.status === "stopped");
          if (c === "goal") {
            s.goal = newGoal(String(text), { maxRounds: Number(maxRounds) || undefined });
            s.messages.push(harness!.goalMessage(s.goal));
          } else {
            s.messages.push(harness!.userMessage(text, Array.isArray(files) ? files.map(String) : []));
            // Give a resumed goal a fresh budget of rounds.
            if (resume) s.goal!.maxRounds = s.goal!.round + newGoal("").maxRounds;
          }
          store.save(s);

          res.socket?.setNoDelay(true);
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
          const emit = (e: AgentEvent | { type: "session"; session: unknown }) => res.write(`data: ${JSON.stringify(e)}\n\n`);
          emit({ type: "session", session: { id: s.id, title: s.title } });
          if (movedTo) emit({ type: "notice", text: `Working in ${movedTo} for the project ${harness!.projects.get(s.project!)?.name ?? ""}.` });
          const ac = new AbortController();
          running.set(s.id, ac);
          req.on("close", () => {
            if (!res.writableEnded) ac.abort();
          });
          try {
            const runOpts = {
              model: s.model,
              thinking: s.thinking,
              agent: s.agent && harness!.agents.get(s.agent) ? s.agent : undefined,
              signal: ac.signal,
              sessionId: s.id,
              project: s.project,
              plan: s.plan,
              contextUsed: s.contextUsed,
              compaction: s.lastCompaction ? { cut: s.lastCompaction.cut, summary: s.lastCompaction.summary, tokensAfter: s.lastCompaction.tokensAfter } : undefined,
              emit: (e: AgentEvent) => {
                emit(e);
                if (e.type === "compaction") {
                  s.lastCompaction = { cut: e.from, summary: e.summary ?? "", at: new Date().toISOString(), tokensAfter: e.tokensAfter };
                  delete s.contextUsed;
                  store.save(s);
                } else if (e.type === "usage" && !e.sub && noteUsage(s, e.inputTokens)) {
                  store.save(s);
                } else if (e.type === "message" || e.type === "goal" || e.type === "plan_ready" || e.type === "plan") store.save(s);
              },
              approve: (call: { id: string }) =>
                new Promise<boolean>((resolve) => {
                  if (ac.signal.aborted) return resolve(false);
                  const done = (ok: boolean) => {
                    pendingApprovals.delete(call.id);
                    resolve(ok);
                  };
                  pendingApprovals.set(call.id, done);
                  ac.signal.addEventListener("abort", () => done(false), { once: true });
                }),
            };
            if (s.goal && (c === "goal" || resume)) await harness!.runGoal(s.messages, s.goal, runOpts);
            else await harness!.run(s.messages, runOpts);
          } catch (e) {
            emit({ type: "error", error: ac.signal.aborted ? "Stopped" : (e as Error).message });
          } finally {
            running.delete(s.id);
            if (s.goal?.status === "active") {
              // The run ended without the goal closing (an error): leave it resumable, not "active" forever.
              s.goal.status = ac.signal.aborted ? "stopped" : "blocked";
              s.goal.blocker ??= ac.signal.aborted ? undefined : "It stopped unexpectedly. Reply to let it carry on.";
            }
            store.save(s);
            res.end();
            // Pick up lasting facts for the Memory page, after the reply is complete.
            if (!ac.signal.aborted && !s.agent && !s.source) void harness!.learn(s.messages, { model: s.model, project: s.project });
          }
          return;
        }
        if (c === "goal" && req.method === "DELETE") {
          if (running.has(s.id)) return send(res, 409, { error: "Stop the goal first." });
          delete s.goal;
          store.save(s);
          return send(res, 200, { ok: true });
        }
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      if (!res.headersSent) send(res, e instanceof HttpError ? e.status : /^bad \w+ id$/.test((e as Error).message) ? 400 : 500, { error: (e as Error).message });
      else res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port, opts.host ?? "127.0.0.1", resolve));
  await startFleetAgent();
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : opts.port;
  return {
    get fleetAgentPort() {
      return fleetAgentPort;
    },
    port,
    close: async () => {
      scheduler.stop();
      studio.close();
      await team?.stop();
      await stopFleetAgent();
      for (const r of listeners) r.end();
      await harness?.close();
      await new Promise((r) => server.close(r));
    },
  };
}

