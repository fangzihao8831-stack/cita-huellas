export interface RetainedLiveBrowser {
  close(): Promise<void>;
}

/** Keeps one finished live window visible while the next attempt runs. */
export class LatestLiveBrowserRetention {
  #current: RetainedLiveBrowser | null = null;

  public async retain(next: RetainedLiveBrowser): Promise<void> {
    const previous = this.#current;
    this.#current = next;
    await previous?.close();
  }

  public async close(): Promise<void> {
    const current = this.#current;
    this.#current = null;
    await current?.close();
  }
}

export function keepLiveBrowserOpen(
  environment: NodeJS.ProcessEnv,
): boolean {
  const documented = environment.CITA_LIVE_KEEP_BROWSER_OPEN;
  if (documented !== undefined) return documented.trim() === "1";
  return environment.CITA_KEEP_BROWSER_OPEN?.trim() === "1";
}

export const latestLiveBrowserRetention = new LatestLiveBrowserRetention();
