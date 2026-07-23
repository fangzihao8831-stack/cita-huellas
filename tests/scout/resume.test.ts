import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import {
  loadProvinceResumeReport,
  mergeProvinceScoutMatrices,
} from "../../src/scout/resume.js";
import type { ProvinceScoutMatrix } from "../../src/scout/types.js";

const sourceUrl = "https://example.test/icpplus/index.html";

function previousMatrix(): ProvinceScoutMatrix {
  return {
    schemaVersion: "1.0",
    mode: "public-read-only",
    target: "PROVINCE_PROCEDURE_AVAILABILITY",
    procedure: "TOMA_DE_HUELLAS",
    sourceUrl,
    generatedAt: "2026-07-20T12:00:00.000Z",
    stoppedEarly: true,
    stopReason: "RATE_LIMITED",
    retryAfterMs: 120_000,
    resumeCursor: {
      completedProvinceCodes: ["33"],
      remainingProvinceCodes: ["08"],
      nextProvinceCode: "08",
      retryAfterMs: 120_000,
    },
    results: [
      {
        province: "Asturias",
        provinceCode: "33",
        status: "PROCEDURE_UNAVAILABLE",
        reasonCode: "HUELLAS_NOT_LISTED",
        httpStatus: 200,
        pagePath: "/icpplus/citar",
        procedureMatches: [],
      },
      {
        province: "Barcelona",
        provinceCode: "08",
        status: "RATE_LIMITED",
        reasonCode: "RATE_LIMITED",
        httpStatus: 429,
        pagePath: "/icpplus/index.html",
        procedureMatches: [],
        retryAfterMs: 120_000,
      },
    ],
    summary: { PROCEDURE_UNAVAILABLE: 1, RATE_LIMITED: 1 },
  };
}

