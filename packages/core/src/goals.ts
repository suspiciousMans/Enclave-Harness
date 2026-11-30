import type { Tool } from "./tools/builtin.js";
import type { ToolPolicy } from "./template.js";
import type { Message } from "./types.js";

/**
 * Goal mode: the person states an outcome, and the assistant plans it, works through the steps on its own
 * over several rounds, tracks progress, checks its own work before it calls the goal finished, and stops to
 * ask when it is blocked or when an action needs approval.
 *
 * A goal lives on the chat (Session.goal) and is driven by Harness.runGoal, which calls the normal agent loop
 * once per round (so the guard, approvals, audit log and routing all apply as usual) and decides after each
 * round whether to carry on, verify, or stop.
 */
export type GoalStatus = "active" | "done" | "blocked" | "stopped" | "limit";

export interface GoalStep {
  step: string;
  status: "pending" | "in_progress" | "done";
}

export interface GoalCheck {
  at: string;
  ok: boolean;
  /** What the check found: what is missing, or why it passed. */
  text: string;
}

export interface Goal {
  text: string;
  /** How the assistant will know it is done: set by the assistant at the start, shown to the person. */
  criteria: string[];
  status: GoalStatus;
  steps: GoalStep[];
  /** Rounds of work so far, and the most it may take before it stops and asks. */
  round: number;
  maxRounds: number;
  maxMinutes: number;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  /** The assistant's closing summary, when done. */
  summary?: string;
  /** Why it stopped, or the question it needs answered, when blocked. */
  blocker?: string;
  checks: GoalCheck[];
  /** The assistant's pending final report; consumed by the driver. */
  report?: { status: "complete" | "blocked"; summary: string };
}

export const GOAL_LIMITS = { maxRounds: 12, maxMinutes: 45 };

export function newGoal(text: string, o: { maxRounds?: number; maxMinutes?: number } = {}): Goal {
  const now = new Date().toISOString();
  const clamp = (v: unknown, d: number, max: number) => (typeof v === "number" && v >= 1 ? Math.min(Math.floor(v), max) : d);
  return {
    text: text.trim(),
    criteria: [],
    status: "active",
    steps: [],
    round: 0,
    maxRounds: clamp(o.maxRounds, GOAL_LIMITS.maxRounds, 100),
    maxMinutes: clamp(o.maxMinutes, GOAL_LIMITS.maxMinutes, 600),
    startedAt: now,
    updatedAt: now,
    checks: [],
  };
}

/** 0 to 100, from the plan's steps; a finished goal is always 100. */
export function goalProgress(g: Pick<Goal, "steps" | "status">): number {
  if (g.status === "done") return 100;
  if (!g.steps.length) return 0;
  return Math.round((g.steps.filter((s) => s.status === "done").length / g.steps.length) * 100);
}

/** What the assistant is on right now, for the status line. */
export function goalNow(g: Pick<Goal, "steps">): string | undefined {
  return g.steps.find((s) => s.status === "in_progress")?.step ?? g.steps.find((s) => s.status === "pending")?.step;
}

/** The system prompt section for a run that belongs to a goal. */
export function goalPrompt(g: Goal): string {
  return `

<goal_mode>
The person set a goal and wants you to work on it by yourself until it is done, without asking for permission at each step.
Goal: ${g.text}

How to work:
1. First, call goal_criteria once with 2 to 5 short, checkable statements that say what "done" means. Then call update_plan with the steps (3 to 8) and keep it current: one step in_progress at a time, mark each done as you finish it.
2. Work through the steps with your tools. Do not stop to narrate or ask "shall I continue"; just continue. Prefer reading and checking over guessing.
3. Actions that change things (writing files, running commands, sending anything) still need the person's approval and will pause for it. That is expected: ask for what the goal needs, nothing more. Never look for a way around an approval.
4. Before finishing, check your own work against the criteria: re-read the files you wrote, confirm numbers and names against the sources. Only claim what you actually did.
5. When every criterion is met, call goal_report with status "complete" and a summary: what you did, where the results are, anything left undone or uncertain.
6. If you cannot go on without the person (a decision only they can make, missing access or information, or the goal turns out to be impossible), call goal_report with status "blocked" and say exactly what you need.
Rounds so far: ${g.round} of at most ${g.maxRounds}.
</goal_mode>`;
}

/** The first user turn: the visible goal, with the brief hidden. */
export function goalMessage(g: Goal): Message {
  return {
    role: "user",
    content: [
      {
        type: "text",
        hidden: true,
        skill: "goal",
        text: `The user set a goal and wants you to pursue it autonomously (goal mode). Plan it, work through it, check your work, then report with goal_report.\n\nGoal: ${g.text}`,
      },
      { type: "text", text: `/goal ${g.text}` },
    ],
  };
}

/** A hidden turn pushed between rounds so the assistant carries on. */
export function hiddenTurn(text: string): Message {
  return { role: "user", content: [{ type: "text", hidden: true, text }] };
}

export function continueText(g: Goal): string {
  const open = g.steps.filter((s) => s.status !== "done");
  return (
    `[goal] The goal is not finished yet. ${open.length ? `Open steps: ${open.map((s) => s.step).join("; ")}.` : "You have not reported yet."} ` +
    `Carry on with the next step now using your tools. When every criterion is met, call goal_report with status "complete". If you need something from the person, call goal_report with status "blocked".`
  );
}

/** The tools only a goal run has. They change the goal and tell the driver what the assistant concluded. */
export function goalTools(g: Goal, changed: () => void): Tool[] {
  return [
    {
      spec: {
        name: "goal_criteria",
        description: "State what 'done' means for the goal as 2 to 5 short, checkable statements. Call once, at the start.",
        inputSchema: { type: "object", properties: { criteria: { type: "array", items: { type: "string" } } }, required: ["criteria"], additionalProperties: false },
      },
      run: async (input) => {
        g.criteria = (Array.isArray(input.criteria) ? input.criteria : []).map((c) => String(c).trim()).filter(Boolean).slice(0, 8);
        changed();
        return g.criteria.length ? `Criteria saved (${g.criteria.length}). Now make the plan with update_plan.` : "No criteria given. Send a list of short statements.";
      },
    } as Tool,
    {
      spec: {
        name: "goal_report",
        description:
          'End your work on the goal. status "complete": every criterion is met; the summary says what was done and where the results are. status "blocked": you need something from the person; the summary says exactly what.',
        inputSchema: {
          type: "object",
          properties: { status: { type: "string", enum: ["complete", "blocked"] }, summary: { type: "string" } },
          required: ["status", "summary"],
          additionalProperties: false,
        },
      },
      run: async (input) => {
        const status = input.status === "blocked" ? "blocked" : "complete";
        g.report = { status, summary: String(input.summary ?? "").trim() };
        return status === "complete" ? "Report received. It will be checked against the criteria." : "Report received. The person will be asked.";
      },
    } as Tool,
  ];
}

/** Tools that act on the outside world by name: in goal mode these always ask, whatever the template says. */
const RISKY = /(^|_)(delete|remove|send|reply|forward|post|publish|pay|purchase|transfer|drop|move|rename|overwrite|create_event|cancel)(_|$)/i;

export function goalToolPolicy(name: string, policy: ToolPolicy): ToolPolicy {
  return policy === "allow" && RISKY.test(name) ? "ask" : policy;
}
