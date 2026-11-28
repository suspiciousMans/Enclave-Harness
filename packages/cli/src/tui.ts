import { emitKeypressEvents } from "node:readline";
import { titleFrom, type AgentEvent, type Harness, type Message, type Session, type SessionStore } from "@enclave/core";
import * as ui from "./ui.js";

/**
 * Full-screen terminal UI. Hand-rolled on ANSI escape codes (no TUI framework) so it compiles into
 * the single-file binary and behaves the same in macOS Terminal, Windows Terminal and Linux terminals.
 *
 *  ┏━━━┓ E N C L A V E   template          model ■ LOCAL     workspace
 *  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 *  transcript (scrolls)                              │ PLAN / ACTIVITY / SKILLS
 *  ─────────────────────────────────────────────────────────────────────
 *  ▌ composer
 *  status line
 */

type ToolBlock = {
  kind: "tool";
  id: string;
  name: string;
  input: Record<string, unknown>;
  result?: string;
  isError?: boolean;
  decision?: string;
  started: number;
  ms?: number;
};
type Block =
  | { kind: "user"; text: string; skill?: string }
  | { kind: "assistant"; text: string }
  | { kind: "thinking"; text: string }
  | ToolBlock
  | { kind: "notice"; title: string; lines: string[] }
  | { kind: "error"; text: string };

const ESC = "\x1b[";
const visibleLen = (s: string) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").length;

/** Cut a styled string to `w` visible columns and pad it, keeping escape codes intact. */
function fit(s: string, w: number): string {
  let out = "";
  let n = 0;
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\x1b") {
      const m = s.slice(i).match(/^\x1b\[[0-9;?]*[a-zA-Z]/);
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (n >= w) break;
    out += s[i++];
    n++;
  }
  return out + "\x1b[0m" + " ".repeat(Math.max(0, w - n));
}

function wrap(text: string, w: number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    if (!para) {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of para.split(/(\s+)/)) {
      if (!word) continue;
      if ((line + word).length <= w) line += word;
      else if (word.trim() === "") {
        out.push(line);
        line = "";
      } else {
        if (line.trim()) out.push(line.trimEnd());
        let rest = word;
        while (rest.length > w) {
          out.push(rest.slice(0, w));
          rest = rest.slice(w);
        }
        line = rest;
      }
    }
    out.push(line.trimEnd());
  }
  return out;
}

const SPIN = ["▏", "▎", "▍", "▌", "▋", "▊", "▉", "▊", "▋", "▌", "▍", "▎"];

const COMMANDS: [string, string][] = [
  ["/help", "keys and commands"],
  ["/skills", "list skills"],
  ["/skill", "read a skill: /skill <name>"],
  ["/model", "switch model: /model <provider/model>"],
  ["/models", "list models"],
  ["/tools", "tools and approval policy"],
  ["/memory", "show memory · add <fact> · clear"],
  ["/log", "tool calls in this chat"],
  ["/new", "new chat"],
  ["/clear", "clear the screen"],
  ["/exit", "quit"],
];

