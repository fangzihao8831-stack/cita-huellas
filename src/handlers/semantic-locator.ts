import { randomInt } from "node:crypto";

import type { Locator, Page } from "playwright";

import { normalizeText } from "../recognition/index.js";
import { BrowserActionSequence } from "../runtime/index.js";

type SupportedRole = "button" | "combobox" | "radio" | "textbox";

export type RandomIndex = (upperExclusive: number) => number;

const ANY_OFFICE_LABEL = /^(cualquier|cualquiera|todas?)\s+(?:las\s+)?oficinas?$/;

export interface SemanticControlSpec {
  readonly role?: SupportedRole | undefined;
  readonly roleNames?: readonly string[] | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly names?: readonly string[] | undefined;
  readonly ids?: readonly string[] | undefined;
  readonly texts?: readonly string[] | undefined;
  readonly textSelector?: string | undefined;
}

class AmbiguousControlError extends Error {
  public constructor(readonly strategy: string) {
    super(`semantic selector is ambiguous at ${strategy}`);
    this.name = "AmbiguousControlError";
  }
}

/** Only retry browser races; semantic ambiguity needs explicit resolution. */
export function isTransientControlResolutionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /execution context was destroyed|frame was detached|element is not attached/i
    .test(error.message);
}

async function actionableIndexes(
  locator: Locator,
  requireEditable: boolean,
): Promise<number[]> {
  const indexes: number[] = [];
  const count = await locator.count();
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (!(await candidate.isVisible())) continue;
    if (!(await candidate.isEnabled())) continue;
    if (requireEditable && !(await candidate.isEditable())) continue;
    indexes.push(index);
  }
  return indexes;
}

async function resolveCandidate(
  locator: Locator,
  strategy: string,
  requireEditable: boolean,
): Promise<Locator | null> {
  const indexes = await actionableIndexes(locator, requireEditable);
  if (indexes.length > 1) throw new AmbiguousControlError(strategy);
  return indexes.length === 1 ? locator.nth(indexes[0]!) : null;
}

/** Resolves controls in the required stability order: role, label, name, id, text. */
export async function findSemanticControl(
  page: Page,
  spec: SemanticControlSpec,
): Promise<Locator | null> {
  const requireEditable = spec.role === "textbox" || spec.role === "combobox";
  if (spec.role) {
    for (const roleName of spec.roleNames ?? []) {
      const found = await resolveCandidate(
        page.getByRole(spec.role, { name: roleName, exact: true }),
        `role:${spec.role}:${roleName}`,
        requireEditable,
      );
      if (found) return found;
    }
    if ((spec.roleNames ?? []).length === 0) {
      const found = await resolveCandidate(
        page.getByRole(spec.role),
        `role:${spec.role}`,
        requireEditable,
      );
      if (found) return found;
    }
  }

  for (const label of spec.labels ?? []) {
    const found = await resolveCandidate(
        page.getByLabel(label, { exact: true }),
        `label:${label}`,
        requireEditable,
    );
    if (found) return found;
  }

  for (const name of spec.names ?? []) {
    const found = await resolveCandidate(
        page.locator(`[name=${JSON.stringify(name)}]`),
        `name:${name}`,
        requireEditable,
    );
    if (found) return found;
  }

  for (const id of spec.ids ?? []) {
    const found = await resolveCandidate(
        page.locator(`[id=${JSON.stringify(id)}]`),
        `id:${id}`,
        requireEditable,
    );
    if (found) return found;
  }

  const textTargets = (spec.texts ?? []).map(normalizeText).filter(Boolean);
  if (textTargets.length === 0) return null;
  const candidates = page.locator(
    spec.textSelector ??
      "button, a[role=button], input[type=button], input[type=submit]",
  );
  const matches: number[] = [];
  for (let index = 0; index < (await candidates.count()); index += 1) {
    const candidate = candidates.nth(index);
    if (!(await candidate.isVisible())) continue;
    if (!(await candidate.isEnabled())) continue;
    if (requireEditable && !(await candidate.isEditable())) continue;
    const raw =
      (await candidate.getAttribute("value")) ?? (await candidate.textContent()) ?? "";
    const normalized = normalizeText(raw);
    if (
      textTargets.some(
        (target) => normalized === target || normalized.includes(target),
      )
    ) {
      matches.push(index);
    }
  }
  if (matches.length > 1) throw new AmbiguousControlError("normalized-text");
  return matches.length === 1 ? candidates.nth(matches[0]!) : null;
}

