import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eventIcs, freeSlots, parseIcs, parseWhen } from "./connectors/calendar.js";
import { driveRoots, resolveDrivePath, searchDrive, driveTools } from "./connectors/drive.js";
import { attachmentsOf, emailPreset, htmlToText, textPart } from "./connectors/email.js";
import { connectorConfigured } from "./connectors/index.js";
import { Harness } from "./harness.js";
import type { HarnessTemplate } from "./template.js";
import type { Provider } from "./types.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enclave-feat-"));

export function fakeTemplate(over: Partial<HarnessTemplate> = {}): HarnessTemplate {
  return {
    id: "t",
    name: "T",
    brand: { productName: "T" },
    system: "sys",
    providers: {},
    models: [{ id: "m", provider: "fake", local: true }],
    defaultModel: "m",
    tools: { read_file: "allow" },
    mcp: {},
    dir: tmp(),
    ...over,
  };
}

const ICS = `BEGIN:VCALENDAR
VERSION:2.0
X-WR-CALNAME:Work
BEGIN:VTIMEZONE
TZID:Europe/London
BEGIN:STANDARD
DTSTART:19701025T020000
TZOFFSETFROM:+0100
TZOFFSETTO:+0000
RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU
END:STANDARD
BEGIN:DAYLIGHT
DTSTART:19700329T010000
TZOFFSETFROM:+0000
TZOFFSETTO:+0100
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU
END:DAYLIGHT
END:VTIMEZONE
BEGIN:VEVENT
UID:standup
DTSTART;TZID=Europe/London:20261130T093000
DTEND;TZID=Europe/London:20261130T094500
RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=6
EXDATE;TZID=Europe/London:20261202T093000
SUMMARY:Standup
END:VEVENT
BEGIN:VEVENT
UID:standup
RECURRENCE-ID;TZID=Europe/London:20261204T093000
DTSTART;TZID=Europe/London:20261204T110000
DTEND;TZID=Europe/London:20261204T111500
SUMMARY:Standup (moved)
END:VEVENT
BEGIN:VEVENT
UID:offsite
DTSTART;VALUE=DATE:20261203
DTEND;VALUE=DATE:20261204
SUMMARY:Offsite
LOCATION:Leeds
END:VEVENT
BEGIN:VEVENT
UID:gone
STATUS:CANCELLED
DTSTART:20261201T120000Z
SUMMARY:Cancelled lunch
END:VEVENT
END:VCALENDAR`;

test("calendar feeds expand repeats, skip exceptions and cancelled events, and honour time zones", () => {
  const ev = parseIcs(ICS, new Date("2026-11-30T00:00:00Z"), new Date("2026-12-12T00:00:00Z"));
  const standups = ev.filter((e) => e.title.startsWith("Standup"));
  // Mon 30, (Wed 2 excluded), Fri 4 moved, Mon 7, Wed 9, Fri 11 → 5
  assert.equal(standups.length, 5);
  assert.ok(standups.some((e) => e.title === "Standup (moved)" && e.start.toISOString() === "2026-12-04T11:00:00.000Z"));
  assert.ok(!standups.some((e) => e.start.toISOString() === "2026-12-04T09:30:00.000Z"));
  assert.equal(standups[0].start.toISOString(), "2026-11-30T09:30:00.000Z");
  assert.ok(ev.some((e) => e.title === "Offsite" && e.allDay && e.location === "Leeds" && e.calendar === "Work"));
  assert.ok(!ev.some((e) => e.title === "Cancelled lunch"));
  // An event written by the connector reads back the same.
  const mine = parseIcs(eventIcs({ title: "Call, with Ann; re: Q4", start: new Date("2026-12-01T15:00:00Z"), end: new Date("2026-12-01T15:30:00Z") }), new Date("2026-12-01"), new Date("2026-12-02"));
  assert.equal(mine[0].title, "Call, with Ann; re: Q4");
});

test("free time skips busy events and weekends", () => {
  const day = new Date(2026, 11, 1); // Tue
  const events = [{ title: "x", start: new Date(2026, 11, 1, 10), end: new Date(2026, 11, 1, 12), allDay: false, calendar: "c" }];
  const slots = freeSlots(events, day, new Date(2026, 11, 2), 30);
  assert.deepEqual(slots.map((s) => [s.start.getHours(), s.end.getHours()]), [[9, 10], [12, 17]]);
  assert.equal(freeSlots([], new Date(2026, 11, 5), new Date(2026, 11, 7), 30).length, 0, "weekend");
  assert.equal(parseWhen("2026-12-01", new Date()).getHours(), 0);
  assert.throws(() => parseWhen("next blursday", new Date()), /could not read/);
});

