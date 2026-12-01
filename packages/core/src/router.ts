import type { ModelConfig } from "./template.js";

/** Smart routing: easy tasks go to a small (usually local) model, hard ones to a bigger one. */
export interface RoutingSettings {
  enabled?: boolean;
  /** Model ref (id or provider/id) for easy tasks. Default: the first local model. */
  small?: string;
  /** Model ref for hard tasks. Default: the first cloud model with a price, else the template default. */
  large?: string;
  /** Let Auto send hard requests to a cloud model. Off unless turned on: by default Auto never leaves this machine. */
  cloud?: boolean;
}

export type Tier = "small" | "large";
export interface RoutePick {
  tier: Tier;
  reason: string;
}

const HARD_WORDS =
  /\b(analy[sz]e|analysis|refactor|debug|architect\w*|design|plan|compare|contrast|evaluate|review|audit|optimi[sz]e|migrate|investigate|research|reconcile|forecast|negotiat\w*|contract|legal|financial|strategy|step[- ]by[- ]step|prove|derive|root cause|trade-?offs?|implement|rewrite|write (a|an|the) (report|essay|script|program|proposal|memo|spec)|multi-?step|across (all|every|the) (files|documents))\b/i;
const EASY_WORDS = /^(hi|hello|hey|thanks|thank you|ok|okay|yes|no|what('s| is) (the )?(time|date)|translate|define|spell|convert|rename|summari[sz]e (this|the following)|fix (the )?typo|list|show|open|read)\b/i;

/** Rough difficulty of the request, from signals that cost nothing to compute. */
export function routeTask(text: string, o: { attachments?: number; history?: number } = {}): RoutePick {
  const t = text.trim();
  if (o.attachments) return { tier: "large", reason: "has attached files" };
  if (/```/.test(t) || (t.match(/\n/g)?.length ?? 0) > 6) return { tier: "large", reason: "long or contains code" };
  if (t.length > 700) return { tier: "large", reason: "long request" };
  if (HARD_WORDS.test(t)) return { tier: "large", reason: "needs analysis or several steps" };
  if ((t.match(/\?/g)?.length ?? 0) > 2) return { tier: "large", reason: "several questions" };
  if ((o.history ?? 0) > 16 && t.length > 120) return { tier: "large", reason: "long conversation" };
  if (EASY_WORDS.test(t) || t.length <= 160) return { tier: "small", reason: "short, simple request" };
  return { tier: "large", reason: "not clearly simple" };
}

/** The models behind each tier for a template's list, with the person's choices applied. */
export function resolveTiers(models: ModelConfig[], defaultModel: string, s: RoutingSettings = {}, adhoc?: (ref: string) => ModelConfig | undefined): { small?: ModelConfig; large?: ModelConfig } {
  // A model the template does not list (an Ollama model pulled by hand) still counts when its provider exists.
  const find = (ref?: string) => (ref ? models.find((m) => m.id === ref || `${m.provider}/${m.id}` === ref) ?? adhoc?.(ref) : undefined);
  const small = find(s.small) ?? models.find((m) => m.local);
  const large = find(s.large) ?? models.find((m) => !m.local && m.price && m !== small) ?? models.find((m) => m.id === defaultModel && m !== small) ?? models.find((m) => m !== small);
  return { small, large };
}
