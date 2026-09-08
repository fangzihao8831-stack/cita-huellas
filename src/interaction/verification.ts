import type { Dialog, Locator, Page } from "playwright";

import {
  appointmentDateIsIdeal,
  appointmentPreferenceTier,
  appointmentTimeIsIdeal,
  appointmentWindowDates,
  rankAppointmentCandidates,
  type AppointmentWindow,
} from "../domain/index.js";
import { BrowserActionSequence } from "../runtime/browser-action-sequence.js";
import type { AppointmentSelectionMetadata } from "../runtime/run-browser-context.js";

const HUECO_SLOT_SELECTOR = [
  '[id^="HUECO" i][role="button"]',
  'a[id^="HUECO" i]',
  'button[id^="HUECO" i]',
].join(",");

type VerificationSource =
  | "IMAGE"
  | "CANVAS"
  | "IFRAME"
  | "SVG"
  | "CONTAINER";

export interface VerificationOptions {
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly actionSequence?: BrowserActionSequence;
  readonly acceptableDates?: readonly string[];
  readonly acceptableTimeRanges?: readonly {
    readonly start: string;
    readonly end: string;
  }[];
  /** Normalized window used by the shared ranking policy. */
  readonly appointmentWindow?: AppointmentWindow | null;
  /** Best-effort evidence of the live calendar and all currently visible slots. */
  readonly onSlotOptionsVisible?: () => Promise<void> | void;
}

export interface VerificationResult {
  readonly image: Buffer;
  readonly source: VerificationSource;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
}

export type VerificationWorkflowErrorCode =
  | "VERIFICATION_IMAGE_NOT_FOUND"
  | "VERIFICATION_MODEL_NOT_STARTED"
  | "VERIFICATION_MODEL_REJECTED"
  | "VERIFICATION_RELOAD_FAILED"
  | "VERIFICATION_ADVANCE_FAILED"
  | "VERIFICATION_INPUT_NOT_FOUND"
  | "VERIFICATION_FILL_FAILED"
  | "VERIFICATION_CLEARED_AFTER_FILL"
  | "VERIFICATION_CALENDAR_DATE_INCOMPLETE"
  | "VERIFICATION_CALENDAR_RESTORE_FAILED"
  | "VERIFICATION_CALENDAR_SELECTION_CHANGED"
  | "VERIFICATION_CALENDAR_NO_MATCH"
  | "APPOINTMENT_SLOT_UNPARSEABLE";

export class VerificationWorkflowError extends Error {
  public constructor(readonly code: VerificationWorkflowErrorCode) {
    super(code);
    this.name = "VerificationWorkflowError";
  }
}

export interface VerificationRecognitionDecision {
  readonly answer: string;
  readonly confidence: number;
  readonly accepted: boolean;
  readonly review: boolean;
}

export interface VerificationFillResult {
  readonly answer: string;
  readonly selector: "#captcha" | 'input[name="txtCaptcha"]';
  readonly immediateValue: string;
  readonly settledValue: string;
}

export interface VerificationFillOptions {
  readonly inputTimeoutMs?: number;
  readonly actionSequence?: BrowserActionSequence;
  /** Best-effort diagnostics invoked only after the entered value is stable. */
  readonly onFilled?: () => Promise<void> | void;
}

export interface VerificationReloadOptions {
  readonly timeoutMs?: number;
  readonly actionSequence?: BrowserActionSequence;
  /** Invoked after the refreshed page has had its booking controls restored. */
  readonly afterReload?: () => Promise<void> | void;
}

type AppointmentSelectionKind = "SELECT" | "RADIO" | "VALUE" | "HUECO";

interface AppointmentSelectionSnapshot {
  readonly kind: AppointmentSelectionKind;
  readonly tag: "input" | "select" | "textarea" | "a" | "button" | "div";
  readonly type: string | null;
  readonly id: string | null;
  readonly name: string | null;
  readonly value: string;
  readonly label: string;
  readonly date?: string;
  readonly time?: string;
  readonly slotId?: string;
}

export interface VerificationAdvanceOptions {
  readonly timeoutMs?: number;
  readonly actionSequence?: BrowserActionSequence;
  readonly acceptableDates?: readonly string[];
  readonly acceptableTimeRanges?: readonly {
    readonly start: string;
    readonly end: string;
  }[];
  /** Normalized window used by the shared ranking policy. */
  readonly appointmentWindow?: AppointmentWindow | null;
  /** Best-effort run-local metadata for the candidate selected on this page. */
  readonly onSlotSelected?: (
    selection: VerificationAppointmentSelection,
  ) => Promise<void> | void;
}

/** Preference facts for the candidate selected by a verification advance. */
export type VerificationAppointmentSelection = AppointmentSelectionMetadata;

interface VerificationCandidate {
  readonly locator: Locator;
  readonly source: VerificationSource;
  readonly score: number;
  readonly width: number;
  readonly height: number;
}

interface VerificationCandidateSnapshot {
  readonly source: VerificationSource;
  readonly score: number;
  readonly width: number;
  readonly height: number;
}

interface VerificationCapture {
  readonly image: Buffer;
  readonly width: number;
  readonly height: number;
  readonly key: string;
}

const VERIFICATION_VISUAL_SELECTOR = [
  "img",
  "canvas",
  "iframe",
  "svg",
  'object[type*="image" i]',
  '[id*="captcha" i]:not(input):not(textarea):not(select):not(script):not(style)',
  '[class*="captcha" i]:not(input):not(textarea):not(select):not(script):not(style)',
].join(",");

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export async function verification(
  page: Page,
  options: VerificationOptions = {},
): Promise<VerificationResult | null> {
  const timeoutMs = nonNegativeInteger(options.timeoutMs ?? 5_000, "timeoutMs");
  const pollIntervalMs = positiveInteger(
    options.pollIntervalMs ?? 200,
    "pollIntervalMs",
  );
  // Preserve the arrival state even if selecting a calendar date fails.
  try {
    await options.onSlotOptionsVisible?.();
  } catch {
    // Diagnostics must never alter the appointment flow.
  }
  await prepareAppointmentCalendar(page, options, timeoutMs);
  try {
    await options.onSlotOptionsVisible?.();
  } catch {
    // Diagnostics must never alter the appointment flow.
  }
  const deadlineAt = Date.now() + timeoutMs;

  do {
    const candidates = await findVerificationCandidates(page);
    for (const candidate of candidates) {
      try {
        const capture = await captureStableVerification(page, candidate);
        if (capture === null) continue;
        return {
          image: capture.image,
          source: candidate.source,
          width: capture.width,
          height: capture.height,
          bytes: capture.image.length,
        };
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "VERIFICATION_IMAGE_INVALID"
        ) {
          throw error;
        }
      }
    }

    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return null;
    await page.waitForTimeout(Math.min(pollIntervalMs, remainingMs));
  } while (true);
}

