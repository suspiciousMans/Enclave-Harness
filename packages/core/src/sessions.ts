import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { estimateTokens, safeCut } from "./context.js";
import type { Message } from "./types.js";

export interface Session {
  id: string;
  title: string;
  template: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  messages: Message[];
  /** Kept at the top of the list. */
  pinned?: boolean;
  /** How hard the model thinks in this chat. */
  thinking?: import("./types.js").ThinkingLevel;
  /** The custom agent this chat talks to, if any. */
  agent?: string;
  /** The project this chat belongs to, if any. */
  project?: string;
  /** Goal mode: the goal this chat is working toward, if one was set. */
  goal?: import("./goals.js").Goal;
  /** Plan mode: the plan being drafted, awaiting review, or approved. */
  plan?: import("./plans.js").PlanDraft;
  /** The last time older turns were summarized for the model, for display after a reload. */
  lastCompaction?: { cut: number; summary: string; at: string; tokensAfter?: number };
  /** Prompt size of the last model call, so the context meter is meaningful after a reload. */
  contextUsed?: number;
  /** Where the chat came from when not typed, e.g. "schedule:<task id>". */
  source?: string;
}

export type SessionSummary = Omit<Session, "messages">;

/** Derived, non-persisted view of a session's prompt size and manual-compaction readiness. */
export interface SessionContext {
  context: number;
  contextApprox: boolean;
  compactKeepTurns: number;
  canCompact: boolean;
}

/**
 * The session as the app should show it: the last provider count when there is one, then the last
 * compaction, then a transcript estimate. The estimate keeps an 8k floor for the system prompt and
 * tool schemas, which the transcript alone does not include, and is marked approximate.
 */
export function sessionContext(s: Session, keepTurns: number): SessionContext {
  const keep = Math.max(1, keepTurns);
  const measured = s.contextUsed !== undefined;
  const floor = 8_000;
  const context = s.contextUsed ?? s.lastCompaction?.tokensAfter ?? (s.messages.length ? floor + estimateTokens(s.messages) : 0);
  return {
    context,
    contextApprox: !measured && context > 0,
    compactKeepTurns: keep,
    canCompact: safeCut(s.messages, keep) > 0,
  };
}

/** Record a provider's input count; false when the event carried no usable count. */
export function noteUsage(s: Session, inputTokens: number | undefined): boolean {
  if (typeof inputTokens !== "number" || inputTokens <= 0) return false;
  s.contextUsed = inputTokens;
  return true;
}

/** One JSON file per conversation in the app data folder. */
export class SessionStore {
  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
  }

  private file(id: string) {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error("bad session id");
    return path.join(this.dir, `${id}.json`);
  }

  create(template: string, model: string, title = "New chat"): Session {
    const now = new Date().toISOString();
    const s: Session = { id: randomUUID(), title, template, model, createdAt: now, updatedAt: now, messages: [] };
    this.save(s);
    return s;
  }

  get(id: string): Session | undefined {
    const f = this.file(id);
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as Session) : undefined;
  }

  save(s: Session) {
    s.updatedAt = new Date().toISOString();
    const tmp = this.file(s.id) + ".tmp";
    fs.mkdirSync(path.dirname(tmp), { recursive: true }); // the folder may have been removed while running
    fs.writeFileSync(tmp, JSON.stringify(s));
    fs.renameSync(tmp, this.file(s.id));
  }

  delete(id: string) {
    fs.rmSync(this.file(id), { force: true });
  }

  private files(): string[] {
    // The folder can be removed while the app runs; an empty list is the honest answer then.
    return fs.existsSync(this.dir) ? fs.readdirSync(this.dir) : [];
  }

  list(): SessionSummary[] {
    return this
      .files()
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        try {
          const { messages: _m, ...rest } = JSON.parse(fs.readFileSync(path.join(this.dir, f), "utf8")) as Session;
          return rest;
        } catch {
          return undefined;
        }
      })
      .filter((s): s is SessionSummary => !!s)
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Chats whose title or text contains every word of `q`, newest first, with a snippet around the first hit. */
  search(q: string, limit = 30): (SessionSummary & { snippet?: string })[] {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return this.list();
    const out: (SessionSummary & { snippet?: string })[] = [];
    for (const f of this.files().filter((f) => f.endsWith(".json"))) {
      let s: Session;
      try {
        s = JSON.parse(fs.readFileSync(path.join(this.dir, f), "utf8"));
      } catch {
        continue;
      }
      const body = s.messages.flatMap((m) => m.content.map((p) => (p.type === "text" && !p.hidden ? p.text : ""))).join("\n");
      const hay = (s.title + "\n" + body).toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
      const at = body.toLowerCase().indexOf(words[0]);
      const { messages: _m, ...rest } = s;
      out.push({ ...rest, snippet: at >= 0 ? (at > 40 ? "…" : "") + body.slice(Math.max(0, at - 40), at + 80).replace(/\s+/g, " ").trim() + "…" : undefined });
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
  }
}

/** A chat as Markdown: the conversation, with tool calls folded into one line each. */
export function sessionMarkdown(s: Session, productName = "Assistant"): string {
  const out = [`# ${s.title}`, "", `${new Date(s.createdAt).toLocaleString()} · ${s.model}`, ""];
  for (const m of s.messages) {
    const text = m.content.filter((p) => p.type === "text" && !p.hidden).map((p) => (p as { text: string }).text).join("\n").trim();
    const calls = m.content.filter((p) => p.type === "tool_call") as { name: string; input: Record<string, unknown> }[];
    const files = m.content.flatMap((p) => (p.type === "text" && p.files ? p.files : []));
    if (m.role === "user" && (text || files.length)) {
      out.push(`## You`, "");
      if (files.length) out.push(files.map((f) => `- Attached: \`${f}\``).join("\n"), "");
      if (text) out.push(text, "");
    } else if (m.role === "assistant") {
      if (text) out.push(`## ${productName}`, "", text, "");
      for (const c of calls) out.push(`> Used **${c.name}**${typeof c.input.path === "string" ? ` on \`${c.input.path}\`` : typeof c.input.command === "string" ? `: \`${String(c.input.command).slice(0, 120)}\`` : ""}`, "");
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/** First line of the first user message, trimmed, as a chat title. */
export function titleFrom(text: string): string {
  const line = text.trim().split(/\r?\n/)[0] ?? "";
  return line.length > 60 ? line.slice(0, 57) + "…" : line || "New chat";
}
