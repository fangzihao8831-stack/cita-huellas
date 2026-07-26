import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { Page } from "playwright";

import {
  TomaDeHuellasAdapter,
  createDomConfirmationProvider,
} from "../adapters/index.js";
import {
  CommitReconciler,
  sanitizeBaseline,
} from "../booking/index.js";
import {
  LiveAppointmentNavigator,
  LiveNavigationError,
  SanitizedErrorEvidenceCollector,
} from "../browser/index.js";
import {
  AppointmentIntent,
  BookingCaseStatus,
  ConfirmationSource,
  ErrorKind,
  ReceiptStatus,
  type BookingCase,
} from "../domain/index.js";
import type { ErrorEvidence } from "../errors/index.js";
import {
  advanceAfterVerification,
  discardVerification,
  fillVerificationAnswer,
  reloadVerificationChallenge,
  recognizeVerificationText,
  verification,
  VerificationStorage,
  VerificationTextRecognizerError,
  VerificationWorkflowError,
} from "../interaction/index.js";
import {
  ReceiptRecoveryTask,
  SqliteReceiptTaskStore,
  VerifiedPdfExporter,
} from "../receipt/index.js";
import {
  BrowserActionSequence,
  LIVE_BROWSER_ACTION_DELAY_MS,
  LIVE_BROWSER_ACTION_JITTER_MS,
  LIVE_BROWSER_INITIAL_DWELL_MS,
  LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
  LIVE_BROWSER_TARGET_SETTLE_MS,
  type BrowserActionSleep,
} from "../runtime/index.js";
import {
  JsonlPageChangeMonitor,
  type PageChangeObserver,
} from "../observability/index.js";
import { EncryptedJsonStore } from "../security/encrypted-json-store.js";
import {
  SqliteBookingCaseRepository,
  SqliteBookingRunRepository,
} from "../storage/index.js";
import type {
  ProductionRuntimeAdapterFactoryInput,
  ProductionRuntimeSiteDependencies,
} from "./production-runtime.js";
import {
  ProductionNoSlotsError,
  ProductionSiteActionRequiredError,
} from "./production-runner.js";

export interface DefaultLiveSiteOptions {
  readonly publicEntryUrl: string;
  readonly usingProxy?: boolean;
  readonly proxyResponsivenessCheck?: () => Promise<boolean>;
  readonly workspaceRoot: string;
  readonly receiptDirectory: string;
  readonly publicReceiptDirectory?: string;
  readonly clock: () => Date;
  readonly cases: SqliteBookingCaseRepository;
  readonly runs: SqliteBookingRunRepository;
  readonly receipts: SqliteReceiptTaskStore;
  readonly receiptEncryptionKey: Buffer;
  readonly verificationModelEvalDir?: string;
  readonly verificationLog?: (message: string) => void;
  readonly pageChangeObserver?: PageChangeObserver;
  readonly actionDelayMs?: number;
  readonly actionSleep?: BrowserActionSleep;
}

interface ActiveReceiptPage {
  readonly session: ProductionRuntimeAdapterFactoryInput["session"];
  readonly bookingCase: BookingCase;
  readonly runId: string;
}

function clockReading(clock: () => Date): { readonly now: number; readonly iso: string } {
  const value = clock();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new ProductionSiteActionRequiredError();
  }
  const now = value.getTime();
  return { now, iso: value.toISOString() };
}

function activeReceiptKey(caseId: string, locator: string): string {
  return `${caseId}\u0000${locator}`;
}

export function resolveOpaqueReceiptDestination(
  directory: string,
  caseId: string,
  locator: string,
): string {
  const name = createHash("sha256")
    .update(caseId, "utf8")
    .update("\0")
    .update(locator, "utf8")
    .digest("hex");
  return pathToFileURL(join(directory, `${name}.receipt.enc.json`)).href;
}

