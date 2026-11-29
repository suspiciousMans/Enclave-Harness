/**
 * Terminal look for the Enclave CLI, matched to the Enclave site: ink on paper, hard rules,
 * square corners, mono labels for data, and colour only for meaning
 * (red = blocked or failed, amber = needs approval, blue = inside your network / local).
 */
const enabled = () => !!process.stdout.isTTY && !process.env.NO_COLOR;
const sgr = (open: string, close = "0") => (s: string) => (enabled() ? `\x1b[${open}m${s}\x1b[${close}m` : s);

export const bold = sgr("1", "22");
export const dim = sgr("2", "22");
export const inv = sgr("7", "27");
export const red = sgr("38;5;167", "39");
export const amber = sgr("38;5;179", "39");
export const blue = sgr("38;5;111", "39");
export const green = sgr("38;5;108", "39");
export const ink = sgr("38;5;255", "39");
export const mute = sgr("38;5;246", "39");

export const width = () => Math.max(40, Math.min(process.stdout.columns || 80, 110));
const visible = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
export const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - visible(s).length));
export const short = (s: string, n: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
};

/** The heavy rule that opens every section on the site. */
export const rule = (label?: string) => {
  const w = width();
  if (!label) return ink("━".repeat(w));
  return ink("━━ ") + label + " " + ink("━".repeat(Math.max(0, w - visible(label).length - 4)));
};
export const hair = () => mute("─".repeat(width()));

/** Small mono labels, like the site's "ARCHITECTURE / A BOUNDARY YOU CONTROL". */
export const label = (s: string) => mute(s.toUpperCase());

// Block wordmark: expanded, heavy, built from half blocks so it stays 3 rows tall.
const GLYPHS: Record<string, string[]> = {
  E: ["█▀▀▀", "█▀▀ ", "▀▀▀▀"],
  N: ["█▄  █", "█ ▀▄█", "▀   ▀"],
  C: ["▄▀▀▀", "█   ", " ▀▀▀"],
  L: ["█   ", "█   ", "▀▀▀▀"],
  A: [" ▄▀▀▄", "█▀▀▀█", "▀   ▀"],
  V: ["█   █", " █ █ ", "  ▀  "],
  " ": ["  ", "  ", "  "],
};

export function wordmark(text: string): string[] {
  const rows = ["", "", ""];
  for (const ch of text.toUpperCase()) {
    const g = GLYPHS[ch];
    if (!g) continue;
    for (let i = 0; i < 3; i++) rows[i] += g[i] + " ";
  }
  return rows;
}

/** The site's mark: a square bracket frame around a solid block. */
export const MARK = ["┏━━━┓", "┃ ■ ┃", "┗━━━┛"];

/**
 * The site's signature: the word "cloud" run through a strip-cut shredder. In a terminal the
 * word is drawn in upper and lower half-cells and the two halves are knocked out of line.
 */
export function shredded(word: string): string {
  if (!enabled()) return word;
  // Alternate letters sit slightly high or low, read as strips that slid apart.
  return [...word].map((c, i) => (i % 2 ? `\x1b[2m${c}\x1b[22m` : `\x1b[9m${c}\x1b[29m`)).join("");
}

export function banner(o: { product: string; tagline?: string; template: string; model: string; local: boolean; workspace: string; skills: number; tools: number }) {
  const useWordmark = o.product.toUpperCase().split("").every((c) => GLYPHS[c]) && width() >= 64;
  const lines: string[] = [""];
  if (useWordmark) {
    const wm = wordmark(o.product);
    for (let i = 0; i < 3; i++) lines.push(" " + ink(MARK[i]) + "  " + bold(ink(wm[i])));
  } else {
    lines.push(" " + ink(MARK[0]), " " + ink(MARK[1]) + "  " + bold(o.product), " " + ink(MARK[2]));
  }
  lines.push("");
  const isEnclave = o.product.toLowerCase() === "enclave";
  lines.push(
    isEnclave
      ? ` ${label("Private AI, in your control.")} ${mute("Not in the")} ${shredded("cloud")}${mute(".")}`
      : ` ${label(o.tagline ?? "Private AI, in your control.")}`,
  );
  lines.push(rule());
  const where = o.local ? blue("local · stays on this machine") : amber("cloud provider");
  const cells = [
    [label("template"), o.template],
    [label("model"), `${o.model}  ${where}`],
    [label("workspace"), o.workspace],
    [label("skills / tools"), `${o.skills} / ${o.tools}`],
  ];
  for (const [k, v] of cells) lines.push(` ${pad(k, 16)}${v}`);
  lines.push(hair());
  lines.push(mute(` / for commands · /skills to see skills · /<skill> to run one · esc or ctrl+c to stop`));
  lines.push("");
  return lines.join("\n");
}

const POLICY: Record<string, (s: string) => string> = {
  auto: mute,
  approved: (s) => bold(blue(`[${s.toUpperCase()}]`)),
  declined: (s) => bold(red(`[${s.toUpperCase()}]`)),
  denied: (s) => bold(red(`[${s.toUpperCase()}]`)),
};

/** The one argument that best describes a tool call: a path, command, URL, name or pattern. */
export function toolArg(input: Record<string, unknown>) {
  return String(
    (typeof input.path === "string" && input.path) ||
    (typeof input.command === "string" && input.command) ||
    (typeof input.url === "string" && input.url) ||
    (typeof input.name === "string" && input.name) ||
    (typeof input.glob === "string" && [input.glob, input.pattern].filter(Boolean).join("  ")) ||
    (typeof input.action === "string" && [input.action, input.text].filter(Boolean).join(" ")) ||
    "",
  ).replace(/\s+/g, " ");
}

