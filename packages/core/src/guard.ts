import fs from "node:fs";
import path from "node:path";
import type { ToolSpec } from "./types.js";

/**
 * The guard watches a run and puts the model back on track when it goes wrong, using cheap checks
 * only (no extra model calls), so it costs nothing on small local models:
 *
 *   unknown_tool      a tool that does not exist: blocked, with the closest real names
 *   bad_args          missing or wrong-type arguments: blocked, with what the tool expects
 *   missing_file      a path that does not exist: the error lists files with similar names
 *   repeat            the same call again with the same result: noted the 2nd time, blocked the 3rd
 *   stalled           a run of failures in a row: told to stop and change approach
 *   unsupported_claim the answer says it saved or created a file that was never written
 *   runaway_text      the reply repeats the same text over and over: cut off and told to answer
 *   wrap_up           too many corrections: tools are taken away and it must answer with what it has
 *
 * Every correction is shown to the person (a "guard" event) and sent to the model as plain text.
 */
export type GuardKind = "unknown_tool" | "bad_args" | "missing_file" | "repeat" | "stalled" | "unsupported_claim" | "runaway_text" | "wrap_up";

export interface GuardSettings {
  /** Default on. */
  enabled?: boolean;
  /** How many corrections before tools are taken away and the model must answer. Default 4. */
  maxNudges?: number;
}

export interface GuardNote {
  kind: GuardKind;
  /** Short, for the person. */
  text: string;
  /** What the model is told. */
  hint: string;
}

const WRITE_TOOLS = new Set(["write_file", "edit_file"]);
const PATH_TOOLS = new Set(["read_file", "edit_file", "list_dir"]);
const FILE_EXT = "md|txt|csv|tsv|json|ya?ml|toml|xml|html?|css|js|mjs|ts|tsx|jsx|py|rb|go|rs|java|kt|swift|c|h|cpp|cs|php|sh|ps1|sql|ipynb|docx?|xlsx?|pptx?|pdf|odt|ods|png|jpe?g|svg|log|ini|cfg|env";
const CLAIM = new RegExp(String.raw`\b(?:created|saved|wrote|written|updated|added|generated|exported|edited|modified|put)\b[^.\n]{0,80}?[\`'"*]?((?:[\w.-]+[\\/])*[\w.-]+\.(?:${FILE_EXT}))\b`, "gi");

/** Stable text for an input object, so the same call always compares equal. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

/** Edit distance, capped so long strings stay cheap. */
export function distance(a: string, b: string): number {
  a = a.toLowerCase().slice(0, 64);
  b = b.toLowerCase().slice(0, 64);
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length];
}

export function closest(name: string, options: string[], n = 3): string[] {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const key = norm(name);
  return options
    .map((o) => ({ o, d: norm(o).includes(key) || key.includes(norm(o)) ? 0 : distance(key, norm(o)) }))
    .filter((x) => x.d <= Math.max(3, Math.floor(key.length / 2)))
    .sort((a, b) => a.d - b.d)
    .slice(0, n)
    .map((x) => x.o);
}

/** Workspace files with a name like this one (bounded walk; skips dependency and VCS folders). */
export function similarFiles(workspace: string, wanted: string, limit = 5): string[] {
  const base = path.basename(wanted).toLowerCase();
  const stem = base.replace(/\.[^.]+$/, "");
  // Words of four letters or more ("budget" in "budget_v2.md") also count as a likeness.
  const words = stem.split(/[^a-z]+/).filter((w) => w.length >= 4);
  const found: { rel: string; d: number }[] = [];
  const skip = new Set(["node_modules", ".git", "dist", "build", "target", ".venv", "__pycache__"]);
  const stack = [""];
  let seen = 0;
  while (stack.length && seen < 3000) {
    const rel = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(workspace, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (seen++ >= 3000) break;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!skip.has(e.name) && !e.name.startsWith(".")) stack.push(r);
        continue;
      }
      const n = e.name.toLowerCase();
      const d = n === base ? 0 : n.includes(stem) || stem.includes(n.replace(/\.[^.]+$/, "")) ? 1 : words.some((w) => n.includes(w)) ? 2 : distance(n, base);
      if (d <= Math.max(2, Math.floor(base.length / 3))) found.push({ rel: r, d });
    }
  }
  return found
    .sort((a, b) => a.d - b.d || a.rel.length - b.rel.length)
    .slice(0, limit)
    .map((f) => f.rel);
}

