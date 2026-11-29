import { ImapFlow, type MessageStructureObject } from "imapflow";
import nodemailer from "nodemailer";
import type { ConnectorTool } from "./types.js";

/**
 * Email over IMAP (read, search, save drafts) and SMTP (send). The engine talks to the mail
 * server directly from this machine, with an app password kept in the local settings file.
 * Each call opens a connection and closes it, so nothing stays connected between chats.
 */
export interface EmailSettings {
  enabled?: boolean;
  imapHost?: string;
  imapPort?: number;
  smtpHost?: string;
  smtpPort?: number;
  user?: string;
  /** Sender shown on sent mail; defaults to the user. */
  from?: string;
  /** false allows plain connections (a local test server). Default true. */
  tls?: boolean;
}

/** Common providers, so the user only types an address. */
export function emailPreset(address: string): Partial<EmailSettings> {
  const domain = address.split("@")[1]?.toLowerCase() ?? "";
  if (/^(gmail|googlemail)\.com$/.test(domain)) return { imapHost: "imap.gmail.com", smtpHost: "smtp.gmail.com" };
  if (/^(outlook|hotmail|live|msn)\.\w+$/.test(domain)) return { imapHost: "outlook.office365.com", smtpHost: "smtp.office365.com", smtpPort: 587 };
  if (/^(icloud|me|mac)\.com$/.test(domain)) return { imapHost: "imap.mail.me.com", smtpHost: "smtp.mail.me.com", smtpPort: 587 };
  if (/^(yahoo)\.\w+$/.test(domain)) return { imapHost: "imap.mail.yahoo.com", smtpHost: "smtp.mail.yahoo.com" };
  if (/^fastmail\.\w+$/.test(domain)) return { imapHost: "imap.fastmail.com", smtpHost: "smtp.fastmail.com" };
  return {};
}

function settingsOf(s: EmailSettings | undefined, password: string | undefined) {
  const m = { ...emailPreset(s?.user ?? ""), ...Object.fromEntries(Object.entries(s ?? {}).filter(([, v]) => v !== "" && v !== undefined)) } as EmailSettings;
  if (!m.user || !m.imapHost) throw new Error("No mailbox is connected. Add your email address and an app password in Settings > Connectors.");
  if (!password) throw new Error("The mailbox has no password saved. Add an app password in Settings > Connectors.");
  return { ...m, password };
}

async function withMailbox<T>(s: ReturnType<typeof settingsOf>, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
  const tls = s.tls !== false;
  const client = new ImapFlow({
    host: s.imapHost!,
    port: s.imapPort ?? (tls ? 993 : 143),
    secure: tls,
    auth: { user: s.user!, pass: s.password },
    logger: false,
    disableAutoIdle: true,
    ...(tls ? {} : { doSTARTTLS: false }),
  } as ConstructorParameters<typeof ImapFlow>[0]);
  client.on("error", () => {});
  try {
    await client.connect();
  } catch (e) {
    const err = e as Error & { authenticationFailed?: boolean; responseText?: string };
    throw new Error(err.authenticationFailed ? `The mail server refused the sign-in for ${s.user}. Use an app password (Gmail, Outlook and iCloud need one).` : `Could not reach ${s.imapHost}: ${err.responseText ?? err.message}`);
  }
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

const addr = (list?: { name?: string; address?: string }[]) => (list ?? []).map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(", ");
const stamp = (d?: Date | string) => {
  if (!d) return "";
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")} ${String(x.getHours()).padStart(2, "0")}:${String(x.getMinutes()).padStart(2, "0")}`;
};

/** The best text part of a message: text/plain first, then text/html. */
export function textPart(node: MessageStructureObject): { part: string; html: boolean } | undefined {
  const walk = (n: MessageStructureObject, want: string): MessageStructureObject | undefined => {
    if (n.type === want && n.disposition !== "attachment") return n;
    for (const c of n.childNodes ?? []) {
      const hit = walk(c, want);
      if (hit) return hit;
    }
  };
  const plain = walk(node, "text/plain");
  if (plain) return { part: plain.part ?? "1", html: false };
  const html = walk(node, "text/html");
  if (html) return { part: html.part ?? "1", html: true };
}

export function attachmentsOf(node: MessageStructureObject): string[] {
  const out: string[] = [];
  const walk = (n: MessageStructureObject) => {
    const name = n.dispositionParameters?.filename ?? n.parameters?.name;
    if (name && (n.disposition === "attachment" || !n.type.startsWith("text/"))) out.push(`${name} (${n.type}${n.size ? `, ${Math.round(n.size / 1024)} KB` : ""})`);
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(node);
  return out;
}

export const htmlToText = (html: string) =>
  html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|h\d|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

async function streamText(s: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of s as AsyncIterable<Buffer>) {
    chunks.push(Buffer.from(c));
    if ((n += c.length) > 2_000_000) break;
  }
  return Buffer.concat(chunks).toString("utf8");
}

const message = (input: Record<string, unknown>, from: string) => {
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String).join(", ") : typeof v === "string" ? v : undefined);
  const to = list(input.to);
  if (!to) throw new Error("to is required");
  return { from, to, cc: list(input.cc), subject: String(input.subject ?? ""), text: String(input.body ?? "") };
};

