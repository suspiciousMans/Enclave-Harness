import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Message } from "./types.js";

export interface Session {
  id: string;
  title: string;
  template: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  messages: Message[];
}

export type SessionSummary = Omit<Session, "messages">;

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

  list(): SessionSummary[] {
    return fs
      .readdirSync(this.dir)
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
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}

/** First line of the first user message, trimmed, as a chat title. */
export function titleFrom(text: string): string {
  const line = text.trim().split(/\r?\n/)[0] ?? "";
  return line.length > 60 ? line.slice(0, 57) + "…" : line || "New chat";
}
