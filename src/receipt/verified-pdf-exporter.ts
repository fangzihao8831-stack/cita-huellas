import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

import { stealthChromium } from "../browser/stealth-chromium.js";

export interface VerifiedPdfPublishInput {
  readonly caseId: string;
  readonly locator: string;
  readonly fullName: string;
  readonly appointmentDate?: string;
  readonly appointmentTime?: string;
  readonly office?: string;
  readonly procedure?: string;
  readonly mediaType: "application/pdf" | "text/html";
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface ReceiptContentExpectation {
  readonly locator: string;
  readonly fullName: string;
  readonly appointmentDate?: string;
  readonly appointmentTime?: string;
  readonly office?: string;
  readonly procedure?: string;
}

export interface PublishedPdfInspectionInput {
  readonly caseId: string;
  readonly fullName: string;
  readonly locator: string;
  readonly appointmentDate?: string;
  readonly appointmentTime?: string;
  readonly office?: string;
  readonly procedure?: string;
  readonly expectedUri?: string | null;
}

export interface PublishedPdfEvidence {
  readonly uri: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export type HtmlReceiptPdfRenderer = (html: Buffer) => Promise<Buffer>;

export interface PdfContentInspection {
  readonly pageCount: number;
  readonly text: string;
}

export type PdfContentInspector = (pdf: Buffer) => Promise<PdfContentInspection>;

export class VerifiedPdfExporter {
  readonly #directory: string;
  readonly #ownerDirectory: string;

  public constructor(
    directory: string,
    private readonly renderHtml: HtmlReceiptPdfRenderer = renderHtmlReceiptToPdf,
    private readonly inspectPdf: PdfContentInspector = inspectPdfDocument,
  ) {
    if (typeof directory !== "string" || directory.trim() === "") {
      throw new Error("INVALID_PDF_EXPORT_DIRECTORY");
    }
    this.#directory = resolve(directory);
    this.#ownerDirectory = join(this.#directory, ".receipt-owners");
  }

  public async publish(input: VerifiedPdfPublishInput): Promise<string> {
    return (await this.publishWithEvidence(input)).uri;
  }

