import { goalNow, goalProgress, type Goal } from "@enclave/core";
import * as ui from "./ui.js";

/** A bar of squares: filled for the share done, e.g. ■■■■□□□□□□ */
export function goalBar(pct: number, cells = 10): string {
  const n = Math.round((pct / 100) * cells);
  return ui.ink("■".repeat(n)) + ui.mute("□".repeat(cells - n));
}

const STATUS: Record<Goal["status"], (s: string) => string> = {
  active: ui.amber,
  done: ui.blue,
  blocked: ui.red,
  stopped: ui.mute,
  limit: ui.amber,
};
const STATUS_TEXT: Record<Goal["status"], string> = { active: "working", done: "done", blocked: "needs you", stopped: "stopped", limit: "paused at limit" };

/** The one-line state: working · round 2/12 · ■■■■□□□□□□ 40%. */
export function goalStatusLine(g: Goal, compact = false): string {
  const pct = goalProgress(g);
  if (compact) return `${STATUS[g.status](ui.bold(STATUS_TEXT[g.status].toUpperCase()))} ${ui.mute(`${g.round}/${g.maxRounds}`)} ${goalBar(pct, 8)}`;
  return `${STATUS[g.status](ui.bold(STATUS_TEXT[g.status].toUpperCase()))} ${ui.mute(`· round ${g.round}/${g.maxRounds} ·`)} ${goalBar(pct)} ${pct}%`;
}

/** The full card: goal, criteria, plan, what it is on, and how it ended. */
export function goalLines(g: Goal, width = ui.width()): string[] {
  const out: string[] = [ui.label("goal"), ` ${ui.bold(ui.short(g.text, width - 2))}`, ` ${goalStatusLine(g)}`];
  const now = g.status === "active" ? goalNow(g) : undefined;
  if (now) out.push(` ${ui.mute("now")} ${ui.short(now, width - 8)}`);
  if (g.criteria.length) {
    out.push("", ui.label("done when"));
    const failed = g.checks.at(-1) && !g.checks.at(-1)!.ok;
    for (const c of g.criteria) out.push(` ${g.status === "done" ? ui.ink("■") : failed ? ui.amber("□") : ui.mute("□")} ${ui.short(c, width - 5)}`);
  }
  if (g.steps.length) out.push("", ui.planBlock(g.steps));
  const last = g.checks.at(-1);
  if (last) out.push("", ` ${last.ok ? ui.blue("✓ checked") : ui.amber("↺ check")} ${ui.mute(ui.short(last.text, width - 14))}`);
  if (g.summary) out.push("", ui.label("result"), ...g.summary.split("\n").map((l) => " " + l));
  if (g.blocker && g.status !== "done") out.push("", ui.label(g.status === "blocked" ? "it needs" : "stopped"), ...g.blocker.split("\n").map((l) => " " + l), ui.mute(" Reply to let it carry on."));
  return out;
}