export function discardVerification(
  result: VerificationResult | null,
): void {
  result?.image.fill(0);
}

export async function fillVerificationAnswer(
  page: Page,
  decision: VerificationRecognitionDecision,
  options: VerificationFillOptions = {},
): Promise<VerificationFillResult> {
  if (!decision.accepted) {
    throw new VerificationWorkflowError("VERIFICATION_MODEL_REJECTED");
  }

  const target = await findVerificationInput(
    page,
    nonNegativeInteger(options.inputTimeoutMs ?? 5_000, "inputTimeoutMs"),
  );
  if (target === null) {
    throw new VerificationWorkflowError("VERIFICATION_INPUT_NOT_FOUND");
  }

  try {
    await verificationActions(options.actionSequence).fill(
      page,
      target.locator,
      decision.answer,
    );
  } catch {
    if (await target.locator.inputValue().catch(() => null) === "") {
      throw new VerificationWorkflowError("VERIFICATION_CLEARED_AFTER_FILL");
    }
    throw new VerificationWorkflowError("VERIFICATION_FILL_FAILED");
  }

  let immediateValue: string;
  try {
    immediateValue = await target.locator.inputValue();
  } catch {
    throw new VerificationWorkflowError("VERIFICATION_FILL_FAILED");
  }
  if (immediateValue !== decision.answer) {
    throw new VerificationWorkflowError("VERIFICATION_FILL_FAILED");
  }

  await page.waitForTimeout(150);

  let settledValue: string;
  try {
    settledValue = await target.locator.inputValue();
  } catch {
    throw new VerificationWorkflowError("VERIFICATION_FILL_FAILED");
  }
  if (settledValue.length === 0) {
    throw new VerificationWorkflowError("VERIFICATION_CLEARED_AFTER_FILL");
  }
  if (settledValue !== decision.answer) {
    throw new VerificationWorkflowError("VERIFICATION_FILL_FAILED");
  }

  try {
    await options.onFilled?.();
  } catch {
    // Diagnostics must never change a valid verification result.
  }

  return {
    answer: decision.answer,
    selector: target.selector,
    immediateValue,
    settledValue,
  };
}

export async function reloadVerificationChallenge(
  page: Page,
  options: VerificationReloadOptions = {},
): Promise<void> {
  const timeoutMs = nonNegativeInteger(options.timeoutMs ?? 5_000, "timeoutMs");
  const actions = verificationActions(options.actionSequence);
  let appointmentSelections: readonly AppointmentSelectionSnapshot[];
  try {
    appointmentSelections = await captureAppointmentSelections(page);
  } catch {
    throw new VerificationWorkflowError("VERIFICATION_RELOAD_FAILED");
  }
  const imageSelector = 'img[alt="captcha" i]';
  const image = page.locator(imageSelector).first();
  const previousSource = await image.getAttribute("src").catch(() => null);
  const reload = page.locator('a[title="Recargar Captcha" i]').first();

  if (
    previousSource === null ||
    await reload.count() === 0 ||
    !(await reload.isVisible().catch(() => false))
  ) {
    throw new VerificationWorkflowError("VERIFICATION_RELOAD_FAILED");
  }

  try {
    await actions.click(page, reload, { timeout: timeoutMs });
    await page.waitForFunction(
      ({ selector, previous }) => {
        const element = document.querySelector(selector);
        return element instanceof HTMLImageElement &&
          element.complete &&
          element.naturalWidth > 0 &&
          element.naturalHeight > 0 &&
          element.getAttribute("src") !== previous;
      },
      { selector: imageSelector, previous: previousSource },
      { timeout: timeoutMs },
    );
    await restoreAppointmentSelections(
      page,
      appointmentSelections,
      timeoutMs,
      actions,
    );
    await options.afterReload?.();
  } catch {
    throw new VerificationWorkflowError("VERIFICATION_RELOAD_FAILED");
  }
}