export async function requireSemanticControl(
  page: Page,
  spec: SemanticControlSpec,
  description: string,
): Promise<Locator> {
  const locator = await findSemanticControl(page, spec);
  if (!locator) throw new Error(`required control not found: ${description}`);
  return locator;
}

export async function waitForSemanticControl(
  page: Page,
  spec: SemanticControlSpec,
  description: string,
  timeoutMs: number,
): Promise<Locator> {
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      const locator = await findSemanticControl(page, spec);
      if (locator) return locator;
    } catch (error) {
      if (!(error instanceof AmbiguousControlError)) throw error;
    }
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(Math.min(50, Math.max(1, deadline - Date.now())));
  } while (true);
  throw new Error(`required control not found: ${description}`);
}

/**
 * Waits for a preferred control while retaining a fallback. The short grace
 * period prevents a partially parsed server page from exposing a generic
 * "Entrar" control just before its more specific "sin Cl@ve" control.
 */
export async function waitForPreferredSemanticControl(
  page: Page,
  preferred: SemanticControlSpec,
  fallback: SemanticControlSpec,
  description: string,
  timeoutMs: number,
  preferredGraceMs = 1_000,
): Promise<Locator> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  await page.waitForLoadState("domcontentloaded", {
    timeout: Math.max(1, timeoutMs),
  }).catch(() => undefined);

  let fallbackCandidate: Locator | null = null;
  let fallbackSeenAt: number | null = null;
  do {
    try {
      const preferredCandidate = await findSemanticControl(page, preferred);
      if (preferredCandidate) return preferredCandidate;
      const currentFallback = await findSemanticControl(page, fallback);
      if (currentFallback) {
        fallbackCandidate = currentFallback;
        fallbackSeenAt ??= Date.now();
        if (Date.now() - fallbackSeenAt >= Math.max(0, preferredGraceMs)) {
          return currentFallback;
        }
      } else {
        fallbackCandidate = null;
        fallbackSeenAt = null;
      }
    } catch (error) {
      if (!(error instanceof AmbiguousControlError)) throw error;
    }
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(Math.min(50, Math.max(1, deadline - Date.now())));
  } while (true);

  if (fallbackCandidate) return fallbackCandidate;
  throw new Error(`required control not found: ${description}`);
}

export async function canResolveControls(
  page: Page,
  specs: readonly SemanticControlSpec[],
  timeoutMs = 0,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      let allFound = true;
      for (const spec of specs) {
        if (!(await findSemanticControl(page, spec))) {
          allFound = false;
          break;
        }
      }
      if (allFound) return true;
    } catch (error) {
      if (!(error instanceof AmbiguousControlError)) throw error;
    }
    if (Date.now() >= deadline) return false;
    await page.waitForTimeout(Math.min(50, Math.max(1, deadline - Date.now())));
  } while (true);
}

export async function selectOptionBySemanticTarget(
  select: Locator,
  targets: readonly string[],
  allowFirstNonEmpty = false,
  actions?: BrowserActionSequence,
): Promise<void> {
  const normalizedTargets = targets.map(normalizeText).filter(Boolean);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const options = await select.locator("option").evaluateAll((elements) =>
      elements.map((element, index) => {
        const option = element as HTMLOptionElement;
        return {
          index,
          value: option.value,
          label: option.textContent?.replace(/\s+/g, " ").trim() ?? "",
          disabled: option.disabled,
        };
      }),
    );
    const usable = options.filter(({ disabled, value, label }) => {
      const normalizedLabel = normalizeText(label);
      const isPlaceholder =
        value.trim().length === 0 &&
        /^(seleccione|seleccionar|elija|choose|--)/.test(normalizedLabel);
      const isGenericOffice = ANY_OFFICE_LABEL.test(normalizedLabel);
      return !disabled && !isPlaceholder && !isGenericOffice &&
        (value.trim().length > 0 || label.trim().length > 0);
    });
    const exact = usable.filter(({ value, label }) => {
      const normalizedValue = normalizeText(value);
      const normalizedLabel = normalizeText(label);
      return normalizedTargets.some(
        (target) => normalizedValue === target || normalizedLabel === target,
      );
    });
    const containing = usable.filter(({ value, label }) => {
      const normalizedValue = normalizeText(value);
      const normalizedLabel = normalizeText(label);
      return normalizedTargets.some(
        (target) =>
          normalizedValue.includes(target) ||
          normalizedLabel.includes(target) ||
          (normalizedValue.length > 0 && target.includes(normalizedValue)) ||
          (normalizedLabel.length > 0 && target.includes(normalizedLabel)),
      );
    });
    const matches = exact.length > 0 ? exact : containing;
    const selected = matches.length === 1
      ? matches[0]
      : matches.length === 0 && allowFirstNonEmpty
        ? usable[0]
        : undefined;
    if (selected && !(matches.length > 1 && exact.length !== 1)) {
      await commitNativeOption(select, selected, actions);
      return;
    }
    if (matches.length > 1) {
      throw new Error("option selection is missing or ambiguous");
    }
    if (attempt < 19) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("option selection is missing or ambiguous");
}

