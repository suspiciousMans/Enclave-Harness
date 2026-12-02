import type { GoalStep } from "./goals.js";
import type { Tool } from "./tools/builtin.js";
import type { ToolPolicy } from "./template.js";

/** Plan mode: research read-only, produce a reviewable plan, and only build after approval. */
export type PlanStatus = "drafting" | "review" | "approved";

export interface PlanDraft {
  /** The user's request. */
  goal: string;
  /** Context / Approach / Files / Risks / Verification. */
  markdown: string;
  steps: GoalStep[];
  status: PlanStatus;
  createdAt: string;
  /** Index of the user message that started planning; rewinding to or before it drops the plan. */
  createdMsg?: number;
  approvedAt?: string;
  /** Index of the message that started implementation; rewinding before it returns the plan to review. */
  approvedMsg?: number;
  /** The artifact that holds each revision, when the chat has one. */
  artifactId?: string;
}

export function newPlan(goal: string): PlanDraft {
  return {
    goal: goal.trim(),
    markdown: "",
    steps: [],
    status: "drafting",
    createdAt: new Date().toISOString(),
  };
}

/**
 * The plan after cutting the chat at `keep`: gone when its own request is gone,
 * and back to review when the approval is gone but the plan request survives.
 */
export function planAtCut(plan: PlanDraft | undefined, keep: number): PlanDraft | undefined {
  if (!plan) return plan;
  const born = plan.createdMsg;
  if (born === undefined ? keep === 0 : keep <= born) return undefined;
  if (plan.status === "approved" && plan.approvedMsg !== undefined && keep <= plan.approvedMsg) {
    return { ...plan, status: "review", approvedAt: undefined, approvedMsg: undefined };
  }
  return plan;
}

/**
 * Plan mode is an allowlist, not a list of known bad names: an unknown MCP or connector tool
 * could write, send or delete under a name nobody anticipated. Only tools that read the
 * workspace or the web, plus the plan checklist itself, may run before approval.
 */
export const PLAN_READ_ONLY_TOOLS = new Set([
  "read_file",
  "list_dir",
  "search_files",
  "search_documents",
  "fetch_url",
  "analyze_data",
  "load_skill",
  "project_files",
  "agent_knowledge",
  "email_read",
  "email_search",
  "email_folders",
  "calendar_events",
  "calendar_free_time",
  "drive_list",
  "drive_read",
  "drive_search",
  "update_plan",
  "submit_plan",
  "browser_open",
  "browser_back",
  "browser_read",
  "browser_scroll",
]);

/** Why plan mode refuses this tool, or undefined when it may run. */
export function planDenial(name: string, policy: ToolPolicy): string | undefined {
  if (policy !== "allow") return `Plan mode: research only. "${name}" is not available until the plan is approved. Put what you would do in the plan.`;
  if (!PLAN_READ_ONLY_TOOLS.has(name)) return `Plan mode: research only. Put this in the plan instead of running "${name}".`;
  return undefined;
}

export function planPrompt(goal: string): string {
  return `\n\n<plan_mode>\nThe user asked for a plan before any work, and this run is read-only. Do not change anything: no shell, no writes, no external actions. Tools that would change something are refused.\n\nGoal: ${goal}\n\n1. Research the workspace first with read-only tools. Ask at most one clarifying question if you are truly blocked.\n2. Produce 3 to 8 concrete steps.\n3. Write a plan with these sections: Context, Approach, Files, Risks, Verification.\n4. Call submit_plan exactly once with the markdown and the steps, then stop. The person will review it, and only after they approve will you implement it.\n</plan_mode>`;
}

export function approvedPlanPrompt(plan: PlanDraft): string {
  const steps = plan.steps.map((s, i) => `${i + 1}. [${s.status}] ${s.step}`).join("\n");
  return `\n\n<approved_plan>\nThe person approved this plan. Implement it, keep the steps current with update_plan, and stop to ask if it turns out to be wrong.\n\nGoal: ${plan.goal}\n\n${plan.markdown}\n\nSteps:\n${steps || "(no steps)"}\n</approved_plan>`;
}

export interface ParsedPlan {
  markdown: string;
  steps: GoalStep[];
}

/** Validate submit_plan's input into a plan revision. */
export function parsePlanInput(input: Record<string, unknown>): ParsedPlan {
  const markdown = typeof input.markdown === "string" ? input.markdown.trim() : "";
  if (markdown.length < 20) throw new Error("markdown must be the full plan (Context, Approach, Files, Risks, Verification).");
  const raw = Array.isArray(input.steps) ? input.steps : [];
  const steps: GoalStep[] = raw.flatMap((s): GoalStep[] =>
    typeof s === "string" && s.trim() ? [{ step: s.trim(), status: "pending" }] : [],
  );
  if (!steps.length) throw new Error("steps must be a list of 3 to 8 short steps.");
  if (steps.length > 12) throw new Error("use at most 12 steps; group related work.");
  return { markdown, steps };
}

/** The submit_plan tool. The callback stores the plan and returns what the model should see next. */
export function submitPlanTool(submit: (plan: ParsedPlan) => Promise<string> | string): Tool {
  return {
    spec: {
      name: "submit_plan",
      description:
        "Submit the plan for the person to review. Call this exactly once, after researching, when the plan is complete. The run ends immediately after it; do not call other tools in the same turn.",
      inputSchema: {
        type: "object",
        properties: {
          markdown: {
            type: "string",
            description: "The full plan as Markdown, with sections: Context, Approach, Files, Risks, Verification.",
          },
          steps: {
            type: "array",
            items: { type: "string" },
            description: "3 to 8 short, concrete steps the implementation will take, in order.",
          },
        },
        required: ["markdown", "steps"],
        additionalProperties: false,
      },
    },
    run: async (input) => submit(parsePlanInput(input)),
  };
}
