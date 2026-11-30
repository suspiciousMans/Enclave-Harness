import type { Message } from "./types.js";

/** The standing instructions for a "btw" question: answer from the chat so far, change nothing. */
export const ASIDE_SYSTEM =
  "The person asked a quick side question (\"btw\") while you are working on their task, or after it. " +
  "Answer it directly from the conversation so far, in a few sentences. You have no tools here and cannot change files or the running task, so do not offer to. " +
  "If the answer is not in the conversation, say what you do not know instead of guessing. The task itself carries on without you.";

const text = (m: Message) => m.content.map((p) => (p.type === "text" && !p.hidden ? p.text : p.type === "tool_call" ? `[used ${p.name}]` : "")).filter(Boolean).join("\n").trim();

/**
 * A compact copy of the chat for a side question: plain text only (no tool calls, results or images),
 * recent turns first priority, trimmed to roughly `budget` characters. The chat itself is never touched.
 */
export function asideContext(messages: Message[], budget = 12_000): Message[] {
  const out: Message[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const t = text(m);
    if (!t) continue;
    const clipped = t.length > 2000 ? `${t.slice(0, 2000)} …` : t;
    if (used + clipped.length > budget && out.length) break;
    used += clipped.length;
    out.push({ role: m.role, content: [{ type: "text", text: clipped }] });
  }
  out.reverse();
  // Providers want the first turn from the person, and turns that alternate.
  const merged: Message[] = [];
  for (const m of out) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content = [{ type: "text", text: `${(last.content[0] as { text: string }).text}\n\n${(m.content[0] as { text: string }).text}` }];
    else merged.push({ role: m.role, content: [...m.content] });
  }
  while (merged.length && merged[0].role !== "user") merged.shift();
  return merged;
}

/** A side question as the closing user turn, merged with the chat context. */
export function asideMessages(messages: Message[], question: string): Message[] {
  const ctx = asideContext(messages);
  const q = `Side question: ${question.trim()}`;
  const last = ctx[ctx.length - 1];
  if (last?.role === "user") {
    last.content = [{ type: "text", text: `${(last.content[0] as { text: string }).text}\n\n${q}` }];
    return ctx;
  }
  return [...ctx, { role: "user", content: [{ type: "text", text: q }] }];
}
