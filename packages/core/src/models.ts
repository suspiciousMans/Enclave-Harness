import fs from "node:fs";
import path from "node:path";
import type { ModelConfig } from "./template.js";

/** Dollars per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
}

export interface ModelSpeed {
  /** Median time to the first streamed token, in ms. */
  firstTokenMs?: number;
  /** Median output tokens per second while streaming. */
  tokensPerSec?: number;
  runs: number;
}

interface Sample {
  first: number;
  tps?: number;
}

const KEEP = 20;
const median = (xs: number[]) => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Measured speed per model, from real turns, kept in one small JSON file. */
export class ModelStats {
  private data: Record<string, Sample[]> = {};
  private timer?: ReturnType<typeof setTimeout>;
  constructor(readonly file: string) {
    try {
      this.data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      this.data = {};
    }
  }

  record(ref: string, firstTokenMs: number, outputTokens: number | undefined, streamMs: number) {
    if (!(firstTokenMs >= 0)) return;
    const tps = outputTokens && outputTokens > 4 && streamMs > 50 ? outputTokens / (streamMs / 1000) : undefined;
    const list = (this.data[ref] ??= []);
    list.push({ first: Math.round(firstTokenMs), tps: tps && Math.round(tps * 10) / 10 });
    if (list.length > KEEP) list.splice(0, list.length - KEEP);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.save(), 500);
    (this.timer as { unref?: () => void }).unref?.();
  }

  save() {
    clearTimeout(this.timer);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data));
    } catch {
      /* stats are a nicety */
    }
  }

  speed(ref: string): ModelSpeed {
    const list = this.data[ref] ?? [];
    const tps = median(list.map((s) => s.tps).filter((x): x is number => typeof x === "number"));
    return { firstTokenMs: median(list.map((s) => s.first)), tokensPerSec: tps && Math.round(tps), runs: list.length };
  }
}

/** Cost in dollars of a number of tokens on a model; 0 for local models, undefined if no price is known. */
export function tokenCost(m: Pick<ModelConfig, "local" | "price">, inputTokens = 0, outputTokens = 0): number | undefined {
  if (m.local) return 0;
  if (!m.price) return undefined;
  return (inputTokens * m.price.input + outputTokens * m.price.output) / 1_000_000;
}

export function formatCost(dollars: number | undefined): string {
  if (dollars === undefined) return "";
  if (dollars === 0) return "free";
  if (dollars < 0.01) return "<$0.01";
  return `$${dollars < 10 ? dollars.toFixed(2) : dollars.toFixed(0)}`;
}

/** "$2 in / $10 out per M tokens" style label for a model's price. */
export function priceLabel(m: Pick<ModelConfig, "local" | "price">): string {
  if (m.local) return "free, on this machine";
  if (!m.price) return "";
  const f = (n: number) => `$${+n.toFixed(2)}`;
  return `${f(m.price.input)} in / ${f(m.price.output)} out per M tokens`;
}

export function speedLabel(s: ModelSpeed): string {
  if (!s.runs) return "speed not measured yet";
  const bits: string[] = [];
  if (s.tokensPerSec) bits.push(`${s.tokensPerSec} tok/s`);
  if (s.firstTokenMs !== undefined) bits.push(`${s.firstTokenMs < 1000 ? `${Math.round(s.firstTokenMs)} ms` : `${(s.firstTokenMs / 1000).toFixed(1)} s`} to first token`);
  return bits.join(", ");
}