test("drive paths stay inside a drive and search finds names", async () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, "Dropbox", "Reports", "2026"), { recursive: true });
  fs.writeFileSync(path.join(home, "Dropbox", "Reports", "2026", "Q3 board report.md"), "# Q3\nrevenue up");
  fs.writeFileSync(path.join(home, "Dropbox", "notes.gdoc"), JSON.stringify({ doc_id: "abc123" }));
  const roots = driveRoots({ folders: [path.join(home, "Dropbox")] });
  assert.equal(roots[0].name, "Dropbox");
  assert.throws(() => resolveDrivePath(roots, "Dropbox/../../etc/passwd"), /leaves the drive/);
  assert.throws(() => resolveDrivePath(roots, "Elsewhere/x"), /Not in a connected drive/);
  assert.deepEqual(searchDrive(roots, "board q3").hits, ["Dropbox/Reports/2026/Q3 board report.md"]);
  const tools = Object.fromEntries(driveTools({ folders: [path.join(home, "Dropbox")] }).map((t) => [t.spec.name, t]));
  const ws = tmp();
  assert.match(await tools.drive_read.run({ path: "Dropbox/Reports/2026/Q3 board report.md" }, { workspace: ws }), /revenue up/);
  assert.match(await tools.drive_read.run({ path: "Dropbox/notes.gdoc" }, { workspace: ws }), /docs\.google\.com\/document\/d\/abc123/);
  assert.match(await tools.drive_copy_to_workspace.run({ path: "Dropbox/Reports/2026/Q3 board report.md" }, { workspace: ws }), /attachments\/Q3 board report\.md/);
  assert.ok(fs.existsSync(path.join(ws, "attachments", "Q3 board report.md")));
  assert.match(await tools.drive_list.run({}, { workspace: ws }), /^Dropbox\//);
});

test("email helpers pick the text part, list attachments and know common servers", () => {
  const tree = {
    type: "multipart/mixed",
    childNodes: [
      { type: "multipart/alternative", childNodes: [{ type: "text/html", part: "1.2" }, { type: "text/plain", part: "1.1" }] },
      { type: "application/pdf", part: "2", disposition: "attachment", dispositionParameters: { filename: "invoice.pdf" }, size: 20480 },
    ],
  } as any;
  assert.deepEqual(textPart(tree), { part: "1.1", html: false });
  assert.deepEqual(attachmentsOf(tree), ["invoice.pdf (application/pdf, 20 KB)"]);
  assert.equal(htmlToText("<p>Hi&nbsp;Ann</p><style>p{}</style><br>Thanks &amp; bye"), "Hi Ann\n\nThanks & bye");
  assert.equal(emailPreset("me@gmail.com").imapHost, "imap.gmail.com");
  assert.equal(connectorConfigured("email", { email: { user: "me@gmail.com" } }), true);
  assert.equal(connectorConfigured("email", { email: { user: "me@gmail.com", enabled: false } }), false);
  assert.equal(connectorConfigured("drive", {}), false);
});

test("connectors add tools with read allowed, writing asking, and the admin policy on top", async () => {
  const dir = tmp();
  const t = fakeTemplate({ tools: { read_file: "allow", email_draft: "deny" } });
  const h = await Harness.create(t, {
    policy: null,
    dataDir: dir,
    workspace: dir,
    connectors: { email: { user: "me@example.com", imapHost: "127.0.0.1" }, calendar: { feeds: ["x.ics"] }, drive: { enabled: true } },
  });
  assert.equal(h.tools.get("email_search")?.policy, "allow");
  assert.equal(h.tools.get("email_send")?.policy, "ask");
  assert.equal(h.tools.has("email_draft"), false, "template can deny a connector tool");
  assert.equal(h.tools.get("calendar_add_event")?.policy, "ask");
  assert.ok(h.tools.has("drive_search"));
  await h.close();
  const locked = await Harness.create(t, { policy: { source: "test", connectors: ["drive"] }, dataDir: dir, workspace: dir, connectors: { email: { user: "me@example.com" }, drive: { enabled: true } } });
  assert.equal(locked.tools.has("email_search"), false);
  assert.ok(locked.tools.has("drive_list"));
  await locked.close();
  // The password comes from the user's keys, never the template.
  const h2 = await Harness.create(t, { policy: null, dataDir: dir, workspace: dir, keys: { "connector.email": "pw" }, connectors: { email: { user: "a@b.c", imapHost: "127.0.0.1", imapPort: 1, tls: false } } });
  assert.equal(h2.secret("connector.email"), "pw");
  await assert.rejects(h2.tools.get("email_search")!.run({}, { workspace: dir }), /Could not reach 127\.0\.0\.1/);
  await h2.close();
});

