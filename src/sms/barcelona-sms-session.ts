import type { AutoFicationsConfig } from "./autofications-config.js";
import type {
  AutoFicationsActivation,
  AutoFicationsClient,
  AutoFicationsNumber,
} from "./autofications-client.js";

export type SmsSleep = (milliseconds: number) => Promise<void>;
export type BarcelonaSmsAudit = (
  event: Readonly<Record<string, unknown>>,
) => void;

/**
 * A provider activation that still needs to be blacklisted.  The record is
 * deliberately limited to the facts required by the provider API; it never
 * contains the contact number or the account credentials.
 */
export interface BarcelonaSmsPendingCleanupRecord {
  readonly activation: AutoFicationsActivation;
  readonly enqueuedAt: string;
}

export interface BarcelonaSmsPendingCleanupStore {
  list(): Promise<readonly BarcelonaSmsPendingCleanupRecord[]>;
  enqueue(activation: AutoFicationsActivation): Promise<void>;
  remove(activation: AutoFicationsActivation): Promise<void>;
}

type AutoFicationsGateway = Pick<
  AutoFicationsClient,
  "balance" | "generateNumber" | "readSms" | "blacklistNumber"
>;

export interface BarcelonaSmsSessionOptions {
  readonly client: AutoFicationsGateway;
  readonly config: AutoFicationsConfig;
  readonly sleep?: SmsSleep;
  readonly now?: () => number;
  readonly audit?: BarcelonaSmsAudit;
  /** Durable journal used when the provider blacklist call fails. */
  readonly pendingCleanup?: BarcelonaSmsPendingCleanupStore;
}

export class BarcelonaSmsSession {
  readonly #client: AutoFicationsGateway;
  readonly #config: AutoFicationsConfig;
  readonly #sleep: SmsSleep;
  readonly #now: () => number;
  readonly #audit: BarcelonaSmsAudit | undefined;
  readonly #pendingCleanup: BarcelonaSmsPendingCleanupStore | undefined;
  #numberPromise: Promise<AutoFicationsNumber> | null = null;
  #activation: AutoFicationsActivation | null = null;
  #codeReceived = false;
  #blacklisted = false;
  #remoteBlacklisted = false;
  #pendingCleanupRecorded = false;
  #blacklistPromise: Promise<void> | null = null;
  #pendingRetryPromise: Promise<void> | null = null;

  public constructor(options: BarcelonaSmsSessionOptions) {
    this.#client = options.client;
    this.#config = options.config;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#now = options.now ?? Date.now;
    this.#audit = options.audit;
    this.#pendingCleanup = options.pendingCleanup;
  }

