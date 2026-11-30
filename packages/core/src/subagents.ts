/**
 * Subagents: short-lived helpers the main assistant starts for a self-contained piece of work. Each has its
 * own context (it never sees the chat), a narrower set of tools, and its own limits. Only its final report
 * comes back, so a broad search or a long read does not fill the main conversation.
 *
 * Safety holds whatever the model asks for: a subagent gets at most the tools, and at most the permission
 * level, of the run that started it; the guard runs inside it; every "ask" tool still asks the person.
 */

export interface SubagentSettings {
  /** Let the assistant start subagents (default on). */
  enabled?: boolean;
  /** How many run at the same time. */
  maxParallel?: number;
  /** How many one request may start in all. */
  maxPerRun?: number;
  /** How many levels deep: 1 means subagents cannot start subagents. */
  maxDepth?: number;
  /** Per subagent: model turns, minutes, and dollars (cloud models). */
  maxTurns?: number;
  maxMinutes?: number;
  maxCostUsd?: number;
  /** Dollars all subagents of one request may cost together (cloud models). */
  maxTotalCostUsd?: number;
}

export const SUBAGENT_DEFAULTS: Required<SubagentSettings> = {
  enabled: true,
  maxParallel: 3,
  maxPerRun: 8,
  maxDepth: 1,
  maxTurns: 20,
  maxMinutes: 10,
  maxCostUsd: 1,
  maxTotalCostUsd: 5,
};

const RANGES: Record<Exclude<keyof SubagentSettings, "enabled">, [number, number]> = {
  maxParallel: [1, 8],
  maxPerRun: [1, 40],
  maxDepth: [1, 2],
  maxTurns: [1, 100],
  maxMinutes: [0.5, 120],
  maxCostUsd: [0.01, 1000],
  maxTotalCostUsd: [0.01, 10000],
};

/** Settings with defaults filled in and every number held inside its range. */
export function resolveSubagentSettings(...layers: (SubagentSettings | undefined)[]): Required<SubagentSettings> {
  const out = { ...SUBAGENT_DEFAULTS };
  for (const l of layers) {
    if (!l) continue;
    if (typeof l.enabled === "boolean") out.enabled = l.enabled;
    for (const [k, [lo, hi]] of Object.entries(RANGES) as [keyof typeof RANGES, [number, number]][]) {
      const v = l[k];
      if (typeof v === "number" && isFinite(v)) out[k] = Math.min(hi, Math.max(lo, v));
    }
  }
  out.maxParallel = Math.round(out.maxParallel);
  out.maxPerRun = Math.round(out.maxPerRun);
  out.maxDepth = Math.round(out.maxDepth);
  out.maxTurns = Math.round(out.maxTurns);
  return out;
}

/** Keeps only valid fields of settings read from a file or the app. */
export function cleanSubagentSettings(raw: unknown): SubagentSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const out: SubagentSettings = {};
  if (typeof r.enabled === "boolean") out.enabled = r.enabled;
  for (const k of Object.keys(RANGES) as (keyof typeof RANGES)[]) if (typeof r[k] === "number" && isFinite(r[k] as number)) out[k] = r[k] as number;
  return out;
}

export type SubagentKind = "explore" | "research" | "review" | "general";

export interface SubagentType {
  id: SubagentKind;
  label: string;
  /** One line for the tool description and the app. */
  summary: string;
  /** Tools it may have (when the run has them). Undefined: every tool the caller has, minus the ones below. */
  tools?: string[];
  /** Instructions added to its system prompt. */
  brief: string;
}

const READ = ["read_file", "list_dir", "search_files", "search_documents", "project_files"];

export const SUBAGENT_TYPES: SubagentType[] = [
  {
    id: "explore",
    label: "Explore",
    summary: "read-only search through files and documents; returns what it found and where",
    tools: READ,
    brief: "You search and read. You cannot change anything. Search widely first (search_files, search_documents, list_dir), then read what matters. Report what you found with file paths (and line numbers or pages where you have them), quoting short key passages. Say plainly what you looked for and did not find.",
  },
  {
    id: "research",
    label: "Research",
    summary: "read-only digging through files plus web pages; returns a sourced summary",
    tools: [...READ, "fetch_url"],
    brief: "You research a question. You cannot change anything. Gather facts from the workspace and, where the task needs it, web pages (fetch_url). Cite the file or URL for every fact, separate what the sources say from your own inference, and say when sources disagree or something is missing.",
  },
  {
    id: "review",
    label: "Review",
    summary: "read-only second pair of eyes on finished work, a draft or a change; returns problems ranked by importance",
    tools: READ,
    brief: "You review work critically, with fresh eyes. You cannot change anything. Check the work against what was asked, look for mistakes, gaps, risks and things that do not match the sources, and verify claims by reading the files. Return a ranked list of problems (most serious first), each with where it is and a suggested fix. If you find nothing wrong, say so and what you checked.",
  },
  {
    id: "general",
    label: "General",
    summary: "a full helper with the same tools and permissions as you; use for a self-contained job that needs more than reading",
    brief: "You carry out one self-contained job from start to finish with the tools you have. Stay inside the task: do not start other work. If a tool asks the person for permission, wait for the answer.",
  },
];

