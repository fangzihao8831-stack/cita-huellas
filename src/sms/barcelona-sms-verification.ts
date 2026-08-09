import type { Locator, Page } from "playwright";

import { BrowserActionSequence } from "../runtime/browser-action-sequence.js";

export interface BarcelonaSmsFillOptions {
  readonly timeoutMs?: number;
  readonly actionSequence?: BrowserActionSequence;
}

export async function isBarcelonaSmsCodeRequired(
  page: Page,
  options: Pick<BarcelonaSmsFillOptions, "timeoutMs"> = {},
): Promise<boolean> {
  const timeoutMs = nonNegativeInteger(options.timeoutMs ?? 5_000);
  const deadlineAt = Date.now() + timeoutMs;
  do {
    if (await findSmsCodeField(page, 0) !== null) return true;
    if (await hasVisibleReviewSubmit(page)) return false;
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return false;
    await page.waitForTimeout(Math.min(50, remainingMs));
  } while (true);
}

export async function fillBarcelonaSmsCode(
  page: Page,
  code: string,
  options: BarcelonaSmsFillOptions = {},
): Promise<void> {
  if (!/^\d{4,8}$/.test(code)) throw new Error("BARCELONA_SMS_CODE_INVALID");
  const timeoutMs = nonNegativeInteger(options.timeoutMs ?? 5_000);
  const field = await findSmsCodeField(page, timeoutMs);
  if (field === null) throw new Error("BARCELONA_SMS_INPUT_NOT_FOUND");
  const actions = options.actionSequence ?? new BrowserActionSequence({
    delayMs: 0,
    typingDelayMs: 45,
    typingJitterMs: 85,
  });
  try {
    await actions.fill(page, field, code);
    if (await field.inputValue() !== code) {
      throw new Error("BARCELONA_SMS_FILL_FAILED");
    }
    await page.waitForTimeout(150);
    if (await field.inputValue() !== code) {
      throw new Error("BARCELONA_SMS_FILL_FAILED");
    }
  } catch (error) {
    if (error instanceof Error && error.message === "BARCELONA_SMS_FILL_FAILED") {
      throw error;
    }
    throw new Error("BARCELONA_SMS_FILL_FAILED");
  }
}

async function findSmsCodeField(
  page: Page,
  timeoutMs: number,
): Promise<Locator | null> {
  const deadlineAt = Date.now() + timeoutMs;
  do {
    const fields = page.locator(
      'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea',
    );
    let best: { readonly locator: Locator; readonly score: number } | null = null;
    let tied = false;
    for (let index = 0; index < await fields.count(); index += 1) {
      const field = fields.nth(index);
      if (
        !(await field.isVisible().catch(() => false)) ||
        !(await field.isEnabled().catch(() => false)) ||
        !(await field.isEditable().catch(() => false))
      ) continue;
      const score = await smsFieldScore(field);
      if (score <= 0) continue;
      if (best === null || score > best.score) {
        best = { locator: field, score };
        tied = false;
      } else if (score === best.score) {
        tied = true;
      }
    }
    if (best !== null && !tied) return best.locator;
    if (best !== null) throw new Error("BARCELONA_SMS_INPUT_AMBIGUOUS");
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return null;
    await page.waitForTimeout(Math.min(50, remainingMs));
  } while (true);
}

async function hasVisibleReviewSubmit(page: Page): Promise<boolean> {
  const controls = page.locator([
    "#btnConfirmar",
    "#confirmarCita",
    "#submitAppointment",
    'input[type="submit"][value="Confirmar" i]',
    'input[type="button"][value="Confirmar" i]',
    'button:has-text("Confirmar")',
  ].join(","));
  for (let index = 0; index < await controls.count(); index += 1) {
    const control = controls.nth(index);
    if (
      await control.isVisible().catch(() => false) &&
      await control.isEnabled().catch(() => false)
    ) return true;
  }
  return false;
}

async function smsFieldScore(field: Locator): Promise<number> {
  return field.evaluate((element) => {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
      return 0;
    }
    const labels = Array.from(element.labels ?? [])
      .map((label) => label.textContent ?? "");
    const context: string[] = [];
    let parent = element.parentElement;
    for (let level = 0; parent !== null && level < 3; level += 1) {
      context.push(parent.textContent ?? "");
      parent = parent.parentElement;
    }
    const directDescription = [
      element.id,
      element.getAttribute("name") ?? "",
      element.getAttribute("autocomplete") ?? "",
      element.getAttribute("aria-label") ?? "",
      element.getAttribute("placeholder") ?? "",
      ...labels,
    ].join(" ").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ").trim().toLocaleLowerCase("es");
    if (/captcha|localizador|telefono citado|correo|email/.test(directDescription)) {
      return 0;
    }
    const description = [directDescription, ...context].join(" ")
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ").trim().toLocaleLowerCase("es");
    let score = 0;
    if (element.autocomplete === "one-time-code") score += 120;
    if (/\bsms\b/.test(description)) score += 90;
    if (/\bcodigo\b/.test(description)) score += 40;
    if (/\b(personal|movil|telefono|confirmacion)\b/.test(description)) score += 35;
    if (element.inputMode === "numeric") score += 10;
    return score >= 70 ? score : 0;
  }).catch(() => 0);
}

function nonNegativeInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("INVALID_BARCELONA_SMS_TIMEOUT_MS");
  }
  return value;
}
