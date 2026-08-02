import type { Locator, Page } from "playwright";

import { provinceProfile, resolveProvinceAlias } from "../config/province-profiles.js";
import type { BookingCase } from "../domain/index.js";
import { normalizeText } from "../recognition/index.js";

/** Finds the one visible select whose current options describe the requested thing. */
export async function findUniqueSelectContainingTarget(
  page: Page,
  targets: readonly string[],
): Promise<Locator | null> {
  const normalizedTargets = targets.map(normalizeText).filter(Boolean);
  const selects = page.locator("select");
  const matches: number[] = [];
  for (let index = 0; index < await selects.count(); index += 1) {
    const select = selects.nth(index);
    if (!(await select.isVisible())) continue;
    const options = (await select.locator("option").allTextContents())
      .map(normalizeText)
      .filter(Boolean);
    if (options.some((option) => normalizedTargets.some((target) =>
      option.includes(target) || target.includes(option),
    ))) matches.push(index);
  }
  return matches.length === 1 ? selects.nth(matches[0]!) : null;
}

/**
 * Resolves an unlabeled select from nearby visible wording. Concrete id/name
 * and associated labels score highest; short adjacent captions are fallback
 * evidence. A tie deliberately returns null.
 */
export async function findUniqueSelectByContext(
  page: Page,
  targets: readonly string[],
): Promise<Locator | null> {
  const normalizedTargets = targets.map(normalizeText).filter(Boolean);
  const selects = page.locator("select");
  const scored: Array<{ index: number; score: number }> = [];
  for (let index = 0; index < await selects.count(); index += 1) {
    const select = selects.nth(index);
    if (!(await select.isVisible())) continue;
    const context = await select.evaluate((element) => {
      const control = element as HTMLSelectElement;
      const direct = [
        control.id,
        control.getAttribute("name") ?? "",
        control.getAttribute("aria-label") ?? "",
        control.getAttribute("title") ?? "",
        ...Array.from(control.labels ?? []).map((label) => label.textContent ?? ""),
      ].join(" ");

      const nearby: string[] = [];
      for (const candidate of [
        control.previousElementSibling,
        control.parentElement?.previousElementSibling ?? null,
      ]) {
        const text = candidate?.textContent?.replace(/\s+/g, " ").trim() ?? "";
        if (text.length > 0 && text.length <= 180) nearby.push(text);
      }
      const directParentText = Array.from(control.parentElement?.childNodes ?? [])
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent ?? "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (directParentText.length > 0 && directParentText.length <= 180) {
        nearby.push(directParentText);
      }
      return { direct, nearby: nearby.join(" ") };
    });
    const direct = normalizeText(context.direct);
    const nearby = normalizeText(context.nearby);
    const directMatch = direct.length > 0 && normalizedTargets.some((target) =>
      direct === target || direct.includes(target) || target.includes(direct)
    );
    const nearbyMatch = nearby.length > 0 && normalizedTargets.some((target) =>
      nearby === target || nearby.includes(target) || target.includes(nearby)
    );
    const score = directMatch ? 10 : nearbyMatch ? 5 : 0;
    if (score > 0) scored.push({ index, score });
  }
  if (scored.length === 0) return null;
  const highest = Math.max(...scored.map(({ score }) => score));
  const strongest = scored.filter(({ score }) => score === highest);
  return strongest.length === 1 ? selects.nth(strongest[0]!.index) : null;
}

export async function waitForUniqueSelectContainingTarget(
  page: Page,
  targets: readonly string[],
  timeoutMs: number,
): Promise<Locator | null> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  do {
    const found = await findUniqueSelectContainingTarget(page, targets);
    if (found) return found;
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(Math.min(100, Math.max(1, deadline - Date.now())));
  } while (true);
}

type SelectOptionSnapshot = {
  readonly value: string;
  readonly label: string;
  readonly disabled: boolean;
  readonly selected: boolean;
};

