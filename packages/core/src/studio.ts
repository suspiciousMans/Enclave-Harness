import fs from "node:fs";
import path from "node:path";
import type http from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { Harness } from "./harness.js";
import type { SessionStore } from "./sessions.js";
import { AGENT_STARTERS } from "./agents.js";
import { newMessagesSince } from "./connectors/email.js";
import { body, HttpError, send } from "./http-util.js";
import { describeTrigger, WORKFLOW_STARTERS, WorkflowRunner, WorkflowStore, WorkflowTriggers, type Workflow, type WorkflowRun } from "./workflows.js";

/**
 * The agents and workflows API, mounted under /api by the server:
 *   /api/agents…      custom agents, their knowledge files, versions, import and export
 *   /api/workflows…   workflows, runs, approvals, reruns
 * and the local hook /hooks/<workflow id> (its own token, never the app's).
 */
export function createStudio(o: {
  base: string;
  harness: () => Harness;
  store: SessionStore;
  broadcast: (e: unknown) => void;
  /** Leave triggers off (tests, a second engine on the same data folder). */
  noTriggers?: boolean;
  defaultModel: () => string;
}) {
  const workflows = new WorkflowStore(path.join(o.base, "workflows"));
  workflows.markInterrupted();
  const runner = new WorkflowRunner(workflows, o.harness, {
    onUpdate: (r) => o.broadcast({ type: "workflow_run", run: brief(r) }),
    notify: (title, text) => o.broadcast({ type: "notify", title, text: text.slice(0, 400) }),
    newSession: (title, model, agent, workflow) => {
      const h = o.harness();
      const s = o.store.create(h.template.id, model ?? o.defaultModel(), `⚙ ${title}`.slice(0, 120));
      s.source = `workflow:${workflow}`;
      if (agent) s.agent = agent;
      o.store.save(s);
      return { id: s.id, messages: s.messages, save: () => o.store.save(s) };
    },
  });
  const triggers = new WorkflowTriggers(
    runner,
    path.join(o.base, "workflows", "triggers.json"),
    async (folder, after) => {
      const h = o.harness();
      if (!h.connectorSettings.email) throw new Error("email is not set up");
      return newMessagesSince(h.connectorSettings.email, h.secret("connector.email"), folder, after);
    },
    (m) => o.broadcast({ type: "workflow_trigger_error", text: m }),
  );
  if (!o.noTriggers) triggers.start();

  const view = (w: Workflow) => ({ ...w, when: describeTrigger(w.trigger), lastRun: workflows.runs(w.id, 1).map(brief)[0] });
  const brief = (r: WorkflowRun) => ({ id: r.id, workflow: r.workflow, name: r.name, status: r.status, trigger: r.trigger, startedAt: r.startedAt, endedAt: r.endedAt, error: r.error, pending: r.pending, steps: r.steps.map((s) => ({ id: s.id, status: s.status, session: s.session, error: s.error })) });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, parts: string[]): Promise<boolean> {
    const [, a, b, c, d] = parts;
    const h = o.harness();
    if (a === "agents") {
      const agents = h.agents;
      if (!b && req.method === "GET") return send(res, 200, agents.list().map((x) => ({ ...x, files: agents.files(x.id).length }))), true;
      if (b === "starters" && req.method === "GET") return send(res, 200, AGENT_STARTERS), true;
      if (b === "import" && req.method === "POST") return send(res, 200, agents.importAgent(await body(req))), true;
      if (!b && req.method === "POST") {
        const raw = await body(req);
        const start = typeof raw.starter === "number" ? AGENT_STARTERS[raw.starter] : undefined;
        try {
          return send(res, 200, agents.create(start ? { ...start, ...raw, starter: undefined } : raw)), true;
        } catch (e) {
          throw new HttpError(400, (e as Error).message);
        }
      }
      const ag = b ? agents.get(b) : undefined;
      if (!ag) return send(res, 404, { error: "agent not found" }), true;
      if (!c && req.method === "GET") return send(res, 200, { ...ag, knowledge: agents.files(ag.id), history: agents.history(ag.id), memory: fs.existsSync(agents.memoryFile(ag.id)) ? fs.readFileSync(agents.memoryFile(ag.id), "utf8") : "" }), true;
      if (!c && req.method === "PUT") {
        try {
          return send(res, 200, agents.update(ag.id, await body(req))), true;
        } catch (e) {
          throw new HttpError(400, (e as Error).message);
        }
      }
      if (!c && req.method === "DELETE") return agents.remove(ag.id), send(res, 200, { ok: true }), true;
      if (c === "duplicate" && req.method === "POST") return send(res, 200, agents.duplicate(ag.id)), true;
      if (c === "restore" && req.method === "POST") return send(res, 200, agents.restore(ag.id, Number((await body(req)).version))), true;
      if (c === "export" && req.method === "GET") return send(res, 200, agents.exportAgent(ag.id)), true;
      if (c === "memory" && req.method === "DELETE") return fs.rmSync(agents.memoryFile(ag.id), { force: true }), send(res, 200, { ok: true }), true;
      if (c === "files" && !d && req.method === "POST") {
        const { name, data } = await body(req);
        if (typeof data !== "string") throw new HttpError(400, "data (base64) is required");
        return send(res, 200, { name: agents.addFile(ag.id, String(name), Buffer.from(data, "base64")), files: agents.files(ag.id) }), true;
      }
      if (c === "files" && d && req.method === "DELETE") return agents.removeFile(ag.id, decodeURIComponent(d)), send(res, 200, agents.files(ag.id)), true;
      return send(res, 404, { error: "not found" }), true;
    }

    if (a === "workflows") {
      if (!b && req.method === "GET") return send(res, 200, workflows.list().map(view)), true;
      if (b === "starters" && req.method === "GET") return send(res, 200, WORKFLOW_STARTERS), true;
      if (b === "runs" && req.method === "GET") {
        // Every workflow's recent runs, newest first (the activity strip).
        const all = workflows.list().flatMap((w) => workflows.runs(w.id, 10).map(brief));
        return send(res, 200, all.sort((x, y) => y.startedAt.localeCompare(x.startedAt)).slice(0, 50)), true;
      }
      if (b === "import" && req.method === "POST") {
        const raw = await body(req);
        const def = raw?.format === "enclave-workflow" ? raw.workflow : raw;
        // An imported workflow starts switched off, with a fresh hook token.
        return send(res, 200, workflows.create({ ...def, enabled: false, trigger: def?.trigger?.kind === "hook" ? { kind: "hook" } : def?.trigger })), true;
      }
      if (!b && req.method === "POST") {
        const raw = await body(req);
        const start = typeof raw.starter === "number" ? WORKFLOW_STARTERS[raw.starter] : undefined;
        try {
          return send(res, 200, view(workflows.create(start ? { ...start, ...raw, starter: undefined } : raw))), true;
        } catch (e) {
          throw new HttpError(400, (e as Error).message);
        }
      }
      const w = b ? workflows.get(b) : undefined;
      if (!w) return send(res, 404, { error: "workflow not found" }), true;
      if (!c && req.method === "GET") return send(res, 200, view(w)), true;
      if (!c && req.method === "PUT") {
        try {
          return send(res, 200, view(workflows.update(w.id, await body(req)))), true;
        } catch (e) {
          throw new HttpError(400, (e as Error).message);
        }
      }
      if (!c && req.method === "DELETE") return workflows.remove(w.id), send(res, 200, { ok: true }), true;
      if (c === "export" && req.method === "GET") {
        const { id: _i, createdAt: _c, updatedAt: _u, version: _v, ...def } = w;
        void _i, _c, _u, _v;
        return send(res, 200, { format: "enclave-workflow", formatVersion: 1, workflow: { ...def, trigger: def.trigger.kind === "hook" ? { kind: "hook" } : def.trigger } }), true;
      }
      if (c === "run" && req.method === "POST") {
        const { inputs } = await body(req);
        try {
          const { run } = runner.start(w.id, { inputs: inputs && typeof inputs === "object" ? inputs : {}, trigger: { kind: "manual" } });
          return send(res, 200, run), true;
        } catch (e) {
          throw new HttpError(400, (e as Error).message);
        }
      }
      if (c === "runs" && !d && req.method === "GET") return send(res, 200, workflows.runs(w.id).map(brief)), true;
      const r = c === "runs" && d ? workflows.run(w.id, d) : undefined;
      if (c === "runs" && d && !r) return send(res, 404, { error: "run not found" }), true;
      if (r) {
        const e = parts[5];
        if (!e && req.method === "GET") return send(res, 200, r), true;
        if (e === "answer" && req.method === "POST") {
          const { ok } = await body(req);
          if (!runner.answer(r.id, !!ok)) throw new HttpError(409, "this run is not waiting");
          return send(res, 200, { ok: true }), true;
        }
        if (e === "stop" && req.method === "POST") return send(res, 200, { ok: runner.stop(r.id) }), true;
        if (e === "rerun" && req.method === "POST") return send(res, 200, runner.rerun(w.id, r.id).run), true;
      }
      return send(res, 404, { error: "not found" }), true;
    }
    return false;
  }

  /** POST /hooks/<id> with the workflow's token as a bearer token or ?token=; JSON body fields become inputs. */
  async function hook(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const id = url.pathname.split("/")[2] ?? "";
    let w: Workflow | undefined;
    try {
      w = workflows.get(id);
    } catch {
      /* bad id */
    }
    const given = (req.headers.authorization?.replace(/^Bearer /, "") || url.searchParams.get("token") || "").trim();
    const want = w?.trigger.kind === "hook" ? w.trigger.token : "";
    const ok = !!want && given.length === want.length && timingSafeEqual(Buffer.from(given), Buffer.from(want));
    if (!w || !ok || req.method !== "POST") return send(res, 404, { error: "not found" });
    if (!w.enabled) return send(res, 409, { error: "this workflow is switched off" });
    const raw = await body(req);
    const inputs = Object.fromEntries(Object.entries(raw && typeof raw === "object" ? raw : {}).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
    const vars = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [`trigger.${k}`, v.slice(0, 100_000)]));
    const { run } = runner.start(w.id, { inputs, trigger: { kind: "hook", detail: "local hook" }, vars: { ...vars, "trigger.body": JSON.stringify(raw).slice(0, 100_000) } });
    return send(res, 202, { run: run.id });
  }

  return {
    handle,
    hook,
    runner,
    workflows,
    triggers,
    close() {
      triggers.stop();
      for (const id of runner.running()) runner.stop(id);
    },
  };
}
