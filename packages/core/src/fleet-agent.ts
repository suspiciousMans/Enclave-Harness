import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { FleetStore } from "./fleet.js";
import { HttpError, send } from "./http-util.js";

export const FLEET_AGENT_DEFAULT_PORT = 4318;

/**
 * The listener Enclave OS fleet agents talk to. It serves only the agent
 * protocol (`/v1/enroll`, `/v1/heartbeat`, `/v1/audit`), each call proved by a
 * one-time enrol token or the device's own secret, and nothing of the engine's
 * API, so it is safe to bind to the network while the engine stays on localhost.
 */
export function createFleetAgentServer(fleet: FleetStore, auditDir: string): http.Server {
  const device = (req: http.IncomingMessage): string => {
    const [id, secret] = String(req.headers.authorization ?? "").replace(/^Device /, "").split(":");
    if (!id || !secret || !fleet.authenticate(id, secret)) throw new HttpError(401, "device credentials required");
    return id;
  };
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      if (req.method === "GET" && url.pathname === "/healthz") return void res.end("ok\n");
      if (req.method !== "POST") return send(res, 404, { error: "not found" });
      if (url.pathname === "/v1/enroll") {
        const b = await agentBody(req, 1 << 16);
        try {
          const r = fleet.enroll(String(b.token ?? ""), String(b.hostname ?? ""));
          return send(res, 200, { device_id: r.deviceId, secret: r.secret, client: r.client });
        } catch (e) {
          return send(res, 403, { error: (e as Error).message });
        }
      }
      if (url.pathname === "/v1/heartbeat") {
        const id = device(req);
        const b = await agentBody(req, 1 << 20);
        const want = fleet.recordHeartbeat(id, b);
        // Same shape as Enclave OS's Desired document. No image: this Harness does not roll out images.
        return send(res, 200, { image: "", channel: "stable", commands: want.commands });
      }
      if (url.pathname === "/v1/audit") {
        const id = device(req);
        const raw = await agentText(req, 32 << 20);
        const lines = raw.split("\n").filter((l) => {
          try {
            JSON.parse(l);
            return true;
          } catch {
            return false;
          }
        });
        if (lines.length) {
          fs.mkdirSync(auditDir, { recursive: true, mode: 0o700 });
          fs.appendFileSync(path.join(auditDir, `${id.replace(/[^\w-]/g, "_")}.jsonl`), lines.join("\n") + "\n", { mode: 0o600 });
          fleet.addAudit(id, lines.length);
        }
        return send(res, 200, { stored: lines.length });
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      send(res, e instanceof HttpError ? e.status : 500, { error: (e as Error).message });
    }
  });
}

async function agentText(req: http.IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) throw new HttpError(413, "request too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function agentBody(req: http.IncomingMessage, max: number): Promise<Record<string, unknown>> {
  try {
    const v = JSON.parse(await agentText(req, max));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, "bad json");
  }
}
