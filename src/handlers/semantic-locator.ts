import { randomInt } from "node:crypto";

import type { Locator, Page } from "playwright";

import { normalizeText } from "../recognition/index.js";
import { LIVE_BROWSER_CLICK_DELAY_MS } from "../runtime/index.js";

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

async function visibleIndexes(locator: Locator): Promise<number[]> {
  const indexes: number[] = [];
  const count = await locator.count();
  for (let index = 0; index < count; index += 1) {
    if (await locator.nth(index).isVisible()) indexes.push(index);
  }
  return indexes;
}

async function resolveCandidate(
  locator: Locator,
  strategy: string,
): Promise<Locator | null> {
  const indexes = await visibleIndexes(locator);
  if (indexes.length > 1) throw new AmbiguousControlError(strategy);
  return indexes.length === 1 ? locator.nth(indexes[0]!) : null;
}

/** Resolves controls in the required stability order: role, label, name, id, text. */
export async function findSemanticControl(
  page: Page,
  spec: SemanticControlSpec,
): Promise<Locator | null> {
  if (spec.role) {
    for (const roleName of spec.roleNames ?? []) {
      const found = await resolveCandidate(
        page.getByRole(spec.role, { name: roleName, exact: true }),
        `role:${spec.role}:${roleName}`,
      );
      if (found) return found;
    }
    if ((spec.roleNames ?? []).length === 0) {
      const found = await resolveCandidate(
        page.getByRole(spec.role),
        `role:${spec.role}`,
      );
      if (found) return found;
    }
  }

  for (const label of spec.labels ?? []) {
    const found = await resolveCandidate(
      page.getByLabel(label, { exact: true }),
      `label:${label}`,
    );
    if (found) return found;
  }

  for (const name of spec.names ?? []) {
    const found = await resolveCandidate(
      page.locator(`[name=${JSON.stringify(name)}]`),
      `name:${name}`,
    );
    if (found) return found;
  }

  for (const id of spec.ids ?? []) {
    const found = await resolveCandidate(
      page.locator(`[id=${JSON.stringify(id)}]`),
      `id:${id}`,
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
      await selectNativeOption(select, selected);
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
export async function selectAnyOfficeOption(select: Locator): Promise<void> {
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
      await selectNativeOption(select, matches[0]!);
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
      await selectNativeOption(select, anyOffice[0]!);
      return;
    }

    const usable = concreteUsableOptions(options);
    if (usable.length > 0) {
      const chosen = randomIndex(usable.length);
      if (!Number.isSafeInteger(chosen) || chosen < 0 || chosen >= usable.length) {
        throw new Error("random option index is out of range");
      }
      await selectNativeOption(select, usable[chosen]!);
      return;
    }
    if (attempt < 19) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("office option selection has no usable option");
}

/** Uniformly selects one enabled, non-placeholder option. */
export async function selectRandomUsableOption(
  select: Locator,
  randomIndex: RandomIndex = (upperExclusive) => randomInt(upperExclusive),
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
    const usable = concreteUsableOptions(options);
    if (usable.length > 0) {
      const chosen = randomIndex(usable.length);
      if (!Number.isSafeInteger(chosen) || chosen < 0 || chosen >= usable.length) {
        throw new Error("random option index is out of range");
      }
      await selectNativeOption(select, usable[chosen]!);
      return;
    }
    if (attempt < 19) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("random option selection has no usable option");
}

export async function selectOptionByIndex(
  select: Locator,
  index: number,
): Promise<void> {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new Error("option index is out of range");
  }
  const option = await select.locator("option").nth(index).evaluate(
    (element) => ({
      index: (element as HTMLOptionElement).index,
      value: (element as HTMLOptionElement).value,
      label: (element.textContent ?? "").replace(/\s+/g, " ").trim(),
      disabled: (element as HTMLOptionElement).disabled,
    }),
  ).catch(() => null);
  if (!option || option.disabled || option.index !== index) {
    throw new Error("option index is out of range");
  }
  await selectNativeOption(select, option);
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
async function selectNativeOption(
  select: Locator,
  option: NativeSelectOption,
): Promise<void> {
  await select.click({ delay: LIVE_BROWSER_CLICK_DELAY_MS });
  await select.press("Home", { delay: 80 });
  if (option.index <= 20) {
    for (let index = 0; index < option.index; index += 1) {
      await select.press("ArrowDown", { delay: 80 });
    }
  } else {
    await select.pressSequentially(option.label, { delay: 60 });
  }
  await select.press("Enter", { delay: 80 });

  const selected = await select.locator("option:checked").evaluateAll(
    (elements) => elements.map((element) => ({
      index: (element as HTMLOptionElement).index,
      value: (element as HTMLOptionElement).value,
    })),
  );
  if (
    selected.length !== 1 ||
    selected[0]!.index !== option.index ||
    selected[0]!.value !== option.value
  ) {
    throw new Error("native option selection did not commit the intended option");
  }
}
