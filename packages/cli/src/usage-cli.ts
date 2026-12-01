import { readConfig, writeConfig, type Harness } from "@enclave/core";
import * as ui from "./ui.js";

const usd = (n: number) => (n === 0 ? "$0" : n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);
const spark = (xs: number[]) => {
  const max = Math.max(...xs, 0);
  return xs.map((x) => (max ? "▁▂▃▄▅▆▇█"[Math.min(7, Math.round((x / max) * 7))] : "▁")).join("");
};

/** `enclave usage [--days n]`: tokens and cost by model, and what smart routing saved. */
export function usageLines(harness: Harness, days: number): string[] {
  const s = harness.usage.summary(days);
  const t = s.totals;
  const out: string[] = [];
  const tokens = t.inputTokens + t.outputTokens;
  out.push(` ${ui.label(`last ${days} days`)}  ${ui.bold(usd(t.cost))}${t.unpriced ? ui.mute(` + ${t.unpriced} turns with no price`) : ""}   ${ui.fmtTokens(tokens)} tokens   ${t.calls} turns`);
  out.push(` ${ui.label("on this machine")}  ${tokens ? Math.round((t.localTokens / tokens) * 100) : 0}% of tokens   ${ui.label("saved by auto")}  ${ui.bold(usd(t.saved))}`);
  out.push(` ${ui.label("per day")}  ${ui.ink(spark(s.byDay.map((d) => d.tokens)))}`);
  if (s.routed.small + s.routed.large) out.push(` ${ui.label("auto routing")}  ${s.routed.small} small · ${s.routed.large} large · ${s.routed.manual} picked by you`);
  out.push("");
  for (const m of s.byModel)
    out.push(` ${m.local ? ui.blue("■") : ui.amber("■")} ${ui.pad(m.model, 38)} ${ui.pad(`${m.calls} turns`, 10)} ${ui.pad(`${ui.fmtTokens(m.inputTokens)} in / ${ui.fmtTokens(m.outputTokens)} out`, 22)} ${m.local ? ui.mute("free") : m.priced ? usd(m.cost) : ui.mute("no price")}`);
  if (!s.byModel.length) out.push(ui.mute(" Nothing used yet."));
  return out;
}

/** `enclave routing [on|off|small <model>|large <model>|reset]` */
export function routingLines(harness: Harness, args: string[]): string[] {
  const cfg = readConfig();
  const [sub, v] = args;
  const r = { ...(cfg.routing ?? {}) };
  const out: string[] = [];
  if (sub === "on" || sub === "off") r.enabled = sub === "on";
  else if (sub === "cloud" && (v === "on" || v === "off")) r.cloud = v === "on";
  else if ((sub === "small" || sub === "large") && v) {
    try {
      harness.model(v);
      r[sub] = v;
    } catch (e) {
      out.push(ui.red((e as Error).message));
    }
  } else if (sub === "reset") {
    r.small = undefined;
    r.large = undefined;
  } else if (sub) out.push(ui.red("usage: routing [on|off|cloud on|cloud off|small <model>|large <model>|reset]"));
  if (sub) {
    writeConfig({ ...cfg, routing: JSON.parse(JSON.stringify(r)) });
    harness.routing = r;
  }
  const t = harness.tiers;
  const ref = (m?: { provider: string; id: string }) => (m ? `${m.provider}/${m.id}` : ui.mute("none"));
  out.push(` ${ui.label("smart routing")} ${harness.routingOn ? ui.bold("on") : r.enabled ? ui.amber("on, but needs a small and a large model") : "off"}`);
  out.push(` ${ui.label("cloud")}         ${r.cloud ? ui.amber("on: hard requests may go to the large model if it is a cloud model") : "off: Auto stays on this machine"}`);
  out.push(` ${ui.label("easy tasks")}    ${ref(t.small)}`, ` ${ui.label("hard tasks")}    ${ref(t.large)}`);
  out.push(ui.mute(" Use it with: -m auto (the default while it is on). Easy = short, simple requests; the small model hands over to the large one if it struggles."));
  return out;
}