/** Problems with arguments against a tool's JSON schema: required fields and basic types only. */
export function checkArgs(spec: ToolSpec, input: Record<string, unknown>): string[] {
  const s = spec.inputSchema as { properties?: Record<string, { type?: string | string[] }>; required?: string[]; additionalProperties?: boolean };
  const out: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return ["the arguments must be an object"];
  if (typeof input._invalid_json === "string") return [`the arguments were not valid JSON (${input._invalid_json.slice(0, 80)})`];
  for (const r of s.required ?? []) if (input[r] === undefined || input[r] === null || input[r] === "") out.push(`"${r}" is required`);
  for (const [k, v] of Object.entries(input)) {
    const p = s.properties?.[k];
    if (!p) {
      if (s.additionalProperties === false) out.push(`"${k}" is not an argument of ${spec.name}`);
      continue;
    }
    const types = Array.isArray(p.type) ? p.type : p.type ? [p.type] : [];
    if (!types.length || v === undefined || v === null) continue;
    const actual = Array.isArray(v) ? "array" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : typeof v;
    const ok = types.some((t) => t === actual || (t === "number" && actual === "integer"));
    if (!ok) out.push(`"${k}" should be ${types.join(" or ")}, not ${actual}`);
  }
  return out;
}

function usage(spec: ToolSpec): string {
  const s = spec.inputSchema as { properties?: Record<string, { type?: string }>; required?: string[] };
  const req = new Set(s.required ?? []);
  const args = Object.entries(s.properties ?? {}).map(([k, v]) => `${k}${req.has(k) ? "" : "?"}: ${v.type ?? "any"}`);
  return `${spec.name}({ ${args.join(", ")} })`;
}

/**
 * Text that has fallen into a loop: the tail is one chunk repeated at least `times` times.
 * Small models do this ("the the the", or a whole paragraph over and over).
 */
export function runawayRepeat(text: string, times = 4): string | undefined {
  const tail = text.slice(-1600);
  for (let p = 8; p <= 300; p++) {
    // Short units must repeat for a long stretch: table rules, dividers, HTML rows and CSV lines repeat legitimately.
    const need = Math.max(times, times > 2 ? Math.ceil(240 / p) : times);
    if (p * need > tail.length) break;
    const unit = tail.slice(-p);
    // A loop says something: a unit with no letters or digits (----, ====, |   |) is formatting.
    if ((unit.match(/[\p{L}\p{N}]/gu) ?? []).length < 3) continue;
    let ok = true;
    for (let k = 2; k <= need && ok; k++) ok = tail.slice(-p * k, -p * (k - 1)) === unit;
    if (ok) return unit;
  }
  return undefined;
}

export class Guard {
  readonly enabled: boolean;
  private maxNudges: number;
  private nudges = 0;
  private calls = new Map<string, { count: number; result?: string }>();
  private failStreak = 0;
  private written = new Set<string>();
  private touched = new Set<string>();
  private text = "";
  private lastCheck = 0;
  private claimChecked = false;
  /** Set once the model has had too many corrections; the next turn gets no tools. */
  wrapUp = false;
  readonly notes: GuardNote[] = [];

  constructor(
    private workspace: string,
    private specs: ToolSpec[],
    settings: GuardSettings = {},
  ) {
    this.enabled = settings.enabled !== false;
    this.maxNudges = Math.max(1, settings.maxNudges ?? 4);
  }

  private note(kind: GuardKind, text: string, hint: string): GuardNote {
    const n = { kind, text, hint };
    this.notes.push(n);
    if (kind !== "missing_file" && ++this.nudges >= this.maxNudges && !this.wrapUp) this.wrapUp = true;
    return n;
  }

  /** Before a tool runs. A returned note means: do not run it, send the hint back as the error. */
  beforeCall(name: string, input: Record<string, unknown>): GuardNote | undefined {
    if (!this.enabled) return;
    const spec = this.specs.find((s) => s.name === name);
    if (!spec) {
      const near = closest(name, this.specs.map((s) => s.name));
      return this.note(
        "unknown_tool",
        `Called a tool that does not exist (${name}).`,
        `There is no tool called "${name}".${near.length ? ` Did you mean ${near.map((n) => `"${n}"`).join(" or ")}?` : ""} Available tools: ${this.specs.map((s) => s.name).join(", ")}. Only call tools from this list.`,
      );
    }
    const bad = checkArgs(spec, input);
    if (bad.length) return this.note("bad_args", `Called ${name} with wrong arguments.`, `${name} was not run: ${bad.join("; ")}. Call it as ${usage(spec)}.`);
    const key = `${name}:${stableJson(input)}`;
    const prev = this.calls.get(key);
    if (prev && prev.count >= 2 && prev.result !== undefined) {
      prev.count++;
      return this.note(
        "repeat",
        `Tried ${name} a ${ordinal(prev.count)} time with the same input; skipped it.`,
        `You already called ${name} with exactly these arguments ${prev.count - 1} times and got the same result each time. It was not run again. Do not repeat it: use the result you have (${preview(prev.result)}), try a different approach, or give your answer.`,
      );
    }
    return undefined;
  }

