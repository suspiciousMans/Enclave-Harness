/** A waiting list of prompts for one chat: typed while a run is going, sent in order afterwards. */
export interface QueuedPrompt {
  id: string;
  text: string;
  files: string[];
}

export class PromptQueue {
  items: QueuedPrompt[] = [];
  /** Paused after Stop or a failed run: nothing starts by itself until resumed. */
  paused = false;
  private n = 0;

  add(text: string, files: string[] = []): QueuedPrompt {
    const item = { id: `q${++this.n}`, text, files };
    this.items.push(item);
    return item;
  }

  edit(id: string, text: string): boolean {
    const it = this.items.find((x) => x.id === id);
    if (!it || !text.trim()) return false;
    it.text = text;
    return true;
  }

  remove(id: string): boolean {
    const i = this.items.findIndex((x) => x.id === id);
    if (i < 0) return false;
    this.items.splice(i, 1);
    return true;
  }

  /** Move an item to a new position (clamped); returns false for an unknown id. */
  move(id: string, to: number): boolean {
    const i = this.items.findIndex((x) => x.id === id);
    if (i < 0) return false;
    const [it] = this.items.splice(i, 1);
    this.items.splice(Math.max(0, Math.min(this.items.length, to)), 0, it);
    return true;
  }

  clear() {
    this.items = [];
  }

  /** The next prompt to run, or undefined while paused or empty. */
  next(): QueuedPrompt | undefined {
    if (this.paused) return undefined;
    return this.items.shift();
  }
}