/** Tools a general subagent never gets: they belong to the main conversation. */
export const MAIN_ONLY_TOOLS = new Set(["memory", "save_skill", "update_plan", "spawn_subagent", "call_agent", "artifact"]);

export const subagentType = (id: string) => SUBAGENT_TYPES.find((t) => t.id === id);

/** What the main assistant is told, in its system prompt, about when and how to use subagents. */
export function subagentGuidance(s: Required<SubagentSettings>, agents: { id: string; name: string; role?: string }[] = []): string {
  const custom = agents.length ? `\nYour saved agents can also be subagents, as "agent:<id>": ${agents.map((a) => `${a.id} (${a.name}${a.role ? `: ${a.role}` : ""})`).join("; ")}.` : "";
  return `

<subagents>
You can start subagents with spawn_subagent. A subagent works alone on one task in its own fresh context and sends back only a short report, so the work stays out of this conversation. Decide for yourself whether to use them; the person does not need to ask.

Start subagents when:
- The task is a broad search or survey (many files, documents or sources) and you would otherwise read a lot just to keep a little. Use "explore" or "research".
- The task splits into two or more independent parts (different folders, topics, documents, questions). Start them all in the same turn so they run in parallel, at most ${s.maxParallel} at once.
- Finished or drafted work needs a check by someone who did not write it. Use "review".
- A long, self-contained job would flood this conversation with detail you will not need again.

Do the work yourself when:
- One or two tool calls would answer it (reading a named file, a single search).
- The next step depends on the result of the previous one, so nothing can run in parallel.
- It needs this conversation's context, a question to the person, or their decision.
- Two jobs would change the same file. Never let parallel subagents write to the same place.

When you start one:
- It cannot see this chat. Write a complete brief: the goal, where to look, what you already know, and what to return (format and length). Ask for file paths and quotes, not full file contents.
- Use the narrowest type that fits; read-only types cannot change anything. Prefer them over "general".
- Do not start the same task twice, and do not start subagents for trivial work. You may start at most ${s.maxPerRun} in one request. Subagents ${s.maxDepth > 1 ? `can start subagents at most ${s.maxDepth} levels deep` : "cannot start subagents of their own"}.

When reports come back:
- You are responsible for the answer. Check anything important or surprising against the files before you rely on it, and say when a subagent found nothing or was stopped.
- Combine the reports into one clear answer for the person; do not paste them through unchanged.
- If a subagent failed or was stopped, either do that part yourself or tell the person what is missing.${custom}
</subagents>`;
}

/** The tool description for spawn_subagent. */
export function spawnToolDescription(s: Required<SubagentSettings>): string {
  return `Start a subagent: a helper that works alone on one self-contained task in its own fresh context and returns only a short report. Use it to keep broad searches and long reads out of this conversation, to run independent tasks in parallel (call this tool several times in the same turn; up to ${s.maxParallel} run at once), or to get a second opinion on finished work. Do not use it for something one or two tool calls can do, for steps that depend on each other, or for anything that needs this conversation or the person's input. The subagent cannot see this chat: put everything it needs in "task". Types: ${SUBAGENT_TYPES.map((t) => `${t.id} (${t.summary})`).join("; ")}. At most ${s.maxPerRun} per request.`;
}

/** What one run's subagents share: how many were started, how many are running, and what they cost. */
export interface SubagentBudget {
  started: number;
  active: number;
  spent: number;
  waiting: (() => void)[];
}

export const newBudget = (): SubagentBudget => ({ started: 0, active: 0, spent: 0, waiting: [] });

/** Waits for a free slot (at most maxParallel at once); gives it up when the run is stopped. */
export async function acquireSlot(b: SubagentBudget, max: number, signal?: AbortSignal): Promise<() => void> {
  while (b.active >= max) {
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        b.waiting = b.waiting.filter((w) => w !== done);
        reject(new Error("Stopped"));
      };
      if (signal?.aborted) return onAbort();
      b.waiting.push(done);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  b.active++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    b.active--;
    b.waiting.shift()?.();
  };
}

/** The report a subagent returns, cut to a size that will not fill the main context. */
export function clipReport(text: string, max = 12_000): string {
  const t = text.trim();
  return t.length > max ? t.slice(0, max) + `\n… [report cut: ${t.length - max} more characters]` : t;
}
