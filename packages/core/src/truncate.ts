import type { ArtifactStore } from "./artifacts.js";
import type { Checkpoints } from "./changes.js";
import { planAtCut } from "./plans.js";
import type { Session } from "./sessions.js";

export interface TruncateHost {
  checkpoints: Pick<Checkpoints, "dropAfter">;
  artifacts: Pick<ArtifactStore, "rollback">;
}

/**
 * Drop everything from message `keep` on and undo what belonged to the removed turns:
 * checkpoint/artifact history, a compaction cut inside the removed range, the provider count
 * (which now describes a prompt that is gone), and a plan created by the removed request.
 * The caller validates `keep`, saves the session, and returns the derived context view.
 */
export function truncateSession(session: Session, keep: number, host: TruncateHost): void {
  session.messages = session.messages.slice(0, keep);
  host.checkpoints.dropAfter(session.id, keep);
  host.artifacts.rollback(session.id, keep);
  if (session.lastCompaction && keep <= session.lastCompaction.cut) delete session.lastCompaction;
  delete session.contextUsed;
  session.plan = planAtCut(session.plan, keep);
}
