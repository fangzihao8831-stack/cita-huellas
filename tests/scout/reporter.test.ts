import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import {
  buildMarkdownMatrix,
  canonicalPublicProvince,
  sanitizeMatrix,
  writeMatrixReports,
} from "../../src/scout/reporter.js";
import type { ProvinceScoutMatrix } from "../../src/scout/types.js";

const matrix: ProvinceScoutMatrix = {
  schemaVersion: "1.0",
  mode: "public-read-only",
  sourceUrl: "https://example.test/icpplus/index.html?token=SECRET#fragment",
  generatedAt: "2026-07-20T12:00:00.000Z",
  stoppedEarly: false,
  results: [
    {
      province: "Asturias",
      status: "SUPPORTED",
      reasonCode: "HUELLAS_LISTED",
      httpStatus: 200,
      pagePath: "/icpplus/citar/123456789012?session=SECRET",
      procedureMatches: ["POLICIA - TOMA DE HUELLAS"],
    },
  ],
  summary: { SUPPORTED: 1 },
};

test("removes query strings, fragments and free-form secrets from reports", () => {
  const sanitized = sanitizeMatrix(matrix);

  assert.equal(sanitized.sourceUrl, "https://example.test/icpplus/index.html");
  assert.equal(sanitized.results[0]?.pagePath, "/icpplus/citar/[redacted]");
  assert.equal(sanitized.results[0]?.provinceCode, "33");
  assert.equal(JSON.stringify(sanitized).includes("SECRET"), false);
});

test("maps the exact public select labels for province codes 01 and 38", () => {
  assert.deepEqual(canonicalPublicProvince("Araba"), {
    name: "Araba/Álava",
    code: "01",
  });
  assert.deepEqual(canonicalPublicProvince("S.Cruz Tenerife"), {
    name: "Santa Cruz de Tenerife",
    code: "38",
  });
});

test("renders a compact Markdown compatibility table", () => {
  const markdown = buildMarkdownMatrix(matrix);

  assert.match(
    markdown,
    /\| Asturias \| SUPPORTED \| HUELLAS_LISTED \| 200 \| \/icpplus\/citar\/\\\[redacted\\\] \|/,
  );
  assert.match(markdown, /public-read-only/);
  assert.match(markdown, /PROVINCE_PROCEDURE_AVAILABILITY/);
  assert.match(markdown, /TOMA_DE_HUELLAS/);
  assert.equal(markdown.includes("SECRET"), false);
});

