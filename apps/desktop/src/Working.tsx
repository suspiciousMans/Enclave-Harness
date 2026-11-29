import { useSyncExternalStore } from "react";
import type { AnimationStyle } from "./api";

/**
 * Working animations, drawn with CSS only (no timers, no canvas), so they cost nothing while idle
 * and stop for people who ask for less motion. One style is chosen in Settings:
 *   shred   strips of paper feeding down through a slot (the Enclave "shredded cloud" mark)
 *   ledger  a row of ledger cells filling in and clearing, like entries being recorded
 *   seal    a square seal filling quarter by quarter, then stamping
 *   minimal three quiet dots
 */
let current: AnimationStyle = "shred";
const listeners = new Set<() => void>();
export const animation = {
  get: () => current,
  set(s: AnimationStyle) {
    current = s;
    document.documentElement.dataset.anim = s;
    listeners.forEach((f) => f());
  },
};

export const ANIMATION_LABELS: Record<AnimationStyle, string> = {
  shred: "Shred",
  ledger: "Ledger",
  seal: "Seal",
  minimal: "Minimal",
};

export function Anim(props: { style?: AnimationStyle; size?: "sm" | "lg" }) {
  const s = props.style ?? current;
  const n = s === "shred" ? 6 : s === "ledger" ? 8 : s === "seal" ? 4 : 3;
  return (
    <span className={`anim anim-${s} ${props.size === "lg" ? "lg" : ""}`} aria-hidden="true">
      {Array.from({ length: n }, (_, i) => (
        <i key={i} style={{ ["--i" as string]: i }} />
      ))}
    </span>
  );
}

/** The in-chat working line: the animation, then what is happening in words. */
export function Working(props: { label?: string; style?: AnimationStyle }) {
  return (
    <div className="working-line" role="status" aria-live="polite">
      <Anim style={props.style} />
      <span className="mono working-label">{props.label ?? "Working"}</span>
    </div>
  );
}

/** A preview of every style, for Settings. */
export function AnimationPicker(props: { value: AnimationStyle; onChange: (s: AnimationStyle) => void }) {
  return (
    <div className="anim-picker" role="radiogroup" aria-label="Loading animation">
      {(Object.keys(ANIMATION_LABELS) as AnimationStyle[]).map((s) => (
        <button key={s} role="radio" aria-checked={props.value === s} className={props.value === s ? "on" : ""} onClick={() => props.onChange(s)}>
          <Anim style={s} size="lg" />
          <span className="mono">{ANIMATION_LABELS[s]}</span>
        </button>
      ))}
    </div>
  );
}

/** What the assistant is doing right now, in words, for the working line. */
let label = "Working";
const labelSubs = new Set<() => void>();
export const activity = {
  set(l: string) {
    if (l === label) return;
    label = l;
    labelSubs.forEach((f) => f());
  },
  get: () => label,
  subscribe(f: () => void) {
    labelSubs.add(f);
    return () => void labelSubs.delete(f);
  },
};

/** The working line that follows the current activity. */
export function LiveWorking() {
  const l = useSyncExternalStore(activity.subscribe, activity.get);
  const anim = useSyncExternalStore(subscribeAnim, animation.get);
  return <Working label={l} style={anim} />;
}
function subscribeAnim(f: () => void) {
  listeners.add(f);
  return () => void listeners.delete(f);
}