type ProcedureSelectSnapshot = {
  readonly locator: Locator;
  readonly index: number;
  readonly context: string;
  readonly options: readonly SelectOptionSnapshot[];
};

export type ProcedureSelectionAction = (
  select: Locator,
  targets: readonly string[],
) => Promise<void>;

export interface ResolveDependentProcedureSelectionOptions {
  /** Maximum time for controls populated by a previous select event to appear. */
  readonly waitMs: number;
  /** The caller owns action sequencing, pacing, and observability. */
  readonly selectOption: ProcedureSelectionAction;
}

function optionMatchesTargets(
  option: Pick<SelectOptionSnapshot, "value" | "label">,
  targets: readonly string[],
): boolean {
  const value = normalizeText(option.value);
  const label = normalizeText(option.label);
  return targets.map(normalizeText).filter(Boolean).some((target) =>
    label === target ||
    label.includes(target) ||
    (label.length > 0 && target.includes(label)) ||
    value === target ||
    value.includes(target),
  );
}

function optionLabelMatchesTargets(
  option: Pick<SelectOptionSnapshot, "label">,
  targets: readonly string[],
): boolean {
  const label = normalizeText(option.label);
  return targets.map(normalizeText).filter(Boolean).some((target) =>
    label === target ||
    label.includes(target) ||
    (label.length > 0 && target.includes(label)),
  );
}

function selectedOptionMatchesTargets(
  snapshot: ProcedureSelectSnapshot,
  targets: readonly string[],
): boolean {
  return snapshot.options.some((option) =>
    option.selected && optionMatchesTargets(option, targets)
  );
}

function selectedOptionLabelMatchesTargets(
  snapshot: ProcedureSelectSnapshot,
  targets: readonly string[],
): boolean {
  return snapshot.options.some((option) =>
    option.selected && optionLabelMatchesTargets(option, targets)
  );
}

function containsTargetOption(
  snapshot: ProcedureSelectSnapshot,
  targets: readonly string[],
): boolean {
  return targetOptionCount(snapshot, targets) > 0;
}

function targetOptionCount(
  snapshot: ProcedureSelectSnapshot,
  targets: readonly string[],
): number {
  return snapshot.options.filter((option) =>
    !option.disabled && optionMatchesTargets(option, targets)
  ).length;
}

function matchingOptionLabels(
  snapshot: ProcedureSelectSnapshot,
  targets: readonly string[],
): string[] {
  return snapshot.options
    .filter((option) =>
      !option.disabled && optionLabelMatchesTargets(option, targets)
    )
    .map(({ label }) => label);
}

function labelTargetOptionCount(
  snapshot: ProcedureSelectSnapshot,
  targets: readonly string[],
): number {
  return matchingOptionLabels(snapshot, targets).length;
}

function isProcedureGroupControl(snapshot: ProcedureSelectSnapshot): boolean {
  return /\b(?:grupo|familia|categoria|tramitegrupo|proceduregroup)\b/.test(
    snapshot.context,
  );
}

function isOfficeControl(snapshot: ProcedureSelectSnapshot): boolean {
  const optionLabels = snapshot.options.map(({ label }) => label).join(" ");
  return /\b(?:oficina|office|sede|idsede)\b/.test(
    `${snapshot.context} ${normalizeText(optionLabels)}`,
  );
}

async function procedureSelectSnapshots(
  page: Page,
): Promise<readonly ProcedureSelectSnapshot[]> {
  const selects = page.locator("select");
  const snapshots: ProcedureSelectSnapshot[] = [];
  for (let index = 0; index < await selects.count(); index += 1) {
    const locator = selects.nth(index);
    if (!(await locator.isVisible())) continue;
    const details = await locator.evaluate((element) => {
      const select = element as HTMLSelectElement;
      return {
        context: [
          select.id,
          select.getAttribute("name") ?? "",
          select.getAttribute("aria-label") ?? "",
          select.getAttribute("title") ?? "",
          ...Array.from(select.labels ?? []).map((label) => label.textContent ?? ""),
        ].join(" "),
        options: Array.from(select.options).map((option) => ({
          value: option.value,
          label: option.textContent?.replace(/\s+/g, " ").trim() ?? "",
          disabled: option.disabled,
          selected: option.selected,
        })),
      };
    });
    snapshots.push({
      locator,
      index,
      context: normalizeText(details.context),
      options: details.options,
    });
  }
  return snapshots;
}

