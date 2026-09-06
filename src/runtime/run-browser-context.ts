import type {
  BrowserContext,
  Page,
} from "playwright";

import { createMaximizedPage } from "../browser/profile/maximized-page.js";
import type { AppointmentPreferenceTier } from "../domain/index.js";

export interface RunContextBinding {
  readonly caseId: string;
  readonly runId: string;
}

/**
 * Run-local facts for the appointment selected on the live page. The
 * optional slot id is used only for same-page recovery; it is never used as a
 * replayable locator or credential.
 */
export interface AppointmentSelectionMetadata {
  readonly date: string;
  readonly time: string;
  readonly preferenceTier: AppointmentPreferenceTier;
  readonly idealDate: boolean;
  readonly idealTime: boolean;
  readonly slotId?: string;
}

/**
 * Lifecycle behavior intentionally kept separate from the case/run identity.
 * Live callers use the close delay so a headed Chrome window remains visible
 * briefly before its context is torn down; tests keep the default of zero.
 */
export interface RunContextCloseOptions {
  readonly closeDelayMs?: number;
}

/**
 * Give the operator a moment to inspect the last visible page before a live
 * context or browser is torn down.  This applies only to headed live flows;
 * unit-test contexts still default to no delay unless they opt in.
 */
export const LIVE_BROWSER_CLOSE_DELAY_MS = 1_500;
const MAX_BROWSER_CLOSE_DELAY_MS = 60_000;

export class BrowserContextBindingError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BrowserContextBindingError";
  }
}

const bindings = new WeakMap<BrowserContext, RunContextBinding>();

function requireIdentity(value: string, field: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new BrowserContextBindingError(`${field} must be a non-empty string`);
  }
  return normalized;
}

function resolveCloseDelayMs(options: RunContextCloseOptions): number {
  const delayMs = options.closeDelayMs ?? 0;
  if (
    !Number.isInteger(delayMs) ||
    delayMs < 0 ||
    delayMs > MAX_BROWSER_CLOSE_DELAY_MS
  ) {
    throw new BrowserContextBindingError(
      `closeDelayMs must be an integer from 0 to ${MAX_BROWSER_CLOSE_DELAY_MS}`,
    );
  }
  return delayMs;
}

export function waitBeforeLiveBrowserClose(
  delayMs = LIVE_BROWSER_CLOSE_DELAY_MS,
): Promise<void> {
  if (!Number.isInteger(delayMs) || delayMs < 0) {
    throw new BrowserContextBindingError(
      "browser close delay must be a non-negative integer",
    );
  }
  return new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
}

/**
 * Owns all browser state for one booking case run. A context is never rebound
 * while it is alive. Isolated bindings reject inherited state; persistent
 * bindings may reuse disk-backed site state only across sequential contexts.
 */
export class RunBoundBrowserContext {
  readonly #context: BrowserContext;
  readonly #binding: RunContextBinding;
  readonly #closeDelayMs: number;
  readonly #clearCookiesOnClose: boolean;
  #pagePromise: Promise<Page> | null = null;
  #selectedSlot: string | null = null;
  #selectedAppointment: AppointmentSelectionMetadata | null = null;
  #closed = false;
  #resetForReuseCompleted = false;
  #closePromise: Promise<void> | null = null;

  private constructor(
    context: BrowserContext,
    binding: RunContextBinding,
    initialPage?: Page,
    closeOptions: RunContextCloseOptions = {},
    clearCookiesOnClose = true,
  ) {
    const normalized = {
      caseId: requireIdentity(binding.caseId, "caseId"),
      runId: requireIdentity(binding.runId, "runId"),
    };
    bindings.set(context, normalized);
    this.#context = context;
    this.#binding = normalized;
    this.#closeDelayMs = resolveCloseDelayMs(closeOptions);
    this.#clearCookiesOnClose = clearCookiesOnClose;
    this.#pagePromise = initialPage === undefined
      ? null
      : Promise.resolve(initialPage);
  }

