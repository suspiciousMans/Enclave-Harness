import fs from "node:fs";
import path from "node:path";
import { emitKeypressEvents } from "node:readline";
import { goalNow, goalProgress, isThinkingLevel, newGoal, newPlan, rewindSession, type Notice, type ThinkingLevel, readConfig, speak, speechEngine, stopSpeaking, sandboxKind, sessionMarkdown, titleFrom, PromptQueue, type ProposedChange, type AgentEvent, type Harness, type Message, type Session, type SessionStore, writeConfig } from "@enclave/core";
import { goalLines, goalStatusLine } from "./goal-cli.js";
import { projectLines } from "./project-cli.js";
import * as ui from "./ui.js";
import { attachFiles } from "./attach.js";
import { memoryLines } from "./memory-cli.js";
import { routingLines, usageLines } from "./usage-cli.js";
import { permissionsCommand } from "./permissions-cli.js";
import { gitLines } from "./git-cli.js";

/**
 * Full-screen terminal UI. Hand-rolled on ANSI escape codes (no TUI framework) so it compiles into
 * the single-file binary and behaves the same in macOS Terminal, Windows Terminal and Linux terminals.
 *
 *  [■] E N C L A V E   template            model ■ LOCAL     workspace
 *  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 *       01 ┃ ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ │ PLAN
 *      YOU ┃ the request                        │ CUSTODY ■■■■□
 *       02 ┃ reply, tool rows, permit slips     │ TRACE
 *  ENCLAVE ┃                                    │ SKILLS
 *  ┏━                                                                 ━┓
 *   › composer
 *  ┗━                                                                 ━┛
 *  status line
 *
 * The transcript is a ledger: one numbered entry per exchange. Light on the machine: wrapped lines are
 * cached per block, and each frame rewrites only the screen rows that changed.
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
  /** Set on a tool run inside a subagent: the id of the spawn_subagent call that owns it. */
  sub?: string;
  /** Set on a spawn_subagent call: how its subagent is doing. */
  agent?: { kind?: string; label?: string; turns: number; queued?: boolean; status?: string };
};
type Block =
  | { kind: "user"; text: string; skill?: string; files?: string[] }
  | { kind: "assistant"; text: string }
  | { kind: "thinking"; text: string; start?: number; end?: number }
  | { kind: "guard"; text: string }
  | ToolBlock
  | { kind: "notice"; title: string; lines: string[] }
  | { kind: "error"; text: string };

const ESC = "\x1b[";
const visibleLen = (s: string) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").length;

