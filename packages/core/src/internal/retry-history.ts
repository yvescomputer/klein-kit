import type { TurnOptions, UserInput } from "../types/session.js";

interface Prompt {
  input: UserInput;
  options: TurnOptions;
}

/**
 * @internal
 * Retry targets the newest submission that wasn't removed from the queue.
 * Keep only that history which can still be exposed by cancellations, even
 * when steering runs a newer submission ahead of an older one.
 */
export class RetryHistory {
  readonly #prompts = new Map<string, Prompt>();
  /** Left waiting by a Stop: not tried yet, so nothing to retry, but still to come. */
  readonly #held = new Set<string>();

  submit(id: string, input: UserInput, options: TurnOptions): void {
    this.#prompts.set(id, { input, options });
  }

  /** The same submission with other words. */
  replace(id: string, input: UserInput): void {
    const prompt = this.#prompts.get(id);
    if (prompt !== undefined) this.#prompts.set(id, { ...prompt, input });
  }

  accepted(id: string): void {
    this.#held.delete(id);
    // Ignore other clients' prompts, replay and unsolicited agent turns.
    if (!this.#prompts.has(id)) return;
    for (const earlier of this.#prompts.keys()) {
      if (earlier === id) break;
      if (!this.#held.has(earlier)) this.#prompts.delete(earlier);
    }
  }

  /** Once no longer held it runs after what was sent since, so it counts as sent after that. */
  hold(id: string, held: boolean): void {
    if (held) {
      this.#held.add(id);
      return;
    }
    const prompt = this.#held.delete(id) ? this.#prompts.get(id) : undefined;
    if (prompt === undefined) return;
    this.#prompts.delete(id);
    this.#prompts.set(id, prompt);
  }

  cancel(id: string): void {
    this.#prompts.delete(id);
    this.#held.delete(id);
  }

  clear(): void {
    this.#prompts.clear();
    this.#held.clear();
  }

  get latest(): Prompt | undefined {
    return [...this.#prompts].filter(([id]) => !this.#held.has(id)).at(-1)?.[1];
  }
}