async function captureAppointmentSelections(
  page: Page,
): Promise<readonly AppointmentSelectionSnapshot[]> {
  const snapshots = await page
    .locator('input:not([type="hidden"]), select, textarea')
    .evaluateAll((controls) => {
      const normalize = (value: string): string => value
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLocaleLowerCase("es");
      const isAppointmentControl = (control: Element): boolean => {
        const labelled = control instanceof HTMLInputElement ||
            control instanceof HTMLSelectElement ||
            control instanceof HTMLTextAreaElement
          ? Array.from(control.labels ?? []).map((label) => label.textContent ?? "")
          : [];
        const surrounding = [control.closest("label")?.textContent ?? ""];
        let parent = control.parentElement;
        for (let level = 0; parent !== null && level < 2; level += 1) {
          surrounding.push(parent.textContent ?? "");
          parent = parent.parentElement;
        }
        const description = normalize([
          control.id,
          control.getAttribute("name") ?? "",
          control.getAttribute("aria-label") ?? "",
          control.getAttribute("placeholder") ?? "",
          ...labelled,
          ...surrounding,
        ].join(" "));
        return /\b(?:fecha|dia|hora|horario|cita|slot|turno|appointment|calendari)\w*/.test(
          description,
        );
      };
      const output: Array<{
        kind: AppointmentSelectionKind;
        tag: "input" | "select" | "textarea";
        type: string | null;
        id: string | null;
        name: string | null;
        value: string;
        label: string;
      }> = [];
      for (const control of controls) {
        if (
          !(control instanceof HTMLInputElement) &&
          !(control instanceof HTMLSelectElement) &&
          !(control instanceof HTMLTextAreaElement)
        ) continue;
        if (control.disabled || !isAppointmentControl(control)) continue;
        const tag = control.tagName.toLocaleLowerCase("en") as
          | "input"
          | "select"
          | "textarea";
        const type = control instanceof HTMLInputElement
          ? control.type.toLocaleLowerCase("en")
          : null;
        if (control instanceof HTMLSelectElement && control.value !== "") {
          const selected = control.selectedOptions.item(0);
          output.push({
            kind: "SELECT",
            tag,
            type,
            id: control.id || null,
            name: control.getAttribute("name"),
            value: control.value,
            label: selected?.textContent?.replace(/\s+/g, " ").trim() ?? "",
          });
          continue;
        }
        if (control instanceof HTMLInputElement && type === "radio" && control.checked) {
          output.push({
            kind: "RADIO",
            tag,
            type,
            id: control.id || null,
            name: control.getAttribute("name"),
            value: control.value,
            label: "",
          });
          continue;
        }
        if (
          control instanceof HTMLInputElement &&
          ["date", "time", "text"].includes(type ?? "") &&
          control.value !== ""
        ) {
          output.push({
            kind: "VALUE",
            tag,
            type,
            id: control.id || null,
            name: control.getAttribute("name"),
            value: control.value,
            label: "",
          });
        }
      }
      return output;
    });
  const selectedHueco = await page.locator(HUECO_SLOT_SELECTOR).evaluateAll((elements) => {
    const selectedValue = Array.from(
      document.querySelectorAll('input[type="hidden"]'),
    ).map((element) => (element as HTMLInputElement).value)
      .find((value) => /^HUECO/i.test(value));
    const selected = elements.find((element) =>
      element.id === selectedValue ||
      element.getAttribute("aria-pressed") === "true" ||
      element.getAttribute("aria-selected") === "true" ||
      element.getAttribute("data-selected") === "true" ||
      element.classList.contains("selected") ||
      element.classList.contains("ui-state-active")
    );
    if (selected === undefined) {
      return selectedValue === undefined
        ? null
        : { missingId: selectedValue };
    }
    const cell = selected.closest("td");
    const row = selected.closest("tr");
    const table = selected.closest("table");
    const className = [...(cell?.classList ?? [])]
      .find((value) => /^colFecha\d+$/i.test(value));
    const dateHeader = className === undefined
      ? null
      : [...(table?.querySelectorAll("th") ?? [])]
        .find((header) => header.classList.contains(className));
    return {
      id: selected.id,
      tag: selected.tagName.toLocaleLowerCase("en"),
      type: selected instanceof HTMLButtonElement
        ? selected.type.toLocaleLowerCase("en")
        : null,
      dateText: dateHeader?.textContent ?? "",
      timeText: row?.querySelector("th")?.textContent ?? "",
    };
  });
  if (selectedHueco === null) {
    return snapshots as AppointmentSelectionSnapshot[];
  }
  if ("missingId" in selectedHueco || selectedHueco.id.length === 0) {
    throw new VerificationWorkflowError("VERIFICATION_RELOAD_FAILED");
  }
  const date = appointmentSlotDate(selectedHueco.dateText);
  const time = appointmentSlotTime(selectedHueco.timeText);
  if (date === null || time === null) {
    throw new VerificationWorkflowError("VERIFICATION_RELOAD_FAILED");
  }
  return [
    ...(snapshots as AppointmentSelectionSnapshot[]),
    {
      kind: "HUECO",
      tag: selectedHueco.tag as "a" | "button" | "div",
      type: selectedHueco.type,
      id: selectedHueco.id,
      name: null,
      value: selectedHueco.id,
      label: "",
      date,
      time,
      slotId: selectedHueco.id,
    },
  ];
}

async function restoreAppointmentSelections(
  page: Page,
  snapshots: readonly AppointmentSelectionSnapshot[],
  timeoutMs: number,
  actions: BrowserActionSequence,
): Promise<void> {
  if (snapshots.length === 0) return;
  const deadlineAt = Date.now() + timeoutMs;
  for (const snapshot of snapshots) {
    const control = await findRestorableAppointmentControl(
      page,
      snapshot,
      deadlineAt,
    );
    if (control === null) {
      if (snapshot.kind === "HUECO") {
        throw new VerificationWorkflowError("VERIFICATION_RELOAD_FAILED");
      }
      continue;
    }
    if (snapshot.kind === "HUECO") {
      if (
        snapshot.date === undefined ||
        snapshot.time === undefined ||
        snapshot.slotId === undefined ||
        !(await visibleEnabledHueco(control))
      ) {
        throw new VerificationWorkflowError("VERIFICATION_RELOAD_FAILED");
      }
      const identity = await huecoSlotIdentity(control);
      if (
        identity === null ||
        identity.slotId !== snapshot.slotId ||
        identity.date !== snapshot.date ||
        identity.time !== snapshot.time
      ) {
        throw new VerificationWorkflowError("VERIFICATION_RELOAD_FAILED");
      }
      try {
        await actions.click(page, control);
      } catch {
        throw new VerificationWorkflowError("VERIFICATION_RELOAD_FAILED");
      }
      const selectedId = await waitForSelectedHuecoId(
        page,
        deadlineAt,
      );
      if (selectedId !== snapshot.slotId) {
        throw new VerificationWorkflowError("VERIFICATION_RELOAD_FAILED");
      }
      continue;
    }
    try {
      if (snapshot.kind === "SELECT") {
        const option = await control.evaluate((element, candidate) => {
          if (!(element instanceof HTMLSelectElement)) return null;
          const match = Array.from(element.options).find((item) =>
            !item.disabled &&
            (item.value === candidate.value ||
              item.textContent?.replace(/\s+/g, " ").trim() === candidate.label)
          );
          return match === undefined
            ? null
            : {
                index: match.index,
                value: match.value,
                label: match.textContent?.replace(/\s+/g, " ").trim() ?? "",
              };
        }, snapshot);
        if (option !== null) await actions.selectOption(page, control, option);
      } else if (snapshot.kind === "RADIO") {
        await actions.check(page, control);
      } else if (await control.isEditable()) {
        await actions.fill(page, control, snapshot.value);
      }
    } catch {
      // Legacy form controls may be replaced by a refresh; the normal
      // appointment-state handler can select a current valid option.
    }
  }
}