export const fakeProvider = (reply: (n: number, req: any) => any): Provider => {
  let n = 0;
  return { id: "fake", generate: async (req) => reply(n++, req) };
};

test("voice: speech text drops markdown, WAV is well formed, a local Whisper server transcribes", async () => {
  const { speakable, pcmToWav, transcribe, voiceStatus } = await import("./voice.js");
  assert.equal(speakable("## Plan\n- **Call** [Ann](https://x.y)\n```js\nx()\n```\nSee `cfg` at https://a.b/c"), "Plan\nCall Ann\n (code shown on screen) \nSee cfg at a link");
  const wav = pcmToWav(new Int16Array([0, 1000, -1000, 0]));
  assert.equal(wav.subarray(0, 4).toString(), "RIFF");
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.length, 44 + 8);
  const http = await import("node:http");
  let got = "";
  const srv = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c.toString("latin1")));
    req.on("end", () => {
      got = b;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: " Book the room for Tuesday. " }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1/audio/transcriptions`;
  const dir = tmp();
  assert.equal(await transcribe(wav, dir, { transcribeUrl: url, language: "en" }), "Book the room for Tuesday.");
  assert.match(got, /name="file"; filename="speech\.wav"/);
  assert.match(got, /name="language"\r\n\r\nen/);
  srv.close();
  assert.equal(voiceStatus(dir, { transcribeUrl: url }).transcribe?.kind, "server");
});

test("projects: instructions and small files go into the prompt, project_files reads and searches the rest", async () => {
  const dir = tmp();
  let seen: any;
  const h = await Harness.create(fakeTemplate(), { policy: null, dataDir: dir, workspace: dir });
  const p = h.projects.create({ name: "Acme Rebrand", instructions: "Always use the Acme tone: plain and warm." });
  assert.equal(p.id, "acme-rebrand");
  h.projects.addFile(p.id, "style.md", Buffer.from("# Style\nNever say 'synergy'."));
  h.projects.addFile(p.id, "../evil.txt", Buffer.from("x"));
  assert.deepEqual(h.projects.files(p.id).map((f) => f.name), ["evil.txt", "style.md"], "names cannot leave the folder");
  h.providers.set(
    "fake",
    fakeProvider((n, req) => {
      seen ??= req;
      return n === 0
        ? { message: { role: "assistant", content: [{ type: "tool_call", id: "c1", name: "project_files", input: { action: "read", name: "style.md" } }] }, stopReason: "tool_use" }
        : { message: { role: "assistant", content: [{ type: "text", text: "ok" }] }, stopReason: "end_turn" };
    }),
  );
  const msgs = [h.userMessage("write a tagline")];
  await h.run(msgs, { emit: () => {}, approve: async () => true, project: p.id });
  assert.match(seen.system, /<project_instructions>\nAlways use the Acme tone/);
  assert.match(seen.system, /<project_file name="style.md">[\s\S]*synergy/);
  assert.ok(seen.tools.some((t: any) => t.name === "project_files"));
  assert.match(JSON.stringify(msgs[2]), /Never say/);
  // A chat outside the project sees none of it.
  seen = undefined;
  await h.run([h.userMessage("hi")], { emit: () => {}, approve: async () => true });
  assert.ok(!/Acme/.test(seen.system) && !seen.tools.some((t: any) => t.name === "project_files"));
  assert.match(await h.searchDocuments("synergy", 3, h.projectIndex(p.id)), /style\.md/);
  await h.close();
});

test("team sharing: a teammate with the code imports a shared skill and chat; a wrong code gets nothing", async () => {
  const { startServer } = await import("./server.js");
  const { seal, open, teamKey, newTeamCode } = await import("./sharing.js");
  const code = newTeamCode();
  assert.match(code, /^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/);
  assert.throws(() => open(teamKey("other-code-123"), seal(teamKey(code), { a: 1 })), /team codes do not match/);
  const templates = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../templates");
  const mk = async (name: string, port: number, peerPort: number, teamCode = code) => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ workspace: dir, sharing: { enabled: true, name, teamCode, port, peers: [`127.0.0.1:${peerPort}`] } }));
    const srv = await startServer({ port: 0, templatePaths: [templates], dataDir: dir, noScheduler: true, shareHost: "127.0.0.1" });
    const call = async (method: string, p: string, b?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${srv.port}${p}`, { method, headers: { "content-type": "application/json" }, body: b ? JSON.stringify(b) : undefined });
      return { status: r.status, data: (await r.json()) as any };
    };
    return { srv, call, dir };
  };
  const [pa, pb, pc] = [47931, 47932, 47933];
  const ann = await mk("Ann", pa, pb);
  const bob = await mk("Bob", pb, pa);
  const eve = await mk("Eve", pc, pa, "a-different-team-code");
  try {
    await ann.call("POST", "/api/skills", { name: "month-end-close", description: "Close the books", body: "1. Reconcile\n2. Accrue" });
    const shared = await ann.call("POST", "/api/sharing/share", { kind: "skill", ref: "month-end-close" });
    assert.equal(shared.status, 200);
    const s = await ann.call("POST", "/api/sessions", {});
    const sharedChat = await ann.call("POST", "/api/sharing/share", { kind: "chat", ref: s.data.id });
    assert.equal(sharedChat.status, 200);
    const st = await bob.call("GET", "/api/sharing");
    assert.equal(st.data.enabled, true);
    const peer = st.data.peers[0];
    const shelf = await bob.call("GET", `/api/sharing/peers/${encodeURIComponent(peer.id)}`);
    assert.equal(shelf.data.name, "Ann");
    assert.deepEqual(shelf.data.items.map((i: any) => i.kind).sort(), ["chat", "skill"]);
    const skillItem = shelf.data.items.find((i: any) => i.kind === "skill");
    const imp = await bob.call("POST", "/api/sharing/import", { peer: peer.id, id: skillItem.id });
    assert.deepEqual(imp.data, { kind: "skill", name: "month-end-close" });
    const skills = await bob.call("GET", "/api/skills");
    assert.ok(skills.data.some((x: any) => x.name === "month-end-close" && /Reconcile/.test(fs.readFileSync(x.file, "utf8"))));
    const imp2 = await bob.call("POST", "/api/sharing/import", { peer: peer.id, id: shelf.data.items.find((i: any) => i.kind === "chat").id });
    assert.match(imp2.data.name, /\(from Ann\)$/);
    const evePeer = (await eve.call("GET", "/api/sharing")).data.peers[0];
    const denied = await eve.call("GET", `/api/sharing/peers/${encodeURIComponent(evePeer.id)}`);
    assert.equal(denied.status, 502);
    assert.match(denied.data.error, /different team code/);
    // Raw requests without the proof are refused.
    assert.equal((await fetch(`http://127.0.0.1:${pa}/enclave-share/v1/shelf`)).status, 403);
  } finally {
    await Promise.all([ann.srv.close(), bob.srv.close(), eve.srv.close()]);
  }
});

