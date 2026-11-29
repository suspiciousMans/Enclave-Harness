import Anthropic from "@anthropic-ai/sdk";
import type { GenerateRequest, Message, ModelTurn, Part, Provider, StopReason } from "../types.js";

export interface AnthropicOptions {
  apiKey?: string;
  baseURL?: string;
  /** low | medium | high | xhigh | max */
  effort?: string;
  /** Use server-side refusal fallbacks (on by default for models that support them). */
  fallbacks?: boolean;
}

const FALLBACK_MODELS = new Set(["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"]);

export class AnthropicProvider implements Provider {
  readonly id: string;
  private client: Anthropic;

  constructor(id: string, private opts: AnthropicOptions = {}) {
    this.id = id;
    this.client = new Anthropic({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  }

  async listModels(): Promise<string[]> {
    const out: string[] = [];
    for await (const m of this.client.models.list()) out.push(m.id);
    return out;
  }

  async generate(req: GenerateRequest): Promise<ModelTurn> {
    const useFallbacks = (this.opts.fallbacks ?? true) && FALLBACK_MODELS.has(req.model);
    const params: Record<string, unknown> = {
      model: req.model,
      max_tokens: req.maxTokens ?? 64000,
      system: req.system,
      messages: toAnthropic(req.messages, this.id),
      tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })),
      thinking: req.thinking === "off" ? { type: "disabled" } : { type: "adaptive", display: "summarized" },
      ...(req.thinking && req.thinking !== "off" ? { output_config: { effort: req.thinking } } : this.opts.effort && req.thinking !== "off" ? { output_config: { effort: this.opts.effort } } : {}),
      ...(useFallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {}),
    };
    if (!req.tools.length) delete params.tools;

    // The beta endpoint accepts the same body plus `betas`/`fallbacks`.
    const stream = (useFallbacks
      ? this.client.beta.messages.stream(params as never, { signal: req.signal })
      : this.client.messages.stream(params as never, { signal: req.signal })) as unknown as AsyncIterable<any> & {
      finalMessage(): Promise<any>;
    };

    for await (const event of stream) {
      if (event.type === "content_block_delta") {
        if (event.delta.type === "text_delta") req.onEvent?.({ type: "text_delta", text: event.delta.text });
        else if (event.delta.type === "thinking_delta") req.onEvent?.({ type: "thinking_delta", text: event.delta.thinking });
      }
    }
    const final = await stream.finalMessage();

    const parts: Part[] = [];
    for (const block of final.content as any[]) {
      if (block.type === "text") parts.push({ type: "text", text: block.text });
      else if (block.type === "tool_use") parts.push({ type: "tool_call", id: block.id, name: block.name, input: block.input ?? {} });
    }
    const stopMap: Record<string, StopReason> = {
      end_turn: "end_turn",
      stop_sequence: "end_turn",
      tool_use: "tool_use",
      max_tokens: "max_tokens",
      refusal: "refusal",
      pause_turn: "end_turn",
    };
    return {
      message: { role: "assistant", content: parts, native: { provider: this.id, model: final.model ?? req.model, content: final.content } },
      stopReason: stopMap[final.stop_reason] ?? "end_turn",
      usage: { inputTokens: final.usage?.input_tokens, outputTokens: final.usage?.output_tokens },
    };
  }
}

function toAnthropic(messages: Message[], providerId: string): unknown[] {
  return messages.map((m) => {
    // Replay native assistant content unchanged (keeps thinking blocks valid). The API
    // drops blocks the current model cannot read, so a model switch is safe too.
    if (m.role === "assistant" && m.native?.provider === providerId) {
      return { role: "assistant", content: m.native.content };
    }
    const content = m.content.map((p) => {
      switch (p.type) {
        case "text":
          return { type: "text", text: p.text };
        case "tool_call":
          return { type: "tool_use", id: p.id, name: p.name, input: p.input };
        case "tool_result":
          return { type: "tool_result", tool_use_id: p.id, content: p.content, is_error: p.isError ?? false };
        case "image":
          return p.data ? { type: "image", source: { type: "base64", media_type: p.mediaType, data: p.data } } : { type: "text", text: `[image ${p.path} could not be read]` };
      }
    });
    return { role: m.role, content };
  });
}