async function findRestorableAppointmentControl(
  page: Page,
  snapshot: AppointmentSelectionSnapshot,
  deadlineAt: number,
): Promise<Locator | null> {
  const controls = page.locator([
    'input:not([type="hidden"]), select, textarea',
    HUECO_SLOT_SELECTOR,
  ].join(","));
  do {
    for (let index = 0; index < await controls.count(); index += 1) {
      const control = controls.nth(index);
      const matches = await control.evaluate((element, candidate) => {
        const tag = element.tagName.toLocaleLowerCase("en");
        if (tag !== candidate.tag) return false;
        const type = element instanceof HTMLInputElement
          ? element.type.toLocaleLowerCase("en")
          : element instanceof HTMLButtonElement
            ? element.type.toLocaleLowerCase("en")
            : null;
        if (type !== candidate.type) return false;
        if (candidate.id !== null && element.id !== candidate.id) return false;
        if (
          candidate.id === null &&
          candidate.name !== null &&
          element.getAttribute("name") !== candidate.name
        ) return false;
        if (candidate.id === null && candidate.name === null) return false;
        return candidate.kind !== "RADIO" ||
          element instanceof HTMLInputElement && element.value === candidate.value;
      }, snapshot).catch(() => false);
      if (matches) return control;
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return null;
    await page.waitForTimeout(Math.min(25, remainingMs));
  } while (true);
}

export async function advanceAfterVerification(
  page: Page,
  options: VerificationAdvanceOptions = {},
): Promise<void> {
  const timeoutMs = nonNegativeInteger(options.timeoutMs ?? 5_000, "timeoutMs");
  const actions = verificationActions(options.actionSequence);
  const next = page.locator([
    "#btnSiguiente",
    'input[type="submit"][value="Siguiente" i]',
    'input[type="button"][value="Siguiente" i]',
    'button:has-text("Siguiente")',
  ].join(",")).first();
  const nextVisible = await visibleEnabled(next);
  const huecoSelection = nextVisible
    ? null
    : await inspectEarliestHuecoSlot(page, options);
  const trigger = nextVisible ? next : huecoSelection?.locator ?? null;
  if (trigger === null) {
    throw new VerificationWorkflowError("VERIFICATION_ADVANCE_FAILED");
  }

  const initialUrl = page.url();
  let unexpectedDialog = false;
  let dialogResolution: Promise<void> | null = null;
  let domConfirmationClicked = false;
  const onDialog = (dialog: Dialog): void => {
    if (
      dialog.type() === "confirm" &&
      isReservationConfirmation(dialog.message())
    ) {
      dialogResolution = actions.acceptDialog(page, dialog).catch(() => {
        unexpectedDialog = true;
      });
      return;
    }
    unexpectedDialog = true;
    dialogResolution = actions.dismissDialog(page, dialog)
      .catch(() => undefined);
  };
  page.on("dialog", onDialog);
  try {
    await actions.click(page, trigger, { timeout: timeoutMs });
    if (huecoSelection !== null) {
      await options.onSlotSelected?.({
        date: huecoSelection.date,
        time: huecoSelection.time,
        preferenceTier: huecoSelection.preferenceTier,
        idealDate: huecoSelection.idealDate,
        idealTime: huecoSelection.idealTime,
        ...(huecoSelection.slotId === undefined
          ? {}
          : { slotId: huecoSelection.slotId }),
      });
    }
    const deadlineAt = Date.now() + timeoutMs;
    do {
      if (dialogResolution !== null) await dialogResolution;
      if (unexpectedDialog) break;
      if (!domConfirmationClicked) {
        const yes = await findVisibleSlotConfirmation(page);
        if (yes !== null) {
          await actions.click(page, yes, { timeout: timeoutMs });
          domConfirmationClicked = true;
        }
      }
      if (await verificationAdvanceObserved(page, trigger, initialUrl)) return;
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) break;
      await page.waitForTimeout(Math.min(50, remainingMs));
    } while (true);
  } catch (error) {
    if (
      error instanceof VerificationWorkflowError &&
      error.code === "VERIFICATION_ADVANCE_FAILED"
    ) {
      throw error;
    }
    throw new VerificationWorkflowError("VERIFICATION_ADVANCE_FAILED");
  } finally {
    page.off("dialog", onDialog);
  }

  throw new VerificationWorkflowError("VERIFICATION_ADVANCE_FAILED");
}

async function visibleEnabled(locator: Locator): Promise<boolean> {
  return await locator.count() > 0 &&
    await locator.isVisible().catch(() => false) &&
    await locator.isEnabled().catch(() => false);
}

async function visibleEnabledHueco(locator: Locator): Promise<boolean> {
  if (!(await visibleEnabled(locator))) return false;
  return await locator.evaluate((element) => {
    if (
      element.hasAttribute("hidden") ||
      element.getAttribute("aria-hidden") === "true"
    ) return false;
    const style = globalThis.getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" &&
      !element.classList.contains("disabled") &&
      !element.classList.contains("ui-state-disabled");
  }).catch(() => false);
}

export interface InspectedHuecoSlot extends VerificationAppointmentSelection {
  readonly locator: Locator;
}

export async function inspectEarliestHuecoSlot(
  page: Page,
  options: Pick<
    VerificationAdvanceOptions,
    "acceptableDates" | "acceptableTimeRanges" | "appointmentWindow"
  > = {},
): Promise<InspectedHuecoSlot | null> {
  const candidates = page.locator(HUECO_SLOT_SELECTOR);
  const observed: Array<{
    readonly locator: Locator;
    readonly date: string;
    readonly time: string;
    readonly slotId?: string;
  }> = [];
  for (let index = 0; index < await candidates.count(); index += 1) {
    const candidate = candidates.nth(index);
    if (!(await visibleEnabledHueco(candidate))) continue;
    const description = await huecoSlotDescription(candidate);
    if (description.date === null || description.time === null) {
      throw new VerificationWorkflowError("APPOINTMENT_SLOT_UNPARSEABLE");
    }
    if (!legacyHuecoMatches(options, description.date, description.time)) continue;
    observed.push({
      locator: candidate,
      date: description.date,
      time: description.time,
      ...(description.slotId === null ? {} : { slotId: description.slotId }),
    });
  }
  const ranked = rankAppointmentCandidates(observed, options.appointmentWindow);
  const selected = ranked[0];
  if (selected === undefined) return null;
  const preferenceTier = appointmentPreferenceTier(
    selected,
    options.appointmentWindow,
  );
  if (preferenceTier === null) return null;
  return {
    locator: selected.locator,
    date: selected.date,
    time: selected.time,
    preferenceTier,
    idealDate: appointmentDateIsIdeal(selected.date, options.appointmentWindow),
    idealTime: appointmentTimeIsIdeal(selected.time, options.appointmentWindow),
    ...(selected.slotId === undefined ? {} : { slotId: selected.slotId }),
  };
}

async function findEarliestHuecoSlot(
  page: Page,
  options: Pick<
    VerificationAdvanceOptions,
    "acceptableDates" | "acceptableTimeRanges" | "appointmentWindow"
  >,
): Promise<Locator | null> {
  return (await inspectEarliestHuecoSlot(page, options))?.locator ?? null;
}

function legacyHuecoMatches(
  options: Pick<
    VerificationAdvanceOptions,
    "acceptableDates" | "acceptableTimeRanges" | "appointmentWindow"
  >,
  date: string,
  time: string,
): boolean {
  if (options.appointmentWindow !== undefined && options.appointmentWindow !== null) {
    return true;
  }
  const acceptableDates = options.acceptableDates ?? [];
  const acceptableTimeRanges = options.acceptableTimeRanges ?? [];
  return (
    (acceptableDates.length === 0 || acceptableDates.includes(date)) &&
    (acceptableTimeRanges.length === 0 || acceptableTimeRanges.some(
      ({ start, end }) => time >= start && time < end,
    ))
  );
}

