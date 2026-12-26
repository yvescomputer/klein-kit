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

  submit(id: string, input: UserInput, options: TurnOptions): void {
    this.#prompts.set(id, { input, options });
  }

  accepted(id: string): void {
    // Ignore other clients' prompts, replay and unsolicited agent turns.
    if (!this.#prompts.has(id)) return;
    for (const earlier of this.#prompts.keys()) {
      if (earlier === id) break;
      this.#prompts.delete(earlier);
    }
  }

  cancel(id: string): void {
    this.#prompts.delete(id);
  }

  clear(): void {
    this.#prompts.clear();
  }

  get latest(): Prompt | undefined {
    return [...this.#prompts.values()].at(-1);
  }
}