test("data analysis runs the model's code over parsed tables, draws charts, and cannot reach the machine", async () => {
  const { cellValue, toTable, runAnalysis } = await import("./analysis.js");
  assert.deepEqual([cellValue("1,234.5"), cellValue("£1,200"), cellValue("15%"), cellValue("(20)"), cellValue("2026-01-05"), cellValue("12,34"), cellValue("")], [1234.5, 1200, 0.15, -20, "2026-01-05", "12,34", null]);
  assert.deepEqual(toTable([["a", "", "a"], ["1", "x", "2"]]), [{ a: 1, col2: "x", a_: 2 }]);
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "sales.csv"), "region,month,sales\nNorth,Jan,100\nNorth,Feb,150\nSouth,Jan,\"1,000\"\nSouth,Feb,50\n");
  const h = await Harness.create(fakeTemplate(), { policy: null, dataDir: dir, workspace: dir });
  const tool = h.tools.get("analyze_data")!;
  const ctx = { workspace: dir, sessionId: "s1", emit: () => {} };
  assert.match(await tool.run({ files: ["sales.csv"] }, ctx), /sales\.csv: 4 rows; columns region \(text\), month \(text\), sales \(number\)/);
  const out = await tool.run(
    { files: ["sales.csv"], code: "const g = groupBy(rows(), 'region', { total: (g) => sum(g, 'sales') }); console.log('regions', g.length); chart({ type: 'bar', data: g, x: 'region', y: 'total', title: 'Sales by region' }); return g;" },
    ctx,
  );
  assert.match(out, /regions 2/);
  assert.match(out, /\| North \| 250 \|/);
  assert.match(out, /\| South \| 1050 \|/);
  assert.match(out, /Charts shown to the user: "Sales by region"/);
  assert.equal(h.artifacts.list("s1")[0].type, "svg");
  for (const escape of [
    "return typeof process + typeof require + typeof fetch",
    "return this.constructor.constructor('return process')().pid",
    "return eval('1+1')",
  ]) {
    const r = await runAnalysis(escape, {}, { workspace: dir });
    assert.ok(r.result === 'undefinedundefinedundefined' || r.error, `escaped: ${escape} → ${JSON.stringify(r)}`);
  }
  const slow = await runAnalysis("while (true) {}", {}, { workspace: dir, timeoutMs: 500 });
  assert.match(slow.error!, /longer than 0.5 s/);
  await assert.rejects(tool.run({ files: ["sales.csv"], code: "return rows('nope')" }, ctx), /no table nope/);
  await h.close();
});

