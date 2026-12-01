import OpenAI from "openai";
import type { GenerateRequest, Message, ModelTurn, Part, Provider, StopReason } from "../types.js";

export interface OpenAICompatOptions {
  apiKey?: string;
  /** e.g. http://localhost:11434/v1 (Ollama), http://localhost:1234/v1 (LM Studio), http://localhost:8080/v1 (llama.cpp) */
  baseURL?: string;
  headers?: Record<string, string>;
}

/**
 * Chat Completions provider. Covers OpenAI, OpenRouter, Groq, Gemini's OpenAI endpoint,
 * and local servers (Ollama, LM Studio, llama.cpp, vLLM) plus the Enclave OS gateway.
 */
export class OpenAICompatProvider implements Provider {
  readonly id: string;
  private client: OpenAI;
  /** A server on this machine; they turn reasoning off with "none" rather than "minimal". */
  private local: boolean;

  constructor(id: string, opts: OpenAICompatOptions = {}) {
    this.id = id;
    this.local = /^https?:\/\/(localhost|127\.|\[::1\])/.test(opts.baseURL ?? "");
    this.client = new OpenAI({
      apiKey: opts.apiKey || "not-needed",
      baseURL: opts.baseURL,
      defaultHeaders: opts.headers,
    });
  }

  /** Embedding vectors for `texts` (OpenAI /v1/embeddings; Ollama, LM Studio and vLLM serve it too). */
  async embed(model: string, texts: string[]): Promise<number[][]> {
    const r = await this.client.embeddings.create({ model, input: texts }, { timeout: 120_000, maxRetries: 0 });
    return [...r.data].sort((a, b) => a.index - b.index).map((d) => d.embedding as number[]);
  }

  async listModels(): Promise<string[]> {
    const out: string[] = [];
    for await (const m of this.client.models.list()) out.push(m.id);
    return out;
  }

  /** Models whose server said they cannot take a reasoning setting; asked without it from then on. */
  private noThinking = new Set<string>();

  async generate(req: GenerateRequest): Promise<ModelTurn> {
    try {
      return await this.generateOnce(req, !this.noThinking.has(req.model));
    } catch (e) {
      // Ollama answers 400 '"qwen2.5" does not support thinking' for a model that cannot reason.
      // Remember that and ask again without the setting, rather than failing the chat.
      if (req.thinking && !this.noThinking.has(req.model) && /does not support thinking|reasoning_effort|unsupported.*reasoning|reasoning.*not supported/i.test(String((e as Error).message))) {
        this.noThinking.add(req.model);
        return this.generateOnce(req, false);
      }
      throw e;
    }
  }