export function toolLine(name: string, input: Record<string, unknown>) {
  const main =
    (typeof input.path === "string" && input.path) ||
    (typeof input.command === "string" && input.command) ||
    (typeof input.url === "string" && input.url) ||
    (typeof input.name === "string" && input.name) ||
    (typeof input.glob === "string" && [input.glob, input.pattern].filter(Boolean).join("  ")) ||
    (typeof input.action === "string" && [input.action, input.text].filter(Boolean).join(" ")) ||
    JSON.stringify(input);
  return `${ink("■")} ${bold(name)}  ${mute(short(String(main), width() - name.length - 8))}`;
}

export function toolResult(content: string, isError: boolean, decision?: string, ms?: number) {
  const meta = [decision && (POLICY[decision] ?? mute)(decision), ms !== undefined && mute(`${ms}ms`)].filter(Boolean).join(mute(" · "));
  const body = isError ? red(short(content, width() - 20)) : mute(short(content, width() - 20));
  return `${mute("└")} ${body}${meta ? "  " + meta : ""}`;
}

/** The permit slip shown before a tool that asks first: perforated edges, an amber bar, the request. */
export function approvalBox(name: string, input: Record<string, unknown>) {
  const w = Math.min(width(), 96);
  const detail = typeof input.command === "string" ? input.command : typeof input.content === "string" ? input.content : JSON.stringify(input, null, 2);
  const body = detail.split("\n").slice(0, 12).map((l) => (l.length > w - 6 ? l.slice(0, w - 7) + "…" : l));
  const arg = toolArg(input);
  const bar = amber("┃ ");
  return [
    amber("┄".repeat(w)),
    bar + amber("PERMIT · HELD FOR YOU"),
    bar + bold(`Allow ${name}${arg ? ` on ${arg}` : ""}?`),
    ...body.map((l) => bar + mute("  " + l)),
    amber("┄".repeat(w)),
  ].join("\n");
}

export function planBlock(steps: { step: string; status: string }[]) {
  const mark = (s: string) => (s === "done" ? ink("[■]") : s === "in_progress" ? amber("[▸]") : mute("[ ]"));
  return [label("plan"), ...steps.map((s) => ` ${mark(s.status)} ${s.status === "done" ? mute(s.step) : s.step}`)].join("\n");
}

/**
 * Working animations, one per style setting. Each is a short loop of same-width frames, drawn
 * at 8 fps: shred (paper feeding through), ledger (a row of cells filling and emptying),
 * seal (a stamp turning) and minimal (three quiet dots).
 */
export const ANIMATIONS: Record<"shred" | "ledger" | "seal" | "minimal", string[]> = {
  shred: ["▏", "▎", "▍", "▌", "▋", "▊", "▉", "▊", "▋", "▌", "▍", "▎"],
  ledger: ["□□□□", "■□□□", "■■□□", "■■■□", "■■■■", "□■■■", "□□■■", "□□□■"],
  seal: ["◰", "◳", "◲", "◱"],
  minimal: ["·  ", "·· ", "···", " ··", "  ·", "   "],
};

/** A quiet spinner on stderr while waiting for the first token. */
export function spinner(text: string) {
  if (!enabled()) return { stop() {} };
  const frames = ["▏", "▎", "▍", "▌", "▋", "▊", "▉", "▊", "▋", "▌", "▍", "▎"];
  let i = 0;
  const t = setInterval(() => process.stdout.write(`\r${ink(frames[i++ % frames.length])} ${mute(text)}`), 80);
  return {
    stop() {
      clearInterval(t);
      process.stdout.write("\r\x1b[2K");
    },
  };
}

export const fmtTokens = (n?: number) => (n === undefined ? "?" : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** Light inline markdown for finished lines: **bold**, `code`, headings. */
export function mdLine(line: string) {
  if (!enabled()) return line;
  const h = line.match(/^(#{1,3})\s+(.*)$/);
  if (h) return "\n" + bold(ink(h[2]));
  return line.replace(/\*\*([^*]+)\*\*/g, (_, s) => bold(s)).replace(/`([^`]+)`/g, (_, s) => blue(s));
}

/** Wrap plain text to `w` columns on word boundaries; long words are cut. */
export function wrap(text: string, w: number): string[] {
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

/** A markdown table as ruled, aligned columns that fit `w`; the widest column wraps first. */
export function table(rows: string[], w: number): string[] {
  const cells = rows.filter((_, i) => i !== 1).map((r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim().replace(/\*\*|`/g, "")));
  const n = Math.max(...cells.map((r) => r.length));
  const widths = Array.from({ length: n }, (_, c) => Math.max(...cells.map((r) => (r[c] ?? "").length), 3));
  while (widths.reduce((a, b) => a + b, 0) + (n - 1) * 2 > w) {
    const m = widths.indexOf(Math.max(...widths));
    if (widths[m] <= 6) break;
    widths[m]--;
  }
  const out: string[] = [];
  cells.forEach((r, ri) => {
    const wrapped = widths.map((cw, c) => wrap(r[c] ?? "", cw));
    const h = Math.max(...wrapped.map((x) => x.length));
    for (let k = 0; k < h; k++) {
      const line = wrapped.map((x, c) => pad(x[k] ?? "", widths[c])).join("  ");
      out.push(ri === 0 ? bold(line) : line);
    }
    out.push(ri === 0 ? ink("━".repeat(Math.min(w, widths.reduce((a, b) => a + b, 0) + (n - 1) * 2))) : mute("─".repeat(Math.min(w, widths.reduce((a, b) => a + b, 0) + (n - 1) * 2))));
  });
  return out;
}