export function emailTools(cfg: EmailSettings | undefined, password: () => string | undefined): ConnectorTool[] {
  const s = () => settingsOf(cfg, password());
  /** In-Reply-To and References for a reply, from the original's Message-ID. */
  const replyHeaders = async (c: ImapFlow, input: Record<string, unknown>) => {
    if (!input.reply_to_uid) return {};
    await c.mailboxOpen(String(input.folder ?? "INBOX"), { readOnly: true });
    const m = await c.fetchOne(String(input.reply_to_uid), { envelope: true }, { uid: true });
    const id = m && m.envelope?.messageId;
    return id ? { inReplyTo: id, references: id } : {};
  };
  return [
    {
      policy: "allow",
      spec: {
        name: "email_search",
        description:
          "Search the user's mailbox. All filters are optional; with none it lists the newest messages. Returns uid, date, sender and subject for each match, newest first. Read one with email_read.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Words to find in the subject, sender or body" },
            from: { type: "string" },
            since: { type: "string", description: "YYYY-MM-DD" },
            unread: { type: "boolean" },
            folder: { type: "string", description: "Default INBOX; see email_folders" },
            limit: { type: "number", description: "Default 20" },
          },
          additionalProperties: false,
        },
      },
      run: async (input) =>
        withMailbox(s(), async (c) => {
          const folder = String(input.folder ?? "INBOX");
          await c.mailboxOpen(folder, { readOnly: true });
          const q: Record<string, unknown> = {};
          if (input.query) q.or = [{ subject: String(input.query) }, { from: String(input.query) }, { body: String(input.query) }];
          if (input.from) q.from = String(input.from);
          if (input.since) q.since = new Date(String(input.since));
          if (input.unread) q.seen = false;
          const uids = ((await c.search(Object.keys(q).length ? q : { all: true }, { uid: true })) || []).sort((a, b) => b - a);
          const pick = uids.slice(0, Math.min(100, Number(input.limit) || 20));
          if (!pick.length) return `No messages in ${folder} match.`;
          const rows: { uid: number; line: string }[] = [];
          for await (const m of c.fetch(pick.join(","), { envelope: true, flags: true, internalDate: true }, { uid: true })) {
            const e = m.envelope;
            rows.push({
              uid: m.uid,
              line: `uid ${m.uid} · ${stamp(e?.date ?? m.internalDate)} · ${addr(e?.from)} · ${e?.subject || "(no subject)"}${m.flags?.has("\\Seen") ? "" : " · unread"}`,
            });
          }
          rows.sort((a, b) => b.uid - a.uid);
          return `${uids.length} match${uids.length === 1 ? "" : "es"} in ${folder}${uids.length > pick.length ? `, newest ${pick.length} shown` : ""}:\n${rows.map((r) => r.line).join("\n")}`;
        }),
    },
    {
      policy: "allow",
      spec: {
        name: "email_read",
        description: "Read one email by uid (from email_search): sender, recipients, date, subject, the text, and a list of attachments. Does not mark it as read.",
        inputSchema: { type: "object", properties: { uid: { type: "number" }, folder: { type: "string" } }, required: ["uid"], additionalProperties: false },
      },
      run: async (input) =>
        withMailbox(s(), async (c) => {
          await c.mailboxOpen(String(input.folder ?? "INBOX"), { readOnly: true });
          const m = await c.fetchOne(String(input.uid), { envelope: true, bodyStructure: true }, { uid: true });
          if (!m) throw new Error(`No message with uid ${input.uid}`);
          const e = m.envelope;
          let text = "";
          const part = m.bodyStructure && textPart(m.bodyStructure);
          if (part) {
            const d = await c.download(String(input.uid), part.part, { uid: true });
            if ("content" in d && d.content) text = await streamText(d.content);
            if (part.html) text = htmlToText(text);
          }
          const files = m.bodyStructure ? attachmentsOf(m.bodyStructure) : [];
          return [
            `From: ${addr(e?.from)}`,
            `To: ${addr(e?.to)}`,
            ...(e?.cc?.length ? [`Cc: ${addr(e.cc)}`] : []),
            `Date: ${stamp(e?.date)}`,
            `Subject: ${e?.subject ?? ""}`,
            ...(files.length ? [`Attachments: ${files.join("; ")}`] : []),
            "",
            text.length > 40_000 ? text.slice(0, 40_000) + "\n… [truncated]" : text || "(no text)",
          ].join("\n");
        }),
    },
    {
      policy: "allow",
      spec: { name: "email_folders", description: "List the user's mail folders.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
      run: async () => withMailbox(s(), async (c) => (await c.list()).map((f) => `${f.path}${f.specialUse ? `  (${f.specialUse.slice(1)})` : ""}`).join("\n")),
    },
    {
      policy: "ask",
      spec: {
        name: "email_draft",
        description: "Save an email to the user's Drafts folder, to review and send from their mail app. Prefer this over email_send unless the user asked to send.",
        inputSchema: {
          type: "object",
          properties: {
            to: { type: "array", items: { type: "string" } },
            cc: { type: "array", items: { type: "string" } },
            subject: { type: "string" },
            body: { type: "string" },
            reply_to_uid: { type: "number", description: "uid of the email this replies to" },
            folder: { type: "string", description: "Folder of that email, default INBOX" },
          },
          required: ["to", "subject", "body"],
          additionalProperties: false,
        },
      },
      run: async (input) => {
        const set = s();
        return withMailbox(set, async (c) => {
          const msg = { ...message(input, set.from || set.user!), ...(await replyHeaders(c, input)) };
          const raw = (await nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "windows" }).sendMail(msg)).message as Buffer;
          const drafts = (await c.list()).find((f) => f.specialUse === "\\Drafts")?.path ?? "Drafts";
          await c.append(drafts, raw, ["\\Draft", "\\Seen"]);
          return `Saved a draft to ${drafts}: "${msg.subject}" to ${msg.to}.`;
        });
      },
    },
    {
      policy: "ask",
      spec: {
        name: "email_send",
        description: "Send an email from the user's account. Only when the user asked to send; otherwise use email_draft.",
        inputSchema: {
          type: "object",
          properties: {
            to: { type: "array", items: { type: "string" } },
            cc: { type: "array", items: { type: "string" } },
            subject: { type: "string" },
            body: { type: "string" },
            reply_to_uid: { type: "number" },
            folder: { type: "string" },
          },
          required: ["to", "subject", "body"],
          additionalProperties: false,
        },
      },
      run: async (input) => {
        const set = s();
        const tls = set.tls !== false;
        const host = set.smtpHost ?? set.imapHost!.replace(/^imap\./, "smtp.");
        const port = set.smtpPort ?? (tls ? 465 : 25);
        const headers = input.reply_to_uid ? await withMailbox(set, (c) => replyHeaders(c, input)) : {};
        const msg = { ...message(input, set.from || set.user!), ...headers };
        const t = nodemailer.createTransport({ host, port, secure: tls && port === 465, requireTLS: tls && port !== 465, ignoreTLS: !tls, auth: { user: set.user!, pass: set.password } });
        try {
          const info = await t.sendMail(msg);
          return `Sent "${msg.subject}" to ${msg.to}${msg.cc ? `, cc ${msg.cc}` : ""}. (${info.messageId})`;
        } finally {
          t.close();
        }
      },
    },
  ];
}