  public static async bindFresh(
    context: BrowserContext,
    binding: RunContextBinding,
    closeOptions: RunContextCloseOptions = {},
  ): Promise<RunBoundBrowserContext> {
    if (context.pages().length !== 0) {
      throw new BrowserContextBindingError(
        "a run must start from a fresh BrowserContext with no existing pages",
      );
    }
    const existing = bindings.get(context);
    if (existing) {
      throw new BrowserContextBindingError(
        `BrowserContext is already bound to ${existing.caseId}/${existing.runId}`,
      );
    }
    const state = await context.storageState();
    if (state.cookies.length !== 0 || state.origins.length !== 0) {
      throw new BrowserContextBindingError(
        "a run must start from a fresh BrowserContext without cookies or origin storage",
      );
    }
    return new RunBoundBrowserContext(context, binding, undefined, closeOptions);
  }

  public static async bindFreshBlankPage(
    context: BrowserContext,
    binding: RunContextBinding,
    page: Page,
    closeOptions: RunContextCloseOptions = {},
  ): Promise<RunBoundBrowserContext> {
    const pages = context.pages();
    if (
      pages.length !== 1 ||
      pages[0] !== page ||
      page.url() !== "about:blank"
    ) {
      throw new BrowserContextBindingError(
        "an adopted run context must contain exactly one fresh about:blank page",
      );
    }
    const existing = bindings.get(context);
    if (existing) {
      throw new BrowserContextBindingError(
        `BrowserContext is already bound to ${existing.caseId}/${existing.runId}`,
      );
    }
    const state = await context.storageState();
    if (state.cookies.length !== 0 || state.origins.length !== 0) {
      throw new BrowserContextBindingError(
        "a run must start from a fresh BrowserContext without cookies or origin storage",
      );
    }
    return new RunBoundBrowserContext(context, binding, page, closeOptions);
  }

  /**
   * Binds a persistent profile to one in-memory run while deliberately
   * accepting its existing same-site state.  The context is still single-use
   * for this run, but normal close preserves cookies and disk-backed storage.
   */
  public static async bindPersistentBlankPage(
    context: BrowserContext,
    binding: RunContextBinding,
    page: Page,
    closeOptions: RunContextCloseOptions = {},
  ): Promise<RunBoundBrowserContext> {
    const pages = context.pages();
    if (
      pages.length !== 1 ||
      pages[0] !== page ||
      page.url() !== "about:blank"
    ) {
      throw new BrowserContextBindingError(
        "a persistent run must start with exactly one about:blank page",
      );
    }
    const existing = bindings.get(context);
    if (existing) {
      throw new BrowserContextBindingError(
        `BrowserContext is already bound to ${existing.caseId}/${existing.runId}`,
      );
    }
    return new RunBoundBrowserContext(
      context,
      binding,
      page,
      closeOptions,
      false,
    );
  }

  public static async bindPreloadedEntry(
    context: BrowserContext,
    binding: RunContextBinding,
    page: Page,
    expectedEntryUrl: string,
    closeOptions: RunContextCloseOptions = {},
  ): Promise<RunBoundBrowserContext> {
    const expected = strictEntryUrl(expectedEntryUrl);
    const pages = context.pages();
    if (
      pages.length !== 1 ||
      pages[0] !== page ||
      !matchesEntryUrl(page.url(), expected)
    ) {
      throw new BrowserContextBindingError(
        "a preloaded run must contain exactly its expected public entry page",
      );
    }
    const existing = bindings.get(context);
    if (existing) {
      throw new BrowserContextBindingError(
        `BrowserContext is already bound to ${existing.caseId}/${existing.runId}`,
      );
    }
    const state = await context.storageState();
    if (
      state.origins.some(({ origin }) => origin !== expected.origin) ||
      state.cookies.some(({ domain }) => !cookieDomainMatches(expected.hostname, domain))
    ) {
      throw new BrowserContextBindingError(
        "a preloaded run may contain state only for its expected public entry",
      );
    }
    return new RunBoundBrowserContext(context, binding, page, closeOptions);
  }