function requireConfirmedCase(
  bookingCase: BookingCase | null,
  expectedCaseId: string,
): BookingCase {
  if (
    bookingCase === null ||
    bookingCase.caseId !== expectedCaseId ||
    bookingCase.status !== BookingCaseStatus.CONFIRMED ||
    bookingCase.confirmation === null
  ) {
    throw new ProductionSiteActionRequiredError();
  }
  return bookingCase;
}

function requireSubmittedCase(
  bookingCase: BookingCase | null,
  input: ProductionRuntimeAdapterFactoryInput,
): BookingCase {
  if (
    bookingCase === null ||
    bookingCase.caseId !== input.bookingCase.caseId ||
    bookingCase.submission.count !== 1 ||
    bookingCase.submission.dispatchedByRunId !== input.fence.runId
  ) {
    throw new ProductionSiteActionRequiredError();
  }
  return bookingCase;
}

/**
 * Concrete production composition for the known appointment flow. All browser
 * actions remain run-bound; only the receipt task is allowed to persist its
 * own fenced status bridge after confirmation has been committed.
 */
export function createDefaultLiveSiteDependencies(
  options: DefaultLiveSiteOptions,
): ProductionRuntimeSiteDependencies {
  const actionDelayMs = options.actionDelayMs ?? LIVE_BROWSER_ACTION_DELAY_MS;
  const actionSequence = new BrowserActionSequence({
    delayMs: actionDelayMs,
    jitterMs: options.actionSleep ? 0 : LIVE_BROWSER_ACTION_JITTER_MS,
    initialDwellMs: LIVE_BROWSER_INITIAL_DWELL_MS,
    targetSettleMs: options.actionSleep ? 0 : LIVE_BROWSER_TARGET_SETTLE_MS,
    targetSettleJitterMs: options.actionSleep
      ? 0
      : LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
    ...(options.actionSleep ? { sleep: options.actionSleep } : {}),
  });
  const verificationStorage = new VerificationStorage({
    workspaceRoot: options.workspaceRoot,
  });
  const navigator = new LiveAppointmentNavigator({
    publicEntryUrl: options.publicEntryUrl,
    initialRequestUsesProxy: options.usingProxy ?? false,
    ...(options.proxyResponsivenessCheck === undefined
      ? {}
      : { proxyResponsivenessCheck: options.proxyResponsivenessCheck }),
    actionSequence,
    clock: options.clock,
    ...(options.pageChangeObserver === undefined
      ? {}
      : { pageChangeObserver: options.pageChangeObserver }),
  });
  const activeReceiptPages = new Map<string, ActiveReceiptPage>();
  const errorCollectors =
    new WeakMap<
      ProductionRuntimeAdapterFactoryInput["session"],
      SanitizedErrorEvidenceCollector
    >();
  const receiptStore = new EncryptedJsonStore(options.receiptEncryptionKey);
  const pdfExporter = new VerifiedPdfExporter(
    options.publicReceiptDirectory ?? resolve(options.workspaceRoot, "output", "pdf"),
  );
  const receiptRecoveryTask = new ReceiptRecoveryTask({
    store: options.receipts,
    // The task always prefers downloaderFor. Keep this narrow fallback so the
    // receipt task can retain its stable dependency contract.
    downloader: async () => {
      throw new ProductionSiteActionRequiredError();
    },
    downloaderFor: async ({ caseId, locator }) => {
      const key = activeReceiptKey(caseId, locator);
      const active = activeReceiptPages.get(key);
      if (!active) throw new ProductionSiteActionRequiredError();
      try {
        return await navigator.fetchReceipt({
          session: active.session,
          bookingCase: active.bookingCase,
          runId: active.runId,
          locator,
        });
      } finally {
        activeReceiptPages.delete(key);
      }
    },
    encryptedStore: receiptStore,
    destinationFor: (caseId, locator) => resolveOpaqueReceiptDestination(
      options.receiptDirectory,
      caseId,
      locator,
    ),
    expectedReceiptFor: async ({ caseId, locator }) => {
      const bookingCase = requireConfirmedCase(
        await options.cases.get(caseId),
        caseId,
      );
      if (bookingCase.confirmation?.confirmationId !== locator) {
        throw new ProductionSiteActionRequiredError();
      }
      return {
        locator,
        fullName: bookingCase.fullName,
        ...(bookingCase.confirmation.appointmentDate === undefined
          ? {}
          : { appointmentDate: bookingCase.confirmation.appointmentDate }),
        ...(bookingCase.confirmation.appointmentTime === undefined
          ? {}
          : { appointmentTime: bookingCase.confirmation.appointmentTime }),
        ...(bookingCase.confirmation.office === undefined
          ? {}
          : { office: bookingCase.confirmation.office }),
        ...(bookingCase.confirmation.procedure === undefined
          ? {}
          : { procedure: bookingCase.confirmation.procedure }),
      };
    },
    publishVerifiedReceipt: async (receipt) => {
      const bookingCase = requireConfirmedCase(
        await options.cases.get(receipt.caseId),
        receipt.caseId,
      );
      return pdfExporter.publishWithEvidence({
        ...receipt,
        fullName: bookingCase.fullName,
        ...(bookingCase.confirmation?.appointmentDate === undefined
          ? {}
          : { appointmentDate: bookingCase.confirmation.appointmentDate }),
        ...(bookingCase.confirmation?.appointmentTime === undefined
          ? {}
          : { appointmentTime: bookingCase.confirmation.appointmentTime }),
        ...(bookingCase.confirmation?.office === undefined
          ? {}
          : { office: bookingCase.confirmation.office }),
        ...(bookingCase.confirmation?.procedure === undefined
          ? {}
          : { procedure: bookingCase.confirmation.procedure }),
      });
    },
    workspaceRoot: options.workspaceRoot,
    updateConfirmationStatus: async (update) => {
      await options.receipts.persistBookingCaseReceipt({
        fence: update.fence,
        status: update.status,
        receiptRef: update.receiptRef,
        publishedPdfSha256: update.publishedPdfSha256,
        publishedPdfByteLength: update.publishedPdfByteLength,
        updatedAt: update.updatedAt,
        now: Date.parse(update.updatedAt),
      });
    },
    clock: options.clock,
  });

  const adapterFactory = (
    input: ProductionRuntimeAdapterFactoryInput,
  ) => {
    const confirmationProvider = createDomConfirmationProvider({
      metadata: () => ({
        source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
        confirmedAt: clockReading(options.clock).iso,
      }),
      proof: async ({ confirmation }) => {
        const durableCase = requireSubmittedCase(
          await options.cases.get(input.bookingCase.caseId),
          input,
        );
        const candidate = {
          locator: confirmation.locator,
          documentType: durableCase.documentType,
          documentNumber: durableCase.documentNumber,
          procedure: confirmation.procedure,
          office: confirmation.office,
          date: confirmation.date,
          time: confirmation.time,
        };
        const decision = new CommitReconciler().reconcile({
          bookingCase: durableCase,
          baseline: input.baseline,
          current: [candidate],
          queryAuthoritative: true,
          originalSlotStillValid: true,
        });
        if (decision.kind !== "CONFIRMED") {
          throw new ProductionSiteActionRequiredError();
        }
        return { baselineHash: input.baselineHash, decision };
      },
    });
    return new TomaDeHuellasAdapter({
      session: input.session,
      bookingCase: input.bookingCase,
      finalSubmitDispatcher: input.finalSubmitDispatcher,
      actionSequence,
      durability: input.durability,
      interactionProvider: input.interactionProvider,
      verification: async (page) => {
        let result: Awaited<ReturnType<typeof verification>> = null;
        try {
          for (let attempt = 1; attempt <= 4; attempt += 1) {
            result = await verification(page);
            if (result === null) {
              throw new VerificationWorkflowError(
                "VERIFICATION_IMAGE_NOT_FOUND",
              );
            }
            options.verificationLog?.(
              `[verification] 第${attempt}次：已截到图片 source=${result.source} width=${result.width} height=${result.height} imageBytes=${result.bytes}`,
            );
            await verificationStorage.store(result);

            let recognition;
            try {
              recognition = await recognizeVerificationText(result.image, {
                ...(options.verificationModelEvalDir === undefined
                  ? {}
                  : { modelEvalDir: options.verificationModelEvalDir }),
                ...(options.verificationLog === undefined
                  ? {}
                  : { log: options.verificationLog }),
              });
            } catch (error) {
              if (error instanceof VerificationWorkflowError) throw error;
              if (error instanceof VerificationTextRecognizerError) {
                throw new VerificationWorkflowError(
                  "VERIFICATION_MODEL_NOT_STARTED",
                );
              }
              throw error;
            }

            if (!recognition.accepted) {
              if (attempt === 4) {
                throw new VerificationWorkflowError(
                  "VERIFICATION_MODEL_REJECTED",
                );
              }
              options.verificationLog?.(
                `[verification] 第${attempt}次 accepted=false，点击 Recargar Captcha（第${attempt}次刷新，最多3次）`,
              );
              discardVerification(result);
              result = null;
              await reloadVerificationChallenge(page);
              options.verificationLog?.(
                "[verification] Recargar Captcha 已点击，验证码图片已更新",
              );
              continue;
            }

            options.verificationLog?.(
              `[verification] 第${attempt}次 accepted=true，执行 fillVerificationAnswer`,
            );
            const filled = await fillVerificationAnswer(page, recognition);
            options.verificationLog?.(
              `[verification] 输入框 selector=${filled.selector}`,
            );
            options.verificationLog?.(
              `[verification] 填写后立即读取 inputValue=${JSON.stringify(filled.immediateValue)}`,
            );
            options.verificationLog?.(
              `[verification] 等待150ms后 inputValue=${JSON.stringify(filled.settledValue)}`,
            );
            options.verificationLog?.(
              "[verification] 点击 Siguiente，并确认 Sí",
            );
            await advanceAfterVerification(page);
            return;
          }
        } catch (error) {
          if (error instanceof VerificationWorkflowError) {
            options.verificationLog?.(
              `[verification] 停在：${verificationFailureLabel(error.code)} (${error.code})`,
            );
          }
          throw error;
        } finally {
          discardVerification(result);
        }
      },
      confirmationProvider,
      pageChangeObserver: combinedPageChangeObserver(
        new JsonlPageChangeMonitor({
          outputDirectory: resolve(options.workspaceRoot, "reports", "page-changes"),
          caseId: input.bookingCase.caseId,
          runId: input.fence.runId,
        }),
        options.pageChangeObserver,
      ),
      ...(options.proxyResponsivenessCheck === undefined
        ? {}
        : { proxyResponsivenessCheck: options.proxyResponsivenessCheck }),
    });
  };

  return {
    navigate: async ({ bookingCase, session }) => {
      await errorCollectorFor(errorCollectors, session);
      try {
        await navigator.navigateToOptions({
          session,
          bookingCase,
          runId: session.binding.runId,
        });
      } catch (error) {
        if (error instanceof LiveNavigationError && error.code === "NO_SLOTS") {
          throw new ProductionNoSlotsError();
        }
        throw new ProductionSiteActionRequiredError(
          undefined,
          undefined,
          error instanceof LiveNavigationError
            ? productionNavigationErrorKind(error.code)
            : ErrorKind.PAGE_CHANGED,
        );
      }
    },
    authoritativeLookup: async ({ bookingCase, session, runId }) => {
      if (bookingCase.appointmentIntent === AppointmentIntent.CREATE_NEW) {
        // The live "Consultar Citas Confirmadas" surface requires a locator.
        // A new appointment has none, so remain on OPTIONS and let the site
        // enforce duplicates when the adapter selects "Solicitar Cita".
        return {
          checkedAt: clockReading(options.clock).iso,
          candidates: [],
        };
      }
      try {
        const result = await navigator.queryAuthoritativeFromOptions({
          session: session as ProductionRuntimeAdapterFactoryInput["session"],
          bookingCase,
          runId,
        });
        if (result.kind !== "AUTHORITATIVE") {
          throw new ProductionSiteActionRequiredError();
        }
        return {
          checkedAt: result.proof.checkedAt,
          candidates: structuredClone(result.proof.candidates),
        };
      } catch (error) {
        if (error instanceof ProductionSiteActionRequiredError) throw error;
        throw new ProductionSiteActionRequiredError();
      }
    },
    adapterFactory,
    captureErrorEvidence: async ({ session }) => {
      const page = await session.page();
      const captured = (await errorCollectorFor(
        errorCollectors,
        session,
      )).capture();
      if (actionableErrorEvidence(captured)) return captured;
      return stablePageErrorEvidence(page);
    },
    reconcilePendingCommit: async (input) => {
      const durableCase = await options.cases.get(input.bookingCase.caseId);
      if (
        durableCase === null ||
        durableCase.submission.count !== 1 ||
        durableCase.submission.dispatchedByRunId !== input.previousRunId
      ) {
        throw new ProductionSiteActionRequiredError();
      }
      const attempt = await options.runs.getAttempt(input.attemptId);
      if (
        attempt === null ||
        attempt.caseId !== durableCase.caseId ||
        attempt.runId !== input.previousRunId
      ) {
        throw new ProductionSiteActionRequiredError();
      }
      let postSubmit;
      try {
        postSubmit = await navigator.reconcilePostSubmit({
          session: input.session as ProductionRuntimeAdapterFactoryInput["session"],
          bookingCase: durableCase,
          runId: input.currentRunId,
          baseline: sanitizeBaseline([], durableCase.updatedAt),
        });
      } catch {
        throw new ProductionSiteActionRequiredError();
      }
      if (postSubmit.decision.kind === "SLOT_LOST") {
        return { kind: "SLOT_LOST" as const };
      }
      if (postSubmit.decision.kind !== "CONFIRMED") {
        return { kind: "UNKNOWN" as const };
      }
      const confirmedAt = postSubmit.proof.checkedAt;
      await options.runs.commitReconciledConfirmation({
        fence: input.fence,
        previousRunId: input.previousRunId,
        attemptId: input.attemptId,
        result: {
          confirmation: {
            locator: postSubmit.decision.candidate.locator,
            procedure: postSubmit.decision.candidate.procedure,
            office: postSubmit.decision.candidate.office,
            date: postSubmit.decision.candidate.date,
            time: postSubmit.decision.candidate.time,
            source: ConfirmationSource.CREATED_BY_THIS_ATTEMPT,
            confirmedAt,
          },
          proof: {
            baselineHash: attempt.baselineHash,
            decision: postSubmit.decision,
          },
        },
        now: input.now,
      });
      return {
        kind: "CONFIRMED" as const,
        receipt: {
          caseId: durableCase.caseId,
          locator: postSubmit.decision.locator,
          receiptStatus: ReceiptStatus.PENDING,
        },
      };
    },
    receiptInputFor: async ({ bookingCaseId, fence, runId, session }) => {
      if (
        fence.bookingCaseId !== bookingCaseId ||
        fence.runId !== runId ||
        session.binding.caseId !== bookingCaseId ||
        session.binding.runId !== runId
      ) {
        throw new ProductionSiteActionRequiredError();
      }
      const bookingCase = requireConfirmedCase(
        await options.cases.get(bookingCaseId),
        bookingCaseId,
      );
      const locator = bookingCase.confirmation!.confirmationId;
      activeReceiptPages.set(activeReceiptKey(bookingCaseId, locator), {
        session: session as ProductionRuntimeAdapterFactoryInput["session"],
        bookingCase,
        runId,
      });
      return {
        caseId: bookingCaseId,
        locator,
        receiptStatus: bookingCase.receipt.status,
      };
    },
    receiptRecoveryTask,
  };
}

