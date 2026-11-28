import fs from "node:fs";
import path from "node:path";

/**
 * Append-only record of every tool call: what ran, with what input, who allowed it and whether it worked.
 * One JSON line per call in `<data>/audit/YYYY-MM-DD.jsonl`, so it is easy to ship to a SIEM or grep.
 */
export type AuditDecision = "auto" | "approved" | "declined" | "denied";

export interface AuditEntry {
  ts: string;
  session?: string;
  template: string;
  model: string;
  tool: string;
  input: Record<string, unknown>;
  decision: AuditDecision;
  ok: boolean;
  ms: number;
  /** First part of the result, enough to see what happened without storing whole files. */
  summary: string;
}

export class AuditLog {
  constructor(readonly dir: string) {}

  append(e: AuditEntry) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(path.join(this.dir, `${e.ts.slice(0, 10)}.jsonl`), JSON.stringify(e) + "\n");
    } catch {
      // Logging must never break a run.
    }
  }

  /** Newest first. */
  read(opts: { limit?: number; session?: string } = {}): AuditEntry[] {
    const limit = opts.limit ?? 200;
    if (!fs.existsSync(this.dir)) return [];
    const out: AuditEntry[] = [];
    const files = fs.readdirSync(this.dir).filter((f) => f.endsWith(".jsonl")).sort().reverse();
    for (const f of files) {
      const lines = fs.readFileSync(path.join(this.dir, f), "utf8").split("\n").filter(Boolean).reverse();
      for (const l of lines) {
        try {
          const e = JSON.parse(l) as AuditEntry;
          if (opts.session && e.session !== opts.session) continue;
          out.push(e);
          if (out.length >= limit) return out;
        } catch {
          /* skip a torn line */
        }
      }
    }
    return out;
  }
}

/** Keep secrets that models sometimes echo into tool input out of the log. */
export function redact(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (/key|token|secret|password/i.test(k)) out[k] = "[redacted]";
    else if (typeof v === "string" && v.length > 2000) out[k] = v.slice(0, 2000) + `… [${v.length} chars]`;
    else out[k] = v;
  }
  return out;
}