  public async publishWithEvidence(
    input: VerifiedPdfPublishInput,
  ): Promise<PublishedPdfEvidence> {
    verifySourceInput(input);
    if (
      input.mediaType === "text/html" &&
      !expectedPublishedReceiptText(visibleHtmlText(input.bytes), input)
    ) {
      throw new Error("RECEIPT_LOCATOR_NOT_FOUND");
    }
    const pdf = input.mediaType === "application/pdf"
      ? Buffer.from(input.bytes)
      : await this.renderHtml(Buffer.from(input.bytes));
    if (!(await this.#isExpectedPdf(pdf, input))) {
      throw new Error("PDF_RENDER_VERIFICATION_FAILED");
    }
    const pdfSha256 = `sha256:${createHash("sha256").update(pdf).digest("hex")}`;
    const evidence = (uri: string): PublishedPdfEvidence => ({
      uri,
      byteLength: pdf.length,
      sha256: pdfSha256,
    });
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const destination = await this.#claimDestination(
      input.caseId,
      input.fullName,
      input.locator,
    );
    const existing = await readFile(destination).catch(() => null);
    if (
      existing !== null &&
      verifiedPdf(existing, pdfSha256, pdf.length) &&
      await this.#isExpectedPdf(existing, input)
    ) {
      return evidence(pathToFileURL(destination).href);
    }

    const temporary = `${destination}.stage.${randomUUID()}`;
    await writeFile(temporary, pdf, { mode: 0o600 });
    try {
      const staged = await readFile(temporary);
      if (!verifiedPdf(staged, pdfSha256, pdf.length)) {
        throw new Error("PDF_EXPORT_VERIFICATION_FAILED");
      }
      await rm(destination, { force: true });
      await rename(temporary, destination);
      const published = await readFile(destination);
      if (
        !verifiedPdf(published, pdfSha256, pdf.length) ||
        !(await this.#isExpectedPdf(published, input))
      ) {
        throw new Error("PDF_EXPORT_VERIFICATION_FAILED");
      }
      return evidence(pathToFileURL(destination).href);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  public async inspect(
    input: PublishedPdfInspectionInput,
  ): Promise<PublishedPdfEvidence | null> {
    if (typeof input.caseId !== "string" || input.caseId.trim() === "") {
      throw new Error("INVALID_PDF_CASE_ID");
    }
    const destination = await this.#resolveOwnedDestination(input);
    if (destination === null) return null;
    const uri = pathToFileURL(destination).href;
    if (
      input.expectedUri !== undefined &&
      input.expectedUri !== null &&
      input.expectedUri !== uri
    ) return null;
    const bytes = await readFile(destination).catch(() => null);
    if (bytes === null || !(await this.#isExpectedPdf(bytes, input))) {
      return null;
    }
    return {
      uri,
      byteLength: bytes.length,
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    };
  }

  async #isExpectedPdf(
    bytes: Buffer,
    expected: Pick<
      VerifiedPdfPublishInput,
      "locator" | "fullName" | "appointmentDate" | "appointmentTime" | "office" | "procedure"
    >,
  ): Promise<boolean> {
    if (!hasPdfStructure(bytes)) return false;
    try {
      const inspected = await this.inspectPdf(Buffer.from(bytes));
      return Number.isSafeInteger(inspected.pageCount) &&
        inspected.pageCount > 0 &&
        expectedPublishedReceiptText(inspected.text, expected);
    } catch {
      return false;
    }
  }

  #primaryDestination(fullName: string, locator: string): string {
    const destination = resolve(
      this.#directory,
      receiptPdfFileName(fullName, locator),
    );
    if (!isInside(destination, this.#directory)) {
      throw new Error("PDF_EXPORT_OUTSIDE_DIRECTORY");
    }
    return destination;
  }

  async #claimDestination(
    caseId: string,
    fullName: string,
    locator: string,
  ): Promise<string> {
    const owner = receiptOwner(caseId, fullName, locator);
    const primary = this.#primaryDestination(fullName, locator);
    await mkdir(this.#ownerDirectory, { recursive: true, mode: 0o700 });
    const primaryOwner = await this.#claimOwner(primary, owner);
    if (primaryOwner === owner) return primary;
    const alternate = alternateReceiptPath(primary, owner);
    const alternateOwner = await this.#claimOwner(alternate, owner);
    if (alternateOwner !== owner) throw new Error("PDF_EXPORT_OWNER_COLLISION");
    return alternate;
  }

  async #resolveOwnedDestination(
    input: PublishedPdfInspectionInput,
  ): Promise<string | null> {
    const owner = receiptOwner(input.caseId, input.fullName, input.locator);
    const primary = this.#primaryDestination(input.fullName, input.locator);
    const alternate = alternateReceiptPath(primary, owner);
    for (const candidate of [primary, alternate]) {
      if (await this.#readOwner(candidate) === owner) return candidate;
    }

    // Upgrade a public PDF created before owner records existed only after its
    // contents are verified for this exact locator.
    const legacy = await readFile(primary).catch(() => null);
    if (
      legacy !== null &&
      await this.#isExpectedPdf(legacy, input) &&
      await this.#claimOwner(primary, owner) === owner
    ) return primary;
    return null;
  }

  async #claimOwner(path: string, owner: string): Promise<string> {
    const ownerPath = this.#ownerPath(path);
    try {
      await writeFile(ownerPath, `${owner}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      return owner;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = (await readFile(ownerPath, "utf8")).trim();
      if (!/^sha256:[a-f0-9]{64}$/.test(existing)) {
        throw new Error("INVALID_PDF_OWNER_RECORD");
      }
      return existing;
    }
  }

  async #readOwner(path: string): Promise<string | null> {
    try {
      const owner = (await readFile(this.#ownerPath(path), "utf8")).trim();
      return /^sha256:[a-f0-9]{64}$/.test(owner) ? owner : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  #ownerPath(path: string): string {
    return join(
      this.#ownerDirectory,
      `${createHash("sha256").update(path, "utf8").digest("hex")}.owner`,
    );
  }
}

export function fileNamePart(value: string): string {
  if (typeof value !== "string") throw new Error("INVALID_PDF_FILE_NAME");
  const normalized = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("en")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  if (normalized === "") throw new Error("INVALID_PDF_FILE_NAME");
  return normalized;
}

export function receiptPdfFileName(fullName: string, locator: string): string {
  const rawName = fileNamePart(fullName);
  const rawLocator = fileNamePart(locator);
  const name = boundedFileNamePart(rawName);
  const code = boundedFileNamePart(rawLocator);
  const wasTruncated = name !== rawName || code !== rawLocator;
  const suffix = wasTruncated
    ? `-${createHash("sha256")
        .update(fullName.normalize("NFKC").toLocaleLowerCase("en"), "utf8")
        .update("\0")
        .update(locator.normalize("NFKC").toLocaleLowerCase("en"), "utf8")
        .digest("hex")
        .slice(0, 16)}`
    : "";
  const fileName = `cita-${name}-${code}${suffix}.pdf`;
  if (
    fileName.length > 240 ||
    Buffer.byteLength(fileName, "utf8") > 240
  ) throw new Error("INVALID_PDF_FILE_NAME");
  return fileName;
}

function verifySourceInput(input: VerifiedPdfPublishInput): void {
  if (
    typeof input.caseId !== "string" ||
    input.caseId.trim() === "" ||
    typeof input.locator !== "string" ||
    input.locator.trim() === "" ||
    typeof input.fullName !== "string" ||
    input.fullName.trim() === "" ||
    !validOptionalExpectedText(input.office) ||
    !validOptionalExpectedText(input.procedure) ||
    !validOptionalDate(input.appointmentDate) ||
    !validOptionalTime(input.appointmentTime) ||
    !["application/pdf", "text/html"].includes(input.mediaType) ||
    !Buffer.isBuffer(input.bytes) ||
    input.bytes.length !== input.byteLength ||
    `sha256:${createHash("sha256").update(input.bytes).digest("hex")}` !== input.sha256 ||
    (
      input.mediaType === "application/pdf"
        ? !hasPdfStructure(input.bytes)
        : !hasHtmlStructure(input.bytes)
    )
  ) throw new Error("VERIFIED_PDF_REQUIRED");
}

function verifiedPdf(bytes: Buffer, sha256: string, byteLength: number): boolean {
  if (
    bytes.length !== byteLength ||
    !hasPdfStructure(bytes)
  ) return false;
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}` === sha256;
}

function hasPdfStructure(bytes: Buffer): boolean {
  return bytes.length >= 10 &&
    bytes.subarray(0, 5).equals(Buffer.from("%PDF-", "ascii")) &&
    bytes.subarray(Math.max(0, bytes.length - 128)).toString("ascii").includes("%%EOF");
}

function hasHtmlStructure(bytes: Buffer): boolean {
  if (bytes.length === 0) return false;
  const text = bytes.toString("utf8").trim().toLocaleLowerCase("en");
  return (text.startsWith("<!doctype html") || text.startsWith("<html")) &&
    text.endsWith("</html>");
}

export async function renderHtmlReceiptToPdf(html: Buffer): Promise<Buffer> {
  if (!hasHtmlStructure(html)) throw new Error("VERIFIED_HTML_REQUIRED");
  const browser = await stealthChromium.launch({ channel: "chrome", headless: true });
  try {
    const context = await browser.newContext({ javaScriptEnabled: false });
    try {
      const page = await context.newPage();
      await page.route("**/*", (route) => route.abort());
      await page.setContent(html.toString("utf8"), {
        waitUntil: "load",
        timeout: 30_000,
      });
      return await page.pdf({
        format: "A4",
        printBackground: true,
        preferCSSPageSize: true,
      });
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

export async function inspectPdfDocument(
  pdf: Buffer,
): Promise<PdfContentInspection> {
  if (!hasPdfStructure(pdf)) throw new Error("PDF_PARSE_FAILED");
  const loadingTask = getDocument({
    data: new Uint8Array(pdf),
  });
  try {
    const document = await loadingTask.promise;
    if (!Number.isSafeInteger(document.numPages) || document.numPages <= 0) {
      throw new Error("PDF_PARSE_FAILED");
    }
    const pages: string[] = [];
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      pages.push(content.items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" "));
      page.cleanup();
    }
    return { pageCount: document.numPages, text: pages.join("\n") };
  } finally {
    await loadingTask.destroy();
  }
}

export async function receiptHasExpectedLocator(
  bytes: Buffer,
  mediaType: "application/pdf" | "text/html",
  locator: string,
): Promise<boolean> {
  if (mediaType === "text/html") {
    return hasHtmlStructure(bytes) &&
      expectedReceiptLocatorAndSemantics(visibleHtmlText(bytes), locator);
  }
  if (!hasPdfStructure(bytes)) return false;
  try {
    const inspected = await inspectPdfDocument(bytes);
    return inspected.pageCount > 0 &&
      expectedReceiptLocatorAndSemantics(inspected.text, locator);
  } catch {
    return false;
  }
}

export async function receiptHasExpectedContent(
  bytes: Buffer,
  mediaType: "application/pdf" | "text/html",
  expected: ReceiptContentExpectation,
): Promise<boolean> {
  if (!validContentExpectation(expected)) return false;
  if (mediaType === "text/html") {
    return hasHtmlStructure(bytes) &&
      expectedPublishedReceiptText(visibleHtmlText(bytes), expected);
  }
  if (!hasPdfStructure(bytes)) return false;
  try {
    const inspected = await inspectPdfDocument(bytes);
    return inspected.pageCount > 0 &&
      expectedPublishedReceiptText(inspected.text, expected);
  } catch {
    return false;
  }
}

function visibleHtmlText(bytes: Buffer): string {
  return bytes.toString("utf8")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_match, value: string) =>
      String.fromCodePoint(Number.parseInt(value, 16)))
    .replace(/&#([0-9]+);/g, (_match, value: string) =>
      String.fromCodePoint(Number.parseInt(value, 10)))
    .replace(/&(nbsp|amp|lt|gt|quot|apos);/gi, (_match, entity: string) => {
      const values: Readonly<Record<string, string>> = {
        nbsp: " ",
        amp: "&",
        lt: "<",
        gt: ">",
        quot: "\"",
        apos: "'",
      };
      return values[entity.toLocaleLowerCase("en")] ?? " ";
    });
}

export function receiptTextHasConfirmationSemantics(text: string): boolean {
  const normalized = semanticText(text);
  if (
    /session expired|sesion (?:caducada|expirada)|iniciar sesion|request rejected|access denied|access blocked|acceso denegado|ip bloqueada/
      .test(normalized) ||
    /no se pudo (?:generar|descargar|obtener|mostrar).{0,80}(?:justificante|resguardo|cita)/
      .test(normalized) ||
    /(?:error (?:al|de|del|4\d{2}|5\d{2})|servicio no disponible|no esta disponible|temporalmente no disponible)/
      .test(normalized) ||
    /(?:receipt|appointment|booking).{0,40}(?:failed|not found|unavailable|invalid)/
      .test(normalized)
  ) return false;
  return /justificante|resguardo|comprobante|confirmacion de (?:la )?cita|datos de (?:la )?cita|cita previa|appointment (?:confirmation|receipt|details)|booking (?:confirmation|receipt|details)|\breceipt\b/
    .test(normalized);
}

function expectedReceiptLocatorAndSemantics(
  text: string,
  locator: string,
): boolean {
  return exactLocatorToken(text, locator) &&
    receiptTextHasConfirmationSemantics(text);
}

function expectedPublishedReceiptText(
  text: string,
  expected: Pick<
    VerifiedPdfPublishInput,
    "locator" | "fullName" | "appointmentDate" | "appointmentTime" | "office" | "procedure"
  >,
): boolean {
  if (!expectedReceiptLocatorAndSemantics(text, expected.locator)) return false;
  if (!containsExpectedPhrase(text, expected.fullName)) return false;
  if (
    expected.appointmentDate !== undefined &&
    !containsExpectedDate(text, expected.appointmentDate)
  ) return false;
  if (
    expected.appointmentTime !== undefined &&
    !containsExpectedTime(text, expected.appointmentTime)
  ) return false;
  if (
    expected.office !== undefined &&
    !containsExpectedPhrase(text, expected.office)
  ) return false;
  if (
    expected.procedure !== undefined &&
    !containsExpectedPhrase(text, expected.procedure)
  ) return false;
  return true;
}

function exactLocatorToken(text: string, locator: string): boolean {
  const expected = locator
    .normalize("NFKC")
    .toLocaleLowerCase("en")
    .replace(/[‐‑‒–—−]/gu, "-")
    .replace(/\s+/gu, "");
  if (expected.length < 4) return false;
  const flexible = [...expected]
    .map((character) => escapeRegularExpression(character))
    .join("\\s*");
  const normalized = text
    .normalize("NFKC")
    .toLocaleLowerCase("en")
    .replace(/[‐‑‒–—−]/gu, "-");
  const pattern = new RegExp(flexible, "gu");
  for (const match of normalized.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    if (
      !hasCodeExtension(
        normalized,
        start,
        end,
        maximumWhitespaceRun(match[0]),
      )
    ) {
      return true;
    }
  }
  return false;
}

function hasCodeExtension(
  text: string,
  start: number,
  end: number,
  internalWhitespaceRun: number,
): boolean {
  if (start > 0 && isLocatorCodeCharacter(text[start - 1]!)) return true;
  if (end < text.length && isLocatorCodeCharacter(text[end]!)) return true;
  if (internalWhitespaceRun === 0) return false;
  return adjacentSingleSpacedCodeCharacter(
    text,
    start,
    -1,
    internalWhitespaceRun,
  ) ||
    adjacentSingleSpacedCodeCharacter(text, end, 1, internalWhitespaceRun);
}

function adjacentSingleSpacedCodeCharacter(
  text: string,
  boundary: number,
  direction: -1 | 1,
  maximumGap: number,
): boolean {
  let index = direction === -1 ? boundary - 1 : boundary;
  if (index < 0 || index >= text.length || !/\s/u.test(text[index]!)) return false;
  let gap = 0;
  while (index >= 0 && index < text.length && /\s/u.test(text[index]!)) {
    gap += 1;
    index += direction;
  }
  if (gap > maximumGap) return false;
  if (
    index < 0 ||
    index >= text.length ||
    !isLocatorCodeCharacter(text[index]!)
  ) return false;
  const next = index + direction;
  return next < 0 ||
    next >= text.length ||
    !isLocatorCodeCharacter(text[next]!);
}

function isLocatorCodeCharacter(value: string): boolean {
  return /[\p{L}\p{N}_./-]/u.test(value);
}

function maximumWhitespaceRun(value: string): number {
  return Math.max(
    0,
    ...(value.match(/\s+/gu) ?? []).map((match) => match.length),
  );
}

function containsExpectedPhrase(text: string, phrase: string): boolean {
  const expected = semanticWords(phrase);
  if (expected.length === 0) return false;
  const flexible = expected
    .map((word) => [...word]
      .map((character) => escapeRegularExpression(character))
      .join("\\s*"))
    .join("[^\\p{L}\\p{N}]+");
  return new RegExp(
    `(?<![\\p{L}\\p{N}])${flexible}(?![\\p{L}\\p{N}])`,
    "u",
  ).test(semanticText(text));
}

function containsExpectedDate(text: string, isoDate: string): boolean {
  const [year, month, day] = isoDate.split("-");
  if (year === undefined || month === undefined || day === undefined) return false;
  const normalized = semanticText(text);
  return [
    `${year}-${month}-${day}`,
    `${day}/${month}/${year}`,
    `${day}-${month}-${year}`,
    `${day}.${month}.${year}`,
  ].some((value) => normalized.includes(value));
}

function containsExpectedTime(text: string, time: string): boolean {
  const normalized = semanticText(text);
  const escaped = escapeRegularExpression(time);
  return new RegExp(
    `(?<![\\p{L}\\p{N}:])${escaped}(?![\\p{L}\\p{N}:])`,
    "u",
  ).test(normalized);
}

function semanticWords(value: string): string[] {
  return semanticText(value).match(/[\p{L}\p{N}]+/gu) ?? [];
}

function semanticText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("en")
    .replace(/\s+/gu, " ")
    .trim();
}

function escapeRegularExpression(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validOptionalExpectedText(value: string | undefined): boolean {
  return value === undefined ||
    (typeof value === "string" && value.trim() !== "" && !/[\r\n\0]/.test(value));
}

function validOptionalDate(value: string | undefined): boolean {
  if (value === undefined) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value;
}

function validOptionalTime(value: string | undefined): boolean {
  return value === undefined || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function validContentExpectation(
  value: ReceiptContentExpectation,
): boolean {
  return typeof value === "object" &&
    value !== null &&
    typeof value.locator === "string" &&
    value.locator.trim() !== "" &&
    typeof value.fullName === "string" &&
    value.fullName.trim() !== "" &&
    validOptionalExpectedText(value.office) &&
    validOptionalExpectedText(value.procedure) &&
    validOptionalDate(value.appointmentDate) &&
    validOptionalTime(value.appointmentTime);
}

function boundedFileNamePart(value: string): string {
  let result = "";
  for (const character of value) {
    const candidate = result + character;
    if (
      candidate.length > 96 ||
      Buffer.byteLength(candidate, "utf8") > 96
    ) break;
    result = candidate;
  }
  if (result === "") throw new Error("INVALID_PDF_FILE_NAME");
  return result;
}

function receiptOwner(
  caseId: string,
  fullName: string,
  locator: string,
): string {
  if (typeof caseId !== "string" || caseId.trim() === "") {
    throw new Error("INVALID_PDF_CASE_ID");
  }
  return `sha256:${createHash("sha256")
    .update(caseId, "utf8")
    .update("\0")
    .update(fullName.normalize("NFKC"), "utf8")
    .update("\0")
    .update(locator.normalize("NFKC"), "utf8")
    .digest("hex")}`;
}

function alternateReceiptPath(primary: string, owner: string): string {
  if (!primary.toLocaleLowerCase("en").endsWith(".pdf")) {
    throw new Error("INVALID_PDF_EXPORT_PATH");
  }
  return `${primary.slice(0, -4)}-${owner.slice("sha256:".length, 19)}.pdf`;
}

function isInside(path: string, root: string): boolean {
  const fromRoot = relative(resolve(root), resolve(path));
  return fromRoot === "" || (!isAbsolute(fromRoot) && !fromRoot.startsWith(".."));
}
