import type { Dialog, Locator, Page } from "playwright";

import {
  LiveNavigationError,
  type LiveAppointmentNavigator,
  type LiveNavigationErrorCode,
} from "../browser/index.js";
import type { BookingCase } from "../domain/index.js";
import {
  findSemanticControl,
  selectOptionBySemanticTarget,
  type SemanticControlSpec,
} from "../handlers/index.js";
import {
  BrowserActionSequence,
  LIVE_BROWSER_ACTION_DELAY_MS,
  LIVE_BROWSER_ACTION_JITTER_MS,
  LIVE_BROWSER_CLICK_DELAY_MS,
  LIVE_BROWSER_INITIAL_DWELL_MS,
  LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
  LIVE_BROWSER_TARGET_SETTLE_MS,
  type RunBoundBrowserContext,
} from "../runtime/index.js";

const CANCEL_OPTION: SemanticControlSpec = {
  role: "button",
  roleNames: ["Anular Cita", "Anular cita"],
  names: ["btnAnular", "anularCita"],
  ids: ["btnAnular", "anularCita"],
  texts: ["Anular Cita"],
};

const APPOINTMENT_LOCATOR_TEXTBOX: SemanticControlSpec = {
  role: "textbox",
  roleNames: [
    "JUSTIFICANTE DE CITA PREVIA:",
    "Justificante de cita previa",
    "Número de justificante de cita",
    "Numero de justificante de cita",
    "Número de cita",
    "Numero de cita",
    "Localizador",
    "Código localizador",
    "Codigo localizador",
  ],
  labels: [
    "JUSTIFICANTE DE CITA PREVIA:",
    "Justificante de cita previa",
    "Número de justificante de cita",
    "Numero de justificante de cita",
    "Nº de justificante de cita",
    "N° de justificante de cita",
    "Número de cita",
    "Numero de cita",
    "Localizador",
    "Código localizador",
    "Codigo localizador",
  ],
  names: [
    "txtIdLoca",
    "txtIdCita",
    "txtCodCita",
    "txtNumCita",
    "txtLocalizador",
    "localizador",
    "locator",
    "numeroCita",
    "numJustificante",
  ],
  ids: [
    "txtIdLoca",
    "txtIdCita",
    "txtCodCita",
    "txtNumCita",
    "txtLocalizador",
    "localizador",
    "locator",
    "numeroCita",
    "numJustificante",
  ],
};

const APPOINTMENT_LOCATOR_SELECT: SemanticControlSpec = {
  ...APPOINTMENT_LOCATOR_TEXTBOX,
  role: "combobox",
};

const LOOKUP_CANCELLATION: SemanticControlSpec = {
  role: "button",
  roleNames: ["Consultar"],
  names: ["btnConsultar", "consultar"],
  ids: ["btnConsultar", "consultar"],
  texts: ["Consultar"],
};

const FINAL_CANCELLATION: SemanticControlSpec = {
  names: ["btnAnular"],
  ids: ["btnAnular"],
};

const CANCELLATION_CHECKBOX: SemanticControlSpec = {
  names: ["chkTotal"],
  ids: ["chkTotal"],
};

const CONFIRM_CANCELLATION: SemanticControlSpec = {
  texts: ["Sí", "Si", "SI", "Aceptar", "aceptar"],
  textSelector: [
    "#popup_panel button",
    "#popup_panel input[type=button]",
    "[role=dialog] button",
    "[role=dialog] input[type=button]",
    ".ui-dialog button",
    ".ui-dialog input[type=button]",
    "#confirmacion button",
  ].join(", "),
};

export type CancellationPreparationErrorCode =
  | "INVALID_INPUT"
  | `OPTIONS_${LiveNavigationErrorCode}`
  | "CANCEL_OPTION_NOT_FOUND"
  | "CANCEL_FORM_NOT_FOUND"
  | "APPOINTMENT_FIELD_NOT_FOUND"
  | "LOOKUP_CONTROL_NOT_FOUND"
  | "CANCELLATION_RESULT_NOT_FOUND"
  | "FINAL_CANCELLATION_NOT_FOUND"
  | "CANCELLATION_CHECKBOX_NOT_FOUND"
  | "CANCELLATION_NOT_CONFIRMED"
  | "FILL_FAILED"
  | "VALUE_CLEARED";

export class CancellationPreparationError extends Error {
  public constructor(readonly code: CancellationPreparationErrorCode) {
    super(code);
    this.name = "CancellationPreparationError";
  }
}

export interface CancellationPreparationInput {
  readonly session: RunBoundBrowserContext;
  readonly bookingCase: BookingCase;
  readonly runId: string;
  readonly appointmentLocator: string;
}