export async function runTui(opts: { harness: Harness; store: SessionStore; session: Session; modelRef: string }) {
  const { harness, store } = opts;
  let session = opts.session;
  let modelRef = opts.modelRef;
  let model = harness.model(modelRef);
  const out = process.stdout;
  const product = harness.template.brand.productName;

  const blocks: Block[] = [];
  let plan: { step: string; status: string }[] = [];
  const activity: { name: string; ok?: boolean; decision?: string }[] = [];
  let input = "";
  let cursor = 0;
  const history: string[] = [];
  let histIdx = -1;
  let scroll = 0; // lines scrolled up from the bottom
  let running: AbortController | undefined;
  let tick = 0;
  let tokens = { in: 0, out: 0 };
  let menuIdx = 0;
  let approval: { name: string; input: Record<string, unknown>; resolve: (ok: boolean) => void } | undefined;
  const alwaysAllow = new Set<string>();
  let lastKeyAt = 0;
  let closed = false;

  // Rebuild the transcript from a resumed chat.
  for (const m of session.messages) blocksFromMessage(m);
  function blocksFromMessage(m: Message) {
    if (m.role === "user") {
      const shown = m.content.filter((p) => p.type === "text" && !p.hidden).map((p) => (p as { text: string }).text);
      const skill = m.content.find((p) => p.type === "text" && p.skill);
      if (shown.length) blocks.push({ kind: "user", text: shown.join("\n"), skill: skill && skill.type === "text" ? skill.skill : undefined });
      for (const p of m.content)
        if (p.type === "tool_result") {
          const t = blocks.find((b): b is ToolBlock => b.kind === "tool" && b.id === p.id);
          if (t) Object.assign(t, { result: p.content, isError: p.isError });
        }
    } else {
      for (const p of m.content) {
        if (p.type === "text" && p.text.trim()) blocks.push({ kind: "assistant", text: p.text });
        if (p.type === "tool_call") blocks.push({ kind: "tool", id: p.id, name: p.name, input: p.input, started: 0 });
      }
    }
  }

  // ---------- layout ----------
  const size = () => ({ cols: Math.max(50, out.columns || 80), rows: Math.max(16, out.rows || 24) });
  const sideW = (cols: number) => (cols >= 104 ? 34 : 0);

  function menuItems(): [string, string][] {
    if (!input.startsWith("/") || input.includes(" ") || input.includes("\n")) return [];
    const all: [string, string][] = [...COMMANDS, ...harness.activeSkills.map((s): [string, string] => [`/${s.name}`, s.description])];
    return all.filter(([c]) => c.startsWith(input)).slice(0, 8);
  }

  function header(cols: number): string[] {
    const mark = ui.ink("[■]");
    const name = ui.bold(ui.ink(product.toUpperCase().split("").join(" ")));
    const where = model.local ? ui.blue("■ LOCAL") : ui.amber("■ CLOUD");
    const left = ` ${mark} ${name}   ${ui.mute(harness.template.name)}`;
    const home = process.env.HOME || process.env.USERPROFILE || "";
    const ws = home && harness.workspace.startsWith(home) ? "~" + harness.workspace.slice(home.length) : harness.workspace;
    const right = `${ui.label("model")} ${modelRef} ${where}   ${ui.label("workspace")} ${ui.short(ws, 28)} `;
    const gap = cols - visibleLen(left) - visibleLen(right);
    return [gap > 1 ? left + " ".repeat(gap) + right : fit(left, cols), ui.ink("━".repeat(cols))];
  }

  function welcome(w: number, h: number): string[] {
    const lines: string[] = [];
    const wm = ui.wordmark(product);
    const canWm = product.toUpperCase().split("").every((c) => "ENCLAV ".includes(c)) && w >= visibleLen(wm[0]) + 10;
    const center = (s: string) => " ".repeat(Math.max(0, Math.floor((w - visibleLen(s)) / 2))) + s;
    if (canWm) for (let i = 0; i < 3; i++) lines.push(center(ui.ink(ui.MARK[i]) + "  " + ui.bold(ui.ink(wm[i]))));
    else lines.push(center(ui.bold(product)));
    lines.push("");
    const isEnclave = product.toLowerCase() === "enclave";
    lines.push(
      center(
        isEnclave
          ? `${ui.mute("Private AI, in your control. Not in the")} ${ui.shredded("cloud")}${ui.mute(".")}`
          : ui.mute(harness.template.brand.tagline ?? ""),
      ),
    );
    lines.push("", "");
    lines.push(center(ui.bold(harness.template.brand.greeting ?? "How can I help today?")));
    lines.push("");
    const sugg = harness.template.brand.suggestions ?? [];
    const sw = Math.min(w - 4, 64);
    for (const [i, s] of sugg.slice(0, 4).entries()) lines.push(center(fit(`${ui.ink(`${i + 1}`)}  ${s}`, sw)));
    if (sugg.length) lines.push("", center(ui.mute("type a number to use a suggestion, / for commands and skills")));
    const top = Math.max(0, Math.floor((h - lines.length) / 2) - 1);
    return [...Array(top).fill(""), ...lines];
  }

  function blockLines(b: Block, w: number): string[] {
    const inner = w - 4;
    switch (b.kind) {
      case "user": {
        const l = [""];
        if (b.skill) l.push(`  ${ui.label("skill")} ${ui.bold(b.skill)}`);
        for (const x of wrap(b.text, inner)) l.push(` ${ui.ink("▌")} ${ui.bold(ui.ink(x))}`);
        return l;
      }
      case "assistant": {
        const l = ["", `  ${ui.label(product)}`];
        for (const x of wrap(b.text, inner)) l.push(`  ${ui.mdLine(x).replace(/^\n/, "")}`);
        return l;
      }
      case "thinking": {
        const all = wrap(b.text, inner);
        const shown = all.slice(-4);
        return ["", `  ${ui.label("reasoning")}`, ...shown.map((x) => `  ${ui.dim(ui.mute(x))}`)];
      }
      case "tool": {
        if (b.name === "update_plan" && !b.isError) return [];
        const done = b.result !== undefined;
        const bar = !done ? ui.amber(SPIN[tick % SPIN.length]) : b.isError ? ui.red("▌") : ui.ink("▌");
        const head = ui.toolLine(b.name, b.input).replace(/^\S+ /, "");
        const l = ["", `  ${bar} ${head}`];
        if (done) {
          const meta = [b.decision && b.decision !== "auto" ? b.decision : "", b.ms !== undefined ? `${b.ms}ms` : ""].filter(Boolean).join(" · ");
          const res = ui.short(b.result!, inner - 6 - meta.length);
          l.push(`  ${ui.mute("└")} ${b.isError ? ui.red(res) : ui.mute(res)}${meta ? "  " + (b.decision === "declined" ? ui.red(meta) : ui.mute(meta)) : ""}`);
        } else if (approval && approval.name === b.name) l.push(`  ${ui.amber("└ waiting for approval")}`);
        return l;
      }
      case "notice":
        return ["", `  ${ui.ink("━━")} ${ui.bold(b.title)} ${ui.ink("━".repeat(Math.max(0, inner - b.title.length - 2)))}`, ...b.lines.map((x) => "  " + x)];
      case "error":
        return ["", ...wrap(b.text, inner).map((x) => `  ${ui.red(x)}`)];
    }
  }

  function sidePanel(w: number, h: number): string[] {
    const l: string[] = [];
    const section = (t: string) => {
      if (l.length) l.push("");
      l.push(` ${ui.label(t)}`, ` ${ui.mute("─".repeat(w - 2))}`);
    };
    section("plan");
    if (!plan.length) l.push(` ${ui.mute("No plan yet")}`);
    for (const s of plan) {
      const m = s.status === "done" ? ui.ink("■") : s.status === "in_progress" ? ui.amber("▸") : ui.mute("□");
      for (const [i, x] of wrap(s.step, w - 4).entries()) l.push(` ${i ? " " : m} ${s.status === "done" ? ui.mute(x) : x}`);
    }
    section("activity");
    const acts = activity.slice(-8);
    if (!acts.length) l.push(` ${ui.mute("No tool calls yet")}`);
    for (const a of acts) {
      const st = a.ok === undefined ? ui.amber(SPIN[tick % SPIN.length]) : a.ok ? ui.ink("■") : ui.red("■");
      const d = a.decision && a.decision !== "auto" ? (a.decision === "approved" ? ui.amber(a.decision) : ui.red(a.decision)) : "";
      l.push(fit(` ${st} ${a.name} ${d}`, w));
    }
    section("skills");
    const sk = harness.activeSkills;
    for (const s of sk.slice(0, Math.max(1, h - l.length - 2))) l.push(fit(` ${ui.mute("/")}${s.name}`, w));
    if (!sk.length) l.push(` ${ui.mute("None")}`);
    return l.slice(0, h);
  }

  function inputLines(w: number): { lines: string[]; row: number; col: number } {
    const pw = w - 4;
    const text = input;
    if (!text) {
      const ph = running ? "Working… esc to stop" : `Message ${product}…  / for commands and skills`;
      return { lines: [` ${ui.ink("▌")} ${ui.mute(ph)}`], row: 0, col: 3 };
    }
    // Hard wrap so the cursor maps cleanly to a row and column.
    const rows: string[] = [];
    let row = 0;
    let col = 0;
    let cur = "";
    for (let i = 0; i <= text.length; i++) {
      if (i === cursor) {
        row = rows.length;
        col = cur.length;
      }
      if (i === text.length) break;
      const ch = text[i];
      if (ch === "\n") {
        rows.push(cur);
        cur = "";
        continue;
      }
      cur += ch;
      if (cur.length >= pw) {
        rows.push(cur);
        cur = "";
      }
    }
    rows.push(cur);
    const maxRows = 6;
    const start = Math.max(0, Math.min(rows.length - maxRows, row - maxRows + 1));
    return {
      lines: rows.slice(start, start + maxRows).map((r, i) => ` ${ui.ink(i + start === 0 ? "▌" : "┃")} ${r}`),
      row: row - start,
      col: col + 3,
    };
  }

  function statusLine(cols: number): string {
    const state = running
      ? approval
        ? ui.amber("■ NEEDS APPROVAL")
        : ui.amber(`${SPIN[tick % SPIN.length]} WORKING`)
      : ui.mute("■ READY");
    const tok = ui.mute(`${ui.fmtTokens(tokens.in)} in · ${ui.fmtTokens(tokens.out)} out`);
    const keys = ui.mute(running ? "esc stop · ctrl+c quit" : "enter send · ctrl+j newline · pgup/pgdn scroll · ctrl+c quit");
    const left = ` ${state}  ${tok}`;
    const gap = cols - visibleLen(left) - visibleLen(keys) - 1;
    return gap > 0 ? left + " ".repeat(gap) + keys : fit(left, cols);
  }

  function approvalBox(w: number): string[] {
    if (!approval) return [];
    const bw = Math.min(w - 4, 84);
    const detail = typeof approval.input.command === "string" ? approval.input.command : JSON.stringify(approval.input, null, 2);
    const body = detail.split("\n").flatMap((x) => wrap(x, bw - 4)).slice(0, 12);
    const row = (s: string) => ui.amber("┃ ") + fit(s, bw - 4) + ui.amber(" ┃");
    return [
      ui.amber("┏━ ") + ui.bold(ui.amber("Needs approval")) + ui.amber(" " + "━".repeat(bw - 19) + "┓"),
      row(""),
      row(ui.bold(approval.name)),
      ...body.map((x) => row(ui.mute(x))),
      row(""),
      row(`${ui.bold(ui.ink("y"))} allow   ${ui.bold(ui.ink("a"))} always allow ${approval.name} in this chat   ${ui.bold(ui.red("n"))} decline`),
      ui.amber("┗" + "━".repeat(bw - 2) + "┛"),
    ].map((x) => "  " + x);
  }

  // ---------- drawing ----------
  let pending = false;
  function draw() {
    if (pending || closed) return;
    pending = true;
    setImmediate(() => {
      pending = false;
      if (!closed) paint();
    });
  }

  function paint() {
    const { cols, rows } = size();
    const sw = sideW(cols);
    const mw = cols - (sw ? sw + 1 : 0);
    const head = header(cols);
    const inp = inputLines(cols);
    const bodyH = rows - head.length - 1 - inp.lines.length - 1;

    let body: string[];
    if (!blocks.length) body = welcome(mw, bodyH);
    else {
      const all = blocks.flatMap((b) => blockLines(b, mw));
      const maxScroll = Math.max(0, all.length - bodyH);
      scroll = Math.min(scroll, maxScroll);
      const end = all.length - scroll;
      body = all.slice(Math.max(0, end - bodyH), end);
      if (scroll > 0) body[body.length - 1] = ui.mute(`  ↓ ${scroll} more lines, pgdn to scroll`);
    }
    // Overlays: approval box centred, slash menu above the composer.
    const box = approvalBox(mw);
    if (box.length) {
      const top = Math.max(0, Math.floor((bodyH - box.length) / 2));
      while (body.length < bodyH) body.push("");
      for (let i = 0; i < box.length && top + i < bodyH; i++) body[top + i] = box[i];
    }
    const items = menuItems();
    if (items.length && !approval) {
      while (body.length < bodyH) body.push("");
      menuIdx = Math.min(menuIdx, items.length - 1);
      const mwid = Math.min(mw - 4, 76);
      const menu = items.map(([c, d], i) => {
        const line = ` ${ui.pad(c, 22)} ${ui.short(d, mwid - 26)}`;
        return "  " + (i === menuIdx ? ui.inv(fit(line, mwid)) : fit(ui.ink("┃") + ui.mute(line.slice(1)), mwid));
      });
      for (let i = 0; i < menu.length; i++) body[bodyH - menu.length + i] = menu[i];
    }
    const side = sw ? sidePanel(sw, bodyH) : [];
    const lines: string[] = [...head];
    for (let i = 0; i < bodyH; i++) lines.push(fit(body[i] ?? "", mw) + (sw ? ui.mute("│") + fit(side[i] ?? "", sw) : ""));
    lines.push(ui.mute("─".repeat(cols)));
    for (const l of inp.lines) lines.push(fit(l, cols));
    lines.push(fit(statusLine(cols), cols));
    const curRow = head.length + bodyH + 1 + inp.row + 1;
    const showCursor = !approval;
    out.write(
      `${ESC}?25l${ESC}H` + lines.map((l) => l + `${ESC}K`).join("\r\n") + `${ESC}${curRow};${inp.col + 1}H` + (showCursor ? `${ESC}?25h` : ""),
    );
  }

  // ---------- commands ----------
  function notice(title: string, lines: string[]) {
    blocks.push({ kind: "notice", title, lines });
    scroll = 0;
  }

  function command(line: string): boolean {
    const [cmd, ...rest] = line.slice(1).split(/\s+/);
    switch (cmd) {
      case "exit":
      case "quit":
        quit();
        return true;
      case "help":
        notice("Keys and commands", [
          ...COMMANDS.map(([c, d]) => `${ui.pad(ui.bold(c), 12)} ${ui.mute(d)}`),
          `${ui.pad(ui.bold("/<skill>"), 12)} ${ui.mute("run a skill, e.g. /meeting-actions notes/ops.md")}`,
          "",
          ui.mute("enter send · ctrl+j newline · ↑↓ history · pgup/pgdn scroll · tab complete · esc stop · ctrl+c quit"),
        ]);
        return true;
      case "skills":
        harness.reloadSkills();
        notice(
          "Skills",
          harness.skills.map((s) => `${s.enabled ? ui.ink("■") : ui.mute("□")} ${ui.pad(ui.bold("/" + s.name), 24)} ${ui.mute(`${s.source} · ${s.description}`)}`),
        );
        return true;
      case "skill": {
        const s = harness.skills.find((x) => x.name === rest[0]);
        if (!s) notice("Skill", [ui.red(`No skill named ${rest[0] ?? ""}`)]);
        else notice(`/${s.name}`, [ui.mute(s.description), "", ...s.body.split("\n")]);
        return true;
      }
      case "models":
        notice(
          "Models",
          harness.template.models.map(
            (m) => `${`${m.provider}/${m.id}` === modelRef ? ui.ink("■") : " "} ${ui.pad(`${m.provider}/${m.id}`, 34)} ${ui.mute(m.label ?? "")} ${m.local ? ui.blue("local") : ui.amber("cloud")}`,
          ),
        );
        return true;
      case "model":
        try {
          model = harness.model(rest[0]);
          modelRef = `${model.provider}/${model.id}`;
          notice("Model", [`${modelRef} ${model.local ? ui.blue("local, stays on this machine") : ui.amber("cloud provider")}`]);
        } catch (e) {
          notice("Model", [ui.red((e as Error).message)]);
        }
        return true;
      case "tools": {
        const col: Record<string, (s: string) => string> = { allow: ui.mute, ask: ui.amber, deny: ui.red };
        notice("Tools", [...harness.tools.values()].map((t) => `${ui.pad(ui.bold(t.spec.name), 26)} ${(col[t.policy] ?? ui.mute)(t.policy)}`));
        return true;
      }
      case "memory": {
        if (rest[0] === "add") harness.memory.add(rest.slice(1).join(" "));
        if (rest[0] === "clear") harness.memory.write("");
        const items = harness.memory.items();
        notice("Memory", items.length ? items.map((i) => `${ui.ink("■")} ${i}`) : [ui.mute("Nothing saved yet. /memory add <fact>")]);
        return true;
      }
      case "log": {
        const es = harness.audit.read({ session: session.id, limit: 30 }).reverse();
        notice(
          "Audit log, this chat",
          es.length
            ? es.map((e) => `${e.ok ? ui.ink("ok ") : ui.red("err")} ${ui.mute(e.ts.slice(11, 19))} ${ui.pad(ui.bold(e.tool), 16)} ${ui.pad(e.decision, 9)} ${ui.mute(ui.short(JSON.stringify(e.input), 50))}`)
            : [ui.mute("No tool calls in this chat yet.")],
        );
        return true;
      }
      case "new":
        session = store.create(harness.template.id, modelRef);
        blocks.length = 0;
        plan = [];
        activity.length = 0;
        tokens = { in: 0, out: 0 };
        return true;
      case "clear":
        blocks.length = 0;
        return true;
    }
    return false;
  }

  // ---------- sending ----------
  async function send(text: string) {
    if (/^\d$/.test(text) && !blocks.length) {
      const s = harness.template.brand.suggestions?.[Number(text) - 1];
      if (s) text = s;
    }
    if (text.startsWith("/") && !harness.userMessage(text).content.some((p) => p.type === "text" && p.hidden)) {
      if (!command(text)) notice("Command", [ui.red(`Unknown command ${text.split(" ")[0]}. Try /help`)]);
      return draw();
    }
    if (!session.messages.length) session.title = titleFrom(text);
    const msg = harness.userMessage(text);
    blocksFromMessage(msg);
    session.messages.push(msg);
    session.model = modelRef;
    scroll = 0;
    running = new AbortController();
    const timer = setInterval(() => {
      tick++;
      draw();
    }, 90);
    let current: { kind: "assistant" | "thinking"; text: string } | undefined;
    const onEvent = (e: AgentEvent) => {
      switch (e.type) {
        case "text_delta":
        case "thinking_delta": {
          const kind = e.type === "text_delta" ? "assistant" : "thinking";
          if (!current || current.kind !== kind) {
            current = { kind, text: "" };
            blocks.push(current as Block);
          }
          current.text += e.text;
          break;
        }
        case "tool_call":
          current = undefined;
          blocks.push({ kind: "tool", id: e.id, name: e.name, input: e.input, started: Date.now() });
          activity.push({ name: e.name });
          break;
        case "tool_result": {
          const t = blocks.find((b): b is ToolBlock => b.kind === "tool" && b.id === e.id);
          if (t) Object.assign(t, { result: e.content, isError: e.isError, ms: Date.now() - t.started });
          const a = [...activity].reverse().find((x) => x.name === e.name && x.ok === undefined);
          if (a) a.ok = !e.isError;
          if (t && e.content === "The user declined this action.") t.decision = a!.decision = "declined";
          break;
        }
        case "plan":
          plan = e.steps;
          break;
        case "usage":
          tokens.in += e.inputTokens ?? 0;
          tokens.out += e.outputTokens ?? 0;
          break;
        case "message":
          store.save(session);
          break;
        case "turn_start":
          current = undefined;
          break;
        case "done":
          if (e.stopReason === "refusal") blocks.push({ kind: "error", text: "The model declined this request." });
          if (e.stopReason === "max_tokens") blocks.push({ kind: "error", text: "Stopped: output or turn limit reached." });
      }
      draw();
    };
    try {
      await harness.run(session.messages, {
        model: modelRef,
        signal: running.signal,
        sessionId: session.id,
        emit: onEvent,
        approve: (call) => {
          if (alwaysAllow.has(call.name)) return Promise.resolve(true);
          return new Promise<boolean>((resolve) => {
            approval = {
              name: call.name,
              input: call.input,
              resolve: (ok) => {
                const t = blocks.find((b): b is ToolBlock => b.kind === "tool" && b.id === call.id);
                if (t) t.decision = ok ? "approved" : "declined";
                const a = [...activity].reverse().find((x) => x.name === call.name && x.ok === undefined);
                if (a) a.decision = ok ? "approved" : "declined";
                approval = undefined;
                resolve(ok);
                draw();
              },
            };
            running?.signal.addEventListener("abort", () => approval?.resolve(false), { once: true });
            draw();
          });
        },
      });
    } catch (e) {
      blocks.push({ kind: "error", text: running?.signal.aborted ? "Stopped." : `Error: ${(e as Error).message}` });
    } finally {
      clearInterval(timer);
      running = undefined;
      approval = undefined;
      store.save(session);
      draw();
    }
  }

  // ---------- input ----------
  function insert(s: string) {
    input = input.slice(0, cursor) + s + input.slice(cursor);
    cursor += s.length;
    menuIdx = 0;
  }

  function onKey(str: string | undefined, key: { name?: string; ctrl?: boolean; meta?: boolean; shift?: boolean; sequence?: string }) {
    const now = Date.now();
    const fast = now - lastKeyAt < 8; // keys arriving this fast are a paste
    lastKeyAt = now;
    const name = key?.name;

    if (key?.ctrl && name === "c") return running ? running.abort() : quit();
    if (approval) {
      if (str === "y" || str === "Y") approval.resolve(true);
      else if (str === "a" || str === "A") {
        alwaysAllow.add(approval.name);
        approval.resolve(true);
      } else if (str === "n" || str === "N" || name === "escape") approval.resolve(false);
      return;
    }
    if (name === "escape") {
      if (running) running.abort();
      else if (input.startsWith("/")) (input = ""), (cursor = 0);
      return draw();
    }
    const items = menuItems();
    if (items.length && (name === "up" || name === "down")) {
      menuIdx = (menuIdx + (name === "up" ? -1 : 1) + items.length) % items.length;
      return draw();
    }
    if (items.length && name === "tab") {
      input = items[menuIdx][0] + " ";
      cursor = input.length;
      return draw();
    }
    if (name === "return" || name === "enter") {
      if (fast || key.meta || key.shift) {
        insert("\n");
        return draw();
      }
      if (items.length && input !== items[menuIdx][0] && !input.includes(" ")) {
        input = items[menuIdx][0];
        cursor = input.length;
      }
      const text = input.trim();
      if (!text) return;
      if (running && !text.startsWith("/")) return; // one run at a time
      history.unshift(text);
      histIdx = -1;
      input = "";
      cursor = 0;
      draw();
      void send(text);
      return;
    }
    if (key?.ctrl && name === "j") return insert("\n"), draw();
    if (name === "backspace") {
      if (cursor > 0) (input = input.slice(0, cursor - 1) + input.slice(cursor)), cursor--;
      return draw();
    }
    if (name === "delete") return (input = input.slice(0, cursor) + input.slice(cursor + 1)), draw();
    if (name === "left") return (cursor = Math.max(0, cursor - 1)), draw();
    if (name === "right") return (cursor = Math.min(input.length, cursor + 1)), draw();
    if (name === "home" || (key?.ctrl && name === "a")) return (cursor = 0), draw();
    if (name === "end" || (key?.ctrl && name === "e")) return (cursor = input.length), draw();
    if (key?.ctrl && name === "u") return (input = input.slice(cursor)), (cursor = 0), draw();
    if (key?.ctrl && name === "w") {
      const before = input.slice(0, cursor).replace(/\S+\s*$/, "");
      input = before + input.slice(cursor);
      cursor = before.length;
      return draw();
    }
    if (name === "pageup" || (key?.ctrl && name === "up")) return (scroll += Math.max(3, size().rows - 10)), draw();
    if (name === "pagedown" || (key?.ctrl && name === "down")) return (scroll = Math.max(0, scroll - Math.max(3, size().rows - 10))), draw();
    if (name === "up" && !input.includes("\n")) {
      if (histIdx + 1 < history.length) (histIdx++, (input = history[histIdx]), (cursor = input.length));
      return draw();
    }
    if (name === "down" && !input.includes("\n")) {
      histIdx = Math.max(-1, histIdx - 1);
      input = histIdx >= 0 ? history[histIdx] : "";
      cursor = input.length;
      return draw();
    }
    if (key?.ctrl && name === "l") return draw();
    if (str && !key?.ctrl && !key?.meta && str >= " ") {
      insert(str.replace(/\r\n?/g, "\n"));
      return draw();
    }
  }

  // ---------- lifecycle ----------
  let finish: () => void;
  const done = new Promise<void>((r) => (finish = r));
  function restore() {
    out.write(`${ESC}?25h${ESC}?1049l`);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
  }
  function quit() {
    if (closed) return;
    closed = true;
    running?.abort();
    process.stdin.off("keypress", onKey);
    out.off("resize", draw);
    restore();
    store.save(session);
    console.log(`${ui.mute("Saved chat")} ${session.title} ${ui.mute(`· enclave --resume ${session.id}`)}`);
    process.stdin.pause();
    finish();
  }

  out.write(`${ESC}?1049h${ESC}2J`);
  process.on("exit", () => !closed && restore());
  emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("keypress", onKey);
  out.on("resize", draw);
  draw();
  return done;
}