/** Cut a styled string to `w` visible columns and pad it, keeping escape codes intact. */
function fit(s: string, w: number): string {
  let out = "";
  let n = 0;
  let lastVis = -1;
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\x1b") {
      const m = s.slice(i).match(/^\x1b\[[0-9;?]*[a-zA-Z]/);
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (n >= w) {
      // Cut short: the last column becomes an ellipsis so the reader knows there is more.
      if (lastVis >= 0 && s.slice(i).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").trim()) out = out.slice(0, lastVis) + "…" + out.slice(lastVis + 1);
      break;
    }
    lastVis = out.length;
    out += s[i++];
    n++;
  }
  return out + "\x1b[0m" + " ".repeat(Math.max(0, w - n));
}

const wrap = ui.wrap;

/** Wrap a styled line at `w` visible columns, breaking at spaces and carrying the active style onto each new line. */
export function wrapStyled(s: string, w: number, indent = ""): string[] {
  if (w < 8 || visibleLen(s) <= w) return [s];
  const out: string[] = [];
  let line = "", n = 0, style = "", lastSpace = -1, styleAtSpace = "";
  for (let i = 0; i < s.length; ) {
    const m = s[i] === "\x1b" ? s.slice(i).match(/^\x1b\[[0-9;?]*[a-zA-Z]/) : null;
    if (m) {
      line += m[0];
      style = m[0] === "\x1b[0m" ? "" : style + m[0];
      i += m[0].length;
      continue;
    }
    if (n >= w) {
      // Break at the last space on this line, or hard-break a long word.
      const cut = lastSpace > 0 ? lastSpace : line.length;
      const rest = lastSpace > 0 ? line.slice(lastSpace + 1) : "";
      out.push(line.slice(0, cut) + "\x1b[0m");
      const carry = lastSpace > 0 ? styleAtSpace : style;
      line = indent + carry + rest;
      n = indent.length + visibleLen(rest);
      lastSpace = -1;
    }
    if (s[i] === " ") (lastSpace = line.length), (styleAtSpace = style);
    line += s[i++];
    n++;
  }
  if (line) out.push(line);
  return out;
}

// The working animation; the style is a setting (shred, ledger, seal or minimal).
let SPIN = ui.ANIMATIONS.shred;

const COMMANDS: [string, string][] = [
  ["/help", "keys and commands"],
  ["/skills", "list skills"],
  ["/skill", "read a skill: /skill <name>"],
  ["/model", "switch model: /model <provider/model>"],
  ["/models", "list models"],
  ["/tools", "tools and approval policy"],
  ["/goal", "goal mode: /goal <outcome> · /goal (status) · /goal clear"],
  ["/plan", "plan mode: /plan <request> · /plan · /plan approve · /plan discard"],
  ["/rewind", "earlier turns · /rewind <n> --yes puts the chat, artifacts and files back"],
  ["/compact", "summarize earlier turns for the model; the chat is unchanged"],
  ["/git", "changes · diff [file] · commit [msg] · review · branch <n> · undo"],
  ["/usage", "tokens and cost by model · days"],
  ["/permissions", "how much it may do without asking · <level> · password [off]"],
  ["/routing", "smart routing · on|off|small <m>|large <m>"],
  ["/project", "projects: /project <name> moves this chat into one · /project off"],
  ["/memory", "show memory · add [--folder] <fact> · edit <n> <text> · remove <n> · auto on|off"],
  ["/log", "tool calls in this chat"],
  ["/changes", "files changed in this chat"],
  ["/undo", "put files back as before this chat: /undo [path]"],
  ["/artifacts", "artifacts in this chat · /artifacts save <id> writes one to the workspace"],
  ["/export", "save this chat as Markdown in the workspace"],
  ["/attach", "attach a file: /attach <path> (or drop a file on the terminal)"],
  ["/btw", "ask a quick side question while it works: /btw <question>"],
  ["/queue", "waiting prompts · rm|up|down|edit <n> · clear · resume"],
  ["/new", "new chat"],
  ["/speak", "read replies aloud on this computer: /speak on|off"],
  ["/agent", "talk to a custom agent: /agent <name> · /agent off"],
  ["/agents", "list your custom agents"],
  ["/think", "how hard the model thinks: /think off|low|medium|high|max"],
  ["/notices", "updates and problems worth knowing about"],
  ["/clear", "clear the screen"],
  ["/exit", "quit"],
];

export async function runTui(opts: { harness: Harness; store: SessionStore; session: Session; modelRef: string; speak?: boolean; notices?: Notice[] }) {
  const { harness, store } = opts;
  SPIN = ui.ANIMATIONS[readConfig().animation ?? "shred"] ?? ui.ANIMATIONS.shred;
  // Read replies aloud with the computer's own voice: --speak, or /speak to toggle.
  let speaking = !!opts.speak;
  const voiceSettings = { ...(harness.template.voice ?? {}), ...(readConfig().voice ?? {}) };
  let session = opts.session;
  let modelRef = opts.modelRef;
  let model = harness.model(modelRef);
  const out = process.stdout;
  const product = harness.template.brand.productName;

  const blocks: Block[] = [];
  // Updates and problems found at start show first, once.
  for (const n of opts.notices ?? []) blocks.push({ kind: "notice", title: n.level === "warn" ? "Heads up" : n.level === "update" ? "Update" : "Notice", lines: noticeLines(n) });
  let plan: { step: string; status: string }[] = [];
  const activity: { name: string; at: string; ok?: boolean; decision?: string }[] = [];
  let input = "";
  /** A password being typed: shown as dots, never kept in the history or the input line. */
  let secret: { label: string; value: string; resolve: (v: string | undefined) => void } | undefined;
  function askSecret(label: string): Promise<string | undefined> {
    return new Promise((resolve) => {
      secret = { label, value: "", resolve };
      draw();
    });
  }
  let pendingFiles: string[] = [];
  let cursor = 0;
  const history: string[] = [];
  let histIdx = -1;
  let scroll = 0; // lines scrolled up from the bottom
  let running: AbortController | undefined;
  const queue = new PromptQueue();
  /** Permits are answered one at a time, in the order they were asked. */
  let approvalChain: Promise<unknown> = Promise.resolve();
  let tick = 0;
  /** Ctrl+T: show every line of the model's reasoning instead of the folded view. */
  let showThinking = false;
  let showSubs = false;
  let tokens = { in: 0, out: 0 };
  let menuIdx = 0;
  /** What a held write or edit would change, by call id, for the permit. */
  const proposals = new Map<string, ProposedChange>();
  let approval: { id: string; name: string; input: Record<string, unknown>; resolve: (ok: boolean) => void } | undefined;
  const alwaysAllow = new Set<string>();
  let lastKeyAt = 0;
  let closed = false;

  // Rebuild the transcript from a resumed chat.
  for (const m of session.messages) blocksFromMessage(m);
  function blocksFromMessage(m: Message) {
    if (m.role === "user") {
      const shown = m.content.filter((p) => p.type === "text" && !p.hidden).map((p) => (p as { text: string }).text);
      const skill = m.content.find((p) => p.type === "text" && p.skill);
      const files = m.content.flatMap((p) => (p.type === "text" && p.files ? p.files : []));
      if (shown.length) blocks.push({ kind: "user", text: shown.join("\n"), skill: skill && skill.type === "text" ? skill.skill : undefined, files: files.length ? files : undefined });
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
    const ws = tidy(harness.workspace);
    const ag = session.agent ? harness.agents.get(session.agent) : undefined;
    const right = `${ag ? `${ui.label("agent")} ${ag.avatar.glyph} ${ui.bold(ag.name)}   ` : ""}${ui.label("model")} ${modelRef} ${where}${session.thinking ? `   ${ui.label("think")} ${session.thinking}` : ""}${harness.permissions.level !== "ask" ? `   ${ui.label("access")} ${harness.permissions.level === "full" ? ui.red("full") : harness.permissions.level}` : ""}   ${ui.label("workspace")} ${ui.short(ws, 28)} `;
    const gap = cols - visibleLen(left) - visibleLen(right);
    return [gap > 1 ? left + " ".repeat(gap) + right : fit(left, cols), ui.ink("━".repeat(cols))];
  }

  const home = process.env.HOME || process.env.USERPROFILE || "";
  const tidy = (p: string) => (home && p.startsWith(home) ? "~" + p.slice(home.length) : p);
  /** Viewfinder corners: a 2-cell bracket at each end of a row, like the desktop composer and plate. */
  const corners = (w: number, top: boolean, paint: (s: string) => string = ui.ink) =>
    paint(top ? "┏━" : "┗━") + " ".repeat(Math.max(0, w - 4)) + paint(top ? "━┓" : "━┛");

  function welcome(w: number, h: number): string[] {
    const lines: string[] = [];
    const wm = ui.wordmark(product);
    const cw = Math.min(w - 4, 92);
    const left = " ".repeat(Math.max(2, Math.floor((w - cw) / 2)));
    const canWm = product.toUpperCase().split("").every((c) => "ENCLAV ".includes(c)) && cw >= visibleLen(wm[0]) + 8;
    if (canWm) for (let i = 0; i < 3; i++) lines.push(left + ui.ink(ui.MARK[i]) + "  " + ui.bold(ui.ink(wm[i])));
    else lines.push(left + ui.bold(product));
    lines.push("");
    const isEnclave = product.toLowerCase() === "enclave";
    lines.push(left + (isEnclave ? `${ui.bold("Private AI for your work.")} ${ui.mute("Not in the")} ${ui.shredded("cloud")}${ui.mute(".")}` : ui.mute(harness.template.brand.tagline ?? "")));
    lines.push("");
    // The equipment plate: what runs, where data goes, which folder, what must ask first.
    const asks = [...harness.tools.values()].filter((t) => t.policy === "ask").map((t) => t.spec.name);
    const cells: [string, string][] = [
      ["model", model.label ?? modelRef],
      ["data", model.local ? ui.blue("■ stays on this machine") : ui.amber("■ goes to a cloud provider")],
      ["workspace", tidy(harness.workspace)],
      ["asks first", ""],
    ];
    const wide = cw >= 104;
    const colW = Math.floor((cw - 4) / (wide ? 4 : 2));
    // Name as many asking tools as fit whole, then say how many more.
    let shown = asks.length;
    const asksText = (k: number) => asks.slice(0, k).join(" · ") + (k < asks.length ? ` +${asks.length - k}` : "");
    while (shown > 1 && asksText(shown).length > colW - 1) shown--;
    cells[3][1] = asksText(shown) || "nothing";
    lines.push(left + corners(cw, true));
    for (let r = 0; r < (wide ? 1 : 2); r++) {
      const row = wide ? cells : cells.slice(r * 2, r * 2 + 2);
      if (r) lines.push("");
      lines.push(left + "  " + row.map(([k]) => fit(ui.label(k), colW)).join(""));
      lines.push(left + "  " + row.map(([, v]) => fit(v, colW - 1) + " ").join(""));
    }
    lines.push(left + corners(cw, false));
    const sugg = harness.template.brand.suggestions ?? [];
    if (sugg.length) {
      lines.push("", left + ui.ink("━".repeat(cw)), left + ui.label("start with"));
      for (const [i, sg] of sugg.slice(0, 4).entries()) lines.push(left + fit(`${ui.mute(String(i + 1).padStart(2, "0"))}  ${sg}`, cw - 2) , left + ui.mute("─".repeat(cw)));
      lines.push(left + ui.mute("type a number to use one · / for commands and skills"));
    }
    const top = Math.max(0, Math.floor((h - lines.length) / 2));
    return [...Array(top).fill(""), ...lines];
  }

  // ---------- the ledger ----------
  const GUT = 10; // gutter: right-aligned entry number and who wrote it
  /** Where a tool's data goes. Only traffic that leaves the machine is called out in colour. */
  const custody = (name: string) =>
    name === "fetch_url" ? { label: "outbound", out: true } : name.includes("__") ? { label: "connector", out: false } : name === "run_shell" ? { label: "this machine", out: false } : { label: "", out: false };

  const cache = new WeakMap<Block, { key: string; lines: string[] }>();
  /** Body lines for one block, cached until its content, state or the width changes. */
  function blockLines(b: Block, w: number): string[] {
    // Running tools and live reasoning animate, so they are drawn fresh each frame.
    const running = (b.kind === "tool" && b.result === undefined) || (b.kind === "thinking" && !b.end);
    const key = `${w}|${b.kind === "tool" ? `${b.result !== undefined}|${b.decision}|${b.isError}|${approval?.id === b.id}|${showSubs}|${b.agent?.turns}|${b.agent?.status}|${b.agent?.queued}|${b.sub ? `s${blocks.find((x) => x.kind === "tool" && x.id === b.sub && x.result !== undefined) ? "d" : ""}` : ""}` : b.kind === "notice" ? `${b.lines.length}|${b.lines.join("").length}` : b.kind === "thinking" ? `${b.text.length}|${showThinking}` : (b as { text: string }).text.length}`;
    if (!running) {
      const hit = cache.get(b);
      if (hit && hit.key === key) return hit.lines;
    }
    const lines = renderBlock(b, w);
    if (!running) cache.set(b, { key, lines });
    return lines;
  }

  function renderBlock(b: Block, w: number): string[] {
    switch (b.kind) {
      case "user": {
        const l = [ui.ink("━".repeat(w))];
        if (b.skill) l.push(ui.inv(ui.bold(` /${b.skill} `)));
        const text = b.skill && b.text.startsWith(`/${b.skill}`) ? b.text.slice(b.skill.length + 1).trim() : b.text;
        for (const x of wrap(text, w)) if (x || text) l.push(ui.bold(ui.ink(x)));
        if (b.files) l.push(ui.mute(b.files.map((f) => `▤ ${f.replace(/^attachments\//, "")}`).join("   ")));
        return l;
      }
      case "assistant": {
        // Markdown tables become ruled, aligned columns; everything else wraps as text.
        const l: string[] = [];
        const src = b.text.split("\n");
        let code = false;
        for (let i = 0; i < src.length; i++) {
          // Code fences: drop the ``` lines and set the code apart with a rule in the margin.
          if (/^\s*```/.test(src[i])) {
            code = !code;
            continue;
          }
          if (code) {
            l.push(...wrap(src[i], w - 2).map((x) => ui.mute("▏ ") + ui.blue(x)));
            continue;
          }
          if (/^\s*\|.*\|\s*$/.test(src[i]) && /^\s*\|[\s:|-]+\|\s*$/.test(src[i + 1] ?? "")) {
            const rowsT: string[] = [];
            while (i < src.length && /^\s*\|.*\|\s*$/.test(src[i])) rowsT.push(src[i++]);
            i--;
            l.push(...table(rowsT, w));
          } else l.push(...wrap(src[i], w).map((x) => ui.mdLine(x).replace(/^\n/, "")));
        }
        return l;
      }
      case "thinking": {
        // Live: the spinner and the last few lines as they stream. Done: one folded line (ctrl+t opens it).
        if (!running && b.start && !b.end) b.end = Date.now();
        const live = !b.end && !!running;
        const secs = b.start ? Math.max(1, Math.round(((b.end ?? Date.now()) - b.start) / 1000)) : 0;
        const lines = wrap(b.text.trim(), w - 2);
        const head = `${live ? ui.amber(SPIN[tick % SPIN.length]) : ui.mute("■")} ${ui.label(live ? "thinking" : "reasoning")} ${ui.mute(`${secs}s · ${lines.length} lines · ctrl+t ${showThinking ? "fold" : "show"}`)}`;
        if (showThinking) return [head, ...lines.map((x) => ui.dim(ui.mute(x)))];
        return live ? [head, ...lines.slice(-4).map((x) => ui.dim(ui.mute(x)))] : [head];
      }
      case "guard":
        return [`${ui.amber("↺ back on track")}  ${ui.mute(b.text)}`];
      case "tool": {
        if ((b.name === "update_plan" || b.name.startsWith("goal_")) && !b.isError) return [];
        // A subagent: one header with its state; what it runs shows beneath while it works (ctrl+o keeps it open).
        if (b.name === "spawn_subagent") return subagentLines(b, w);
        const done = b.result !== undefined;
        const held = approval?.id === b.id;
        const sq = held ? ui.amber("■") : !done ? ui.amber(SPIN[tick % SPIN.length]) : b.isError ? ui.red("■") : ui.ink("■");
        const c = custody(b.name);
        const stamp =
          b.decision === "approved" ? ui.bold(ui.blue("[APPROVED]")) : b.decision === "declined" ? ui.bold(ui.red("[DECLINED]")) : held ? ui.amber("HELD") : !done ? ui.amber("RUNNING") : b.isError ? ui.red("ERROR") : ui.mute("DONE");
        const tag = c.label ? (c.out ? ui.red(c.label.toUpperCase()) : ui.mute(c.label.toUpperCase())) + "  " : "";
        const right = tag + stamp;
        const arg = ui.toolArg(b.input);
        const leftW = w - visibleLen(right) - 2;
        // Inside a subagent: indented, under its header, and hidden once it is done unless ctrl+o is on.
        const inSub = b.sub ? blocks.find((x): x is ToolBlock => x.kind === "tool" && x.id === b.sub) : undefined;
        if (b.sub && !held && inSub && inSub.result !== undefined && !showSubs) return [];
        const l = [(b.sub ? ui.mute("  ┊ ") : "") + fit(`${sq} ${ui.bold(b.name)}  ${ui.mute(arg)}`, leftW - (b.sub ? 4 : 0)) + "  " + right];
        if (done && !b.sub) {
          const meta = b.ms !== undefined ? `${b.ms}ms` : "";
          l.push(`${ui.mute("└")} ${b.isError ? ui.red(ui.short(b.result!, w - 12)) : ui.mute(ui.short(b.result!, w - 10 - meta.length))}  ${ui.mute(meta)}`);
        }
        if (held && approval) {
          // The permit slip: a perforated tear line, an amber edge, and the three answers.
          const bar = ui.amber("┃ ");
          const change = proposals.get(approval.id);
          const detail = typeof approval.input.command === "string" ? approval.input.command : typeof approval.input.content === "string" ? approval.input.content : JSON.stringify(approval.input, null, 2);
          // A write or edit shows as a diff: blue lines are added, red removed.
          const body = change
            ? [
                !change.isNew && !change.added && !change.removed ? ui.mute("same as the file already there") : ui.mute(`${change.isNew ? "new file" : "changes"} · `) + ui.blue(`+${change.added}`) + " " + ui.red(`−${change.removed}`),
                ...change.diff.slice(0, 14).map((l) => {
                  const t = ui.short(l.text, w - 9);
                  return l.op === "+" ? ui.blue(`+ ${t}`) : l.op === "-" ? ui.red(`- ${t}`) : l.op === "…" ? ui.mute(`⋯ ${t}`) : ui.mute(`  ${t}`);
                }),
                ...(change.diff.length > 14 ? [ui.mute(`⋯ ${change.diff.length - 14} more lines`)] : []),
              ]
            : detail.split("\n").flatMap((x) => wrap(x, w - 6)).slice(0, 8);
          // Long lines wrap inside the slip so nothing runs off the right edge.
          const slip = (x: string) => wrapStyled(x, w - 2).map((y) => bar + y);
          const allowArg = arg && `Allow ${b.name} on ${arg}?`.length > (w - 2) * 2 ? ui.short(arg, Math.max(12, (w - 2) * 2 - b.name.length - 12)) : arg;
          l.push(
            ui.amber("┄".repeat(w)),
            bar + ui.amber("PERMIT · HELD FOR YOU"),
            ...slip(ui.bold(`Allow ${b.name}${allowArg ? ` on ${allowArg}` : ""}?`)),
            ...body.map((x) => bar + (change ? "  " + x : ui.mute("  " + x))),
            ...(b.name === "run_shell" ? slip(shellNote()) : []),
            ...slip(ui.mute("Nothing runs until you decide. Every decision goes in the log.")),
            bar,
            bar + (w >= 52 ? `${ui.inv(ui.bold(" y "))} allow    ${ui.bold("a")} always in this chat    ${ui.bold(ui.red("n"))} decline` : `${ui.inv(ui.bold(" y "))} allow  ${ui.bold("a")} always  ${ui.bold(ui.red("n"))} decline`),
            ui.amber("┄".repeat(w)),
          );
        }
        return l;
      }
      case "notice":
        return [`${ui.ink("━━")} ${ui.bold(b.title)} ${ui.ink("━".repeat(Math.max(0, w - b.title.length - 4)))}`, ...b.lines.flatMap((x) => wrapStyled(x, w, /^\S*\/\S/.test(x) || x.includes("\x1b[1m/") ? " ".repeat(13) : "  "))];
      case "error":
        return wrap(b.text, w).map((x) => ui.red(x));
    }
  }

  /** The header of a subagent: type, label, state, and how far along it is. */
  function subagentLines(b: ToolBlock, w: number): string[] {
    const a = b.agent;
    const kind = a?.kind ?? String(b.input.type ?? "");
    const label = a?.label ?? String(b.input.label ?? "") ?? "";
    const done = b.result !== undefined;
    const status = a?.status ?? (done ? (b.isError ? "error" : /was stopped/.test(b.result!) ? "stopped" : /hit its limit/.test(b.result!) ? "limit" : "done") : undefined);
    const sq = !done ? ui.amber(SPIN[tick % SPIN.length]) : status === "done" ? ui.ink("■") : status === "stopped" ? ui.amber("■") : ui.red("■");
    const stamp = !done ? (a?.queued ? ui.mute("QUEUED") : ui.amber(`WORKING${a?.turns ? ` · ${a.turns} turn${a.turns === 1 ? "" : "s"}` : ""}`)) : status === "done" ? ui.mute("DONE") : status === "stopped" ? ui.amber("STOPPED") : status === "limit" ? ui.amber("LIMIT") : ui.red("ERROR");
    const left = `${sq} ${ui.label("subagent")} ${ui.bold(kind)}${label && label !== kind ? "  " + ui.mute(label) : ""}`;
    const l = [fit(left, Math.max(10, w - visibleLen(stamp) - 2)) + "  " + stamp];
    const task = String(b.input.task ?? "").replace(/\s+/g, " ").trim();
    if (task) l.push(`${ui.mute("└")} ${ui.mute(ui.short(task, w - 6))}`);
    const inner = blocks.filter((x): x is ToolBlock => x.kind === "tool" && x.sub === b.id).length;
    if (done) {
      const reportAt = b.result!.indexOf("\n\n");
      const head = reportAt > 0 ? b.result!.slice(0, reportAt) : "";
      if (inner && !showSubs) l.push(ui.mute(`  ${inner} tool call${inner === 1 ? "" : "s"} inside · ctrl+o shows them`));
      if (head && status !== "done") l.push(ui.mute("  " + ui.short(head, w - 4)));
    }
    return l;
  }

  /** Stops the most recently started subagent that is still running; the run it belongs to carries on. */
  function stopSubagent() {
    const open = blocks.filter((b): b is ToolBlock => b.kind === "tool" && b.name === "spawn_subagent" && b.result === undefined);
    for (const b of open.reverse()) if (harness.stopSubagent(b.id)) return;
  }

  const table = ui.table;

  /** Group blocks into numbered entries: a user turn, then everything the assistant did after it. */
  function ledger(w: number): string[] {
    const bodyW = w - GUT - 3;
    const out: string[] = [];
    let n = 0;
    let who = "";
    let first = true;
    const gutter = (s: string) => " ".repeat(Math.max(0, GUT - visibleLen(s))) + s;
    const push = (lines: string[], gap: boolean) => {
      if (!lines.length) return;
      if (gap && out.length) out.push(" ".repeat(GUT + 1) + ui.mute("┃"));
      for (const x of lines) {
        const g = first ? ui.bold(ui.ink(String(n).padStart(2, "0"))) : who ? (who === "YOU" ? ui.ink(who) : ui.mute(who)) : "";
        if (!first) who = "";
        first = false;
        out.push(gutter(g) + " " + ui.mute("┃") + " " + x);
      }
    };
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      const prev = blocks[i - 1];
      const startsEntry = b.kind === "user" || b.kind === "notice" || (i === 0 || prev.kind === "user" || prev.kind === "notice");
      if (startsEntry) {
        n++;
        first = true;
        who = b.kind === "user" ? "YOU" : b.kind === "notice" ? "NOTE" : product.toUpperCase().slice(0, GUT);
      }
      push(blockLines(b, bodyW), startsEntry && b.kind !== "user" ? true : !startsEntry);
    }
    if (running && !approval && blocks[blocks.length - 1]?.kind === "user") {
      n++;
      first = true;
      who = product.toUpperCase().slice(0, GUT);
      push([ui.amber(SPIN[tick % SPIN.length]) + ui.mute(" working")], true);
    }
    return out;
  }

  function shellNote() {
    const sb = harness.sandbox;
    const kind = sandboxKind();
    if (sb.mode === "off" || !kind) return ui.amber(sb.mode === "off" ? "Runs without a sandbox, with your permissions." : "No sandbox on this machine: runs with your permissions.");
    return ui.blue(`Sandboxed (${kind}): workspace only, home hidden${sb.network ? "" : ", no network"}.`);
  }

  function sidePanel(w: number, h: number): string[] {
    const l: string[] = [];
    const section = (t: string, right = "") => {
      if (l.length) l.push("");
      l.push(fit(` ${ui.label(t)}${right ? " ".repeat(Math.max(1, w - t.length - visibleLen(right) - 2)) + right : ""}`, w), ` ${ui.ink("━".repeat(w - 2))}`);
    };
    if (harness.policy) {
      section("managed", ui.blue("■"));
      for (const x of wrap(harness.policy.message ?? "Set by your IT team.", w - 3)) l.push(` ${ui.mute(x)}`);
    }
    const g = session.goal;
    if (g) {
      section("goal", ui.mute(`${goalProgress(g)}%`));
      for (const x of wrap(g.text, w - 3).slice(0, 3)) l.push(` ${ui.bold(x)}`);
      l.push(` ${goalStatusLine(g, true)}`);
      const now = g.status === "active" ? goalNow(g) : undefined;
      if (now) for (const x of wrap(now, w - 7).slice(0, 2)) l.push(` ${ui.mute("now")} ${x}`);
      const failed = g.checks.length > 0 && !g.checks[g.checks.length - 1].ok;
      for (const c of g.criteria.slice(0, 4)) l.push(fit(` ${g.status === "done" ? ui.ink("■") : failed ? ui.amber("□") : ui.mute("□")} ${c}`, w));
      if (g.blocker && g.status !== "done") for (const x of wrap(g.blocker, w - 3).slice(0, 4)) l.push(` ${ui.amber(x)}`);
    }
    section("plan");
    if (!plan.length) l.push(` ${ui.mute("No plan yet")}`);
    for (const s of plan) {
      const m = s.status === "done" ? ui.ink("■") : s.status === "in_progress" ? ui.amber("■") : ui.mute("□");
      for (const [i, x] of wrap(s.step, w - 4).entries()) l.push(` ${i ? " " : m} ${s.status === "done" ? ui.mute(x) : x}`);
    }
    // Custody: one square per tool call. Blue stayed inside, red left the machine or failed, amber is in flight.
    const outN = activity.filter((a) => custody(a.name).out).length;
    section("custody", ui.mute(`${activity.length} · ${outN} out`));
    const sq = activity.map((a) => (custody(a.name).out || a.ok === false ? ui.red("■") : a.ok === undefined ? ui.amber("■") : ui.blue("■")));
    if (!sq.length) l.push(` ${ui.mute("□ nothing yet")}`);
    for (let i = 0; i < sq.length && i < (w - 2) * 2; i += Math.floor((w - 2) / 2)) l.push(" " + sq.slice(i, i + Math.floor((w - 2) / 2)).join(" "));
    section("trace");
    const acts = activity.slice(-7);
    if (!acts.length) l.push(` ${ui.mute("waiting for the first call")}`);
    for (const a of acts) {
      const st = a.ok === undefined ? ui.amber("…") : a.ok ? ui.blue("ok") : ui.red("err");
      const d = a.decision && a.decision !== "auto" ? (a.decision === "approved" ? ui.blue(" approved") : ui.red(" declined")) : "";
      l.push(fit(` ${ui.mute(a.at)} ${a.name}${d} ${st}`, w));
    }
    section("skills");
    const sk = harness.activeSkills;
    for (const s of sk.slice(0, Math.max(1, h - l.length - 1))) l.push(fit(` ${ui.mute("/")}${s.name}`, w));
    if (!sk.length) l.push(` ${ui.mute("None")}`);
    return l.slice(0, h);
  }

  function inputLines(w: number): { lines: string[]; row: number; col: number } {
    const pw = w - 6;
    const text = input;
    const prompt = ui.bold(ui.ink("›"));
    if (secret) return { lines: [`  ${ui.amber("▸")} ${ui.bold(secret.label)}  ${"•".repeat(secret.value.length)}`, ui.mute("    Enter to confirm · esc to cancel")], row: 0, col: 6 + secret.label.length + secret.value.length };
    const att = pendingFiles.length ? [`  ${ui.blue("▤")} ${ui.mute(pendingFiles.map((f) => f.replace(/^attachments\//, "")).join("   "))}`] : [];
    if (queue.items.length) {
      const shown = queue.items.slice(0, 3).map((q, i) => `  ${ui.amber("▸")} ${ui.mute(`${i + 1}`)} ${ui.short(q.text.replace(/\s+/g, " "), w - 12)}`);
      if (queue.items.length > 3) shown.push(ui.mute(`    + ${queue.items.length - 3} more · /queue`));
      att.unshift(ui.mute(`  ${queue.paused ? "QUEUE PAUSED · /queue resume" : "UP NEXT"}`), ...shown);
    }
    if (!text) {
      const ph = running ? (approval ? "Answer the permit: y, a or n" : "Working… type to queue a prompt, /btw to ask aside, esc to stop") : `Message ${product}…  / for commands and skills`;
      return { lines: [...att, `  ${prompt} ${ui.mute(ph)}`], row: att.length, col: 4 };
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
      lines: [...att, ...rows.slice(start, start + maxRows).map((r, i) => `  ${i + start === 0 ? prompt : " "} ${r}`)],
      row: row - start + att.length,
      col: col + 4,
    };
  }

  function statusLine(cols: number): string {
    const state = running
      ? approval
        ? ui.amber("■ HELD FOR YOU")
        : ui.amber(`${SPIN[tick % SPIN.length]} WORKING`)
      : ui.mute("■ READY");
    const tok = ui.mute(`${ui.fmtTokens(tokens.in)} in · ${ui.fmtTokens(tokens.out)} out`);
    const keys = ui.mute(approval ? "y allow · a always · n decline" : running ? (blocks.some((b) => b.kind === "tool" && b.name === "spawn_subagent" && b.result === undefined) ? "esc stop · ctrl+x stop subagent · ctrl+c quit" : "esc stop · ctrl+c quit") : "↵ send · ctrl+j new line · pgup/pgdn scroll · ctrl+c quit");
    const left = ` ${state}  ${tok}`;
    const gap = cols - visibleLen(left) - visibleLen(keys) - 1;
    return gap > 0 ? left + " ".repeat(gap) + keys : fit(left, cols);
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

  let prev: string[] = [];
  let prevCols = 0;
  function paint() {
    const { cols, rows } = size();
    const sw = sideW(cols);
    const mw = cols - (sw ? sw + 1 : 0);
    const head = header(cols);
    const inp = inputLines(cols);
    const bodyH = rows - head.length - 2 - inp.lines.length - 1;

    let body: string[];
    if (!blocks.length && !running) body = welcome(mw, bodyH);
    else {
      const all = ["", ...ledger(sw ? mw - 2 : mw)]; // keep a gap before the side panel
      const maxScroll = Math.max(0, all.length - bodyH);
      scroll = Math.min(scroll, maxScroll);
      const end = all.length - scroll;
      body = all.slice(Math.max(0, end - bodyH), end);
      if (scroll > 0) body[body.length - 1] = ui.mute(`  ↓ ${scroll} more lines, pgdn to scroll`);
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
    const edge = approval ? ui.amber : running ? ui.mute : ui.ink;
    lines.push(corners(cols, true, edge));
    for (const l of inp.lines) lines.push(fit(l, cols));
    lines.push(corners(cols, false, edge));
    lines.push(fit(statusLine(cols), cols));
    const curRow = head.length + bodyH + 1 + inp.row + 1;
    // Only rewrite rows that changed since the last frame: far less for the terminal to redraw.
    if (cols !== prevCols || prev.length !== lines.length) {
      prev = [];
      prevCols = cols;
      out.write(`${ESC}2J`);
    }
    let buf = `${ESC}?25l`;
    for (let i = 0; i < lines.length; i++) if (lines[i] !== prev[i]) buf += `${ESC}${i + 1};1H${lines[i]}${ESC}K`;
    prev = lines;
    out.write(buf + `${ESC}${curRow};${inp.col + 1}H` + (approval ? "" : `${ESC}?25h`));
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
        stopSpeaking();
        quit();
        return true;
      case "btw": {
        const q = rest.join(" ").trim();
        if (!q) {
          notice("btw", [ui.mute("Usage: /btw <question>. Answered on the side; your task is not interrupted.")]);
          return true;
        }
        const block = { kind: "notice" as const, title: "btw · " + q.slice(0, 60), lines: [ui.mute("thinking…")] };
        blocks.push(block);
        harness
          .aside(session.messages, q, { model: modelRef })
          .then((a) => (block.lines = a.split("\n").map((l) => l)))
          .catch((e) => (block.lines = [ui.red((e as Error).message)]))
          .finally(draw);
        return true;
      }
      case "queue": {
        const [sub, arg] = rest;
        const n = Number(arg) - 1;
        const it = queue.items[n];
        if (!sub) {
          notice("Queue", queue.items.length ? [...queue.items.map((q, i) => `${ui.mute(String(i + 1))} ${ui.short(q.text.replace(/\s+/g, " "), 90)}`), ui.mute(queue.paused ? "Paused · /queue resume" : "Runs in order after the current reply. /queue rm|up|down|edit <n> · clear")] : [ui.mute("Nothing waiting. Type while it works to add prompts.")]);
        } else if (sub === "clear") (queue.clear(), notice("Queue", [ui.mute("Cleared.")]));
        else if (sub === "resume") {
          queue.paused = false;
          if (!running) startNext();
        } else if (!it) notice("Queue", [ui.red("No such item. See /queue")]);
        else if (sub === "rm") queue.remove(it.id);
        else if (sub === "up") queue.move(it.id, n - 1);
        else if (sub === "down") queue.move(it.id, n + 1);
        else if (sub === "edit") {
          input = it.text;
          cursor = input.length;
          queue.remove(it.id);
        } else notice("Queue", [ui.red("Try /queue rm|up|down|edit <n>, clear or resume")]);
        return true;
      }
      case "speak":
        speaking = rest[0] === "on" ? true : rest[0] === "off" ? false : !speaking;
        if (!speaking) stopSpeaking();
        notice("Read aloud", [speaking ? (speechEngine() ? `On · ${speechEngine()!.kind}` : ui.red("No speech engine here. Install speech-dispatcher or espeak-ng.")) : "Off"]);
        return true;
      case "agents": {
        const list = harness.agents.list();
        notice(
          "Agents",
          list.length
            ? list.map((a) => `${a.id === session.agent ? ui.ink("■") : " "} ${a.avatar.glyph} ${ui.pad(ui.bold(a.name), 22)} ${ui.mute(ui.short(a.role || "", 50))} ${ui.mute(a.id)}`)
            : [ui.mute("No agents yet. Make one in the app, or: enclave agents new --starter 1")],
        );
        return true;
      }
      case "agent": {
        const ref = rest.join(" ");
        if (!ref || ref === "off") {
          session.agent = undefined;
          notice("Agent", [ui.mute("Off · talking to the assistant")]);
          return true;
        }
        const a = harness.agents.find(ref);
        if (!a) {
          notice("Agent", [ui.red(`No agent named ${ref}. /agents lists them.`)]);
          return true;
        }
        session.agent = a.id;
        if (a.model)
          try {
            model = harness.model(a.model);
            modelRef = `${model.provider}/${model.id}`;
          } catch {
            /* keep the current model */
          }
        if (a.thinking) session.thinking = a.thinking;
        store.save(session);
        notice(`${a.avatar.glyph} ${a.name}`, [ui.mute(a.role || "Custom agent"), ...(a.greeting ? ["", a.greeting] : [])]);
        return true;
      }
      case "think": {
        const lv = rest[0] as ThinkingLevel | undefined;
        if (!lv || !isThinkingLevel(lv)) {
          notice("Thinking", [`Now: ${session.thinking ?? "default"}`, ui.mute("/think off · low · medium · high · max")]);
          return true;
        }
        session.thinking = lv;
        store.save(session);
        const can = model.thinking ?? harness.template.providers[model.provider]?.type === "anthropic";
        notice("Thinking", [`${lv}${can ? "" : ui.mute(` (${model.label ?? model.id} has no thinking control; it applies when you switch to one that does)`)}`]);
        return true;
      }
      case "notices":
        void harness.health(modelRef).then((h) => {
          const list = [...(opts.notices ?? []).filter((n) => n.level !== "warn"), ...h];
          notice("Notices", list.length ? list.flatMap(noticeLines) : [ui.mute("Nothing needs your attention.")]);
          draw();
        });
        return true;
      case "help":
        notice("Keys and commands", [
          ...COMMANDS.map(([c, d]) => `${ui.pad(ui.bold(c), 12)} ${ui.mute(d)}`),
          `${ui.pad(ui.bold("/<skill>"), 12)} ${ui.mute("run a skill, e.g. /meeting-actions notes/ops.md")}`,
          "",
          ui.mute("enter send · ctrl+j newline · ↑↓ history · pgup/pgdn scroll · tab complete · ctrl+t reasoning · ctrl+o subagent detail · ctrl+x stop a subagent · esc stop · ctrl+c quit"),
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
          modelRef = rest[0] === "auto" ? "auto" : `${model.provider}/${model.id}`;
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
      case "git":
        void gitLines(harness, rest).then((lines) => {
          notice("Git", lines);
          draw();
        });
        return true;
      case "usage":
        notice("Usage", usageLines(harness, Number(rest[0]) || 30));
        return true;
      case "routing":
        notice("Smart routing", routingLines(harness, rest));
        return true;
      case "permissions":
        void permissionsCommand(harness, rest, askSecret).then((lines) => {
          notice("Permissions", lines);
          draw();
        });
        return true;
      case "memory": {
        const lines = memoryLines(harness, rest, (on) => writeConfig({ ...readConfig(), memoryAuto: on }));
        const facts = session.project && harness.projects.get(session.project) ? harness.projects.memory(session.project).items() : [];
        if (facts.length) lines.push("", ui.label("this project"), ...facts.map((f) => ` ${ui.ink("■")} ${f}`));
        notice("Memory", lines);
        return true;
      }
      case "project":
      case "projects": {
        const lines = projectLines(harness, session, rest);
        store.save(session);
        notice("Project", lines);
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
      case "plan": {
        const arg = rest.join(" ").trim();
        if (!arg || arg === "status") {
          const p = session.plan;
          notice(
            "Plan",
            p
              ? [...p.markdown.split("\n"), "", ...p.steps.map((s, i) => `${i + 1}. [${s.status}] ${s.step}`), "", ui.mute(`status: ${p.status}${p.status === "review" ? " · /plan approve to build it · /plan discard to drop it" : ""}`)]
              : [ui.mute("No plan. Try: /plan migrate the notes folder, don't touch anything")],
          );
          return true;
        }
        if (arg === "discard") {
          delete session.plan;
          store.save(session);
          notice("Plan", [ui.mute("Discarded.")]);
          return true;
        }
        if (arg === "approve") {
          if (!session.plan || session.plan.status !== "review") {
            notice("Plan", [ui.red("There is no plan waiting for review.")]);
            return true;
          }
          session.plan.status = "approved";
          session.plan.approvedAt = new Date().toISOString();
          session.plan.approvedMsg = session.messages.length;
          store.save(session);
          notice("Plan", [ui.mute("Approved. Implementing it now.")]);
          void send("Implement the approved plan.");
          return true;
        }
        if (session.plan?.status === "review") {
          notice("Plan", [ui.red("A plan is already waiting for review. /plan approve or /plan discard first.")]);
          return true;
        }
        session.plan = newPlan(arg);
        session.plan.createdMsg = session.messages.length;
        store.save(session);
        notice("Plan", [ui.mute("Researching read-only. Nothing will change until you approve.")]);
        void send(arg);
        return true;
      }
      case "rewind": {
        const turns = session.messages
          .map((m, i) => ({ m, i }))
          .filter(({ m }) => m.role === "user" && m.content.some((p) => p.type === "text" && !p.hidden))
          .map(({ m, i }) => ({ keep: i, title: m.content.map((p) => (p.type === "text" && !p.hidden ? p.text : "")).join(" ").trim().slice(0, 80) }));
        const n = Number(rest.find((r) => !r.startsWith("--")));
        if (!n) {
          notice("Rewind", turns.length ? [...turns.map((t, i) => `${ui.mute(String(i + 1))} ${t.title}`), ui.mute("/rewind <n> --yes puts the chat, artifacts and files back to that turn")] : [ui.mute("Nothing to rewind yet.")]);
          return true;
        }
        const turn = turns[n - 1];
        if (!turn) {
          notice("Rewind", [ui.red("Pick a turn from /rewind.")]);
          return true;
        }
        if (!rest.includes("--yes")) {
          notice("Rewind", [ui.mute(`This restores the chat, artifacts and files to turn ${n}. Run /rewind ${n} --yes to confirm.`)]);
          return true;
        }
        try {
          const r = rewindSession(session, turn.keep, harness);
          store.save(session);
          blocks.length = 0;
          for (const m of session.messages) blocksFromMessage(m);
          notice("Rewind", [
            `${ui.ink("■")} Back to turn ${n}: ${ui.mute(turn.title)}`,
            ui.mute(`${r.files.length} file${r.files.length === 1 ? "" : "s"} restored${r.warnings.length ? ` · ${r.warnings.join("; ")}` : ""}. The composer holds that turn's request if you want to edit it.`),
          ]);
          input = turn.title;
          cursor = input.length;
          scroll = 0;
        } catch (e) {
          notice("Rewind", [ui.red((e as Error).message)]);
        }
        return true;
      }
      case "compact": {
        void harness
          .compact(session.messages, {
            sessionId: session.id,
            current: session.lastCompaction ? { cut: session.lastCompaction.cut, summary: session.lastCompaction.summary } : undefined,
            reported: session.contextUsed ?? session.lastCompaction?.tokensAfter,
          })
          .then((r) => {
            session.lastCompaction = { cut: r.cut, summary: r.summary, at: new Date().toISOString(), tokensAfter: r.tokensAfter };
            delete session.contextUsed;
            store.save(session);
            notice("Context", [ui.mute(`${r.cut} earlier messages summarized · ${ui.fmtTokens(r.tokensBefore)} → ${ui.fmtTokens(r.tokensAfter)} tokens`), "", ...r.summary.split("\n")]);
            draw();
          })
          .catch((e) => {
            notice("Context", [ui.red((e as Error).message)]);
            draw();
          });
        return true;
      }
      case "changes": {
        const cs = harness.checkpoints.list(session.id).filter((c) => c.status !== "unchanged");
        const mark = (st: string) => (st === "added" ? ui.blue("A") : st === "deleted" ? ui.red("D") : ui.amber("M"));
        notice("Changed files", cs.length ? [...cs.map((c) => `${mark(c.status)} ${c.path}${c.restorable ? "" : ui.mute("  (too large to undo)")}`), ui.mute("/undo <path> puts one back · /undo puts back all")] : [ui.mute("No files changed in this chat.")]);
        return true;
      }
      case "undo": {
        const done = harness.checkpoints.restore(session.id, rest.join(" ").trim() || undefined);
        notice("Undo", done.length ? done.map((p) => `${ui.ink("■")} ${p} ${ui.mute("put back as before this chat")}`) : [ui.mute("Nothing to undo.")]);
        return true;
      }
      case "artifacts": {
        if (rest[0] === "save" && rest[1]) {
          try {
            notice("Artifact saved", [`${ui.blue("▤")} ${harness.artifacts.saveToWorkspace(session.id, rest[1], harness.workspace)}`]);
          } catch (e) {
            notice("Artifact", [ui.red((e as Error).message)]);
          }
          return true;
        }
        const list = harness.artifacts.list(session.id);
        notice("Artifacts", list.length ? [...list.map((a) => `${ui.ink("▣")} ${ui.bold(a.title)} ${ui.mute(`${a.type} · v${a.version} · id ${a.id}`)}`), ui.mute("/artifacts save <id> writes one into the workspace's artifacts/ folder")] : [ui.mute("No artifacts in this chat yet.")]);
        return true;
      }
      case "export": {
        if (!session.messages.length) {
          notice("Export", [ui.mute("Nothing to export yet.")]);
          return true;
        }
        const name = (session.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "").trim().slice(0, 60) || "chat") + ".md";
        const file = path.join(harness.workspace, "exports", name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, sessionMarkdown(session, harness.template.brand.productName));
        notice("Exported", [`${ui.blue("▤")} exports/${name}`]);
        return true;
      }
      case "attach": {
        const p = rest.join(" ").trim().replace(/^["']|["']$/g, "");
        if (!p) {
          notice("Attach", [ui.mute("Usage: /attach <path>. You can also drop a file on the terminal window.")]);
          return true;
        }
        try {
          pendingFiles.push(...attachFiles(harness, [p]));
          notice("Attached", [`${ui.blue("▤")} ${pendingFiles.at(-1)} ${ui.mute("· goes with your next message")}`]);
        } catch (e) {
          notice("Attach", [ui.red((e as Error).message)]);
        }
        return true;
      }
      case "new":
        session = Object.assign(store.create(harness.template.id, modelRef), session.project ? { project: session.project } : {});
        blocks.length = 0;
        plan = [];
        activity.length = 0;
        tokens = { in: 0, out: 0 };
        return true;
      case "clear":
        blocks.length = 0;
        prev = [];
        return true;
    }
    return false;
  }

  // ---------- sending ----------
  /** Hold one permit for the person; resolves false at once if Stop was pressed. */
  function ask(call: { id: string; name: string; input: Record<string, unknown> }): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (!running || running.signal.aborted) return resolve(false);
      const sig = running.signal;
      process.stdout.write("\x07");
      const onAbort = () => approval?.id === call.id && approval.resolve(false);
      approval = {
        id: call.id,
        name: call.name,
        input: call.input,
        resolve: (ok) => {
          sig.removeEventListener("abort", onAbort);
          const t = blocks.find((b): b is ToolBlock => b.kind === "tool" && b.id === call.id);
          if (t) t.decision = ok ? "approved" : "declined";
          const a = [...activity].reverse().find((x) => x.name === call.name && x.ok === undefined);
          if (a) a.decision = ok ? "approved" : "declined";
          approval = undefined;
          resolve(ok);
          draw();
        },
      };
      sig.addEventListener("abort", onAbort, { once: true });
      draw();
    });
  }

  /** Run the next waiting prompt, unless the queue is paused or empty. */
  function startNext() {
    const next = queue.next();
    if (next) void send(next.text);
  }

  async function send(text: string) {
    if (/^\d$/.test(text) && !blocks.length) {
      const s = harness.template.brand.suggestions?.[Number(text) - 1];
      if (s) text = s;
    }
    // /goal <outcome> starts goal mode; /goal shows it; /goal clear drops it.
    let isGoal = false;
    const gm = text.match(/^\/goal(?:\s+([\s\S]*))?$/i);
    if (gm) {
      const arg = (gm[1] ?? "").trim();
      if (!arg) {
        notice("Goal", session.goal ? goalLines(session.goal, 70) : [ui.mute("No goal set. Try: /goal reconcile the March invoices against the bank export and list what does not match")]);
        return draw();
      }
      if (arg === "clear") {
        delete session.goal;
        store.save(session);
        notice("Goal", [ui.mute("Cleared. This chat is back to normal.")]);
        return draw();
      }
      text = arg;
      isGoal = true;
    }
    if (!isGoal && text.startsWith("/") && !harness.userMessage(text).content.some((p) => p.type === "text" && p.hidden)) {
      if (!command(text)) notice("Command", [ui.red(`Unknown command ${text.split(" ")[0]}. Try /help`)]);
      return draw();
    }
    // A file dropped on the terminal arrives as its path; attach any that exist instead of sending the path.
    for (const m of text.match(/(?:'[^']+'|"[^"]+"|(?:~|\/|[A-Za-z]:\\)(?:\\ |\S)+)/g) ?? []) {
      const p = m.replace(/^['"]|['"]$/g, "").replace(/\\ /g, " ");
      if (!/^(~|\/|[A-Za-z]:\\)/.test(p)) continue;
      try {
        pendingFiles.push(...attachFiles(harness, [p]));
        text = text.replace(m, "").trim();
      } catch {
        /* not a file: leave the text alone */
      }
    }
    if (!text) text = pendingFiles.length === 1 ? "Summarize this file." : "Summarize these files.";
    if (!session.messages.length) session.title = titleFrom(text);
    // A goal that stopped to ask (or ran out of rounds, or was stopped) carries on with the person's reply.
    const resume = !isGoal && !!session.goal && (session.goal.status === "blocked" || session.goal.status === "limit" || session.goal.status === "stopped");
    if (isGoal) session.goal = newGoal(text);
    else if (resume) session.goal!.maxRounds = session.goal!.round + 12;
    const msg = isGoal ? harness.goalMessage(session.goal!) : harness.userMessage(text, pendingFiles);
    pendingFiles = [];
    blocksFromMessage(msg);
    session.messages.push(msg);
    session.model = modelRef;
    scroll = 0;
    running = new AbortController();
    // The spinner is the only thing that moves; it ticks at 8 fps and stops while a permit waits.
    const timer = setInterval(() => {
      if (approval) return;
      tick++;
      draw();
    }, 125);
    let current: { kind: "assistant" | "thinking"; text: string } | undefined;
    const onEvent = (e: AgentEvent) => {
      if (e.type === "approval_required" && e.change) proposals.set(e.id, e.change);
      switch (e.type) {
        case "text_delta":
        case "thinking_delta": {
          const kind = e.type === "text_delta" ? "assistant" : "thinking";
          if (!current || current.kind !== kind) {
            if (current?.kind === "thinking") (current as { end?: number }).end = Date.now();
            current = kind === "thinking" ? ({ kind, text: "", start: Date.now() } as typeof current) : { kind, text: "" };
            blocks.push(current as Block);
          }
          current!.text += e.text;
          break;
        }
        case "guard": {
          if (current?.kind === "thinking") (current as { end?: number }).end = Date.now();
          current = undefined;
          blocks.push({ kind: "guard", text: e.text });
          break;
        }
        case "subagent": {
          const t = blocks.find((b): b is ToolBlock => b.kind === "tool" && b.id === e.id);
          if (t) t.agent = { ...(t.agent ?? { turns: 0 }), ...(e.kind ? { kind: e.kind } : {}), ...(e.label ? { label: e.label } : {}), ...(e.turns !== undefined ? { turns: e.turns } : {}), ...(e.queued !== undefined ? { queued: e.queued } : {}), ...(e.status ? { status: e.status } : {}) };
          break;
        }
        case "tool_call":
          if (current?.kind === "thinking") (current as { end?: number }).end = Date.now();
          current = undefined;
          blocks.push({ kind: "tool", id: e.id, name: e.name, input: e.input, started: Date.now(), ...(e.sub ? { sub: e.sub } : {}) });
          activity.push({ name: e.name, at: new Date().toTimeString().slice(0, 8) });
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
        case "plan_ready":
          plan = e.plan.steps;
          store.save(session);
          notice("Plan ready", [...e.plan.markdown.split("\n"), "", ...e.plan.steps.map((s, i) => `${i + 1}. ${s.step}`), "", ui.mute("/plan approve to build it · /plan discard to drop it")]);
          break;
        case "hook":
          if (e.phase === "end" && (!e.ok || e.decision === "deny"))
            notice("Hook", [ui.red(`${e.event}${e.tool ? ` ${e.tool}` : ""}${e.reason ? `: ${e.reason}` : " failed"}`)]);
          break;
        case "compaction":
          session.lastCompaction = { cut: e.from, summary: e.summary ?? "", at: new Date().toISOString(), tokensAfter: e.tokensAfter };
          delete session.contextUsed;
          store.save(session);
          notice("Context", [ui.mute(`${e.from} earlier messages summarized for the model · ${ui.fmtTokens(e.tokensBefore)} → ${ui.fmtTokens(e.tokensAfter)} tokens`)].concat(e.summary ? ["", ...e.summary.split("\n")] : []));
          break;
        case "goal":
          break;
        case "notice":
          notice("Note", [e.text]);
          break;
        case "agent_call":
          notice(e.phase === "start" ? "Handing over" : "Back", [e.phase === "start" ? `${e.name} is working on part of this` : `${e.name} finished`]);
          break;
        case "usage":
          tokens.in += e.inputTokens ?? 0;
          tokens.out += e.outputTokens ?? 0;
          if (!e.sub && e.inputTokens && e.inputTokens > 0) session.contextUsed = e.inputTokens;
          break;
        case "message":
          store.save(session);
          if (speaking && e.message.role === "assistant") {
            const t = e.message.content.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim();
            if (t) speak(t, voiceSettings).catch(() => {});
          }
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
      const runOpts = {
        project: session.project,
        model: modelRef,
        thinking: session.thinking,
        agent: session.agent && harness.agents.get(session.agent) ? session.agent : undefined,
        signal: running.signal,
        sessionId: session.id,
        plan: session.plan,
        contextUsed: session.contextUsed,
        compaction: session.lastCompaction ? { cut: session.lastCompaction.cut, summary: session.lastCompaction.summary, tokensAfter: session.lastCompaction.tokensAfter } : undefined,
        emit: onEvent,
        approve: (call: { id: string; name: string; input: Record<string, unknown> }) => {
          if (alwaysAllow.has(call.name)) return Promise.resolve(true);
          // Several calls can ask at once; show them one by one so none is lost.
          const turn = approvalChain.then(() => ask(call));
          approvalChain = turn.catch(() => {});
          return turn;
        },
      };
      if (session.goal && (isGoal || resume)) await harness.runGoal(session.messages, session.goal, runOpts);
      else await harness.run(session.messages, runOpts);
    } catch (e) {
      blocks.push({ kind: "error", text: running?.signal.aborted ? "Stopped." : `Error: ${(e as Error).message}` });
      if (!running?.signal.aborted) queue.paused = queue.items.length > 0;
    } finally {
      clearInterval(timer);
      const stopped = running?.signal.aborted;
      if (session.goal?.status === "active") {
        // The run ended without the goal closing (an error): keep it resumable instead of "working" forever.
        session.goal.status = stopped ? "stopped" : "blocked";
        if (!stopped) session.goal.blocker ??= "It stopped unexpectedly. Reply to let it carry on.";
      }
      running = undefined;
      approval = undefined;
      store.save(session);
      if (stopped) {
        // Stop means stop: whatever is waiting stays waiting until the person says so.
        if (queue.items.length) {
          queue.paused = true;
          notice("Stopped", [ui.mute(`${queue.items.length} prompt${queue.items.length === 1 ? "" : "s"} waiting. /queue resume to continue, /queue clear to drop them.`)]);
        }
      } else startNext();
      draw();
      // Pick up lasting facts for later chats once the reply is complete.
      if (!stopped && !session.agent)
        void harness.learn(session.messages, { model: modelRef }).then((f) => {
          if (!f.length) return;
          notice("Remembered", f.map((x) => `${ui.ink("■")} ${x}`));
          draw();
        });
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
    if (secret) {
      const sc = secret;
      if (name === "return" || name === "enter") (secret = undefined), sc.resolve(sc.value);
      else if (name === "escape") (secret = undefined), sc.resolve(undefined);
      else if (name === "backspace") sc.value = sc.value.slice(0, -1);
      else if (str && !key?.ctrl && !key?.meta && str >= " ") sc.value += str;
      return draw();
    }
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
      if (running && !text.startsWith("/")) {
        // One run at a time: anything typed meanwhile waits its turn.
        queue.add(text, []);
        history.unshift(text);
        histIdx = -1;
        input = "";
        cursor = 0;
        return draw();
      }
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
    if (key?.ctrl && name === "l") return (prev = []), draw();
    if (key?.ctrl && name === "t") return (showThinking = !showThinking), (prev = []), draw();
    if (key?.ctrl && name === "o") return (showSubs = !showSubs), (prev = []), draw();
    if (key?.ctrl && name === "x") return stopSubagent(), draw();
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

/** A notice as terminal lines: title, then its body, then where to act. */
export function noticeLines(n: Notice): string[] {
  const mark = n.level === "warn" ? ui.amber("▲") : n.level === "update" ? ui.blue("■") : ui.ink("■");
  return [`${mark} ${ui.bold(n.title)}`, ...(n.body ? n.body.split("\n").map((l) => `  ${ui.mute(l)}`) : []), ...(n.action?.url ? [`  ${ui.blue(n.action.url)}`] : [])];
}