test("writes verified JSON and Markdown artifacts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "province-matrix-"));
  try {
    const paths = await writeMatrixReports(matrix, directory);
    const [json, markdown] = await Promise.all([
      readFile(paths.jsonPath, "utf8"),
      readFile(paths.markdownPath, "utf8"),
    ]);

    assert.equal(JSON.parse(json).mode, "public-read-only");
    assert.match(markdown, /Asturias/);
    assert.equal(`${json}${markdown}`.includes("SECRET"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("redacts every non-public path segment and neutralizes Markdown links", () => {
  const hostile: ProvinceScoutMatrix = {
    ...matrix,
    sourceUrl: "https://example.test/reset/a1b2c3?token=SECRET",
    results: [{
      ...matrix.results[0]!,
      province: "![track](https://attacker.test/pixel)<img src=x>",
    }],
  };

  const sanitized = sanitizeMatrix(hostile);
  const markdown = buildMarkdownMatrix(hostile);
  assert.equal(sanitized.sourceUrl, "https://example.test/[redacted]/[redacted]");
  assert.equal(markdown.includes("![track](https://attacker.test"), false);
  assert.equal(markdown.includes("<img"), false);
});

test("emits only canonical public provinces and semantic procedure evidence", () => {
  const bidi = String.fromCodePoint(0x202e);
  const hostile: ProvinceScoutMatrix = {
    ...matrix,
    results: [
      {
        ...matrix.results[0]!,
        province: `Asturias${bidi}private@example.invalid`,
        reasonCode: `HUELLAS_LISTED ${bidi}private@example.invalid`,
        procedureMatches: [
          "POLICIA - TOMA DE HUELLAS (EXPEDICION DE TARJETA)",
          `unknown procedure ${bidi}private@example.invalid`,
        ],
      },
    ],
  };

  const serialized = JSON.stringify(sanitizeMatrix(hostile));
  assert.equal(serialized.includes("private@example.invalid"), false);
  assert.equal(serialized.includes(bidi), false);
  assert.match(serialized, /UNRECOGNIZED_PUBLIC_PROVINCE/);
  assert.match(serialized, /TOMA_DE_HUELLAS/);
  assert.match(serialized, /sha256:[0-9a-f]{64}/);
});

test("rejects a report if sensitive output survives sanitization", async () => {
  const directory = await mkdtemp(join(tmpdir(), "province-matrix-"));
  const unsafe = {
    ...matrix,
    generatedAt: `2026-07-20T12:00:00.000Z ${["privacy", "fixture"].join(".")}@unit.example`,
  } as ProvinceScoutMatrix;
  try {
    await assert.rejects(writeMatrixReports(unsafe, directory), /INVALID_MATRIX_TIMESTAMP|SENSITIVE_MATRIX_REPORT/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rebuilds status summaries and drops untrusted runtime keys", () => {
  const secretKey = `${["privacy", "fixture"].join(".")}@unit.example`;
  const hostile = {
    ...matrix,
    stopReason: secretKey,
    summary: { [secretKey]: 99 },
  } as unknown as ProvinceScoutMatrix;

  const serialized = JSON.stringify(sanitizeMatrix(hostile));
  assert.equal(serialized.includes(secretKey), false);
  assert.deepEqual(sanitizeMatrix(hostile).summary, { SUPPORTED: 1 });
});

test("keeps only bounded milliseconds and public province codes in a resume cursor", () => {
  const secret = `${["privacy", "fixture"].join(".")}@unit.example`;
  const hostile = {
    ...matrix,
    retryAfterMs: 120_000,
    results: [{ ...matrix.results[0]!, retryAfterMs: 120_000 }],
    resumeCursor: {
      completedProvinceCodes: ["33", "33", "53", secret],
      remainingProvinceCodes: ["33", "08", `01${String.fromCodePoint(0x202e)}${secret}`],
      nextProvinceCode: secret,
      retryAfterMs: 120_000,
    },
  } as ProvinceScoutMatrix;

  const sanitized = sanitizeMatrix(hostile);
  assert.equal(sanitized.retryAfterMs, 120_000);
  assert.equal(sanitized.results[0]?.retryAfterMs, 120_000);
  assert.deepEqual(sanitized.resumeCursor, {
    completedProvinceCodes: ["33"],
    remainingProvinceCodes: ["08"],
    nextProvinceCode: "08",
    retryAfterMs: 120_000,
  });
  assert.equal(JSON.stringify(sanitized).includes(secret), false);
  const markdown = buildMarkdownMatrix(hostile);
  assert.match(markdown, /Retry after \(ms\): `120000`/);
  assert.match(markdown, /Next province code: `08`/);
});

test("keeps only allowlisted navigation diagnostics and fixed SHA-256 fingerprints", () => {
  const validHash = `sha256:${"a".repeat(64)}`;
  const safe = sanitizeMatrix({
    ...matrix,
    results: [{
      ...matrix.results[0]!,
      status: "PAGE_CHANGED",
      reasonCode: "UNSAFE_NAVIGATION_BLOCKED",
      navigationCategory: "FINAL_ENDPOINT",
      navigationHash: validHash,
    }],
  });
  assert.equal(safe.results[0]?.navigationCategory, "FINAL_ENDPOINT");
  assert.equal(safe.results[0]?.navigationHash, validHash);
  const markdown = buildMarkdownMatrix({
    ...matrix,
    results: safe.results,
  });
  assert.match(markdown, /FINAL_ENDPOINT/);
  assert.match(markdown, new RegExp(validHash));

  const unsafe = sanitizeMatrix({
    ...matrix,
    results: [{
      ...matrix.results[0]!,
      navigationCategory: "raw /acEntrada?token=secret",
      navigationHash: "sha256:not-a-hash",
    }],
  } as unknown as ProvinceScoutMatrix);
  assert.equal(unsafe.results[0]?.navigationCategory, undefined);
  assert.equal(unsafe.results[0]?.navigationHash, undefined);
  assert.equal(JSON.stringify(unsafe).includes("token=secret"), false);
});