interface HuecoScanCandidate {
  readonly date: string;
  readonly time: string;
  readonly slotId?: string;
}

async function prepareAppointmentCalendar(
  page: Page,
  options: VerificationOptions,
  timeoutMs: number,
): Promise<InspectedHuecoSlot | null> {
  // Asturias also renders a datepicker beside its radios and time select.
  // Only the HUECO/map surface supports the Barcelona table-date scan;
  // ordinary slot selection has already been performed by its handler.
  const hasBarcelonaSurface = await page.locator([
    HUECO_SLOT_SELECTOR,
    '#VistaMapa_Datatable',
  ].join(",")).count() > 0;
  if (!hasBarcelonaSurface) return null;
  // A Barcelona table can be rendered without a datepicker at all. There is
  // no date to scan in that shape, so preserve its displayed candidate as the
  // allowed outside-date fallback.
  if (await page.locator('.ui-datepicker-calendar').count() === 0) {
    return null;
  }

  const appointmentWindow = options.appointmentWindow ?? null;
  if (appointmentWindow !== null) {
    // A slot on an ideal date always outranks an outside-date slot. Keep the
    // latter visible as a fallback, but inspect every configured ideal date
    // that the calendar exposes before accepting that fallback.
    const scannedCandidates: HuecoScanCandidate[] = [];
    const examinedDates = new Set<string>();
    const scanDisplayedSurface = async (): Promise<void> => {
      const selected = await inspectEarliestHuecoSlot(page, options);
      if (selected !== null) {
        scannedCandidates.push({
          date: selected.date,
          time: selected.time,
          ...(selected.slotId === undefined
            ? {}
            : { slotId: selected.slotId }),
        });
      }
      for (const displayedDate of await displayedHuecoDates(page)) {
        examinedDates.add(displayedDate);
      }
    };
    await scanDisplayedSurface();
    const deadlineAt = Date.now() + timeoutMs;
    for (const date of appointmentWindowDates(appointmentWindow)) {
      if (examinedDates.has(date)) continue;
      const prepared = await prepareCalendarDate(
        page,
        date,
        options.actionSequence,
        deadlineAt,
      );
      if (prepared.kind === "INCOMPLETE") {
        throw new VerificationWorkflowError("VERIFICATION_CALENDAR_DATE_INCOMPLETE");
      }
      if (prepared.kind === "UNAVAILABLE") continue;
      await scanDisplayedSurface();
    }
    const ranked = rankAppointmentCandidates(
      scannedCandidates,
      appointmentWindow,
    );
    const winning = ranked[0];
    if (winning === undefined) return null;

    // Scanning changes the live table to the last examined date. Re-open the
    // globally winning date so the subsequent advance cannot select a later
    // or lower-tier candidate merely because it was scanned last.
    if (!(await displayedHuecoDates(page)).includes(winning.date)) {
      const prepared = await prepareCalendarDate(
        page,
        winning.date,
        options.actionSequence,
        deadlineAt,
      );
      if (prepared.kind !== "DISPLAYED") {
        throw new VerificationWorkflowError("VERIFICATION_CALENDAR_RESTORE_FAILED");
      }
    }
    const finalSelection = await inspectEarliestHuecoSlot(page, options);
    if (
      finalSelection === null ||
      finalSelection.date !== winning.date ||
      finalSelection.time !== winning.time ||
      (winning.slotId !== undefined && finalSelection.slotId !== winning.slotId)
    ) {
      throw new VerificationWorkflowError("VERIFICATION_CALENDAR_SELECTION_CHANGED");
    }
    return finalSelection;
  }

  const acceptableDates = options.acceptableDates ?? [];
  if (acceptableDates.length === 0) return null;
  if (await findEarliestHuecoSlot(page, options) !== null) {
    return await inspectEarliestHuecoSlot(page, options);
  }

  const examinedDates = new Set(await displayedHuecoDates(page));
  const deadlineAt = Date.now() + timeoutMs;
  for (const date of [...acceptableDates].sort()) {
    if (examinedDates.has(date)) continue;
    const prepared = await prepareCalendarDate(
      page,
      date,
      options.actionSequence,
      deadlineAt,
    );
    if (prepared.kind === "INCOMPLETE") {
      throw new VerificationWorkflowError("VERIFICATION_CALENDAR_DATE_INCOMPLETE");
    }
    if (prepared.kind === "UNAVAILABLE") continue;
    for (const displayedDate of prepared.displayedDates) examinedDates.add(displayedDate);
    if (await findEarliestHuecoSlot(page, options) !== null) {
      return await inspectEarliestHuecoSlot(page, options);
    }
  }

  throw new VerificationWorkflowError("VERIFICATION_CALENDAR_NO_MATCH");
}

type CalendarDatePreparation =
  | {
      readonly kind: "DISPLAYED";
      readonly displayedDates: readonly string[];
    }
  | { readonly kind: "UNAVAILABLE" }
  | { readonly kind: "INCOMPLETE" };

interface CalendarDateEvidence {
  readonly date: string;
  readonly control: Locator | null;
  readonly unavailable: boolean;
}

