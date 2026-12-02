import type { Message, ToolSpec } from "./types.js";

/**
 * Context compaction: estimate what a request costs, cut only at safe user-message boundaries,
 * keep the full transcript on disk, and let the model see a summary plus the recent turns.
 */

export interface ContextSettings {
  /** Context window in tokens, when the template knows better than the provider default. */
  window?: number;
  /** Compact when the estimate passes this share of the window. Default 0.75. */
  compactAt?: number;
  /** User turns to leave intact. Default 4. */
  keepTurns?: number;
  /** Automatic compaction on provider calls. Default true. */
  auto?: boolean;
}

export const CONTEXT_DEFAULTS = { compactAt: 0.75, keepTurns: 4 };

/** Drop settings of the wrong shape from a hand-edited config instead of failing on them later. */
export function cleanContextSettings(raw: unknown): ContextSettings | false | undefined {
  if (raw === false) return false;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: ContextSettings = {};
  if (typeof r.auto === "boolean") out.auto = r.auto;
  if (typeof r.compactAt === "number" && Number.isFinite(r.compactAt) && r.compactAt > 0 && r.compactAt < 1) out.compactAt = r.compactAt;
  if (typeof r.keepTurns === "number" && Number.isFinite(r.keepTurns) && r.keepTurns >= 1) out.keepTurns = Math.min(20, Math.round(r.keepTurns));
  if (typeof r.window === "number" && Number.isFinite(r.window) && r.window >= 1_000) out.window = Math.round(r.window);
  return Object.keys(out).length ? out : undefined;
}

/** A conservative window when the template and the model say nothing. */
export function defaultWindow(provider: string): number {
  if (provider === "anthropic") return 200_000;
  if (provider === "openai" || provider === "openrouter" || provider === "nvidia") return 128_000;
  return 32_000;
}

export function windowFor(provider: string, modelContext?: number, templateWindow?: number): number {
  return modelContext ?? templateWindow ?? defaultWindow(provider);
}

/** The keep-turns value manual compaction will actually use, including when auto-compaction is off. */
export function keepTurnsFor(settings: ContextSettings | false | undefined): number {
  return Math.max(1, (typeof settings === "object" ? settings.keepTurns : undefined) ?? CONTEXT_DEFAULTS.keepTurns);
}

/**
 * Rough token estimate: about four characters per token, tool schemas included (they are
 * 8–15k tokens and easy to forget), and 1.5k per image.
 */
export function estimateTokens(messages: Message[], system = "", tools: ToolSpec[] = []): number {
  let chars = system.length;
  try {
    chars += JSON.stringify(tools).length;
  } catch {
    /* a schema with a cycle still counts its messages */
  }
  let images = 0;
  for (const m of messages) {
    chars += 8;
    for (const p of m.content) {
      if (p.type === "image") images++;
      else if (p.type === "text") chars += p.text.length;
      else if (p.type === "tool_call") chars += p.name.length + 8 + JSON.stringify(p.input).length;
      else if (p.type === "tool_result") chars += p.content.length;
    }
  }
  return Math.ceil(chars / 4) + images * 1500;
}

/** A turn boundary, including the hidden goal and guard turns that start a round. */
const isUserTurn = (m: Message): boolean =>
  m.role === "user" && m.content.some((p) => p.type === "text" && (!p.hidden || /^\[(?:goal|guard)(?:\]|\s)/.test(p.text)));

/** Whether cutting at `keep` leaves whole user turns: the start, the end, or a real turn boundary. */
export function isTurnBoundary(messages: Message[], keep: number): boolean {
  if (keep === 0 || keep === messages.length) return true;
  const m = messages[keep];
  return !!m && isUserTurn(m) && !m.content.some((p) => p.type === "tool_result");
}

/**
 * The index to cut at so no assistant tool call is separated from its result: a user-message
 * boundary that contains no tool_result, leaving the last `keepTurns` turns intact. 0 when
 * there is not enough history to cut.
 */
export function safeCut(messages: Message[], keepTurns = CONTEXT_DEFAULTS.keepTurns): number {
  const turns: number[] = [];
  messages.forEach((m, i) => {
    if (isUserTurn(m) && !m.content.some((p) => p.type === "tool_result")) turns.push(i);
  });
  if (turns.length <= Math.max(1, keepTurns)) return 0;
  const cut = turns[turns.length - Math.max(1, keepTurns)];
  return cut > 0 ? cut : 0;
}

export const SUMMARY_PREFIX = "[earlier conversation, summarized]";

export function summaryMessage(summary: string): Message {
  return { role: "user", content: [{ type: "text", text: `${SUMMARY_PREFIX}\n${summary}`, hidden: true }] };
}

/** The model messages for a projection: the summary followed by the turns after the cut. */
export function project(messages: Message[], cut: number, summary: string): Message[] {
  return [summaryMessage(summary), ...messages.slice(cut)];
}

/** A compact transcript for the summarizer, capped so a huge history cannot overflow the request itself. */
export function summaryPrompt(messages: Message[], cut: number): string {
  const lines: string[] = [];
  for (const m of messages.slice(0, cut)) {
    const role = m.role === "user" ? "Person" : "Assistant";
    for (const p of m.content) {
      if (p.type === "text" && (!p.hidden || /^\[goal\]/.test(p.text))) lines.push(`${role}: ${p.text.slice(0, 2000)}`);
      else if (p.type === "tool_call") lines.push(`${role} used ${p.name}: ${JSON.stringify(p.input).slice(0, 600)}`);
      else if (p.type === "tool_result") lines.push(`Tool result (${p.isError ? "error" : "ok"}): ${p.content.slice(0, 900)}`);
      else if (p.type === "image") lines.push(`${role} attached an image (${p.path})`);
    }
  }
  return lines.join("\n").slice(-60_000);
}

export const SUMMARY_SYSTEM =
  "You compact long conversations for another assistant. Write a dense factual summary that preserves the goal, constraints, decisions, file paths touched, commands run, failures, open tasks and user preferences. Do not add commentary. Keep it under 800 tokens.";
