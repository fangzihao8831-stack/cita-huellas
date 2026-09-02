import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, type Browser, type BrowserContext } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  VerifiedPdfExporter,
  receiptHasExpectedContent,
  receiptHasExpectedLocator,
  renderHtmlReceiptToPdf,
} from "../../src/receipt/verified-pdf-exporter.js";

async function realPdf(text: string): Promise<Buffer> {
  if (pdfContext === undefined) throw new Error("test PDF context is missing");
  return renderHtmlReceiptToPdf(Buffer.from(
    `<!doctype html><html><body><h1>Justificante de cita</h1><p>${text}</p></body></html>`,
  ), pdfContext);
}

let pdfBrowser: Browser;
let pdfContext: BrowserContext;

beforeAll(async () => {
  // Test-only renderer fixture; production receives the worker's AdsPower
  // default context and never launches a local browser.
  pdfBrowser = await chromium.launch({ headless: true });
  pdfContext = await pdfBrowser.newContext();
});

afterAll(async () => {
  await pdfBrowser?.close();
});

function sha256(bytes: Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

describe("VerifiedPdfExporter", { timeout: 15_000 }, () => {
  it("renders through the supplied context and aborts every external request", async () => {
    const events: string[] = [];
    const pdf = Buffer.from("%PDF-test\n%%EOF", "ascii");
    const page = {
      route: vi.fn(async (_pattern: string, handler: (route: { abort(): void }) => void) => {
        handler({ abort: () => { events.push("abort"); } });
      }),
      setContent: vi.fn(async () => { events.push("content"); }),
      pdf: vi.fn(async () => pdf),
      close: vi.fn(async () => { events.push("close"); }),
    };
    const context = { newPage: vi.fn(async () => page) };

    await expect(renderHtmlReceiptToPdf(
      Buffer.from("<html><body>receipt</body></html>"),
      context as never,
    )).resolves.toEqual(pdf);
    expect(context.newPage).toHaveBeenCalledOnce();
    expect(page.route).toHaveBeenCalledWith("**/*", expect.any(Function));
    expect(events).toEqual(["abort", "content", "close"]);
  });

  it("requires the active AdsPower context for HTML receipts", async () => {
    await expect(renderHtmlReceiptToPdf(
      Buffer.from("<html><body>receipt</body></html>"),
    )).rejects.toThrow("ADSPOWER_CONTEXT_REQUIRED");
  });

  it("writes a parsed PDF named with applicant and appointment locator", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-pdf-export-"));
    const bytes = await realPdf(
      "TEST PERSON TEST-LOCATOR-123 01/08/2026 09:00 OVIEDO POLICIA TOMA DE HUELLAS",
    );
    const exporter = new VerifiedPdfExporter(
      directory,
      (html) => renderHtmlReceiptToPdf(html, pdfContext),
    );
    const uri = await exporter.publish({
      caseId: "case-1",
      locator: "TEST-LOCATOR-123",
      fullName: "TEST PERSON",
      appointmentDate: "2026-08-01",
      appointmentTime: "09:00",
      office: "OVIEDO",
      procedure: "POLICIA - TOMA DE HUELLAS",
      mediaType: "application/pdf",
      bytes,
      byteLength: bytes.length,
      sha256: sha256(bytes),
    });
    expect(fileURLToPath(uri)).toBe(
      join(directory, "cita-test-person-test-locator-123.pdf"),
    );
    expect(await readFile(fileURLToPath(uri))).toEqual(bytes);
    await expect(exporter.inspect({
      caseId: "case-1",
      fullName: "TEST PERSON",
      locator: "TEST-LOCATOR-123",
      appointmentDate: "2026-08-01",
      appointmentTime: "09:00",
      office: "OVIEDO",
      procedure: "POLICIA - TOMA DE HUELLAS",
      expectedUri: uri,
    })).resolves.toEqual({
      uri,
      byteLength: bytes.length,
      sha256: sha256(bytes),
    });
  });

  it("converts locator-bearing HTML into a parsed PDF", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-pdf-export-"));
    const bytes = Buffer.from(
      "<html><body>Justificante Appointment PERSON LOC-12345</body></html>",
    );
    const exporter = new VerifiedPdfExporter(
      directory,
      (html) => renderHtmlReceiptToPdf(html, pdfContext),
    );
    const evidence = await exporter.publishWithEvidence({
      caseId: "case-1",
      locator: "LOC-12345",
      fullName: "PERSON",
      mediaType: "text/html",
      bytes,
      byteLength: bytes.length,
      sha256: sha256(bytes),
    });
    expect(
      (await readFile(fileURLToPath(evidence.uri))).subarray(0, 5).toString("ascii"),
    ).toBe("%PDF-");
    expect(fileURLToPath(evidence.uri)).toBe(
      join(directory, "cita-person-loc-12345.pdf"),
    );
    await expect(exporter.inspect({
      caseId: "case-1",
      fullName: "PERSON",
      locator: "LOC-12345",
      expectedUri: evidence.uri,
    })).resolves.toEqual(evidence);
  });

  it("does not render a generic HTML page without the appointment locator", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-pdf-export-"));
    const bytes = Buffer.from(
      "<html><body><h1>Iniciar sesión</h1><p>Generic page</p></body></html>",
    );
    await expect(new VerifiedPdfExporter(directory).publish({
      caseId: "case-1",
      locator: "LOC-12345",
      fullName: "PERSON",
      mediaType: "text/html",
      bytes,
      byteLength: bytes.length,
      sha256: sha256(bytes),
    })).rejects.toThrow("RECEIPT_LOCATOR_NOT_FOUND");
  });

  it.each([
    "<html><body><h1>Session expired</h1><p>Request PERSON LOC-12345 failed</p></body></html>",
    "<html><body>PERSON: No se pudo descargar el justificante LOC-12345</body></html>",
    "<html><body><h1>Error</h1>PERSON: Error al descargar el justificante de cita previa LOC-12345</body></html>",
    "<html><body>PERSON: Servicio no disponible. El justificante LOC-12345 no está disponible temporalmente</body></html>",
    "<html><body>PERSON: Error 500. Datos de la cita LOC-12345</body></html>",
  ])("rejects locator-bearing error HTML instead of publishing it", async (html) => {
    const directory = await mkdtemp(join(tmpdir(), "cita-pdf-export-"));
    const bytes = Buffer.from(html);
    await expect(receiptHasExpectedContent(bytes, "text/html", {
      locator: "LOC-12345",
      fullName: "PERSON",
    })).resolves.toBe(false);
    await expect(new VerifiedPdfExporter(directory).publish({
      caseId: "case-error",
      locator: "LOC-12345",
      fullName: "PERSON",
      appointmentDate: "2026-08-01",
      appointmentTime: "09:00",
      office: "OVIEDO",
      procedure: "POLICIA - TOMA DE HUELLAS",
      mediaType: "text/html",
      bytes,
      byteLength: bytes.length,
      sha256: sha256(bytes),
    })).rejects.toThrow("RECEIPT_LOCATOR_NOT_FOUND");
  });

  it("matches the complete locator token while allowing PDF character spacing", async () => {
    const html = (value: string) => Buffer.from(
      `<html><body>Justificante de cita ${value}</body></html>`,
    );
    await expect(receiptHasExpectedLocator(
      html("TEST-LOCATOR-1234"),
      "text/html",
      "TEST-LOCATOR-123",
    )).resolves.toBe(false);
    await expect(receiptHasExpectedLocator(
      html("XTEST-LOCATOR-123Y"),
      "text/html",
      "TEST-LOCATOR-123",
    )).resolves.toBe(false);
    await expect(receiptHasExpectedLocator(
      html("TEST-LOCATOR-123-EXTRA"),
      "text/html",
      "TEST-LOCATOR-123",
    )).resolves.toBe(false);
    await expect(receiptHasExpectedLocator(
      html("TEST-LOCATOR-123/EXTRA"),
      "text/html",
      "TEST-LOCATOR-123",
    )).resolves.toBe(false);
    await expect(receiptHasExpectedLocator(
      html("AB/CD/EF"),
      "text/html",
      "AB/CD",
    )).resolves.toBe(false);
    await expect(receiptHasExpectedLocator(
      html("X T E S T - L O C A T O R - 1 2 3"),
      "text/html",
      "TEST-LOCATOR-123",
    )).resolves.toBe(false);
    await expect(receiptHasExpectedLocator(
      html("T E S T - L O C A T O R - 1 2 3 4"),
      "text/html",
      "TEST-LOCATOR-123",
    )).resolves.toBe(false);
    await expect(receiptHasExpectedLocator(
      html("T E S T - L O C A T O R - 1 2 3 - E X T R A"),
      "text/html",
      "TEST-LOCATOR-123",
    )).resolves.toBe(false);
    await expect(receiptHasExpectedLocator(
      html("T E S T - L O C A T O R - 1 2 3 / E X T R A"),
      "text/html",
      "TEST-LOCATOR-123",
    )).resolves.toBe(false);
    await expect(receiptHasExpectedLocator(
      html("T E S T - L O C A T O R - 1 2 3"),
      "text/html",
      "TEST-LOCATOR-123",
    )).resolves.toBe(true);
  });

  it("rejects missing, damaged, and another appointment's PDF", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-pdf-export-"));
    const exporter = new VerifiedPdfExporter(directory);
    await expect(exporter.inspect({
      caseId: "case-1",
      fullName: "TEST PERSON",
      locator: "MISSING",
    })).resolves.toBeNull();

    const bytes = await realPdf("TEST PERSON TEST-LOCATOR-123");
    const uri = await exporter.publish({
      caseId: "case-1",
      locator: "TEST-LOCATOR-123",
      fullName: "TEST PERSON",
      mediaType: "application/pdf",
      bytes,
      byteLength: bytes.length,
      sha256: sha256(bytes),
    });
    await expect(exporter.inspect({
      caseId: "case-1",
      fullName: "TEST PERSON",
      locator: "TEST-LOCATOR-123",
      expectedUri: "file:///wrong.pdf",
    })).resolves.toBeNull();
    await writeFile(fileURLToPath(uri), "not a pdf", "utf8");
    await expect(exporter.inspect({
      caseId: "case-1",
      fullName: "TEST PERSON",
      locator: "TEST-LOCATOR-123",
      expectedUri: uri,
    })).resolves.toBeNull();

    await writeFile(fileURLToPath(uri), await realPdf("OTHER-LOCATOR-999"));
    await expect(exporter.inspect({
      caseId: "case-1",
      fullName: "TEST PERSON",
      locator: "TEST-LOCATOR-123",
      expectedUri: uri,
    })).resolves.toBeNull();
  });

  it("keeps non-Latin applicant names in the PDF filename", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-pdf-export-"));
    const locator = "\u4ee3\u7801-123";
    const fullName = "\u5f20 \u4e09";
    const bytes = await realPdf(`${fullName} ${locator}`);
    const uri = await new VerifiedPdfExporter(directory).publish({
      caseId: "case-1",
      locator,
      fullName,
      mediaType: "application/pdf",
      bytes,
      byteLength: bytes.length,
      sha256: sha256(bytes),
    });
    expect(fileURLToPath(uri)).toBe(
      join(directory, `cita-${fullName.replace(" ", "-")}-${locator}.pdf`),
    );
  });

  it("rejects a marker-only fake PDF", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-pdf-export-"));
    const bytes = Buffer.from(
      "%PDF-1.7\nTHIS IS NOT A PDF OBJECT GRAPH TEST-LOCATOR-123\n%%EOF",
      "ascii",
    );
    await expect(new VerifiedPdfExporter(directory).publish({
      caseId: "case-1",
      locator: "TEST-LOCATOR-123",
      fullName: "TEST PERSON",
      mediaType: "application/pdf",
      bytes,
      byteLength: bytes.length,
      sha256: sha256(bytes),
    })).rejects.toThrow("PDF_RENDER_VERIFICATION_FAILED");
  });

  it("keeps colliding readable names as two independently owned PDFs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-pdf-export-"));
    const exporter = new VerifiedPdfExporter(directory);
    const firstBytes = await realPdf("A/B AB/CD");
    const secondBytes = await realPdf("A-B AB-CD");
    const [first, second] = await Promise.all([
      exporter.publishWithEvidence({
        caseId: "case-slash",
        fullName: "A/B",
        locator: "AB/CD",
        mediaType: "application/pdf",
        bytes: firstBytes,
        byteLength: firstBytes.length,
        sha256: sha256(firstBytes),
      }),
      exporter.publishWithEvidence({
        caseId: "case-hyphen",
        fullName: "A-B",
        locator: "AB-CD",
        mediaType: "application/pdf",
        bytes: secondBytes,
        byteLength: secondBytes.length,
        sha256: sha256(secondBytes),
      }),
    ]);

    expect(first.uri).not.toBe(second.uri);
    await expect(readFile(fileURLToPath(first.uri))).resolves.toEqual(firstBytes);
    await expect(readFile(fileURLToPath(second.uri))).resolves.toEqual(secondBytes);
    const restarted = new VerifiedPdfExporter(directory);
    await expect(restarted.inspect({
      caseId: "case-slash",
      fullName: "A/B",
      locator: "AB/CD",
      expectedUri: first.uri,
    })).resolves.toEqual(first);
    await expect(restarted.inspect({
      caseId: "case-hyphen",
      fullName: "A-B",
      locator: "AB-CD",
      expectedUri: second.uri,
    })).resolves.toEqual(second);
  });

  it("bounds long Unicode filenames and hashes truncated identities", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-pdf-export-"));
    const fullName = `${"预约申请人".repeat(40)}甲`;
    const locator = `${"代码".repeat(40)}A1`;
    const bytes = await realPdf(`${fullName} ${locator}`);
    const evidence = await new VerifiedPdfExporter(directory).publishWithEvidence({
      caseId: "case-long-unicode",
      fullName,
      locator,
      mediaType: "application/pdf",
      bytes,
      byteLength: bytes.length,
      sha256: sha256(bytes),
    });
    const fileName = basename(fileURLToPath(evidence.uri));
    expect(fileName.length).toBeLessThanOrEqual(240);
    expect(Buffer.byteLength(fileName, "utf8")).toBeLessThanOrEqual(240);
    expect(fileName).toMatch(/^cita-.+-[a-f0-9]{16}\.pdf$/u);
  });
});