async function prepareCalendarDate(
  page: Page,
  targetDate: string,
  actionSequence: BrowserActionSequence | undefined,
  deadlineAt: number,
): Promise<CalendarDatePreparation> {
  const initiallyDisplayed = await displayedHuecoDates(page);
  if (initiallyDisplayed.includes(targetDate)) {
    return { kind: "DISPLAYED", displayedDates: initiallyDisplayed };
  }

  do {
    const evidence = await calendarDateEvidence(page);
    const exact = evidence.find(({ date }) => date === targetDate);
    if (exact !== undefined) {
      if (exact.unavailable) return { kind: "UNAVAILABLE" };
      if (exact.control === null) return { kind: "INCOMPLETE" };
      const remainingBeforeClick = deadlineAt - Date.now();
      if (remainingBeforeClick <= 0) return { kind: "INCOMPLETE" };
      try {
        await verificationActions(actionSequence).click(page, exact.control, {
          timeout: remainingBeforeClick,
        });
      } catch {
        return { kind: "INCOMPLETE" };
      }
      do {
        const displayedDates = await displayedHuecoDates(page);
        if (displayedDates.includes(targetDate)) {
          return { kind: "DISPLAYED", displayedDates };
        }
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) return { kind: "INCOMPLETE" };
        await page.waitForTimeout(Math.min(50, remainingMs));
      } while (true);
    }
    if (evidence.length === 0) return { kind: "INCOMPLETE" };
    const dates = evidence.map(({ date }) => date).sort();
    const firstDate = dates[0]!;
    const lastDate = dates.at(-1)!;
    const direction = targetDate < firstDate
      ? "PREVIOUS"
      : targetDate > lastDate
        ? "NEXT"
        : null;
    // A valid date omitted between the visible calendar bounds is unavailable;
    // do not click a neighboring day in its place.
    if (direction === null) return { kind: "UNAVAILABLE" };
    const navigationControl = page.locator(
      direction === "PREVIOUS"
        ? ".ui-datepicker-prev"
        : ".ui-datepicker-next",
    ).first();
    // A missing/disabled month control is a public calendar boundary, not a
    // transient failure. This also allows sparse test/live calendars that
    // expose only selected dates in the current month.
    if (!(await visibleEnabled(navigationControl))) {
      return { kind: "UNAVAILABLE" };
    }
    const navigated = await navigateCalendarMonth(
      page,
      direction,
      actionSequence,
      deadlineAt,
      dates.join("|"),
    );
    if (!navigated) return { kind: "INCOMPLETE" };
  } while (Date.now() < deadlineAt);

  return { kind: "INCOMPLETE" };
}

async function calendarDateEvidence(page: Page): Promise<readonly CalendarDateEvidence[]> {
  const cells = page.locator(
    '.ui-datepicker-calendar td[data-year][data-month]',
  );
  const evidence: CalendarDateEvidence[] = [];
  for (let index = 0; index < await cells.count(); index += 1) {
    const cell = cells.nth(index);
    const year = Number.parseInt(await cell.getAttribute("data-year") ?? "", 10);
    const zeroBasedMonth = Number.parseInt(
      await cell.getAttribute("data-month") ?? "",
      10,
    );
    const day = Number.parseInt(
      await cell.locator("a.ui-state-default, a, span.ui-state-default, span").first()
        .innerText().catch(() => ""),
      10,
    );
    const date = calendarIsoDate(year, zeroBasedMonth, day);
    if (date === null) continue;
    const unavailable = await cell.evaluate((element) =>
      element.classList.contains("ui-datepicker-unselectable") ||
      element.classList.contains("ui-state-disabled")
    ).catch(() => true);
    if (unavailable) {
      evidence.push({ date, control: null, unavailable: true });
      continue;
    }
    const control = cell.locator("a.ui-state-default, a").first();
    evidence.push({
      date,
      control: await visibleEnabled(control) ? control : null,
      unavailable: false,
    });
  }
  return evidence;
}

async function navigateCalendarMonth(
  page: Page,
  direction: "PREVIOUS" | "NEXT",
  actionSequence: BrowserActionSequence | undefined,
  deadlineAt: number,
  previousSignature: string,
): Promise<boolean> {
  const control = page.locator(
    direction === "PREVIOUS"
      ? ".ui-datepicker-prev"
      : ".ui-datepicker-next",
  ).first();
  if (!(await visibleEnabled(control))) return false;
  const remainingBeforeClick = deadlineAt - Date.now();
  if (remainingBeforeClick <= 0) return false;
  try {
    await verificationActions(actionSequence).click(page, control, {
      timeout: remainingBeforeClick,
    });
  } catch {
    return false;
  }
  do {
    const signature = (await calendarDateEvidence(page))
      .map(({ date }) => date)
      .sort()
      .join("|");
    if (signature.length > 0 && signature !== previousSignature) return true;
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return false;
    await page.waitForTimeout(Math.min(50, remainingMs));
  } while (true);
}

async function selectedHuecoId(page: Page): Promise<string | null> {
  return page.locator(HUECO_SLOT_SELECTOR).evaluateAll((elements) => {
    const selectedValue = Array.from(
      document.querySelectorAll('input[type="hidden"]'),
    ).map((element) => (element as HTMLInputElement).value)
      .find((value) => /^HUECO/i.test(value));
    const selected = elements.find((element) =>
      element.id === selectedValue ||
      element.getAttribute("aria-pressed") === "true" ||
      element.getAttribute("aria-selected") === "true" ||
      element.getAttribute("data-selected") === "true" ||
      element.classList.contains("selected") ||
      element.classList.contains("ui-state-active")
    );
    return selected?.id ?? null;
  });
}

async function waitForSelectedHuecoId(
  page: Page,
  deadlineAt: number,
): Promise<string | null> {
  do {
    const selectedId = await selectedHuecoId(page);
    if (selectedId !== null) return selectedId;
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return null;
    await page.waitForTimeout(Math.min(25, remainingMs));
  } while (true);
}

async function displayedHuecoDates(page: Page): Promise<readonly string[]> {
  const headers = page.locator(
    '#VistaMapa_Datatable th[class*="colFecha" i]',
  );
  const dates = new Set<string>();
  for (let index = 0; index < await headers.count(); index += 1) {
    const date = appointmentSlotDate(
      await headers.nth(index).innerText().catch(() => ""),
    );
    if (date !== null) dates.add(date);
  }
  return [...dates];
}

function calendarIsoDate(
  year: number,
  zeroBasedMonth: number,
  day: number,
): string | null {
  if (
    !Number.isSafeInteger(year) ||
    !Number.isSafeInteger(zeroBasedMonth) ||
    !Number.isSafeInteger(day)
  ) return null;
  const candidate = new Date(Date.UTC(year, zeroBasedMonth, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== zeroBasedMonth ||
    candidate.getUTCDate() !== day
  ) return null;
  return `${year.toString().padStart(4, "0")}-${(zeroBasedMonth + 1).toString().padStart(2, "0")}-${day.toString().padStart(2, "0")}`;
}

async function huecoSlotDescription(
  slot: Locator,
): Promise<{
  readonly date: string | null;
  readonly time: string | null;
  readonly slotId: string | null;
}> {
  const cell = slot.locator("xpath=ancestor::td[1]");
  const row = slot.locator("xpath=ancestor::tr[1]");
  const table = slot.locator("xpath=ancestor::table[1]");
  const className = (await cell.getAttribute("class") ?? "")
    .split(/\s+/)
    .find((value) => /^colFecha\d+$/i.test(value));
  const dateText = className === undefined
    ? ""
    : await table.locator(`th.${className}`).first().innerText().catch(() => "");
  const timeText = await row.locator("th").first().innerText().catch(() => "");
  return {
    date: appointmentSlotDate(dateText),
    time: appointmentSlotTime(timeText),
    slotId: await slot.getAttribute("id"),
  };
}

async function huecoSlotIdentity(
  slot: Locator,
): Promise<{
  readonly slotId: string;
  readonly date: string;
  readonly time: string;
} | null> {
  const description = await huecoSlotDescription(slot);
  if (
    description.slotId === null ||
    description.date === null ||
    description.time === null
  ) return null;
  return {
    slotId: description.slotId,
    date: description.date,
    time: description.time,
  };
}

function appointmentSlotDate(value: string): string | null {
  const iso = value.match(/(\d{4})[./-](\d{1,2})[./-](\d{1,2})/);
  if (iso !== null) {
    return validAppointmentDate(iso[1], iso[2], iso[3]);
  }
  const european = value.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{4})/);
  if (european === null) return null;
  return validAppointmentDate(european[3], european[2], european[1]);
}