export interface CancellationPreparationProof {
  readonly kind: "CANCELLATION_PREPARED";
  readonly optionsReached: true;
  readonly cancelOptionClicked: true;
  readonly appointmentLocatorVerified: true;
  readonly documentNumberVerified: true;
  readonly finalCancellationClicked: false;
  readonly observedAt: string;
}

export interface CancellationExecutionProof {
  readonly kind: "CANCELLATION_CONFIRMED";
  readonly optionsReached: true;
  readonly cancelOptionClicked: true;
  readonly appointmentLocatorVerified: true;
  readonly documentNumberVerified: true;
  readonly finalCancellationClicked: true;
  readonly observedAt: string;
}

export interface CancellationPreparerOptions {
  readonly navigator: Pick<LiveAppointmentNavigator, "navigateToOptions">;
  readonly actionSequence?: BrowserActionSequence;
  readonly controlTimeoutMs?: number;
  readonly verificationDelayMs?: number;
  readonly clock?: () => Date;
  readonly onFinalCancellationClicked?: () => void;
}

export class CancellationPreparer {
  readonly #navigator: Pick<LiveAppointmentNavigator, "navigateToOptions">;
  readonly #actions: BrowserActionSequence;
  readonly #controlTimeoutMs: number;
  readonly #verificationDelayMs: number;
  readonly #clock: () => Date;
  readonly #onFinalCancellationClicked: () => void;