/**
 * Derives only a semantic procedure-family hint. It is deliberately based on
 * procedure text, not on a province, URL, selector, or option value.
 */
export function bookingProcedureGroupTargets(
  bookingCase: Pick<BookingCase, "procedure" | "provincePreference">,
): string[] {
  const configured = bookingCase.procedure.trim();
  const normalized = normalizeText(configured);
  const leading = normalized.split(/\s*[-–—:/]\s*/, 1)[0]?.trim() ?? "";
  const targets = leading.length > 0 && leading !== normalized ? [leading] : [];
  if (/\btoma de huellas?\b/.test(normalized)) targets.push("POLICIA");
  return [...new Set(targets)];
}

/**
 * Selects a procedure through one or more dependent selects. A control is
 * changed only when one of its current options semantically identifies either
 * the requested procedure or its procedure family. This keeps the resolver
 * generic across province layouts without guessing a concrete option.
 */
export async function resolveDependentProcedureSelection(
  page: Page,
  bookingCase: Pick<BookingCase, "procedure" | "provincePreference">,
  options: ResolveDependentProcedureSelectionOptions,
): Promise<Locator | null> {
  const procedureTargets = bookingProcedureTargets(bookingCase);
  const groupTargets = bookingProcedureGroupTargets(bookingCase);
  const deadline = Date.now() + Math.max(0, options.waitMs);
  let actions = 0;

  do {
    const snapshots = await procedureSelectSnapshots(page);
    const groupCandidates = groupTargets.length === 0
      ? []
      : snapshots.filter((snapshot) =>
        !isOfficeControl(snapshot) &&
        labelTargetOptionCount(snapshot, groupTargets) === 1 &&
        !selectedOptionLabelMatchesTargets(snapshot, groupTargets)
      );
    const nextGroup =
      groupCandidates.find(isProcedureGroupControl) ??
      groupCandidates.find((snapshot) =>
        !containsTargetOption(snapshot, procedureTargets)
    );
    if (nextGroup) {
      await options.selectOption(
        nextGroup.locator,
        matchingOptionLabels(nextGroup, groupTargets),
      );
      actions += 1;
      continue;
    }

    const procedureControls = snapshots.filter((snapshot) =>
      !isOfficeControl(snapshot) &&
      containsTargetOption(snapshot, procedureTargets)
    );
    const nextProcedure = procedureControls.find((snapshot) =>
      !selectedOptionMatchesTargets(snapshot, procedureTargets)
    );
    if (nextProcedure) {
      await options.selectOption(nextProcedure.locator, procedureTargets);
      actions += 1;
      continue;
    }
    if (procedureControls.length > 0) {
      return procedureControls.at(-1)!.locator;
    }

    if (Date.now() >= deadline || actions >= 8) return null;
    await page.waitForTimeout(Math.min(100, Math.max(1, deadline - Date.now())));
  } while (true);
}

/** Province profiles add aliases only; they never choose a province-specific code path. */
export function bookingProcedureTargets(
  bookingCase: Pick<BookingCase, "procedure" | "provincePreference">,
): string[] {
  const configured = bookingCase.procedure.trim();
  const normalized = normalizeText(configured);
  const isTomaDeHuellas =
    normalized === "huellas" || /\btoma de huellas?\b/.test(normalized);
  if (!isTomaDeHuellas) return [configured];

  const code = resolveProvinceAlias(bookingCase.provincePreference);
  const profile = code === null ? null : provinceProfile(code);
  return [...new Set([
    configured,
    ...(profile?.procedureAliases ?? []),
    "TOMA DE HUELLAS",
    "HUELLAS",
  ])];
}