function validAppointmentDate(
  yearValue: string | undefined,
  monthValue: string | undefined,
  dayValue: string | undefined,
): string | null {
  if (yearValue === undefined || monthValue === undefined || dayValue === undefined) {
    return null;
  }
  const year = Number.parseInt(yearValue, 10);
  const month = Number.parseInt(monthValue, 10);
  const day = Number.parseInt(dayValue, 10);
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) return null;
  return `${year.toString().padStart(4, "0")}-${month.toString().padStart(2, "0")}-${day.toString().padStart(2, "0")}`;
}

function appointmentSlotTime(value: string): string | null {
  const match = value.match(/([01]?\d|2[0-3]):([0-5]\d)/);
  return match === null
    ? null
    : `${match[1]!.padStart(2, "0")}:${match[2]}`;
}

async function findVisibleSlotConfirmation(page: Page): Promise<Locator | null> {
  const buttons = page.locator([
    "button:visible",
    'input[type="button"]:visible',
    'input[type="submit"]:visible',
    '[role="button"]:visible',
  ].join(","));
  let match: Locator | null = null;
  for (let index = 0; index < await buttons.count(); index += 1) {
    const button = buttons.nth(index);
    const label = await controlLabel(button);
    if (label !== "si") continue;
    if (!(await isReservationConfirmationControl(button))) continue;
    if (match !== null) {
      throw new VerificationWorkflowError("VERIFICATION_ADVANCE_FAILED");
    }
    match = button;
  }
  return match;
}

async function isReservationConfirmationControl(control: Locator): Promise<boolean> {
  const context = await control.evaluate((element) => {
    const values: string[] = [];
    let current: Element | null = element;
    for (
      let level = 0;
      current !== null && current !== document.body && level < 6;
      level += 1
    ) {
      values.push((current as HTMLElement).innerText ?? current.textContent ?? "");
      current = current.parentElement;
    }
    return values.join(" ");
  });
  return isReservationConfirmation(context);
}

async function verificationAdvanceObserved(
  page: Page,
  next: Locator,
  initialUrl: string,
): Promise<boolean> {
  if (page.url() !== initialUrl) return true;
  if (!(await next.isVisible().catch(() => false))) return true;

  const captcha = page.locator("input#captcha, textarea#captcha, input[name=\"txtCaptcha\"]");
  for (let index = 0; index < await captcha.count(); index += 1) {
    if (await captcha.nth(index).isVisible().catch(() => false)) return false;
  }
  return true;
}

function isReservationConfirmation(message: string): boolean {
  const normalized = message
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("es");
  if (/\b(cancel|anul|elimin|borr)\w*/.test(normalized)) return false;
  return /\b(reserv\w*|solicitud\w*|seleccionad[oa]s?)\b/.test(normalized) ||
    /\bconfirm\w*\b[^.]{0,80}\bcita\b|\bcita\b[^.]{0,80}\bconfirm\w*\b/.test(
      normalized,
    );
}

async function controlLabel(control: Locator): Promise<string> {
  const text = await control.evaluate((element) => {
    if (element instanceof HTMLInputElement) return element.value;
    return element.textContent ?? "";
  });
  return text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("es");
}

async function findVerificationInput(
  page: Page,
  timeoutMs: number,
): Promise<{
  readonly locator: Locator;
  readonly selector: "#captcha" | 'input[name="txtCaptcha"]';
} | null> {
  const candidates = [
    {
      selector: "#captcha" as const,
      locator: page.locator("input#captcha, textarea#captcha"),
    },
    {
      selector: 'input[name="txtCaptcha"]' as const,
      locator: page.locator('input[name="txtCaptcha"]'),
    },
  ];

  const deadlineAt = Date.now() + timeoutMs;
  do {
    for (const candidate of candidates) {
      const count = await candidate.locator.count();
      for (let index = 0; index < count; index += 1) {
        const locator = candidate.locator.nth(index);
        if (
          await locator.isVisible().catch(() => false) &&
          await locator.isEditable().catch(() => false)
        ) {
          return { locator, selector: candidate.selector };
        }
      }
    }

    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return null;
    await page.waitForTimeout(Math.min(50, remainingMs));
  } while (true);
}

async function captureStableVerification(
  page: Page,
  candidate: VerificationCandidate,
): Promise<VerificationCapture | null> {
  const first = await captureVerification(candidate);
  if (first === null) return null;
  await page.waitForTimeout(120);
  const second = await captureVerification(candidate);
  if (
    second === null ||
    first.key !== second.key ||
    first.width !== second.width ||
    first.height !== second.height ||
    !first.image.equals(second.image)
  ) {
    first.image.fill(0);
    second?.image.fill(0);
    return null;
  }
  first.image.fill(0);
  return second;
}

