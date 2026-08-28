import type { RunUntilCheckpoint } from "../adapters/run-until-policy.js";

export interface RetainedLiveBrowser {
  close(): Promise<void>;
}

/** Keeps one finished live window visible while the next attempt runs. */
export class LatestLiveBrowserRetention {
  #current: RetainedLiveBrowser | null = null;
  #pending = new Set<RetainedLiveBrowser>();
  #tail: Promise<void> = Promise.resolve();

  public retain(next: RetainedLiveBrowser): Promise<void> {
    return this.#enqueue(async () => {
      const previous = this.#current;
      await previous?.close();
      this.#current = next;
    });
  }

  public close(): Promise<void> {
    return this.#enqueue(async () => {
      for (const pending of this.#pending) {
        await pending.close();
        this.#pending.delete(pending);
      }
      const current = this.#current;
      await current?.close();
      this.#current = null;
    });
  }

  public adoptPending(owner: RetainedLiveBrowser): Promise<void> {
    return this.#enqueue(async () => {
      this.#pending.add(owner);
    });
  }

  public get pendingCount(): number {
    return this.#pending.size;
  }

  #enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => undefined);
    return result;
  }
}

export function keepLiveBrowserOpen(
  environment: NodeJS.ProcessEnv,
  runUntil?: RunUntilCheckpoint,
): boolean {
  if (runUntil !== undefined) return true;
  const documented = environment.CITA_LIVE_KEEP_BROWSER_OPEN;
  if (documented !== undefined) return documented.trim() === "1";
  return environment.CITA_KEEP_BROWSER_OPEN?.trim() === "1";
}

export const latestLiveBrowserRetention = new LatestLiveBrowserRetention();
