import type { RunUntilCheckpoint } from "../adapters/run-until-policy.js";

export interface RetainedLiveBrowser {
  close(): Promise<void>;
}

export interface RetainLiveBrowserInput {
  readonly workerId: number;
  readonly adsPowerProfileId: string;
  readonly owner: RetainedLiveBrowser;
}

export interface AdoptPendingLiveBrowserInput {
  readonly workerId: number;
  readonly adsPowerProfileId?: string;
  readonly owner: RetainedLiveBrowser;
}

interface RetainedEntry {
  readonly workerId: number;
  readonly adsPowerProfileId: string;
  readonly owner: RetainedLiveBrowser;
}

interface PendingEntry {
  readonly workerId: number;
  readonly adsPowerProfileId?: string;
  readonly owner: RetainedLiveBrowser;
}

/**
 * Keeps finished AdsPower windows visible without allowing one worker to
 * close another worker's window. The reverse profile index is deliberately
 * local to this process; the profile registry remains the authority across
 * processes.
 */
export class LatestLiveBrowserRetention {
  #workers = new Map<number, RetainedEntry>();
  #profiles = new Map<string, number>();
  #pending = new Map<RetainedLiveBrowser, PendingEntry>();
  #ownerWorkers = new Map<RetainedLiveBrowser, number>();
  #tail: Promise<void> = Promise.resolve();
  #legacyProfileSequence = 0;