function combinedPageChangeObserver(
  durable: PageChangeObserver,
  external: PageChangeObserver | undefined,
): PageChangeObserver {
  if (external === undefined) return durable;
  return {
    observe: async (input) => {
      await durable.observe(input);
      await external.observe(input).catch(() => undefined);
    },
  };
}

async function errorCollectorFor(
  collectors: WeakMap<
    ProductionRuntimeAdapterFactoryInput["session"],
    SanitizedErrorEvidenceCollector
  >,
  session: ProductionRuntimeAdapterFactoryInput["session"],
): Promise<SanitizedErrorEvidenceCollector> {
  const existing = collectors.get(session);
  if (existing !== undefined) return existing;
  const collector = new SanitizedErrorEvidenceCollector(await session.page());
  collectors.set(session, collector);
  return collector;
}

function actionableErrorEvidence(evidence: ErrorEvidence): boolean {
  return evidence.httpStatus === 403 ||
    evidence.httpStatus === 429 ||
    (
      typeof evidence.httpStatus === "number" &&
      evidence.httpStatus >= 500 &&
      evidence.httpStatus <= 599
    ) ||
    typeof evidence.navigationError === "string" ||
    typeof evidence.browserError === "string" ||
    typeof evidence.proxyErrorCode === "string" ||
    evidence.sessionExpired === true ||
    evidence.validationError === true;
}

