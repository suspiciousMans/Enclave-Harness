import type { ArtifactStore } from "./artifacts.js";
import type { AuditLog } from "./audit.js";
import type { Checkpoints } from "./changes.js";
import { isTurnBoundary } from "./context.js";
import type { Session } from "./sessions.js";

export interface RewindHost {
  workspace: string;
  checkpoints: Pick<Checkpoints, "rewindTo" | "dropAfter">;
  artifacts: Pick<ArtifactStore, "rollback" | "list">;
  audit?: Pick<AuditLog, "append">;
  template?: { id: string };
}

export interface RewindResult {
  files: string[];
  warnings: string[];
  artifacts: number;
}

/**
 * Put a chat, its artifacts and the files it touched back to `keep`, in one place so the API,
 * terminal UI and plain chat cannot drift in what they restore. The caller saves the session.
 */
export function rewindSession(
  session: Session,
  keep: number,
  host: RewindHost,
  opts: { files?: boolean; artifacts?: boolean } = {},
): RewindResult {
  if (!Number.isInteger(keep) || keep < 0 || keep > session.messages.length) throw new Error("Pick a turn from the chat.");
  if (!isTurnBoundary(session.messages, keep)) throw new Error("That is not the start of a turn, so it cannot be rewound to.");
  const started = Date.now();
  let files: string[] = [];
  let warnings: string[] = [];
  if (opts.files !== false) ({ files, warnings } = host.checkpoints.rewindTo(session.id, keep, host.workspace));
  else host.checkpoints.dropAfter(session.id, keep);
  let artifacts = 0;
  if (opts.artifacts !== false) {
    const before = host.artifacts.list(session.id).length;
    host.artifacts.rollback(session.id, keep);
    artifacts = before - host.artifacts.list(session.id).length;
  }
  session.messages = session.messages.slice(0, keep);
  if (session.lastCompaction && keep <= session.lastCompaction.cut) delete session.lastCompaction;
  if (session.plan) {
    // Rewinding to or before the request that created the plan removes the plan itself.
    const born = session.plan.createdMsg;
    if (born === undefined ? keep === 0 : keep <= born) delete session.plan;
    else if (session.plan.status === "approved" && session.plan.approvedMsg !== undefined && keep <= session.plan.approvedMsg) {
      session.plan.status = "review";
      delete session.plan.approvedAt;
      delete session.plan.approvedMsg;
    }
    // The plan artifact may have been rolled back with the chat; its card must not point at nothing.
    if (session.plan?.artifactId && !host.artifacts.list(session.id).some((a) => a.id === session.plan!.artifactId)) delete session.plan.artifactId;
  }
  host.audit?.append({
    ts: new Date().toISOString(),
    session: session.id,
    template: host.template?.id ?? "unknown",
    model: session.model,
    tool: "rewind",
    input: { keep, files: opts.files !== false, artifacts: opts.artifacts !== false },
    decision: "auto",
    ok: true,
    ms: Date.now() - started,
    summary: `rewound to message ${keep}; restored ${files.length} file(s)${warnings.length ? `, ${warnings.length} warning(s)` : ""}`,
  });
  return { files, warnings, artifacts };
}