  /** Close the previous retained/pending window for one worker only. */
  public prepareWorker(workerId: number): Promise<void> {
    assertWorkerId(workerId);
    return this.#enqueue(async () => {
      await this.#closeEntries(this.#entriesForWorker(workerId));
    });
  }

  public retain(input: RetainLiveBrowserInput): Promise<void>;
  /** @deprecated Callers must provide the worker and remote profile ID. */
  public retain(owner: RetainedLiveBrowser): Promise<void>;
  public retain(
    inputOrOwner: RetainLiveBrowserInput | RetainedLiveBrowser,
  ): Promise<void> {
    const input = isRetainInput(inputOrOwner)
      ? inputOrOwner
      : {
          workerId: 1,
          adsPowerProfileId: this.#legacyProfileId(),
          owner: inputOrOwner,
        };
    assertWorkerId(input.workerId);
    assertProfileId(input.adsPowerProfileId);
    return this.#enqueue(async () => {
      this.#assertOwnerWorker(input.owner, input.workerId);
      const currentWorker = this.#workers.get(input.workerId);
      const otherWorker = this.#profiles.get(input.adsPowerProfileId);
      if (otherWorker !== undefined && otherWorker !== input.workerId) {
        throw new Error("ADSPOWER_PROFILE_RETENTION_CONFLICT");
      }
      const pendingWorkerEntries = [...this.#pending.values()]
        .filter((entry) => entry.workerId === input.workerId && entry.owner !== input.owner);
      const previousEntries = currentWorker === undefined
        ? pendingWorkerEntries
        : [currentWorker, ...pendingWorkerEntries];
      if (previousEntries.length !== 0) {
        await this.#closeEntries(previousEntries);
      }
      const previousProfile = this.#workers.get(input.workerId)?.adsPowerProfileId;
      if (previousProfile !== undefined && previousProfile !== input.adsPowerProfileId) {
        this.#removeProfileIfUnused(previousProfile, input.workerId);
      }
      const entry: RetainedEntry = {
        workerId: input.workerId,
        adsPowerProfileId: input.adsPowerProfileId,
        owner: input.owner,
      };
      this.#workers.set(input.workerId, entry);
      this.#profiles.set(input.adsPowerProfileId, input.workerId);
      const pending = this.#pending.get(input.owner);
      this.#pending.delete(input.owner);
      if (pending?.adsPowerProfileId !== undefined) {
        this.#removeProfileIfUnused(pending.adsPowerProfileId, pending.workerId);
      }
      this.#ownerWorkers.set(input.owner, input.workerId);
    });
  }

  public adoptPending(input: AdoptPendingLiveBrowserInput): Promise<void>;
  /** @deprecated Callers must provide the worker ID and remote profile ID. */
  public adoptPending(owner: RetainedLiveBrowser): Promise<void>;
  public adoptPending(
    inputOrOwner: AdoptPendingLiveBrowserInput | RetainedLiveBrowser,
  ): Promise<void> {
    const input = isAdoptInput(inputOrOwner)
      ? inputOrOwner
      : { workerId: 1, owner: inputOrOwner };
    assertWorkerId(input.workerId);
    if (input.adsPowerProfileId !== undefined) assertProfileId(input.adsPowerProfileId);
    return this.#enqueue(async () => {
      this.#assertOwnerWorker(input.owner, input.workerId);
      if (input.adsPowerProfileId !== undefined) {
        const otherWorker = this.#profiles.get(input.adsPowerProfileId);
        if (otherWorker !== undefined && otherWorker !== input.workerId) {
          throw new Error("ADSPOWER_PROFILE_RETENTION_CONFLICT");
        }
      }
      const previousPending = this.#pending.get(input.owner);
      if (previousPending !== undefined) {
        this.#pending.delete(input.owner);
        if (previousPending.adsPowerProfileId !== undefined) {
          this.#removeProfileIfUnused(
            previousPending.adsPowerProfileId,
            previousPending.workerId,
          );
        }
      }
      this.#pending.set(input.owner, {
        workerId: input.workerId,
        ...(input.adsPowerProfileId === undefined
          ? {}
          : { adsPowerProfileId: input.adsPowerProfileId }),
        owner: input.owner,
      });
      this.#ownerWorkers.set(input.owner, input.workerId);
      if (input.adsPowerProfileId !== undefined) {
        this.#profiles.set(input.adsPowerProfileId, input.workerId);
      }
    });
  }

  /** Close every retained and pending window, continuing after failures. */
  public closeAll(): Promise<void> {
    return this.#enqueue(async () => {
      const unique = deduplicateEntries([
        ...this.#workers.values(),
        ...this.#pending.values(),
      ]);
      const settled = await Promise.allSettled(unique.map(async (entry) => {
        try {
          await entry.owner.close();
        } catch (error) {
          // Keep failed owners registered so the next closeAll can retry.
          this.#pending.set(entry.owner, entry);
          throw error;
        }
        this.#removeOwner(entry.owner);
      }));
      const rejected = settled.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (rejected !== undefined) throw rejected.reason;
    });
  }

  /** Backward-compatible name for callers that only have global cleanup. */
  public close(): Promise<void> {
    return this.closeAll();
  }

  public get pendingCount(): number {
    return this.#pending.size;
  }

  #entriesForWorker(workerId: number): Array<RetainedEntry | PendingEntry> {
    const entries: Array<RetainedEntry | PendingEntry> = [];
    const retained = this.#workers.get(workerId);
    if (retained !== undefined) entries.push(retained);
    for (const pending of this.#pending.values()) {
      if (pending.workerId === workerId) entries.push(pending);
    }
    return deduplicateEntries(entries);
  }

  async #closeEntries(entries: readonly (RetainedEntry | PendingEntry)[]): Promise<void> {
    const settled = await Promise.allSettled(deduplicateEntries(entries).map(async (entry) => {
      try {
        await entry.owner.close();
      } catch (error) {
        this.#pending.set(entry.owner, entry);
        throw error;
      }
      this.#removeOwner(entry.owner);
    }));
    const rejected = settled.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (rejected !== undefined) throw rejected.reason;
  }

  #removeOwner(owner: RetainedLiveBrowser): void {
    const profiles = new Set<string>();
    for (const [workerId, entry] of this.#workers.entries()) {
      if (entry.owner !== owner) continue;
      this.#workers.delete(workerId);
      profiles.add(entry.adsPowerProfileId);
    }
    for (const [pendingOwner, entry] of this.#pending.entries()) {
      if (pendingOwner !== owner && entry.owner !== owner) continue;
      this.#pending.delete(pendingOwner);
      if (entry.adsPowerProfileId !== undefined) profiles.add(entry.adsPowerProfileId);
    }
    this.#ownerWorkers.delete(owner);
    for (const profileId of profiles) {
      const workerId = this.#profiles.get(profileId);
      if (workerId !== undefined) this.#removeProfileIfUnused(profileId, workerId);
    }
  }

  #assertOwnerWorker(owner: RetainedLiveBrowser, workerId: number): void {
    const otherWorker = this.#ownerWorkers.get(owner);
    if (otherWorker !== undefined && otherWorker !== workerId) {
      throw new Error("ADSPOWER_OWNER_RETENTION_CONFLICT");
    }
  }

  #removeProfileIfUnused(profileId: string, workerId: number): void {
    if (this.#profiles.get(profileId) !== workerId) return;
    const stillOwned = [...this.#workers.values()].some((entry) =>
      entry.workerId === workerId && entry.adsPowerProfileId === profileId
    ) || [...this.#pending.values()].some((entry) =>
      entry.workerId === workerId && entry.adsPowerProfileId === profileId
    );
    if (!stillOwned) this.#profiles.delete(profileId);
  }

  #legacyProfileId(): string {
    this.#legacyProfileSequence += 1;
    return `legacy-retained-profile-${this.#legacyProfileSequence}`;
  }

  #enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => undefined);
    return result;
  }
}

function deduplicateEntries(
  entries: readonly (RetainedEntry | PendingEntry)[],
): Array<RetainedEntry | PendingEntry> {
  const unique = new Map<RetainedLiveBrowser, RetainedEntry | PendingEntry>();
  for (const entry of entries) unique.set(entry.owner, entry);
  return [...unique.values()];
}

function isRetainInput(
  value: RetainLiveBrowserInput | RetainedLiveBrowser,
): value is RetainLiveBrowserInput {
  return "owner" in value && "workerId" in value && "adsPowerProfileId" in value;
}

function isAdoptInput(
  value: AdoptPendingLiveBrowserInput | RetainedLiveBrowser,
): value is AdoptPendingLiveBrowserInput {
  return "owner" in value && "workerId" in value;
}

function assertWorkerId(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("INVALID_WORKER_ID");
}

function assertProfileId(value: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("INVALID_ADSPOWER_PROFILE_ID");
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
