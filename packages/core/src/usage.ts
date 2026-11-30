import fs from "node:fs";
import path from "node:path";

/** One model turn: what it used and cost. Kept in a JSON-lines file per month, on this machine only. */
export interface UsageEntry {
  ts: string;
  model: string;
  local: boolean;
  inputTokens: number;
  outputTokens: number;
  /** Dollars; 0 for local models; undefined when no price is known. */
  cost?: number;
  session?: string;
  agent?: string;
  /** How the model was chosen: by the person, or by smart routing (and which tier). */
  route: "manual" | "small" | "large";
  /** Dollars saved by routing this turn to the small model instead of the large one. */
  saved?: number;
}

export interface UsageSummary {
  days: number;
  totals: { calls: number; inputTokens: number; outputTokens: number; cost: number; unpriced: number; localTokens: number; saved: number };
  byDay: { date: string; cost: number; tokens: number; localTokens: number }[];
  byModel: { model: string; local: boolean; calls: number; inputTokens: number; outputTokens: number; cost: number; priced: boolean }[];
  routed: { small: number; large: number; manual: number };
}

export class UsageLog {
  constructor(readonly dir: string) {}

  private fileFor(d: Date) {
    return path.join(this.dir, `${d.toISOString().slice(0, 7)}.jsonl`);
  }

  append(e: UsageEntry) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(this.fileFor(new Date(e.ts)), JSON.stringify(e) + "\n");
    } catch {
      /* usage is a nicety; never fail a chat over it */
    }
  }

  read(days = 30, now = new Date()): UsageEntry[] {
    const since = now.getTime() - days * 86_400_000;
    const files = new Set<string>();
    for (let t = since; t <= now.getTime() + 86_400_000; t += 20 * 86_400_000) files.add(this.fileFor(new Date(t)));
    files.add(this.fileFor(now));
    const out: UsageEntry[] = [];
    for (const f of files) {
      let text = "";
      try {
        text = fs.readFileSync(f, "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          const e = JSON.parse(line) as UsageEntry;
          if (Date.parse(e.ts) >= since) out.push(e);
        } catch {
          /* a torn line */
        }
      }
    }
    return out.sort((a, b) => a.ts.localeCompare(b.ts));
  }

  summary(days = 30, now = new Date()): UsageSummary {
    const list = this.read(days, now);
    const totals = { calls: 0, inputTokens: 0, outputTokens: 0, cost: 0, unpriced: 0, localTokens: 0, saved: 0 };
    const byDay = new Map<string, { date: string; cost: number; tokens: number; localTokens: number }>();
    const byModel = new Map<string, UsageSummary["byModel"][number]>();
    const routed = { small: 0, large: 0, manual: 0 };
    for (let i = days - 1; i >= 0; i--) {
      const date = new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10);
      byDay.set(date, { date, cost: 0, tokens: 0, localTokens: 0 });
    }
    for (const e of list) {
      const tok = e.inputTokens + e.outputTokens;
      totals.calls++;
      totals.inputTokens += e.inputTokens;
      totals.outputTokens += e.outputTokens;
      totals.cost += e.cost ?? 0;
      if (e.cost === undefined) totals.unpriced++;
      if (e.local) totals.localTokens += tok;
      totals.saved += e.saved ?? 0;
      routed[e.route]++;
      const d = byDay.get(e.ts.slice(0, 10));
      if (d) (d.cost += e.cost ?? 0), (d.tokens += tok), (d.localTokens += e.local ? tok : 0);
      const m = byModel.get(e.model) ?? { model: e.model, local: e.local, calls: 0, inputTokens: 0, outputTokens: 0, cost: 0, priced: true };
      m.calls++;
      m.inputTokens += e.inputTokens;
      m.outputTokens += e.outputTokens;
      m.cost += e.cost ?? 0;
      if (e.cost === undefined) m.priced = false;
      byModel.set(e.model, m);
    }
    return { days, totals, byDay: [...byDay.values()], byModel: [...byModel.values()].sort((a, b) => b.cost - a.cost || b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens)), routed };
  }
}
