import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { Harness } from "./harness.js";
import { readConfig, writeConfig, type UserConfig } from "./config.js";
import { appDataDir, sessionsDir, userTemplatesDir } from "./paths.js";
import { SessionStore, titleFrom } from "./sessions.js";
import { createSkill, deleteSkill } from "./skills.js";
import { listTemplates, loadTemplate } from "./template.js";
import { sandboxKind } from "./sandbox.js";
import { loadPolicy, policySummary, templateAllowed } from "./policy.js";
import type { AgentEvent } from "./types.js";

export interface ServerOptions {
  port: number;
  host?: string;
  /** Required as `Authorization: Bearer <token>` when set. The desktop app passes a random one. */
  token?: string;
  templatePaths: string[];
  template?: string;
  workspace?: string;
  dataDir?: string;
}

/**
 * Local HTTP + Server-Sent Events API over the harness. The desktop GUI talks to this,
 * and it is the same surface a remote or Enclave OS deployment can expose.
 */
export async function startServer(opts: ServerOptions) {
  const base = opts.dataDir ?? appDataDir();
  const store = new SessionStore(sessionsDir(base));
  let cfg: UserConfig = readConfig(base);
  const searchPaths = () => [...(cfg.templatePaths ?? []), userTemplatesDir(base), ...opts.templatePaths];

  // Read once: the admin policy cannot change under a running engine.
  const policy = loadPolicy();
  const skillsLocked = policy?.skills?.create === false;
  let harness: Harness | undefined;
  const loadHarness = async (ref: string) => {
    await harness?.close();
    harness = await Harness.create(loadTemplate(policy?.template ?? ref, searchPaths()), {
      policy: policy ?? null,
      workspace: opts.workspace ?? cfg.workspace,
      keys: cfg.keys,
      dataDir: base,
      disabledSkills: cfg.disabledSkills,
    });
    return harness;
  };
  await loadHarness(opts.template ?? cfg.defaultTemplate ?? "default");

  const pendingApprovals = new Map<string, (ok: boolean) => void>();
  const running = new Map<string, AbortController>();

  const info = () => {
    const h = harness!;
    const t = h.template;
    return {
      template: { id: t.id, name: t.name, description: t.description, brand: { ...t.brand, logo: t.brand.logo ? "/api/logo" : undefined } },
      models: t.models.map((m) => ({ ...m, ref: `${m.provider}/${m.id}` })),
      defaultModel: `${h.model().provider}/${h.model().id}`,
      tools: [...h.tools.values()].map((x) => ({ name: x.spec.name, description: x.spec.description, policy: x.policy })),
      skills: h.skills.map((s) => ({ name: s.name, description: s.description, source: s.source, enabled: s.enabled })),
      mcpErrors: h.mcpErrors,
      workspace: h.workspace,
      platform: process.platform,
      policy: policySummary(policy),
      sandbox: { ...h.sandbox, kind: sandboxKind() ?? null },
    };
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    const url = new URL(req.url ?? "/", "http://localhost");
    // <img> tags cannot send headers, so the logo also accepts the token as ?t=.
    const authed = req.headers.authorization === `Bearer ${opts.token}` || (url.pathname === "/api/logo" && url.searchParams.get("t") === opts.token);
    if (opts.token && !authed) return send(res, 401, { error: "unauthorized" });

    const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
    try {
      if (parts[0] !== "api") return send(res, 404, { error: "not found" });
      const [, a, b, c] = parts;

      if (a === "health") return send(res, 200, { ok: true });
      if (a === "info" && req.method === "GET") return send(res, 200, info());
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
        return send(res, 200, { ...cfg, keys: masked });
      }
      if (a === "config" && req.method === "PUT") {
        const next = (await body(req)) as UserConfig;
        const keys = { ...(cfg.keys ?? {}) };
        for (const [k, v] of Object.entries(next.keys ?? {})) {
          if (v === "") delete keys[k];
          else if (!v.startsWith("…")) keys[k] = v;
        }
        cfg = { ...cfg, ...next, keys };
        writeConfig(cfg, base);
        await loadHarness(harness!.template.id);
        return send(res, 200, { ok: true });
      }

      if (a === "skills") {
        const h = harness!;
        h.reloadSkills();
        const view = (s: (typeof h.skills)[number]) => ({
          name: s.name,
          description: s.description,
          source: s.source,
          enabled: s.enabled,
          resources: s.resources,
          file: s.file,
        });
        if (!b && req.method === "GET") return send(res, 200, h.skills.map(view));
        const locked = () => send(res, 403, { error: "Your organisation's policy does not allow changing skills." });
        if (!b && req.method === "POST") {
          if (skillsLocked) return locked();
          const { name, description, body: text } = await body(req);
          createSkill(h.userSkillsDir, { name, description, body: text ?? "" });
          h.reloadSkills();
          return send(res, 200, h.skills.map(view));
        }
        const s = h.skills.find((x) => x.name === b);
        if (!s) return send(res, 404, { error: "skill not found" });
        if (req.method === "GET") return send(res, 200, { ...view(s), body: s.body });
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
            if (s.source === "template") return send(res, 400, { error: "template skills are read-only; duplicate it to edit" });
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

      if (a === "files" && req.method === "POST") {
        // An attachment from the app: saved into the workspace's attachments/ folder.
        const { name, data } = await body(req);
        if (typeof name !== "string" || typeof data !== "string") return send(res, 400, { error: "name and base64 data are required" });
        return send(res, 200, { path: harness!.attach(name, Buffer.from(data, "base64")) });
      }
      if (a === "memory" && req.method === "GET") return send(res, 200, { text: harness!.memory.read(), items: harness!.memory.items() });
      if (a === "memory" && req.method === "PUT") {
        const { text } = await body(req);
        harness!.memory.write(String(text ?? ""));
        return send(res, 200, { text: harness!.memory.read(), items: harness!.memory.items() });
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

      if (a === "sessions") {
        if (!b && req.method === "GET") return send(res, 200, store.list());
        if (!b && req.method === "POST") {
          const { model } = await body(req);
          return send(res, 200, store.create(harness!.template.id, model ?? info().defaultModel));
        }
        const s = b ? store.get(b) : undefined;
        if (!s) return send(res, 404, { error: "session not found" });
        if (!c && req.method === "GET") return send(res, 200, s);
        if (!c && req.method === "DELETE") return store.delete(s.id), send(res, 200, { ok: true });
        if (!c && req.method === "PUT") {
          const { title } = await body(req);
          if (typeof title === "string") s.title = title;
          store.save(s);
          return send(res, 200, s);
        }
        if (c === "stop" && req.method === "POST") {
          running.get(s.id)?.abort();
          return send(res, 200, { ok: true });
        }
        if (c === "messages" && req.method === "POST") {
          const { text, model, files } = await body(req);
          if (running.has(s.id)) return send(res, 409, { error: "already running" });
          if (model) s.model = model;
          if (!s.messages.length) s.title = titleFrom(text);
          s.messages.push(harness!.userMessage(text, Array.isArray(files) ? files.map(String) : []));
          store.save(s);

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
              signal: ac.signal,
              sessionId: s.id,
              emit: (e) => {
                emit(e);
                if (e.type === "message") store.save(s);
              },
              approve: (call) =>
                new Promise<boolean>((resolve) => {
                  pendingApprovals.set(call.id, resolve);
                  ac.signal.addEventListener("abort", () => resolve(false), { once: true });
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
      return send(res, 404, { error: "not found" });
    } catch (e) {
      if (!res.headersSent) send(res, 500, { error: (e as Error).message });
      else res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port, opts.host ?? "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : opts.port;
  return {
    port,
    close: async () => {
      await harness?.close();
      await new Promise((r) => server.close(r));
    },
  };
}

function send(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

async function body(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.length > 150_000_000) throw new Error("request too large");
  return raw ? JSON.parse(raw) : {};
}