/** A quick sign-in check for Settings: opens INBOX and counts messages. */
export async function testEmail(cfg: EmailSettings | undefined, password: string | undefined): Promise<string> {
  return withMailbox(settingsOf(cfg, password), async (c) => {
    const st = (await c.status("INBOX", { messages: true, unseen: true })) || {};
    return `Signed in. INBOX has ${"messages" in st ? st.messages : 0} messages, ${"unseen" in st ? st.unseen : 0} unread.`;
  });
}

export interface NewMail {
  uid: number;
  from: string;
  subject: string;
  date: string;
  text: string;
}

/**
 * Messages that arrived after `afterUid` (for workflow triggers). With no `afterUid` it only
 * reports the newest uid, so a new trigger starts from now rather than replaying the mailbox.
 */
export async function newMessagesSince(cfg: EmailSettings | undefined, password: string | undefined, folder = "INBOX", afterUid?: number): Promise<{ lastUid: number; messages: NewMail[] }> {
  return withMailbox(settingsOf(cfg, password), async (c) => {
    await c.mailboxOpen(folder, { readOnly: true });
    const uids = ((await c.search({ all: true }, { uid: true })) || []).sort((a, b) => a - b);
    const last = uids[uids.length - 1] ?? 0;
    if (afterUid === undefined) return { lastUid: last, messages: [] };
    const fresh = uids.filter((u) => u > afterUid).slice(-20);
    const messages: NewMail[] = [];
    if (fresh.length)
      for await (const m of c.fetch(fresh.join(","), { envelope: true, bodyStructure: true, internalDate: true }, { uid: true })) {
        let text = "";
        const tp = m.bodyStructure && textPart(m.bodyStructure);
        if (tp) {
          const d = await c.download(String(m.uid), tp.part, { uid: true });
          if (d?.content) text = await streamText(d.content);
          if (tp.html) text = htmlToText(text);
        }
        messages.push({ uid: m.uid, from: addr(m.envelope?.from), subject: m.envelope?.subject || "(no subject)", date: stamp(m.envelope?.date ?? m.internalDate), text: text.slice(0, 20_000) });
      }
    return { lastUid: Math.max(last, afterUid), messages };
  });
}