  public get binding(): RunContextBinding {
    return { ...this.#binding };
  }

  public get selectedSlot(): string | null {
    return this.#selectedSlot;
  }

  public get selectedAppointment(): AppointmentSelectionMetadata | null {
    return this.#selectedAppointment === null
      ? null
      : structuredClone(this.#selectedAppointment);
  }

  public get browserContext(): BrowserContext {
    return this.#context;
  }

  public assertBinding(caseId: string, runId: string): void {
    if (
      requireIdentity(caseId, "caseId") !== this.#binding.caseId ||
      requireIdentity(runId, "runId") !== this.#binding.runId
    ) {
      throw new BrowserContextBindingError(
        `run binding mismatch; expected ${this.#binding.caseId}/${this.#binding.runId}`,
      );
    }
    if (this.#closed) {
      throw new BrowserContextBindingError("BrowserContext is already closed");
    }
  }

  public async page(): Promise<Page> {
    if (this.#closed) {
      throw new BrowserContextBindingError("BrowserContext is already closed");
    }
    this.#pagePromise ??= createMaximizedPage(this.#context);
    return this.#pagePromise;
  }

  public rememberSelectedSlot(slot: string): void {
    if (this.#closed) {
      throw new BrowserContextBindingError("BrowserContext is already closed");
    }
    this.#selectedSlot = requireIdentity(slot, "slot");
  }

  public rememberSelectedAppointment(
    selection: AppointmentSelectionMetadata,
  ): void {
    if (this.#closed) {
      throw new BrowserContextBindingError("BrowserContext is already closed");
    }
    if (selection === null || typeof selection !== "object") {
      throw new BrowserContextBindingError(
        "selected appointment metadata must be an object",
      );
    }
    const date = requireIdentity(selection.date, "appointment date");
    const time = requireIdentity(selection.time, "appointment time");
    if (
      typeof selection.idealDate !== "boolean" ||
      typeof selection.idealTime !== "boolean"
    ) {
      throw new BrowserContextBindingError(
        "selected appointment preference flags must be boolean",
      );
    }
    const preferenceTier = selection.preferenceTier;
    if (
      preferenceTier !== "IDEAL_DATE_IDEAL_TIME" &&
      preferenceTier !== "IDEAL_DATE_OTHER_TIME" &&
      preferenceTier !== "OUTSIDE_DATE_IDEAL_TIME" &&
      preferenceTier !== "OUTSIDE_DATE_OTHER_TIME"
    ) {
      throw new BrowserContextBindingError(
        "selected appointment preference tier is invalid",
      );
    }
    const slotId = selection.slotId === undefined
      ? undefined
      : requireIdentity(selection.slotId, "appointment slotId");
    this.#selectedAppointment = {
      date,
      time,
      preferenceTier,
      idealDate: selection.idealDate,
      idealTime: selection.idealTime,
      ...(slotId === undefined ? {} : { slotId }),
    };
  }

  public async close(): Promise<void> {
    // A successful reset hands the context's parked page to a new binding.
    // This old wrapper must never close that newer run later.
    if (this.#resetForReuseCompleted) return;
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closed = true;
    this.#selectedSlot = null;
    this.#selectedAppointment = null;
    this.#closePromise = (async () => {
      if (this.#closeDelayMs > 0) {
        await waitBeforeLiveBrowserClose(this.#closeDelayMs);
      }
      if (!this.#clearCookiesOnClose) {
        await this.#context.close();
        return;
      }
      try {
        await this.#context.clearCookies();
      } finally {
        await this.#context.close();
      }
    })().catch((error) => {
      this.#closePromise = null;
      throw error;
    });
    return this.#closePromise;
  }

  /**
   * Ends only this run's page/binding while leaving the AdsPower-owned
   * BrowserContext alive for the worker's next applicant.  A persistent
   * context is intentionally not cleared: its Profile is the stable browser
   * identity and AdsPower owns the data that belongs to it.
   */
  public async resetForReuse(): Promise<void> {
    if (this.#clearCookiesOnClose) {
      throw new BrowserContextBindingError(
        "only a persistent BrowserContext can be reset for reuse",
      );
    }
    if (this.#closed) {
      throw new BrowserContextBindingError("BrowserContext is already closed");
    }
    if (this.#closePromise !== null) {
      throw new BrowserContextBindingError("BrowserContext is already closing");
    }
    this.#closed = true;
    this.#selectedSlot = null;
    this.#selectedAppointment = null;
    // AdsPower exits a headed profile when its last page is closed.  Create
    // the next run's parked page before touching the current run's page so
    // the context never passes through a zero-page state.
    const parkedPage = await createMaximizedPage(this.#context);
    try {
      if (parkedPage.url() !== "about:blank") {
        throw new BrowserContextBindingError(
          "a persistent run reset requires an about:blank parked page",
        );
      }
      const pages = [...this.#context.pages()];
      await Promise.all(
        pages
          .filter((page) => page !== parkedPage)
          .map((page) => page.close()),
      );
      const remaining = this.#context.pages();
      if (remaining.length !== 1 || remaining[0] !== parkedPage) {
        throw new BrowserContextBindingError(
          "a persistent run reset did not leave exactly one parked page",
        );
      }
      bindings.delete(this.#context);
      this.#pagePromise = Promise.resolve(parkedPage);
      this.#resetForReuseCompleted = true;
    } catch (error) {
      // Keep the old binding registered. The slot must close the complete
      // runtime instead of handing a partially cleaned context to another
      // applicant.
      throw error;
    }
  }
}

export function bindFreshRunContext(
  context: BrowserContext,
  binding: RunContextBinding,
  closeOptions?: RunContextCloseOptions,
): Promise<RunBoundBrowserContext> {
  return RunBoundBrowserContext.bindFresh(context, binding, closeOptions);
}

export function bindFreshRunContextWithBlankPage(
  context: BrowserContext,
  binding: RunContextBinding,
  page: Page,
  closeOptions?: RunContextCloseOptions,
): Promise<RunBoundBrowserContext> {
  return RunBoundBrowserContext.bindFreshBlankPage(
    context,
    binding,
    page,
    closeOptions,
  );
}

export function bindPersistentRunContextWithBlankPage(
  context: BrowserContext,
  binding: RunContextBinding,
  page: Page,
  closeOptions?: RunContextCloseOptions,
): Promise<RunBoundBrowserContext> {
  return RunBoundBrowserContext.bindPersistentBlankPage(
    context,
    binding,
    page,
    closeOptions,
  );
}

export function bindPreloadedRunContext(
  context: BrowserContext,
  binding: RunContextBinding,
  page: Page,
  expectedEntryUrl: string,
  closeOptions?: RunContextCloseOptions,
): Promise<RunBoundBrowserContext> {
  return RunBoundBrowserContext.bindPreloadedEntry(
    context,
    binding,
    page,
    expectedEntryUrl,
    closeOptions,
  );
}

function strictEntryUrl(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) throw new BrowserContextBindingError("expectedEntryUrl is invalid");
  return url;
}

function matchesEntryUrl(value: string, expected: URL): boolean {
  try {
    const actual = new URL(value);
    return actual.origin === expected.origin &&
      actual.pathname.replace(/;[^/]+/g, "").toLocaleLowerCase("en") ===
        expected.pathname.toLocaleLowerCase("en");
  } catch {
    return false;
  }
}

function cookieDomainMatches(hostname: string, rawDomain: string): boolean {
  const domain = rawDomain.replace(/^\./, "").toLocaleLowerCase("en");
  const host = hostname.toLocaleLowerCase("en");
  return domain.length > 0 && (host === domain || host.endsWith(`.${domain}`));
}
