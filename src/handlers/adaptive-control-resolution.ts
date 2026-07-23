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