  private async generateOnce(req: GenerateRequest, withThinking: boolean): Promise<ModelTurn> {
    const stream = await this.client.chat.completions.create(
      {
        model: req.model,
        max_tokens: req.maxTokens,
        stream: true,
        // Without this, streamed replies carry no token counts (OpenAI, Ollama, LM Studio, OpenRouter...), so usage and cost stay empty.
        stream_options: { include_usage: true },
        messages: toOpenAI(req.system, req.messages) as never,
        // Only sent when the template says the model can reason; servers differ on the lowest step.
        ...(req.thinking && withThinking ? { reasoning_effort: req.thinking === "off" ? (this.local ? "none" : "minimal") : req.thinking === "max" ? "high" : req.thinking } : {}),
        ...(req.tools.length
          ? {
              tools: req.tools.map((t) => ({
                type: "function" as const,
                function: { name: t.name, description: t.description, parameters: t.inputSchema },
              })),
            }
          : {}),
      },
      { signal: req.signal },
    );

    let text = "";
    let finish: string | null = null;
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let usage: ModelTurn["usage"];

    const think = new ThinkSplitter();
    for await (const chunk of stream as AsyncIterable<any>) {
      if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const d = choice.delta ?? {};
      // Some local servers (llama.cpp, vLLM, Ollama) stream reasoning separately.
      const reasoning = d.reasoning_content ?? d.reasoning;
      if (reasoning) req.onEvent?.({ type: "thinking_delta", text: reasoning });
      if (d.content) {
        // Ollama, LM Studio and others put a reasoning model's thinking inline as <think>…</think>.
        for (const piece of think.push(d.content)) {
          if (piece.thinking) req.onEvent?.({ type: "thinking_delta", text: piece.text });
          else {
            text += piece.text;
            req.onEvent?.({ type: "text_delta", text: piece.text });
          }
        }
      }
      for (const tc of d.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        const cur = calls.get(idx) ?? { id: "", name: "", args: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        calls.set(idx, cur);
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }

    for (const piece of think.flush()) {
      if (piece.thinking) req.onEvent?.({ type: "thinking_delta", text: piece.text });
      else {
        text += piece.text;
        req.onEvent?.({ type: "text_delta", text: piece.text });
      }
    }
    const parts: Part[] = [];
    if (text.trim()) parts.push({ type: "text", text: text.replace(/^\s+/, "") });
    let i = 0;
    for (const c of calls.values()) {
      let input: Record<string, unknown> = {};
      try {
        input = c.args ? JSON.parse(c.args) : {};
      } catch {
        input = { _invalid_json: c.args };
      }
      parts.push({ type: "tool_call", id: c.id || `call_${Date.now()}_${i++}`, name: c.name, input });
    }

    let stopReason: StopReason = "end_turn";
    if (calls.size) stopReason = "tool_use";
    else if (finish === "length") stopReason = "max_tokens";
    else if (finish === "content_filter") stopReason = "refusal";

    return { message: { role: "assistant", content: parts }, stopReason, usage };
  }
}

function toOpenAI(system: string, messages: Message[]): unknown[] {
  const out: unknown[] = [];
  if (system) out.push({ role: "system", content: system });
  for (const m of messages) {
    if (m.role === "assistant") {
      const text = m.content.filter((p) => p.type === "text").map((p) => (p as any).text).join("");
      const toolCalls = m.content
        .filter((p) => p.type === "tool_call")
        .map((p: any) => ({ id: p.id, type: "function", function: { name: p.name, arguments: JSON.stringify(p.input) } }));
      out.push({ role: "assistant", content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
    } else {
      const texts: string[] = [];
      const images: string[] = [];
      for (const p of m.content) {
        if (p.type === "tool_result") out.push({ role: "tool", tool_call_id: p.id, content: p.content });
        else if (p.type === "text") texts.push(p.text);
        else if (p.type === "image" && p.data) images.push(`data:${p.mediaType};base64,${p.data}`);
      }
      if (images.length) out.push({ role: "user", content: [{ type: "text", text: texts.join("\n") }, ...images.map((url) => ({ type: "image_url", image_url: { url } }))] });
      else if (texts.length) out.push({ role: "user", content: texts.join("\n") });
    }
  }
  return out;
}

/**
 * Splits streamed text into thinking and answer at <think>…</think> (also <thinking>), even when a
 * tag is cut across chunks. Text before any tag is the answer.
 */
export class ThinkSplitter {
  private inThink = false;
  private buf = "";
  push(chunk: string): { thinking: boolean; text: string }[] {
    this.buf += chunk;
    const out: { thinking: boolean; text: string }[] = [];
    for (;;) {
      const re = this.inThink ? /<\/think(?:ing)?>/i : /<think(?:ing)?>/i;
      const m = re.exec(this.buf);
      if (m) {
        if (m.index) out.push({ thinking: this.inThink, text: this.buf.slice(0, m.index) });
        this.buf = this.buf.slice(m.index + m[0].length);
        this.inThink = !this.inThink;
        continue;
      }
      // Keep back a possible half tag ("<thi") until the next chunk shows what it is.
      const lt = this.buf.lastIndexOf("<");
      const hold = lt >= 0 && this.buf.length - lt < 12 && /^<\/?t?h?i?n?k?i?n?g?$/i.test(this.buf.slice(lt)) ? lt : this.buf.length;
      if (hold) out.push({ thinking: this.inThink, text: this.buf.slice(0, hold) });
      this.buf = this.buf.slice(hold);
      return out.filter((p) => p.text);
    }
  }
  flush(): { thinking: boolean; text: string }[] {
    const rest = this.buf;
    this.buf = "";
    return rest ? [{ thinking: this.inThink, text: rest }] : [];
  }
}