async function stablePageErrorEvidence(
  page: Page,
): Promise<ErrorEvidence | null> {
  const text = await page.locator("body").innerText({ timeout: 1_000 })
    .catch(() => "");
  const normalized = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("en");
  if (
    /request rejected|access denied|access blocked|acceso denegado|ip bloqueada/
      .test(normalized)
  ) return { semanticText: ["request rejected"] };
  if (/too many requests|demasiadas solicitudes/.test(normalized)) {
    return { semanticText: ["too many requests"] };
  }
  if (/session expired|sesion caducada|sesion expirada/.test(normalized)) {
    return { sessionExpired: true };
  }
  if (/service unavailable|servicio no disponible/.test(normalized)) {
    return { httpStatus: 503 };
  }
  return null;
}

function verificationFailureLabel(
  code: import("../interaction/index.js").VerificationWorkflowErrorCode,
): string {
  switch (code) {
    case "VERIFICATION_IMAGE_NOT_FOUND":
      return "没截到图片";
    case "VERIFICATION_MODEL_NOT_STARTED":
      return "模型没有启动";
    case "VERIFICATION_MODEL_REJECTED":
      return "模型拒绝结果";
    case "VERIFICATION_RELOAD_FAILED":
      return "刷新验证码失败";
    case "VERIFICATION_ADVANCE_FAILED":
      return "验证码填写后无法进入下一步";
    case "VERIFICATION_INPUT_NOT_FOUND":
      return "没找到输入框";
    case "VERIFICATION_FILL_FAILED":
      return "填写失败";
    case "VERIFICATION_CLEARED_AFTER_FILL":
      return "填写后被网页清空";
  }
}

export function productionNavigationErrorKind(
  code: LiveNavigationError["code"],
): ErrorKind {
  switch (code) {
    case "BLOCKED":
      return ErrorKind.BLOCKED;
    case "RATE_LIMITED":
      return ErrorKind.RATE_LIMITED;
    case "PROXY_TRANSPORT_ERROR":
      return ErrorKind.PROXY_TRANSPORT_ERROR;
    case "NETWORK_TIMEOUT":
    case "DEADLINE_EXCEEDED":
      return ErrorKind.NETWORK_ERROR;
    case "INTERACTION_REQUIRED":
      return ErrorKind.INTERACTION_REQUIRED;
    case "AMBIGUOUS_RESULT":
      return ErrorKind.AMBIGUOUS_PAGE;
    default:
      return ErrorKind.PAGE_CHANGED;
  }
}

export function resolveDefaultReceiptDirectory(dataPath: string): string {
  return resolve(dirname(dataPath), "receipts");
}
