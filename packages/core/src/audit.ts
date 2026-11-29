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
  constructor(readonly dir: string, private exporter?: (e: AuditEntry) => void) {}

  append(e: AuditEntry) {
    try {
      this.exporter?.(e);
    } catch {
      /* exporting must not break a run either */
    }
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

/** Every entry from `since` to `until` (YYYY-MM-DD, inclusive), oldest first. */
export function auditRange(dir: string, since = "0000-00-00", until = "9999-99-99"): AuditEntry[] {
  if (!fs.existsSync(dir)) return [];
  const out: AuditEntry[] = [];
  for (const f of fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort()) {
    const day = f.slice(0, 10);
    if (day < since || day > until) continue;
    for (const l of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) {
      if (!l) continue;
      try {
        out.push(JSON.parse(l));
      } catch {
        /* torn line */
      }
    }
  }
  return out;
}

/** Entries as CSV for a spreadsheet: one row per tool call. */
export function auditCsv(entries: AuditEntry[]): string {
  const q = (v: unknown) => {
    const s = v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const cols = ["ts", "session", "template", "model", "tool", "decision", "ok", "ms", "input", "summary"] as const;
  return [cols.join(","), ...entries.map((e) => cols.map((c) => q((e as any)[c])).join(","))].join("\n") + "\n";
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