test("browser control opens a page, numbers its controls, types, submits and clicks", { skip: !(await import("./browser.js")).findBrowser() && "no Chrome or Chromium here" }, async () => {
  const { BrowserController, browserTools } = await import("./browser.js");
  const http = await import("node:http");
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    res.writeHead(200, { "content-type": "text/html" });
    if (u.pathname === "/search") return res.end(`<h1>Results for ${u.searchParams.get("q")}</h1><a href="/item">Blue kettle £20</a>`);
    if (u.pathname === "/item") return res.end(`<h1>Blue kettle</h1><button onclick="document.body.insertAdjacentHTML('beforeend','<p>Added to basket</p>')">Add to basket</button>`);
    res.end(`<title>Shop</title><form action="/search"><label>Find <input name="q"></label><button>Go</button></form><select id="s"><option>Small</option><option>Large</option></select>`);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const b = new BrowserController(tmp(), { headless: true });
  try {
    const tools = Object.fromEntries(browserTools(b).map((t) => [t.spec.name, t]));
    assert.equal(tools.browser_click.policy, "ask");
    const page = await tools.browser_open.run({ url: `${base}/` }, { workspace: "." });
    assert.match(page, /Page: Shop/);
    assert.match(page, /\[1\] text "Find"/);
    assert.match(page, /\[3\] select = "Small" options: Small \| Large/);
    assert.match(await tools.browser_type.run({ element: 3, text: "large" }, { workspace: "." }), /\[3\] select = "Large"/);
    const results = await tools.browser_type.run({ element: 1, text: "kettle", submit: true }, { workspace: "." });
    assert.match(results, /Results for kettle/);
    const item = await tools.browser_click.run({ element: 1 }, { workspace: "." });
    assert.match(item, /Address: .*\/item/);
    assert.match(await tools.browser_click.run({ element: 1 }, { workspace: "." }), /Added to basket/);
    assert.match(await tools.browser_back.run({}, { workspace: "." }), /Results for kettle/);
  } finally {
    await b.close();
    srv.close();
  }
});

test("model switcher: prices give a cost, real turns give a measured speed that survives a restart", async () => {
  const { tokenCost, formatCost, priceLabel, speedLabel, ModelStats } = await import("./models.js");
  assert.equal(tokenCost({ price: { input: 2, output: 10 } }, 1_000_000, 100_000), 3);
  assert.equal(tokenCost({ local: true }, 5e6, 5e6), 0);
  assert.equal(tokenCost({}, 10, 10), undefined);
  assert.equal(formatCost(0.004), "<$0.01");
  assert.equal(formatCost(0), "free");
  assert.equal(priceLabel({ price: { input: 0.1, output: 0.5 } }), "$0.1 in / $0.5 out per M tokens");
  const dir = tmp();
  const h = await Harness.create(fakeTemplate(), { policy: null, dataDir: dir, workspace: dir });
  const ref = `${h.model().provider}/${h.model().id}`;
  assert.equal(speedLabel(h.stats.speed(ref)), "speed not measured yet");
  h.providers.set("fake", {
    id: "fake",
    generate: async (req) => {
      await new Promise((r) => setTimeout(r, 30));
      req.onEvent?.({ type: "text_delta", text: "hel" });
      await new Promise((r) => setTimeout(r, 100));
      req.onEvent?.({ type: "text_delta", text: "lo" });
      return { message: { role: "assistant", content: [{ type: "text", text: "hello" }] }, stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 20 } };
    },
  });
  await h.run([h.userMessage("hi")], { emit: () => {}, approve: async () => true });
  const s = h.stats.speed(ref);
  assert.equal(s.runs, 1);
  assert.ok(s.firstTokenMs! >= 25 && s.firstTokenMs! < 1000, `first token ${s.firstTokenMs}`);
  assert.ok(s.tokensPerSec! > 50 && s.tokensPerSec! <= 220, `tok/s ${s.tokensPerSec}`);
  await h.close();
  assert.equal(new ModelStats(path.join(dir, "model-stats.json")).speed(ref).runs, 1);
});
