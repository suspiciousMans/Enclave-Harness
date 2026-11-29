import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import ICAL from "ical.js";
import { decodeXml } from "../documents.js";
import type { ConnectorTool } from "./types.js";

/**
 * Calendar: reads calendar feeds (the private .ics address Google, Outlook and iCloud give out,
 * or an .ics file) and CalDAV calendars (Fastmail, Nextcloud, iCloud with an app password).
 * New events go to the CalDAV calendar when there is one, otherwise into an .ics file the user
 * opens to add. Everything runs in the engine on this machine.
 */
export interface CalendarSettings {
  enabled?: boolean;
  /** .ics feed addresses (https:// or webcal://) or .ics files. */
  feeds?: string[];
  /** A CalDAV calendar collection, e.g. https://caldav.fastmail.com/dav/calendars/user/me@fm.com/Default/ */
  caldavUrl?: string;
  user?: string;
}

export interface CalEvent {
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  location?: string;
  description?: string;
  calendar: string;
  uid?: string;
}

/** Events in [from, to) from one iCalendar text, with repeats expanded. */
export function parseIcs(text: string, from: Date, to: Date, calendar = "calendar"): CalEvent[] {
  const root = new ICAL.Component(ICAL.parse(text));
  for (const tz of root.getAllSubcomponents("vtimezone")) {
    try {
      ICAL.TimezoneService.register(tz);
    } catch {
      /* a broken zone falls back to floating time */
    }
  }
  const name = String(root.getFirstPropertyValue("x-wr-calname") ?? calendar);
  const out: CalEvent[] = [];
  const vevents = root.getAllSubcomponents("vevent");
  // Moved single occurrences (RECURRENCE-ID) replace the generated ones.
  const overrides = new Set(vevents.filter((v) => v.hasProperty("recurrence-id")).map((v) => `${v.getFirstPropertyValue("uid")}|${(v.getFirstPropertyValue("recurrence-id") as ICAL.Time).toJSDate().getTime()}`));
  const push = (ev: ICAL.Event, s: ICAL.Time, e: ICAL.Time) => {
    const start = s.toJSDate();
    const end = e ? e.toJSDate() : new Date(start.getTime() + (s.isDate ? 86_400_000 : 3_600_000));
    if (end <= from || start >= to) return;
    out.push({ title: ev.summary || "(no title)", start, end, allDay: s.isDate, location: ev.location || undefined, description: ev.description || undefined, calendar: name, uid: ev.uid });
  };
  for (const v of vevents) {
    if (String(v.getFirstPropertyValue("status") ?? "").toUpperCase() === "CANCELLED") continue;
    const ev = new ICAL.Event(v);
    if (!ev.startDate) continue;
    if (ev.isRecurring() && !v.hasProperty("recurrence-id")) {
      const it = ev.iterator();
      for (let i = 0, next = it.next(); next && i < 2000; i++, next = it.next()) {
        const d = next.toJSDate();
        if (d >= to) break;
        if (overrides.has(`${ev.uid}|${d.getTime()}`)) continue;
        const occ = ev.getOccurrenceDetails(next);
        push(ev, occ.startDate, occ.endDate);
      }
    } else push(ev, ev.startDate, ev.endDate);
  }
  return out;
}

const cache = new Map<string, { at: number; text: string }>();

async function fetchText(url: string, init: RequestInit = {}): Promise<string> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status} ${r.statusText}`);
  return r.text();
}

/** A feed's text, kept five minutes so a chat asking several times does not refetch. */
async function feedText(feed: string): Promise<string> {
  const hit = cache.get(feed);
  if (hit && Date.now() - hit.at < 300_000) return hit.text;
  const text = /^(https?|webcal):\/\//i.test(feed) ? await fetchText(feed.replace(/^webcal:/i, "https:")) : fs.readFileSync(feed.replace(/^~(?=$|[\\/])/, os.homedir()), "utf8");
  cache.set(feed, { at: Date.now(), text });
  return text;
}

const icsTime = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

async function caldavEvents(s: CalendarSettings, password: string | undefined, from: Date, to: Date): Promise<CalEvent[]> {
  const body = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${icsTime(from)}" end="${icsTime(to)}"/></c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>`;
  const xml = await fetchText(s.caldavUrl!, { method: "REPORT", headers: { ...auth(s, password), depth: "1", "content-type": "application/xml; charset=utf-8" }, body });
  const name = decodeURIComponent(new URL(s.caldavUrl!).pathname.split("/").filter(Boolean).pop() ?? "calendar");
  return [...xml.matchAll(/<(?:[\w-]+:)?calendar-data[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?calendar-data>/g)].flatMap((m) => {
    const text = decodeXml(m[1].replace(/^<!\[CDATA\[|\]\]>$/g, ""));
    try {
      return parseIcs(text, from, to, name);
    } catch {
      return [];
    }
  });
}