  public constructor(options: CancellationPreparerOptions) {
    this.#navigator = options.navigator;
    this.#actions = options.actionSequence ?? new BrowserActionSequence({
      delayMs: LIVE_BROWSER_ACTION_DELAY_MS,
      jitterMs: LIVE_BROWSER_ACTION_JITTER_MS,
      initialDwellMs: LIVE_BROWSER_INITIAL_DWELL_MS,
      targetSettleMs: LIVE_BROWSER_TARGET_SETTLE_MS,
      targetSettleJitterMs: LIVE_BROWSER_TARGET_SETTLE_JITTER_MS,
    });
    this.#controlTimeoutMs = positiveInteger(
      options.controlTimeoutMs ?? 15_000,
      "controlTimeoutMs",
    );
    this.#verificationDelayMs = positiveInteger(
      options.verificationDelayMs ?? 250,
      "verificationDelayMs",
    );
    this.#clock = options.clock ?? (() => new Date());
    this.#onFinalCancellationClicked = options.onFinalCancellationClicked ?? (() => undefined);
  }

  public async prepare(
    input: CancellationPreparationInput,
  ): Promise<CancellationPreparationProof> {
    const appointmentLocator = requiredValue(
      input?.appointmentLocator,
      "appointmentLocator",
    );
    const documentNumber = requiredValue(
      input?.bookingCase?.documentNumber,
      "documentNumber",
    );
    requiredValue(input?.runId, "runId");
    input.session.assertBinding(input.bookingCase.caseId, input.runId);

    try {
      await this.#navigator.navigateToOptions({
        session: input.session,
        bookingCase: input.bookingCase,
        runId: input.runId,
      });
    } catch (error) {
      throw new CancellationPreparationError(
        error instanceof LiveNavigationError
          ? `OPTIONS_${error.code}`
          : "OPTIONS_NAVIGATION_FAILED",
      );
    }

    const page = await input.session.page();
    const cancelOption = await findRequiredControl(
      page,
      [CANCEL_OPTION],
      this.#controlTimeoutMs,
      "CANCEL_OPTION_NOT_FOUND",
    );
    try {
      await this.#actions.performAt(
        page,
        cancelOption,
        () => cancelOption.click({
          timeout: this.#controlTimeoutMs,
          delay: LIVE_BROWSER_CLICK_DELAY_MS,
        }),
        "click",
      );
    } catch {
      throw new CancellationPreparationError("CANCEL_FORM_NOT_FOUND");
    }

    const appointmentField = await findRequiredControl(
      page,
      [APPOINTMENT_LOCATOR_TEXTBOX, APPOINTMENT_LOCATOR_SELECT],
      this.#controlTimeoutMs,
      "APPOINTMENT_FIELD_NOT_FOUND",
    );
    try {
      await enterControlValue(
        this.#actions,
        page,
        appointmentField,
        appointmentLocator,
        this.#controlTimeoutMs,
      );
    } catch {
      throw new CancellationPreparationError("FILL_FAILED");
    }

    await requireControlValue(appointmentField, appointmentLocator, "FILL_FAILED");
    await page.waitForTimeout(this.#verificationDelayMs);
    await requireControlValue(appointmentField, appointmentLocator, "VALUE_CLEARED");

    // Reaching OPTIONS proves the navigator already submitted this exact
    // BookingCase identity, including its NIE. The cancellation page itself
    // asks only for the saved appointment reference.
    if (documentNumber !== input.bookingCase.documentNumber.trim()) {
      throw new CancellationPreparationError("INVALID_INPUT");
    }
    const lookup = await findRequiredControl(
      page,
      [LOOKUP_CANCELLATION],
      this.#controlTimeoutMs,
      "LOOKUP_CONTROL_NOT_FOUND",
    );
    try {
      await this.#actions.performAt(
        page,
        lookup,
        () => lookup.click({
          timeout: this.#controlTimeoutMs,
          delay: LIVE_BROWSER_CLICK_DELAY_MS,
        }),
        "click",
      );
    } catch {
      throw new CancellationPreparationError("CANCELLATION_RESULT_NOT_FOUND");
    }
    const resultPath = new URL(page.url()).pathname;
    if (!/\/acVerAnularCita\/?$/i.test(resultPath) && resultPath !== "/cancel/review") {
      throw new CancellationPreparationError("CANCELLATION_RESULT_NOT_FOUND");
    }
    await findRequiredControl(
      page,
      [FINAL_CANCELLATION],
      this.#controlTimeoutMs,
      "CANCELLATION_RESULT_NOT_FOUND",
    );

    const observedAt = this.#clock();
    if (!(observedAt instanceof Date) || !Number.isFinite(observedAt.getTime())) {
      throw new CancellationPreparationError("INVALID_INPUT");
    }
    return {
      kind: "CANCELLATION_PREPARED",
      optionsReached: true,
      cancelOptionClicked: true,
      appointmentLocatorVerified: true,
      documentNumberVerified: true,
      finalCancellationClicked: false,
      observedAt: observedAt.toISOString(),
    };
  }

  public async confirm(
    input: CancellationPreparationInput,
  ): Promise<CancellationExecutionProof> {
    const prepared = await this.prepare(input);
    return this.confirmPrepared(input, prepared);
  }

  public async confirmPrepared(
    input: CancellationPreparationInput,
    prepared: CancellationPreparationProof,
  ): Promise<CancellationExecutionProof> {
    if (
      prepared?.kind !== "CANCELLATION_PREPARED" ||
      prepared.finalCancellationClicked !== false
    ) {
      throw new CancellationPreparationError("INVALID_INPUT");
    }
    input.session.assertBinding(input.bookingCase.caseId, input.runId);
    const page = await input.session.page();
    const pagePath = new URL(page.url()).pathname;
    if (!/\/acVerAnularCita\/?$/i.test(pagePath) && pagePath !== "/cancel/review") {
      throw new CancellationPreparationError("FINAL_CANCELLATION_NOT_FOUND");
    }
    const confirmationCheckbox = await findRequiredControl(
      page,
      [CANCELLATION_CHECKBOX],
      this.#controlTimeoutMs,
      "CANCELLATION_CHECKBOX_NOT_FOUND",
    );
    if (!(await confirmationCheckbox.isChecked())) {
      try {
        await this.#actions.performAt(
          page,
          confirmationCheckbox,
          () => confirmationCheckbox.check({ timeout: this.#controlTimeoutMs }),
          "check",
        );
      } catch {
        throw new CancellationPreparationError("CANCELLATION_NOT_CONFIRMED");
      }
    }
    if (!(await confirmationCheckbox.isChecked())) {
      throw new CancellationPreparationError("CANCELLATION_NOT_CONFIRMED");
    }
    const finalControl = await findRequiredControl(
      page, [FINAL_CANCELLATION], this.#controlTimeoutMs, "FINAL_CANCELLATION_NOT_FOUND",
    );
    let unexpectedDialog = false;
    let cancellationDialogAccepted = false;
    let finalCancellationRecorded = false;
    const recordFinalCancellation = (): void => {
      if (finalCancellationRecorded) return;
      finalCancellationRecorded = true;
      this.#onFinalCancellationClicked();
    };
    let dialogResolution: Promise<void> | null = null;
    const onDialog = (dialog: Dialog): void => {
      if (
        !cancellationDialogAccepted &&
        dialog.type() === "confirm" &&
        isNativeCancellationConfirmation(dialog.message())
      ) {
        cancellationDialogAccepted = true;
        dialogResolution = dialog.accept()
          .then(recordFinalCancellation)
          .catch(() => {
            unexpectedDialog = true;
          });
        return;
      }
      unexpectedDialog = true;
      dialogResolution = dialog.dismiss().catch(() => undefined);
    };
    page.on("dialog", onDialog);
    try {
      await this.#actions.performAt(
        page, finalControl,
        () => finalControl.click({ timeout: this.#controlTimeoutMs, delay: LIVE_BROWSER_CLICK_DELAY_MS }),
        "click",
      );
      await page.waitForTimeout(this.#verificationDelayMs);
      if (dialogResolution !== null) await dialogResolution;
      if (unexpectedDialog) throw new Error("unexpected cancellation dialog");
      if (cancellationDialogAccepted) {
        recordFinalCancellation();
      } else {
        const dialogConfirm = await findOptionalControl(
          page,
          [CONFIRM_CANCELLATION],
          Math.min(this.#controlTimeoutMs, 2_000),
        );
        if (dialogConfirm) {
          await this.#actions.performAt(
            page, dialogConfirm,
            () => dialogConfirm.click({ timeout: this.#controlTimeoutMs, delay: LIVE_BROWSER_CLICK_DELAY_MS }),
            "click",
          );
          recordFinalCancellation();
          await page.waitForTimeout(this.#verificationDelayMs);
        } else {
          recordFinalCancellation();
        }
      }
    } catch {
      throw new CancellationPreparationError("CANCELLATION_NOT_CONFIRMED");
    } finally {
      page.off("dialog", onDialog);
    }
    const confirmedPath = new URL(page.url()).pathname;
    const pageText = await page.locator("body").innerText().catch(() => "");
    if (
      /\/acVerAnularCita\/?$/i.test(confirmedPath) || confirmedPath === "/cancel/review" ||
      !/(?:cita\s+(?:anulad|cancelad)|anulaci[oó]n.*(?:realizada|correcta|confirmada)|se\s+ha\s+anulad)/i.test(pageText)
    ) {
      throw new CancellationPreparationError("CANCELLATION_NOT_CONFIRMED");
    }
    return {
      kind: "CANCELLATION_CONFIRMED",
      optionsReached: prepared.optionsReached,
      cancelOptionClicked: prepared.cancelOptionClicked,
      appointmentLocatorVerified: prepared.appointmentLocatorVerified,
      documentNumberVerified: prepared.documentNumberVerified,
      finalCancellationClicked: true,
      observedAt: this.#clock().toISOString(),
    };
  }
}

async function findOptionalControl(
  page: Page,
  specs: readonly SemanticControlSpec[],
  timeoutMs: number,
): Promise<Locator | null> {
  const deadline = Date.now() + timeoutMs;
  do {
    for (const spec of specs) {
      const found = await findSemanticControl(page, spec).catch(() => null);
      if (found) return found;
    }
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(Math.min(50, Math.max(1, deadline - Date.now())));
  } while (true);
}

async function findRequiredControl(
  page: Page,
  specs: readonly SemanticControlSpec[],
  timeoutMs: number,
  errorCode: Extract<
    CancellationPreparationErrorCode,
    | "CANCEL_OPTION_NOT_FOUND"
    | "APPOINTMENT_FIELD_NOT_FOUND"
    | "LOOKUP_CONTROL_NOT_FOUND"
    | "CANCELLATION_RESULT_NOT_FOUND"
    | "FINAL_CANCELLATION_NOT_FOUND"
    | "CANCELLATION_CHECKBOX_NOT_FOUND"
  >,
): Promise<Locator> {
  const deadline = Date.now() + timeoutMs;
  do {
    for (const spec of specs) {
      try {
        const found = await findSemanticControl(page, spec);
        if (found) return found;
      } catch {
        throw new CancellationPreparationError(errorCode);
      }
    }
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(Math.min(50, Math.max(1, deadline - Date.now())));
  } while (true);
  throw new CancellationPreparationError(errorCode);
}

async function enterControlValue(
  actions: BrowserActionSequence,
  page: Page,
  control: Locator,
  value: string,
  timeout: number,
): Promise<void> {
  const tagName = await control.evaluate((element) =>
    element.tagName.toLocaleLowerCase("en")
  );
  if (tagName === "select") {
    await actions.performAt(
      page,
      control,
      () => selectOptionBySemanticTarget(control, [value]),
      "select",
    );
    return;
  }
  await actions.fill(page, control, value, { timeout });
}

async function requireControlValue(
  control: Locator,
  expected: string,
  code: "FILL_FAILED" | "VALUE_CLEARED",
): Promise<void> {
  let actual: string;
  try {
    actual = await control.inputValue();
  } catch {
    throw new CancellationPreparationError(code);
  }
  if (actual !== expected) throw new CancellationPreparationError(code);
}

function requiredValue(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new CancellationPreparationError("INVALID_INPUT");
  }
  const normalized = value.trim();
  if (normalized.length > 128) {
    throw new CancellationPreparationError("INVALID_INPUT");
  }
  return normalized;
}

function isNativeCancellationConfirmation(message: string): boolean {
  const normalized = message
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("es");
  return /\b(cancel|anul)\w*/.test(normalized) &&
    /\b(cita|reserv|seleccion)\w*/.test(normalized);
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive integer`);
  }
  return value;
}
