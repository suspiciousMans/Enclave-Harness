import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Scheduled tasks: a prompt that runs on its own at set times, each run saved as a chat.
 * Schedules read like speech ("every 30m", "daily 09:00", "weekdays 08:30", "weekly mon 09:00",
 * "monthly 1 09:00") or as a five-field cron line. They run while the engine runs (the desktop
 * app, `enclave serve`), and a run missed while it was off happens once at the next start.
 * Unattended runs cannot ask: tools that need approval are declined unless the task allows them.
 */
export interface ScheduledTask {
  id: string;
  name: string;
  prompt: string;
  schedule: string;
  model?: string;
  enabled: boolean;
  /** Tools that normally ask first and may run unattended in this task, e.g. ["write_file"]. */
  allowTools?: string[];
  createdAt: string;
  nextRun?: string;
  lastRun?: { at: string; session: string; ok: boolean; summary: string };
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** Turns the friendly forms into cron; "every N" stays an interval. */
export function parseSchedule(s: string): { cron: string } | { everyMs: number } {
  const t = s.trim().toLowerCase().replace(/\s+/g, " ");
  const every = /^every (\d+) ?(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/.exec(t);
  if (every) {
    const n = Number(every[1]);
    const unit = every[2][0] === "m" ? 60_000 : every[2][0] === "h" ? 3_600_000 : 86_400_000;
    if (n < 1 || n * unit < 60_000) throw new Error("the shortest interval is 1 minute");
    return { everyMs: n * unit };
  }
  if (t === "hourly") return { cron: "0 * * * *" };
  const hm = (x: string) => {
    const m = /^(\d{1,2})(?::(\d{2}))? ?(am|pm)?$/.exec(x);
    if (!m) throw new Error(`could not read the time "${x}" (use 09:00 or 9am)`);
    let h = Number(m[1]);
    if (m[3] === "pm" && h < 12) h += 12;
    if (m[3] === "am" && h === 12) h = 0;
    const min = Number(m[2] ?? 0);
    if (h > 23 || min > 59) throw new Error(`"${x}" is not a time`);
    return [min, h];
  };
  let m: RegExpExecArray | null;
  if ((m = /^(?:daily|every day)(?: at)? (.+)$/.exec(t))) return { cron: `${hm(m[1]).join(" ")} * * *` };
  if ((m = /^weekdays(?: at)? (.+)$/.exec(t))) return { cron: `${hm(m[1]).join(" ")} * * 1-5` };
  if ((m = /^(?:weekly|every) (sun|mon|tue|wed|thu|fri|sat)[a-z]*(?: at)? (.+)$/.exec(t))) return { cron: `${hm(m[2]).join(" ")} * * ${DAYS.indexOf(m[1])}` };
  if ((m = /^monthly (\d{1,2})(?:st|nd|rd|th)?(?: at)? (.+)$/.exec(t))) return { cron: `${hm(m[2]).join(" ")} ${Number(m[1])} * *` };
  if (t.split(" ").length === 5) {
    cronFields(t); // validates
    return { cron: t };
  }
  throw new Error(`could not read the schedule "${s}". Try "every 30m", "daily 09:00", "weekdays 8:30", "weekly mon 9am", "monthly 1 09:00" or a cron line.`);
}

function cronFields(cron: string): Set<number>[] {
  const ranges: [number, number][] = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ];
  return cron.split(" ").map((field, i) => {
    const [lo, hi] = ranges[i];
    const set = new Set<number>();
    for (const part of field.split(",")) {
      const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
      if (!m) throw new Error(`bad cron field "${field}"`);
      let a: number;
      let b: number;
      if (m[1] === "*") [a, b] = [lo, hi];
      else if (m[1].includes("-")) [a, b] = m[1].split("-").map(Number);
      else (a = Number(m[1])), (b = m[2] ? hi : a); // "5/15" runs from 5 to the end in steps
      const step = Number(m[2] ?? 1);
      if (a < lo || b > hi || a > b || step < 1) throw new Error(`cron field "${field}" is out of range`);
      for (let x = a; x <= b; x += step) set.add(i === 4 && x === 7 ? 0 : x);
    }
    return set;
  });
}

/** The next time after `from` that the schedule fires (local time). */
export function nextRun(schedule: string, from: Date, last?: Date): Date {
  const p = parseSchedule(schedule);
  if ("everyMs" in p) {
    const n = (last ?? from).getTime() + p.everyMs;
    return new Date(n > from.getTime() ? n : from.getTime() + p.everyMs);
  }
  const [mins, hours, doms, months, dows] = cronFields(p.cron);
  // As in cron: when both day of month and day of week are set, either one matching is enough.
  const [, , domF, , dowF] = p.cron.split(" ");
  const either = domF !== "*" && dowF !== "*";
  const dayOk = (d: Date) => (either ? doms.has(d.getDate()) || dows.has(d.getDay()) : doms.has(d.getDate()) && dows.has(d.getDay()));
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (months.has(d.getMonth() + 1) && dayOk(d) && hours.has(d.getHours()) && mins.has(d.getMinutes())) return d;
    // Skip whole hours when the hour cannot match.
    if (!hours.has(d.getHours())) {
      d.setMinutes(0);
      d.setHours(d.getHours() + 1);
    } else d.setMinutes(d.getMinutes() + 1);
  }
  throw new Error("this schedule never fires");
}

