import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  redactText,
  scanFiles,
  scanText,
} from "../../src/privacy/sensitive-scanner.js";

describe("sensitive scanner", () => {
  it("detects real-looking identity, contact and session data without returning it", () => {
    const email = ["privacy", "fixture"].join(".") + "@unit.example";
    const document = `X${"1234567"}L`;
    const session = ["JSESSIONID", "ABCDEF0123456789ABCDEF0123456789"].join("=");
    const source = [
      `correo: ${email}`,
      `documento: ${document}`,
      session,
    ].join("\n");
    const findings = scanText(source, "fixture.html");
    expect(findings.map(({ kind }) => kind)).toEqual(
      expect.arrayContaining(["EMAIL", "IDENTITY_DOCUMENT", "SESSION_SECRET"]),
    );
    expect(JSON.stringify(findings)).not.toContain(email);
    expect(JSON.stringify(findings)).not.toContain(document);
  });

  it("permits explicit synthetic placeholders", () => {
    expect(
      scanText(
        "TEST-NIE-0000000 persona@example.test [REDACTED] UUID_REDACTED",
        "fixture.html",
      ),
    ).toEqual([]);
  });

  it("does not confuse TypeScript session/token type annotations with values", () => {
    expect(scanText("readonly session: RunBoundBrowserContext; token: FencingToken;")).toEqual([]);
  });

  it("redacts sensitive values before persistence", () => {
    const email = ["privacy", "fixture"].join(".") + "@unit.example";
    const document = `X${"1234567"}L`;
    const session = ["JSESSIONID", "ABCDEF0123456789ABCDEF0123456789"].join("=");
    const redacted = redactText(
      `${document} ${email} ${session}`,
    );
    expect(redacted).toBe(
      "[IDENTITY_DOCUMENT_REDACTED] [EMAIL_REDACTED] [SESSION_SECRET_REDACTED]",
    );
  });

  it("detects and removes bidirectional text controls", () => {
    const bidi = String.fromCodePoint(0x202e);
    const text = `public${bidi}hidden`;
    expect(scanText(text).map(({ kind }) => kind)).toContain("BIDI_CONTROL");
    expect(redactText(text)).toBe("public[BIDI_CONTROL_REDACTED]hidden");
  });

  it("fails a directory scan when an exact local secret leaks", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cita-scan-"));
    const secret = ["known", "local", "secret"].join("-");
    await writeFile(join(directory, "report.json"), JSON.stringify({ name: secret }));
    const findings = await scanFiles([directory], {
      exactSecrets: [secret],
    });
    expect(findings).toMatchObject([
      { kind: "KNOWN_LOCAL_SECRET", path: expect.stringContaining("report.json") },
    ]);
  });
});