  /** After a tool ran. Returns the content to give the model (possibly with a note added). */
  afterResult(name: string, input: Record<string, unknown>, content: string, isError: boolean): { content: string; note?: GuardNote } {
    if (!this.enabled) return { content };
    const p = typeof input.path === "string" ? input.path : undefined;
    if (p) this.touched.add(norm(p));
    if (!isError && p && WRITE_TOOLS.has(name)) this.written.add(norm(p));
    this.failStreak = isError ? this.failStreak + 1 : 0;

    const key = `${name}:${stableJson(input)}`;
    const prev = this.calls.get(key);
    const same = prev?.result === content;
    this.calls.set(key, { count: (same ? prev!.count : 0) + 1, result: content });

    let note: GuardNote | undefined;
    if (isError && p && PATH_TOOLS.has(name) && /ENOENT|no such file|not found|does not exist/i.test(content)) {
      const near = similarFiles(this.workspace, p);
      note = this.note(
        "missing_file",
        `${p} does not exist.`,
        near.length ? `There is no file at ${p}. Files with similar names: ${near.join(", ")}. Use one of these, or list_dir to look, rather than guessing a path.` : `There is no file at ${p}, and nothing with a similar name. Use list_dir or search_files to find what exists rather than guessing a path.`,
      );
    } else if (same && !isError) {
      note = { kind: "repeat", text: `Repeated ${name} with the same result.`, hint: `Note: this is the same call and the same result as before. Do not call it again with these arguments.` };
      this.notes.push(note);
    }
    return { content: note ? `${content}\n\n[guard] ${note.hint}` : content, note };
  }

  /** After a turn's tools: a run of failures means the approach is not working. */
  afterTurn(): GuardNote | undefined {
    if (!this.enabled || this.failStreak < 4) return;
    this.failStreak = 0;
    return this.note("stalled", "Several tool calls failed in a row.", "The last several tool calls all failed. Stop and rethink: re-read the errors, check what exists (list_dir, search_files), and try a different approach. If something is blocking you, say what it is.");
  }

  /** The text streaming in; returns a note when it has fallen into a loop. Checked every 200 characters. */
  feed(delta: string): GuardNote | undefined {
    if (!this.enabled) return;
    this.text += delta;
    if (this.text.length - this.lastCheck < 200) return;
    this.lastCheck = this.text.length;
    const unit = runawayRepeat(this.text);
    if (!unit) return;
    return this.note("runaway_text", "The reply started repeating itself; cut it off.", `Your last reply got stuck repeating "${unit.trim().slice(0, 80)}". It was cut off. Do not repeat text. Continue from where it was useful and finish briefly.`);
  }

  /** The reply text so far this turn, with the repeated tail removed. */
  takeText(): string {
    let t = this.text;
    let unit: string | undefined;
    while ((unit = runawayRepeat(t, 2))) t = t.slice(0, -unit.length);
    this.text = "";
    this.lastCheck = 0;
    return t;
  }

  resetTurn() {
    this.text = "";
    this.lastCheck = 0;
  }

  /** The final answer: files it says it saved must have been written (or already exist). Checked once per run. */
  checkAnswer(answer: string): GuardNote | undefined {
    if (!this.enabled || this.claimChecked) return;
    const claimed = new Set<string>();
    for (const m of answer.matchAll(CLAIM)) claimed.add(m[1]);
    const missing = [...claimed].filter((f) => {
      const n = norm(f);
      if ([...this.written].some((w) => w === n || w.endsWith(`/${n}`) || n.endsWith(`/${w}`))) return false;
      if (/^https?:/i.test(f)) return false;
      try {
        return !fs.existsSync(path.resolve(this.workspace, f)) && !similarFiles(this.workspace, f, 1).some((s) => path.basename(s).toLowerCase() === path.basename(f).toLowerCase());
      } catch {
        return true;
      }
    });
    if (!missing.length) return;
    this.claimChecked = true;
    return this.note(
      "unsupported_claim",
      `Said it saved ${missing.join(", ")}, but no such file was written.`,
      `Your answer says ${missing.join(", ")} ${missing.length > 1 ? "were" : "was"} created or saved, but no tool wrote ${missing.length > 1 ? "them" : "it"} and ${missing.length > 1 ? "they do" : "it does"} not exist. Either write the file now with write_file, or correct your answer so it only claims what was actually done.`,
    );
  }

  /** What the model is told when it must stop using tools. */
  static wrapUpHint = "You have been corrected several times in this task. Stop using tools now. Give your best answer from what you already have, and say plainly what you could not do or check.";
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
const preview = (s: string) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 160 ? `${t.slice(0, 160)}…` : t || "empty";
};
const ordinal = (n: number) => (n === 2 ? "2nd" : n === 3 ? "3rd" : `${n}th`);