async function captureVerification(
  candidate: VerificationCandidate,
): Promise<VerificationCapture | null> {
  const raster = await candidate.locator
    .evaluate(async (element) => {
      if (
        !(element instanceof HTMLImageElement) &&
        !(element instanceof HTMLCanvasElement)
      ) {
        return null;
      }
      if (element instanceof HTMLImageElement) {
        if (!element.complete) return null;
        await element.decode().catch(() => undefined);
        if (element.naturalWidth === 0 || element.naturalHeight === 0) return null;
      }
      const rectangle = element.getBoundingClientRect();
      const useNaturalImageSize =
        element instanceof HTMLImageElement &&
        element.naturalWidth >= 20 &&
        element.naturalHeight >= 10;
      const width = useNaturalImageSize
        ? element.naturalWidth
        : Math.max(1, Math.round(rectangle.width));
      const height = useNaturalImageSize
        ? element.naturalHeight
        : Math.max(1, Math.round(rectangle.height));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (context === null) return null;
      try {
        context.drawImage(element, 0, 0, width, height);
        return {
          data: canvas.toDataURL("image/png").slice("data:image/png;base64,".length),
          width,
          height,
          key:
            element instanceof HTMLImageElement
              ? `${element.currentSrc}|${element.naturalWidth}x${element.naturalHeight}`
              : `${element.width}x${element.height}`,
        };
      } catch {
        return null;
      }
    })
    .catch(() => null);

  if (raster !== null) {
    const image = Buffer.from(raster.data, "base64");
    validatePng(image);
    return { image, width: raster.width, height: raster.height, key: raster.key };
  }

  const box = await candidate.locator.boundingBox().catch(() => null);
  if (box === null) return null;
  const image = await candidate.locator.screenshot({
    type: "png",
    animations: "disabled",
    scale: "css",
  });
  validatePng(image);
  const width = Math.max(1, Math.round(box.width));
  const height = Math.max(1, Math.round(box.height));
  return { image, width, height, key: `${width}x${height}` };
}

function validatePng(image: Buffer): void {
  if (
    image.length < PNG_SIGNATURE.length ||
    !image.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    image.fill(0);
    throw new Error("VERIFICATION_IMAGE_INVALID");
  }
}

async function findVerificationCandidates(
  page: Page,
): Promise<VerificationCandidate[]> {
  const visuals = page.locator(VERIFICATION_VISUAL_SELECTOR);
  const count = await visuals.count();
  const candidates: VerificationCandidate[] = [];

  for (let index = 0; index < count; index += 1) {
    const locator = visuals.nth(index);
    const snapshot = await locator
      .evaluate<VerificationCandidateSnapshot | null>((element) => {
        const marker =
          /\b(captcha|recaptcha|hcaptcha|verificacion humana|codigo de verificacion|introduzca el codigo|comprobacion de seguridad)\b/;
        const html = element as HTMLElement;
        const style = getComputedStyle(element);
        const rectangle = element.getBoundingClientRect();
        if (
          rectangle.width < 20 ||
          rectangle.height < 10 ||
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.opacity === "0"
        ) {
          return null;
        }

        const directCorpus = [
          element.id,
          element.getAttribute("name") ?? "",
          element.getAttribute("class") ?? "",
          element.getAttribute("src") ?? "",
          element.getAttribute("alt") ?? "",
          element.getAttribute("title") ?? "",
          element.getAttribute("aria-label") ?? "",
          element.getAttribute("data-sitekey") ?? "",
        ].join(" ");
        const normalizedDirectCorpus = directCorpus
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLocaleLowerCase("es");
        if (
          element instanceof HTMLImageElement &&
          (
            element.naturalWidth === 0 ||
            element.naturalHeight === 0 ||
            /\b(escuchar|recargar|actualizar|sonora|audio|speaker|reload|refresh)\b/.test(
              normalizedDirectCorpus,
            )
          )
        ) {
          return null;
        }
        const directMarker = marker.test(
          normalizedDirectCorpus,
        );

        let contextDistance: number | null = null;
        let ancestor = html.parentElement;
        for (let distance = 1; distance <= 3 && ancestor; distance += 1) {
          const text = (ancestor.innerText || ancestor.textContent || "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 2_000);
          if (
            marker.test(
              text
                .normalize("NFD")
                .replace(/[\u0300-\u036f]/g, "")
                .toLocaleLowerCase("es"),
            )
          ) {
            contextDistance = distance;
            break;
          }
          ancestor = ancestor.parentElement;
        }
        if (!directMarker && contextDistance === null) return null;

        const tag = element.tagName.toLocaleLowerCase("en");
        const source: VerificationSource =
          tag === "img" || tag === "object"
            ? "IMAGE"
            : tag === "canvas"
              ? "CANVAS"
              : tag === "iframe"
                ? "IFRAME"
                : tag === "svg"
                  ? "SVG"
                  : "CONTAINER";
        const visual = source !== "CONTAINER";
        let score = visual ? 100 : 0;
        if (directMarker) score += visual ? 200 : 60;
        if (contextDistance !== null) score += 60 - contextDistance * 10;
        if (
          rectangle.width >= 80 &&
          rectangle.width <= 500 &&
          rectangle.height >= 25 &&
          rectangle.height <= 180
        ) {
          score += 10;
        }
        return {
          source,
          score,
          width: rectangle.width,
          height: rectangle.height,
        };
      })
      .catch(() => null);
    if (snapshot) candidates.push({ locator, ...snapshot });
  }

  if (candidates.length === 0) {
    const region = await findVerificationRegion(page);
    if (region) candidates.push(region);
  }

  return candidates.sort(
    (left, right) =>
      right.score - left.score ||
      left.width * left.height - right.width * right.height,
  );
}

async function findVerificationRegion(
  page: Page,
): Promise<VerificationCandidate | null> {
  const markers = page.getByText(
    /captcha|recaptcha|hcaptcha|verificaci[oó]n humana|c[oó]digo de verificaci[oó]n|introduzca el c[oó]digo|comprobaci[oó]n de seguridad/i,
  );
  let best: VerificationCandidate | null = null;
  for (let index = 0; index < (await markers.count()); index += 1) {
    const marker = markers.nth(index);
    if (!(await marker.isVisible().catch(() => false))) continue;
    const fieldset = marker.locator("xpath=ancestor-or-self::fieldset[1]");
    const region = (await fieldset.count()) > 0
      ? fieldset
      : marker.locator("xpath=..");
    const box = await region.boundingBox().catch(() => null);
    const tag = await region
      .evaluate((element) => element.tagName.toLocaleLowerCase("en"))
      .catch(() => "");
    if (
      box === null ||
      box.width < 20 ||
      box.height < 10 ||
      tag === "body" ||
      tag === "html"
    ) {
      continue;
    }
    const candidate: VerificationCandidate = {
      locator: region,
      source: "CONTAINER",
      score: 50,
      width: box.width,
      height: box.height,
    };
    if (
      best === null ||
      candidate.width * candidate.height < best.width * best.height
    ) {
      best = candidate;
    }
  }
  return best;
}

function nonNegativeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative safe integer`);
  }
  return value;
}

function verificationActions(
  configured: BrowserActionSequence | undefined,
): BrowserActionSequence {
  return configured ?? new BrowserActionSequence({
    delayMs: 0,
    typingDelayMs: 45,
    typingJitterMs: 85,
    clickDelayMs: 55,
    clickJitterMs: 105,
    dialogDelayMs: 40,
    dialogJitterMs: 60,
  });
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive safe integer`);
  }
  return value;
}