const auth = (s: CalendarSettings, password?: string): Record<string, string> =>
  s.user && password ? { authorization: `Basic ${Buffer.from(`${s.user}:${password}`).toString("base64")}` } : {};

export async function loadEvents(s: CalendarSettings, password: string | undefined, from: Date, to: Date): Promise<{ events: CalEvent[]; errors: string[] }> {
  const errors: string[] = [];
  const lists = await Promise.all([
    ...(s.feeds ?? []).filter(Boolean).map(async (f) => {
      try {
        return parseIcs(await feedText(f), from, to, /^\w+:\/\//.test(f) ? new URL(f.replace(/^webcal:/i, "https:")).host : path.basename(f, ".ics"));
      } catch (e) {
        errors.push(`${f.replace(/\?.*$/, "")}: ${(e as Error).message}`);
        return [];
      }
    }),
    s.caldavUrl
      ? caldavEvents(s, password, from, to).catch((e) => (errors.push(`${s.caldavUrl}: ${(e as Error).message}`), [] as CalEvent[]))
      : Promise.resolve([] as CalEvent[]),
  ]);
  const seen = new Set<string>();
  const events = lists
    .flat()
    .filter((e) => {
      const k = `${e.uid}|${e.start.getTime()}`;
      return !e.uid || (!seen.has(k) && !!seen.add(k));
    })
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  return { events, errors };
}

/** Local wall time, as the user reads it. */
const pad = (n: number) => String(n).padStart(2, "0");
const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const day = (d: Date) => d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
export function formatEvent(e: CalEvent): string {
  const when = e.allDay ? `${day(e.start)} (all day)` : `${day(e.start)} ${hm(e.start)}–${e.end.toDateString() === e.start.toDateString() ? hm(e.end) : `${day(e.end)} ${hm(e.end)}`}`;
  return `${when} · ${e.title}${e.location ? ` · ${e.location}` : ""}${e.calendar ? `  [${e.calendar}]` : ""}`;
}

/** Free gaps of at least `minutes` inside working hours on each day of [from, to). */
export function freeSlots(events: CalEvent[], from: Date, to: Date, minutes: number, startHour = 9, endHour = 17): { start: Date; end: Date }[] {
  const out: { start: Date; end: Date }[] = [];
  const busy = events.filter((e) => !e.allDay).map((e) => [e.start.getTime(), e.end.getTime()] as const);
  for (let d = new Date(from.getFullYear(), from.getMonth(), from.getDate()); d < to; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    if (d.getDay() === 0 || d.getDay() === 6) continue;
    let cur = Math.max(new Date(d.getFullYear(), d.getMonth(), d.getDate(), startHour).getTime(), from.getTime());
    const stop = Math.min(new Date(d.getFullYear(), d.getMonth(), d.getDate(), endHour).getTime(), to.getTime());
    for (const [s, e] of busy.filter(([s, e]) => e > cur && s < stop).sort((a, b) => a[0] - b[0])) {
      if (s - cur >= minutes * 60_000) out.push({ start: new Date(cur), end: new Date(s) });
      cur = Math.max(cur, e);
    }
    if (stop - cur >= minutes * 60_000) out.push({ start: new Date(cur), end: new Date(stop) });
  }
  return out;
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

export function eventIcs(e: { title: string; start: Date; end: Date; location?: string; description?: string; attendees?: string[] }, uid = randomUUID()): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Enclave//Harness//EN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${icsTime(new Date())}`,
    `DTSTART:${icsTime(e.start)}`,
    `DTEND:${icsTime(e.end)}`,
    `SUMMARY:${esc(e.title)}`,
    ...(e.location ? [`LOCATION:${esc(e.location)}`] : []),
    ...(e.description ? [`DESCRIPTION:${esc(e.description)}`] : []),
    ...(e.attendees ?? []).map((a) => `ATTENDEE;RSVP=TRUE:mailto:${a}`),
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

/** "2026-12-01", "2026-12-01T14:00" or anything Date reads; a bare date is local midnight. */
export function parseWhen(v: unknown, fallback: Date): Date {
  if (typeof v !== "string" || !v.trim()) return fallback;
  const s = v.trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00`) : new Date(s);
  if (isNaN(d.getTime())) throw new Error(`could not read the date "${v}"; use YYYY-MM-DD or YYYY-MM-DDTHH:MM`);
  return d;
}

export function calendarTools(s: CalendarSettings | undefined, password: () => string | undefined): ConnectorTool[] {
  const settings = () => {
    if (!s || (!s.feeds?.some(Boolean) && !s.caldavUrl)) throw new Error("No calendar is connected. Add a calendar address in Settings > Connectors.");
    return s;
  };
  const range = (input: Record<string, unknown>, days = 7) => {
    const now = new Date();
    const from = parseWhen(input.from, new Date(now.getFullYear(), now.getMonth(), now.getDate()));
    const to = parseWhen(input.to, new Date(from.getTime() + days * 86_400_000));
    // A bare end date includes that whole day.
    return { from, to: typeof input.to === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.to.trim()) ? new Date(to.getTime() + 86_400_000) : to };
  };
  return [
    {
      policy: "allow",
      spec: {
        name: "calendar_events",
        description: "List the user's calendar events between two dates (default: the next 7 days), optionally only those whose title, place or notes contain a word. Times are the user's local time.",
        inputSchema: {
          type: "object",
          properties: { from: { type: "string", description: "YYYY-MM-DD or YYYY-MM-DDTHH:MM" }, to: { type: "string" }, query: { type: "string" } },
          additionalProperties: false,
        },
      },
      run: async (input) => {
        const { from, to } = range(input);
        const { events, errors } = await loadEvents(settings(), password(), from, to);
        const q = String(input.query ?? "").toLowerCase();
        const list = q ? events.filter((e) => [e.title, e.location, e.description].some((x) => x?.toLowerCase().includes(q))) : events;
        const head = `${list.length} event${list.length === 1 ? "" : "s"} from ${day(from)} to ${day(new Date(to.getTime() - 1))}`;
        return [head, ...list.slice(0, 200).map(formatEvent), ...errors.map((e) => `(could not read ${e})`)].join("\n");
      },
    },
    {
      policy: "allow",
      spec: {
        name: "calendar_free_time",
        description: "Find free time in the user's calendar on weekdays between two dates, inside working hours (default 09:00–17:00).",
        inputSchema: {
          type: "object",
          properties: {
            from: { type: "string" },
            to: { type: "string" },
            minutes: { type: "number", description: "Length needed, default 30" },
            start_hour: { type: "number" },
            end_hour: { type: "number" },
          },
          additionalProperties: false,
        },
      },
      run: async (input) => {
        const { from, to } = range(input, 5);
        const { events, errors } = await loadEvents(settings(), password(), from, to);
        const slots = freeSlots(events, from < new Date() ? new Date() : from, to, Number(input.minutes) || 30, Number(input.start_hour) || 9, Number(input.end_hour) || 17);
        return [
          slots.length ? `Free (${Number(input.minutes) || 30} min or more):` : "No free time that long in working hours.",
          ...slots.slice(0, 60).map((x) => `${day(x.start)} ${hm(x.start)}–${hm(x.end)}`),
          ...errors.map((e) => `(could not read ${e})`),
        ].join("\n");
      },
    },
    {
      policy: "ask",
      spec: {
        name: "calendar_add_event",
        description: "Add an event to the user's calendar. With a CalDAV calendar connected it is added directly; otherwise an .ics file is saved in the workspace for the user to open.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            start: { type: "string", description: "YYYY-MM-DDTHH:MM local time" },
            end: { type: "string", description: "Default: one hour after start" },
            location: { type: "string" },
            description: { type: "string" },
            attendees: { type: "array", items: { type: "string" }, description: "Email addresses to invite" },
          },
          required: ["title", "start"],
          additionalProperties: false,
        },
      },
      run: async (input, ctx) => {
        const start = parseWhen(input.start, new Date(NaN));
        const end = parseWhen(input.end, new Date(start.getTime() + 3_600_000));
        if (end <= start) throw new Error("the end is before the start");
        const ev = { title: String(input.title), start, end, location: input.location as string | undefined, description: input.description as string | undefined, attendees: input.attendees as string[] | undefined };
        const uid = randomUUID();
        const ics = eventIcs(ev, uid);
        if (s?.caldavUrl) {
          const url = new URL(`${uid}.ics`, s.caldavUrl.endsWith("/") ? s.caldavUrl : s.caldavUrl + "/").toString();
          const r = await fetch(url, { method: "PUT", headers: { ...auth(s, password()), "content-type": "text/calendar; charset=utf-8", "if-none-match": "*" }, body: ics, signal: AbortSignal.timeout(20_000) });
          if (!r.ok) throw new Error(`the calendar server answered ${r.status} ${r.statusText}`);
          for (const k of cache.keys()) cache.delete(k);
          return `Added to the calendar: ${formatEvent({ ...ev, allDay: false, calendar: "" })}`;
        }
        const dir = path.join(ctx.workspace, "events");
        fs.mkdirSync(dir, { recursive: true });
        const name = `${start.toISOString().slice(0, 10)} ${ev.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "").slice(0, 50).trim() || "event"}.ics`;
        fs.writeFileSync(path.join(dir, name), ics);
        return `Saved events/${name}. Opening it adds the event to the user's calendar app. (${formatEvent({ ...ev, allDay: false, calendar: "" })})`;
      },
    },
  ];
}