/** Selects the generic "Cualquier oficina" entry and never a concrete office. */
export async function selectAnyOfficeOption(
  select: Locator,
  actions?: BrowserActionSequence,
): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const options = await select.locator("option").evaluateAll((elements) =>
      elements.map((element, index) => {
        const option = element as HTMLOptionElement;
        return {
          index,
          value: option.value,
          label: option.textContent?.replace(/\s+/g, " ").trim() ?? "",
          disabled: option.disabled,
        };
      }),
    );
    const matches = options.filter(({ disabled, label }) =>
      !disabled && ANY_OFFICE_LABEL.test(normalizeText(label))
    );
    if (matches.length === 1) {
      await commitNativeOption(select, matches[0]!, actions);
      return;
    }
    if (matches.length > 1) {
      throw new Error("any-office option selection is ambiguous");
    }
    if (attempt < 19) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("any-office option selection is missing");
}

/**
 * Prefers the generic "Cualquier oficina" entry. A later office-selection
 * page may expose only concrete offices; in that case, uniformly chooses one
 * enabled concrete entry and excludes placeholder rows.
 */
export async function selectAnyOfficeOrRandomUsableOption(
  select: Locator,
  randomIndex: RandomIndex = (upperExclusive) => randomInt(upperExclusive),
  actions?: BrowserActionSequence,
): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const options = await select.locator("option").evaluateAll((elements) =>
      elements.map((element, index) => {
        const option = element as HTMLOptionElement;
        return {
          index,
          value: option.value,
          label: option.textContent?.replace(/\s+/g, " ").trim() ?? "",
          disabled: option.disabled,
        };
      }),
    );
    const anyOffice = options.filter(({ disabled, label }) =>
      !disabled && ANY_OFFICE_LABEL.test(normalizeText(label))
    );
    if (anyOffice.length > 1) {
      throw new Error("any-office option selection is ambiguous");
    }
    if (anyOffice.length === 1) {
      await commitNativeOption(select, anyOffice[0]!, actions);
      return;
    }

    const usable = concreteUsableOptions(options);
    if (usable.length > 0) {
      const chosen = randomIndex(usable.length);
      if (!Number.isSafeInteger(chosen) || chosen < 0 || chosen >= usable.length) {
        throw new Error("random option index is out of range");
      }
      await commitNativeOption(select, usable[chosen]!, actions);
      return;
    }
    if (attempt < 19) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("office option selection has no usable option");
}

interface NativeSelectOption {
  readonly index: number;
  readonly value: string;
  readonly label: string;
}

function concreteUsableOptions(
  options: readonly (NativeSelectOption & { readonly disabled: boolean })[],
): Array<NativeSelectOption & { readonly disabled: boolean }> {
  return options.filter(({ disabled, value, label }) => {
    const normalizedLabel = normalizeText(label);
    const isPlaceholder = /^(seleccione|seleccionar|elija|choose|--)/
      .test(normalizedLabel);
    const isGenericOffice = ANY_OFFICE_LABEL.test(normalizedLabel);
    return !disabled && !isPlaceholder && !isGenericOffice &&
      (value.trim().length > 0 || label.trim().length > 0);
  });
}

/** Uses real pointer/keyboard input so the select change is a trusted UI event. */
async function commitNativeOption(
  select: Locator,
  option: NativeSelectOption,
  actions: BrowserActionSequence | undefined,
): Promise<void> {
  await (actions ?? fallbackSemanticActions).selectOption(
    select.page(),
    select,
    option,
  );
}

const fallbackSemanticActions = new BrowserActionSequence({
  delayMs: 0,
  typingDelayMs: 45,
  typingJitterMs: 85,
  clickDelayMs: 55,
  clickJitterMs: 105,
});
