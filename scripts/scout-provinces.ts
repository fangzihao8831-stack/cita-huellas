import { getCACertificates, setDefaultCACertificates } from "node:tls";

import type { LaunchOptions } from "playwright";

import {
  createMaximizedPage,
  createRandomizedLiveBrowserContext,
  createStableLiveBrowserContextOptions,
  launchScoutChromium,
} from "../src/browser/index.js";
import { loadProxyAtIndex, loadProxyEntries, parseScoutArguments } from "../src/scout/cli-config.js";
import { runProvinceScout } from "../src/scout/province-scout.js";
import type { ProvinceScoutMatrix } from "../src/scout/types.js";
import { writeMatrixReports } from "../src/scout/reporter.js";
import {
  loadProvinceResumeReport,
  mergeProvinceScoutMatrices,
} from "../src/scout/resume.js";

function safeErrorCode(error: unknown): string {
  if (!(error instanceof Error)) return "UNEXPECTED_SCOUT_ERROR";
  return /^[A-Z][A-Z0-9_]+$/.test(error.message)
    ? error.message
    : "UNEXPECTED_SCOUT_ERROR";
}

async function runScoutAttempt(
  configuration: ReturnType<typeof parseScoutArguments>,
  skipProvinceCodes: readonly string[] | undefined,
  proxy: LaunchOptions["proxy"] | undefined,
): Promise<ProvinceScoutMatrix> {
  const browser = await launchScoutChromium({
    headless: !configuration.headed,
    ...(proxy === undefined ? {} : { proxy }),
  });

  try {
    const context = await createRandomizedLiveBrowserContext(
      browser,
      createStableLiveBrowserContextOptions({
        serviceWorkers: "block",
        acceptDownloads: false,
      }),
    );
    try {
      const page = await createMaximizedPage(context);
      return await runProvinceScout(page, {
        sourceUrl: configuration.sourceUrl,
        delayMs: configuration.delayMs,
        timeoutMs: configuration.timeoutMs,
        ...(configuration.maxProvinces === undefined
          ? {}
          : { maxProvinces: configuration.maxProvinces }),
        ...(skipProvinceCodes === undefined ? {} : { skipProvinceCodes }),
      });
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

async function main(): Promise<void> {
  setDefaultCACertificates([
    ...getCACertificates("default"),
    ...getCACertificates("system"),
  ]);
  const configuration = parseScoutArguments(process.argv.slice(2));
  const resume = configuration.resumeFrom === undefined
    ? undefined
    : await loadProvinceResumeReport(configuration.resumeFrom, configuration.sourceUrl);
  const proxyEntries = configuration.rotateProxyOnRateLimit && configuration.proxyFile
    ? await loadProxyEntries(configuration.proxyFile)
    : [];

  let matrix: ProvinceScoutMatrix | undefined = resume?.matrix;
  let skipProvinceCodes: readonly string[] | undefined = resume?.skipProvinceCodes;
  let activeProxyIndex: number | undefined = configuration.startWithProxy
    ? configuration.proxyIndex
    : undefined;
  let nextProxyIndex = configuration.proxyIndex;

  do {
    const proxy = configuration.proxyFile && activeProxyIndex !== undefined
      ? await loadProxyAtIndex(configuration.proxyFile, activeProxyIndex)
      : undefined;
    const current = await runScoutAttempt(configuration, skipProvinceCodes, proxy);
    matrix = matrix === undefined
      ? current
      : mergeProvinceScoutMatrices(matrix, current);

    if (
      !configuration.rotateProxyOnRateLimit ||
      current.stopReason !== "RATE_LIMITED" ||
      nextProxyIndex >= proxyEntries.length
    ) break;

    activeProxyIndex = nextProxyIndex;
    nextProxyIndex += 1;
    skipProvinceCodes = matrix.resumeCursor?.completedProvinceCodes ?? [];
    console.log(`RATE_LIMIT_PROXY_SWITCH=proxy[${activeProxyIndex}]`);
  } while (true);

  if (matrix === undefined) throw new Error("UNEXPECTED_SCOUT_ERROR");
  const paths = await writeMatrixReports(matrix, configuration.outputDirectory);
  console.log(`JSON=${paths.jsonPath}`);
  console.log(`MARKDOWN=${paths.markdownPath}`);
  console.log(`RESULTS=${matrix.results.length}`);
  if (matrix.stoppedEarly) {
    console.log(`STOP_REASON=${matrix.stopReason ?? "ENTRY_UNRECOGNIZED"}`);
    if (matrix.retryAfterMs !== undefined) {
      console.log(`RETRY_AFTER_MS=${matrix.retryAfterMs}`);
    }
    process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(`SCOUT_ERROR=${safeErrorCode(error)}`);
  process.exitCode = 1;
});