async function withReport(
  value: unknown,
  action: (path: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "province-resume-"));
  const path = join(directory, "matrix.json");
  try {
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await action(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("loads only matching scout reports and derives completed codes from results", async () => {
  const report = previousMatrix();
  report.results.push(
    { ...report.results[0]!, status: "SUPPORTED", reasonCode: "HUELLAS_LISTED" },
    {
      ...report.results[0]!,
      province: "Unknown province",
      provinceCode: "99",
    },
  );
  report.resumeCursor = {
    completedProvinceCodes: ["33", "52", "99"],
    remainingProvinceCodes: ["08", "01"],
  };

  await withReport(report, async (path) => {
    const loaded = await loadProvinceResumeReport(path, sourceUrl);
    assert.deepEqual(loaded.skipProvinceCodes, ["33"]);
    assert.deepEqual(
      loaded.matrix.results.map((item) => item.provinceCode),
      ["33", "08"],
    );
  });
});

test("upgrades a legacy matching report to a complete public-code cursor", async () => {
  const legacy = previousMatrix();
  delete legacy.target;
  delete legacy.procedure;
  delete legacy.resumeCursor;

  await withReport(legacy, async (path) => {
    const loaded = await loadProvinceResumeReport(path, sourceUrl);
    assert.deepEqual(loaded.skipProvinceCodes, ["33"]);
    assert.equal(loaded.matrix.resumeCursor?.completedProvinceCodes.length, 1);
    assert.equal(loaded.matrix.resumeCursor?.remainingProvinceCodes.length, 51);
    assert.equal(loaded.matrix.resumeCursor?.remainingProvinceCodes.includes("08"), true);
  });
});

test("never resumes past page-change diagnostics from an invalidated run", async () => {
  const legacy = previousMatrix();
  legacy.results = legacy.results.map((item) => ({
    ...item,
    status: "PAGE_CHANGED",
    reasonCode: "UNSAFE_ENTRY_FORM",
    httpStatus: 200,
    navigationCategory: "FINAL_ENDPOINT",
    navigationHash: `sha256:${"b".repeat(64)}`,
  }));
  delete legacy.resumeCursor;

  await withReport(legacy, async (path) => {
    const loaded = await loadProvinceResumeReport(path, sourceUrl);
    assert.deepEqual(loaded.skipProvinceCodes, []);
    assert.equal(loaded.matrix.resumeCursor?.remainingProvinceCodes.length, 52);
    assert.equal(loaded.matrix.results[0]?.navigationCategory, "FINAL_ENDPOINT");
    assert.equal(loaded.matrix.results[0]?.navigationHash, `sha256:${"b".repeat(64)}`);
  });
});

test("drops results with malformed or partial navigation diagnostics from resume reports", async () => {
  for (const diagnostic of [
    { navigationCategory: "FINAL_ENDPOINT" },
    { navigationHash: `sha256:${"a".repeat(64)}` },
    { navigationCategory: "RAW_URL", navigationHash: `sha256:${"a".repeat(64)}` },
    { navigationCategory: "OTHER", navigationHash: "sha256:not-a-hash" },
  ]) {
    const report = previousMatrix();
    report.results = [{ ...report.results[0]!, ...diagnostic }] as ProvinceScoutMatrix["results"];
    await withReport(report, async (path) => {
      const loaded = await loadProvinceResumeReport(path, sourceUrl);
      assert.deepEqual(loaded.matrix.results, []);
      assert.deepEqual(loaded.skipProvinceCodes, []);
    });
  }
});

test("rejects a wrong source, target or procedure", async () => {
  await withReport(
    { ...previousMatrix(), sourceUrl: "https://other.test/icpplus/index.html" },
    async (path) => {
      await assert.rejects(loadProvinceResumeReport(path, sourceUrl), /RESUME_SOURCE_MISMATCH/);
    },
  );
  await withReport(
    { ...previousMatrix(), target: "OTHER_TARGET" },
    async (path) => {
      await assert.rejects(loadProvinceResumeReport(path, sourceUrl), /RESUME_TARGET_MISMATCH/);
    },
  );
  await withReport(
    { ...previousMatrix(), procedure: "OTHER_PROCEDURE" },
    async (path) => {
      await assert.rejects(loadProvinceResumeReport(path, sourceUrl), /RESUME_PROCEDURE_MISMATCH/);
    },
  );
});

test("rejects sensitive or structurally malicious resume reports", async () => {
  const secret = `${["privacy", "fixture"].join(".")}@unit.example`;
  await withReport(
    { ...previousMatrix(), injected: secret },
    async (path) => {
      await assert.rejects(loadProvinceResumeReport(path, sourceUrl), /INVALID_RESUME_REPORT/);
    },
  );
  await withReport(
    { ...previousMatrix(), results: "not-an-array" },
    async (path) => {
      await assert.rejects(loadProvinceResumeReport(path, sourceUrl), /INVALID_RESUME_REPORT/);
    },
  );
});

test("merges old completed results with new results and keeps the new resume state", () => {
  const {
    stopReason: _oldStopReason,
    retryAfterMs: _oldRetryAfterMs,
    ...currentBase
  } = previousMatrix();
  const current: ProvinceScoutMatrix = {
    ...currentBase,
    generatedAt: "2026-07-20T12:10:00.000Z",
    stoppedEarly: false,
    results: [{
      province: "Barcelona",
      provinceCode: "08",
      status: "SUPPORTED",
      reasonCode: "HUELLAS_LISTED",
      httpStatus: 200,
      pagePath: "/icpplus/citar",
      procedureMatches: ["TOMA_DE_HUELLAS"],
    }],
    resumeCursor: {
      completedProvinceCodes: ["33", "08"],
      remainingProvinceCodes: [],
    },
    summary: { SUPPORTED: 1 },
  };

  const merged = mergeProvinceScoutMatrices(previousMatrix(), current);
  assert.deepEqual(
    merged.results.map((item) => [item.provinceCode, item.status]),
    [["08", "SUPPORTED"], ["33", "PROCEDURE_UNAVAILABLE"]],
  );
  assert.deepEqual(merged.summary, { SUPPORTED: 1, PROCEDURE_UNAVAILABLE: 1 });
  assert.deepEqual(merged.resumeCursor, {
    completedProvinceCodes: ["33", "08"],
    remainingProvinceCodes: [],
  });
  assert.equal(merged.stoppedEarly, false);
});
