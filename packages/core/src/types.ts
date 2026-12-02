import type { ArtifactSummary } from "./artifacts.js";
import type { ProposedChange } from "./changes.js";
/** Provider-neutral conversation model shared by every provider, the CLI and the GUI. */

/** `hidden` text goes to the model but not the transcript view (e.g. the instructions of a /skill command). */
export type TextPart = { type: "text"; text: string; hidden?: boolean; skill?: string; files?: string[] };
export type ToolCallPart = { type: "tool_call"; id: string; name: string; input: Record<string, unknown> };
export type ToolResultPart = { type: "tool_result"; id: string; content: string; isError?: boolean };
/** An image the user attached, by workspace path; the harness reads it into `data` just before a model call. */
export type ImagePart = { type: "image"; path: string; mediaType: string; data?: string };
export type Part = TextPart | ToolCallPart | ToolResultPart | ImagePart;

export interface Message {
  role: "user" | "assistant";
  content: Part[];
  /**
   * Provider-native content for assistant turns (e.g. Anthropic thinking blocks),
   * replayed unchanged when the same provider continues the conversation.
   */
  native?: { provider: string; model: string; content: unknown };
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "error";

export interface ModelTurn {
  message: Message;
  stopReason: StopReason;
  usage?: { inputTokens?: number; outputTokens?: number };
}

/** Events streamed from a provider while it generates one turn. */
export type StreamEvent = { type: "text_delta"; text: string } | { type: "thinking_delta"; text: string };

export interface GenerateRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  maxTokens?: number;
  /** How hard the model should think. Undefined leaves the provider's default. */
  thinking?: ThinkingLevel;
  signal?: AbortSignal;
  onEvent?: (e: StreamEvent) => void;
}

export type SubagentStatus = "done" | "stopped" | "error" | "limit";

export type ThinkingLevel = "off" | "low" | "medium" | "high" | "max";
export const THINKING_LEVELS: ThinkingLevel[] = ["off", "low", "medium", "high", "max"];
export const isThinkingLevel = (x: unknown): x is ThinkingLevel => THINKING_LEVELS.includes(x as ThinkingLevel);

export interface Provider {
  readonly id: string;
  generate(req: GenerateRequest): Promise<ModelTurn>;
  listModels?(): Promise<string[]>;
}

/** Events the agent loop emits to the CLI/GUI. */
export type AgentEvent =
  | { type: "turn_start" }
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  /** Something the person should know mid-run (a fallback model took over). */
  | { type: "notice"; text: string }
  /** The guard caught a loop or a made-up tool, file or claim, and corrected the model. */
  | { type: "guard"; kind: import("./guard.js").GuardKind; text: string }
  /** A custom agent handed work to another agent. */
  | { type: "agent_call"; agent: string; name: string; phase: "start" | "end" }
  /** A subagent started, made progress or finished. `id` is the id of the spawn_subagent call that started it. */
  | {
      type: "subagent";
      id: string;
      phase: "start" | "progress" | "end";
      kind?: string;
      label?: string;
      task?: string;
      /** Waiting for a free slot, or running. */
      queued?: boolean;
      turns?: number;
      status?: SubagentStatus;
      ms?: number;
    }
  /** Tool events from inside a subagent carry `sub`: the id of its spawn_subagent call. */
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown>; sub?: string }
  | { type: "approval_required"; id: string; name: string; input: Record<string, unknown>; change?: ProposedChange; sub?: string }
  | { type: "tool_result"; id: string; name: string; content: string; isError: boolean; sub?: string }
  | { type: "message"; message: Message }
  | { type: "artifact"; artifact: ArtifactSummary }
  /** Goal mode: the goal changed (plan, round, status). */
  | { type: "goal"; goal: import("./goals.js").Goal }
  | { type: "plan"; steps: { step: string; status: "pending" | "in_progress" | "done" }[] }
  /** Plan mode: a plan was submitted and is waiting for review. */
  | { type: "plan_ready"; plan: import("./plans.js").PlanDraft }
  /** A lifecycle hook started or finished. */
  | {
      type: "hook";
      event: import("./hooks.js").HookEvent;
      phase: "start" | "end";
      ok?: boolean;
      decision?: import("./hooks.js").HookDecision;
      reason?: string;
      ms?: number;
      tool?: string;
    }
  /** Older turns were folded into a summary for the model; the transcript is unchanged. */
  | { type: "compaction"; from: number; to: number; tokensBefore: number; tokensAfter: number; summary?: string }
  /** Usage from a subagent or called agent carries `sub`, so it counts cost but not the parent chat's context. */
  | { type: "usage"; inputTokens?: number; outputTokens?: number; sub?: string }
  | { type: "done"; stopReason: StopReason }
  | { type: "error"; error: string };