  public async phoneForContact(): Promise<string> {
    await this.#retryPendingCleanup();
    this.#numberPromise ??= this.#acquireNumber();
    return (await this.#numberPromise).contactNumber;
  }

  public async waitForCode(): Promise<string> {
    await this.phoneForContact();
    const activation = this.#activation;
    if (activation === null) throw new Error("AUTOFICATIONS_NUMBER_NOT_ACQUIRED");
    const deadlineAt = this.#now() + this.#config.timeoutMs;
    let attempt = 0;
    do {
      attempt += 1;
      const message = await this.#client.readSms(activation);
      this.#record({
        event: "SMS_POLL",
        attempt,
        messageLength: message?.length ?? 0,
      });
      if (message !== null) {
        const code = verificationCode(message);
        this.#record({
          event: "SMS_CODE_PARSED",
          codeLength: code.length,
          messageLength: message.length,
        });
        this.#codeReceived = true;
        return code;
      }
      const remainingMs = deadlineAt - this.#now();
      if (remainingMs <= 0) break;
      await this.#sleep(Math.min(this.#config.pollIntervalMs, remainingMs));
    } while (this.#now() <= deadlineAt);

    await this.#blacklistActivation(activation, "SMS_TIMEOUT");
    throw new Error("AUTOFICATIONS_SMS_TIMEOUT");
  }

  public async releaseIfUnused(): Promise<void> {
    // Retry records from a previous process even when this attempt never
    // reached CONTACT and therefore has no local number to release.
    await this.#retryPendingCleanup();
    // `phoneForContact` starts the provider request before the page may be
    // torn down. Wait for that request so a number allocated at the boundary
    // cannot become an untracked remote activation.
    if (this.#numberPromise !== null) {
      try {
        await this.#numberPromise;
      } catch {
        return;
      }
    }
    const activation = this.#activation;
    if (activation === null || this.#codeReceived || this.#blacklisted) return;
    await this.#blacklistActivation(activation, "ATTEMPT_FINISHED_UNUSED");
  }

  async #blacklistActivation(
    activation: AutoFicationsActivation,
    reason: "SMS_TIMEOUT" | "ATTEMPT_FINISHED_UNUSED",
  ): Promise<void> {
    this.#blacklistPromise ??= (async () => {
      if (!this.#remoteBlacklisted) {
        try {
          await this.#client.blacklistNumber(activation);
          this.#remoteBlacklisted = true;
        } catch (error) {
          try {
            await this.#pendingCleanup?.enqueue(activation);
            this.#pendingCleanupRecorded = this.#pendingCleanup !== undefined;
          } catch (persistenceError) {
            throw combineCleanupErrors(error, persistenceError);
          }
          throw error;
        }
      }
      if (this.#pendingCleanupRecorded) {
        // Keep the record until its removal is durable.  A failed remove is
        // safe to retry because the provider blacklist operation is idempotent.
        await this.#pendingCleanup!.remove(activation);
        this.#pendingCleanupRecorded = false;
      }
      this.#blacklisted = true;
      this.#record({ event: "NUMBER_BLACKLISTED", reason });
    })().catch((error) => {
      this.#blacklistPromise = null;
      throw error;
    });
    await this.#blacklistPromise;
  }

  async #retryPendingCleanup(): Promise<void> {
    if (this.#pendingCleanup === undefined) return;
    this.#pendingRetryPromise ??= (async () => {
      const records = await this.#pendingCleanup!.list();
      const failures: unknown[] = [];
      for (const record of records) {
        try {
          await this.#client.blacklistNumber(record.activation);
          await this.#pendingCleanup!.remove(record.activation);
          this.#record({
            event: "PENDING_NUMBER_BLACKLISTED",
            providerNumberSuffix: record.activation.providerNumber.slice(-2),
          });
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw combineCleanupErrors(...failures);
    })().finally(() => {
      this.#pendingRetryPromise = null;
    });
    await this.#pendingRetryPromise;
  }

  async #acquireNumber(): Promise<AutoFicationsNumber> {
    const balance = await this.#client.balance();
    this.#record({
      event: "BALANCE_CHECKED",
      balance,
      minimumBalance: this.#config.minimumBalance,
    });
    if (balance < this.#config.minimumBalance) {
      throw new Error("AUTOFICATIONS_BALANCE_LOW");
    }
    const number = await this.#client.generateNumber({
      country: this.#config.country,
      website: this.#config.website,
    });
    this.#activation = {
      country: this.#config.country,
      website: this.#config.website,
      providerNumber: number.providerNumber,
    };
    this.#record({
      event: "NUMBER_ACQUIRED",
      country: this.#config.country,
      website: this.#config.website,
      providerNumberSuffix: number.providerNumber.slice(-2),
      contactNumberSuffix: number.contactNumber.slice(-2),
    });
    return number;
  }

  #record(event: Readonly<Record<string, unknown>>): void {
    try {
      this.#audit?.({
        phase: "AUTOFICATIONS_SMS",
        capturedAt: new Date(this.#now()).toISOString(),
        ...event,
      });
    } catch {
      // Observability must not interrupt a live appointment.
    }
  }
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function verificationCode(message: string): string {
  const explicit = uniqueMatches(
    message,
    /(?:c[oó]digo(?:\s+personal)?|code|clave|pin)\D{0,30}(\d{4,8})/giu,
  );
  const candidates = explicit.length > 0
    ? explicit
    : uniqueMatches(message, /\b(\d{4,8})\b/g);
  if (candidates.length === 0) throw new Error("AUTOFICATIONS_SMS_CODE_NOT_FOUND");
  if (candidates.length > 1) throw new Error("AUTOFICATIONS_SMS_CODE_AMBIGUOUS");
  return candidates[0]!;
}

function uniqueMatches(value: string, pattern: RegExp): readonly string[] {
  return [...new Set(Array.from(value.matchAll(pattern), (match) => match[1]!))];
}

function combineCleanupErrors(...errors: readonly unknown[]): Error {
  const normalized = errors.map((error) =>
    error instanceof Error ? error : new Error(String(error)));
  if (normalized.length === 1) return normalized[0]!;
  return new AggregateError(normalized, "AUTOFICATIONS_PENDING_CLEANUP_FAILED", {
    cause: normalized[0],
  });
}