/** A plain-English line for a schedule, for lists. */
export function describeSchedule(s: string): string {
  try {
    const p = parseSchedule(s);
    if ("everyMs" in p) {
      const m = p.everyMs / 60_000;
      return m % 1440 === 0 ? `Every ${m / 1440} day${m === 1440 ? "" : "s"}` : m % 60 === 0 ? `Every ${m / 60} hour${m === 60 ? "" : "s"}` : `Every ${m} minutes`;
    }
    const [min, h, dom, , dow] = p.cron.split(" ");
    const time = /^\d+$/.test(h) && /^\d+$/.test(min) ? `${h.padStart(2, "0")}:${min.padStart(2, "0")}` : undefined;
    if (p.cron === "0 * * * *") return "Every hour";
    if (time && dom === "*" && dow === "*") return `Daily at ${time}`;
    if (time && dom === "*" && dow === "1-5") return `Weekdays at ${time}`;
    if (time && dom === "*" && /^\d$/.test(dow)) return `${DAYS[Number(dow)][0].toUpperCase()}${DAYS[Number(dow)].slice(1)}days at ${time}`;
    if (time && /^\d+$/.test(dom) && dow === "*") return `Monthly on day ${dom} at ${time}`;
    return `Cron ${p.cron}`;
  } catch (e) {
    return (e as Error).message;
  }
}

export class TaskStore {
  constructor(readonly file: string) {}

  list(): ScheduledTask[] {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      return [];
    }
  }
  private write(tasks: ScheduledTask[]) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(tasks, null, 2));
    fs.renameSync(tmp, this.file);
  }
  get(id: string) {
    return this.list().find((t) => t.id === id);
  }

  add(t: Pick<ScheduledTask, "name" | "prompt" | "schedule"> & Partial<ScheduledTask>): ScheduledTask {
    parseSchedule(t.schedule);
    if (!t.name?.trim() || !t.prompt?.trim()) throw new Error("a task needs a name and a prompt");
    const task: ScheduledTask = { enabled: true, ...t, id: randomUUID().slice(0, 8), createdAt: new Date().toISOString() };
    task.nextRun = nextRun(task.schedule, new Date()).toISOString();
    this.write([...this.list(), task]);
    return task;
  }

  update(id: string, patch: Partial<ScheduledTask>): ScheduledTask {
    const tasks = this.list();
    const i = tasks.findIndex((t) => t.id === id);
    if (i < 0) throw new Error("task not found");
    const next = { ...tasks[i], ...patch, id, createdAt: tasks[i].createdAt };
    if (!next.name?.trim() || !next.prompt?.trim()) throw new Error("a task needs a name and a prompt");
    if (patch.schedule !== undefined) parseSchedule(next.schedule);
    if (patch.schedule !== undefined || (patch.enabled && !tasks[i].enabled)) next.nextRun = nextRun(next.schedule, new Date()).toISOString();
    tasks[i] = next;
    this.write(tasks);
    return next;
  }

  remove(id: string) {
    const tasks = this.list();
    if (!tasks.some((t) => t.id === id)) throw new Error("task not found");
    this.write(tasks.filter((t) => t.id !== id));
  }

  /** Enabled tasks whose next run is due. A run missed while nothing was running counts once. */
  due(now = new Date()): ScheduledTask[] {
    return this.list().filter((t) => t.enabled && t.nextRun && Date.parse(t.nextRun) <= now.getTime());
  }

  /** After a run: record it and move the next run past now. */
  finish(id: string, run: NonNullable<ScheduledTask["lastRun"]>) {
    const t = this.get(id);
    if (!t) return;
    const at = new Date(run.at);
    this.update(id, { lastRun: run, nextRun: nextRun(t.schedule, new Date(), at).toISOString() });
  }
}

/** Checks every 20 seconds and runs due tasks one at a time. */
export class Scheduler {
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  constructor(
    readonly store: TaskStore,
    private run: (t: ScheduledTask) => Promise<{ session: string; ok: boolean; summary: string }>,
  ) {}

  start() {
    this.tick();
    this.timer = setInterval(() => this.tick(), 20_000);
    this.timer.unref?.();
  }
  stop() {
    clearInterval(this.timer);
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const t of this.store.due()) await this.runNow(t.id);
    } finally {
      this.busy = false;
    }
  }

  async runNow(id: string) {
    const t = this.store.get(id);
    if (!t) throw new Error("task not found");
    const at = new Date().toISOString();
    // Move the next run first so a slow or failing task is not started twice.
    this.store.update(id, { nextRun: nextRun(t.schedule, new Date(), new Date(at)).toISOString() });
    let r: { session: string; ok: boolean; summary: string };
    try {
      r = await this.run(t);
    } catch (e) {
      r = { session: "", ok: false, summary: (e as Error).message };
    }
    this.store.finish(id, { at, ...r });
    return r;
  }
}
