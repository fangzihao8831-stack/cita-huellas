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
}

export class BarcelonaSmsSession {
  readonly #client: AutoFicationsGateway;
  readonly #config: AutoFicationsConfig;
  readonly #sleep: SmsSleep;
  readonly #now: () => number;
  readonly #audit: BarcelonaSmsAudit | undefined;
  #numberPromise: Promise<AutoFicationsNumber> | null = null;
  #activation: AutoFicationsActivation | null = null;
  #codeReceived = false;
  #blacklisted = false;

  public constructor(options: BarcelonaSmsSessionOptions) {
    this.#client = options.client;
    this.#config = options.config;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#now = options.now ?? Date.now;
    this.#audit = options.audit;
  }

  public async phoneForContact(): Promise<string> {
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

    await this.#client.blacklistNumber(activation);
    this.#blacklisted = true;
    this.#record({ event: "NUMBER_BLACKLISTED", reason: "SMS_TIMEOUT" });
    throw new Error("AUTOFICATIONS_SMS_TIMEOUT");
  }

  public async releaseIfUnused(): Promise<void> {
    const activation = this.#activation;
    if (activation === null || this.#codeReceived || this.#blacklisted) return;
    await this.#client.blacklistNumber(activation);
    this.#blacklisted = true;
    this.#record({
      event: "NUMBER_BLACKLISTED",
      reason: "ATTEMPT_FINISHED_UNUSED",
    });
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
