import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { loadProxyAtIndex, loadProxyEntries, loadSingleProxy, parseScoutArguments } from "../../src/scout/cli-config.js";

test("uses the conservative public-scout delay by default", () => {
  assert.equal(parseScoutArguments([]).delayMs, 5_000);
});

test("parses a read-only headed scout configuration", () => {
  const configuration = parseScoutArguments([
    "--headed",
    "--url=https://example.test/public",
    "--output-dir=reports/test",
    "--delay-ms=2200",
    "--timeout-ms=15000",
    "--proxy-file=one-proxy.txt",
    "--proxy-index=1",
    "--start-with-proxy",
    "--rotate-proxy-on-rate-limit",
    "--resume-from=reports/previous.json",
    "--max-provinces=1",
  ]);

  assert.deepEqual(configuration, {
    headed: true,
    sourceUrl: "https://example.test/public",
    outputDirectory: "reports/test",
    delayMs: 2200,
    timeoutMs: 15000,
    proxyFile: "one-proxy.txt",
    proxyIndex: 1,
    startWithProxy: true,
    rotateProxyOnRateLimit: true,
    resumeFrom: "reports/previous.json",
    maxProvinces: 1,
  });
});

test("loads one proxy and can select the first proxy from a list", async () => {
  const directory = await mkdtemp(join(tmpdir(), "single-proxy-"));
  const proxyFile = join(directory, "proxy.txt");
  try {
    await writeFile(proxyFile, "user:pass@127.0.0.1:18080\n", "utf8");
    assert.deepEqual(await loadSingleProxy(proxyFile), {
      server: "http://127.0.0.1:18080",
      username: "user",
      password: "pass",
    });

    await writeFile(proxyFile, "u1:p1@127.0.0.1:1\nu2:p2@127.0.0.1:2\n", "utf8");
    assert.deepEqual(await loadProxyEntries(proxyFile), [
      "u1:p1@127.0.0.1:1",
      "u2:p2@127.0.0.1:2",
    ]);
    assert.deepEqual(await loadProxyAtIndex(proxyFile, 0), {
      server: "http://127.0.0.1:1",
      username: "u1",
      password: "p1",
    });
    assert.deepEqual(await loadProxyAtIndex(proxyFile, 1), {
      server: "http://127.0.0.1:2",
      username: "u2",
      password: "p2",
    });
    await assert.rejects(loadProxyAtIndex(proxyFile, 2), /PROXY_INDEX_OUT_OF_RANGE/);
    await assert.rejects(loadSingleProxy(proxyFile), /PROXY_FILE_MUST_CONTAIN_EXACTLY_ONE_PROXY/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("keeps a non-zero public throttle and rejects empty numeric values", () => {
  assert.throws(() => parseScoutArguments(["--delay-ms=0"]), /INVALID_DELAY_MS/);
  assert.throws(() => parseScoutArguments(["--delay-ms=1000"]), /PUBLIC_DELAY_TOO_LOW/);
  assert.throws(() => parseScoutArguments(["--delay-ms="]), /INVALID_DELAY_MS/);
  assert.throws(() => parseScoutArguments(["--resume-from="]), /INVALID_RESUME_REPORT_PATH/);
  assert.throws(() => parseScoutArguments(["--max-provinces=0"]), /INVALID_MAX_PROVINCES/);
  assert.throws(() => parseScoutArguments(["--proxy-index="]), /INVALID_PROXY_INDEX/);
  assert.throws(
    () => parseScoutArguments(["--rotate-proxy-on-rate-limit"]),
    /PROXY_FILE_REQUIRED_FOR_RATE_LIMIT_ROTATION/,
  );
  assert.throws(
    () => parseScoutArguments(["--proxy-file=proxies.local.txt", "--rotate-proxy-on-rate-limit"]),
    /RATE_LIMIT_PROXY_ROTATION_REQUIRES_FIXTURE_URL/,
  );
  assert.throws(
    () => parseScoutArguments([
      "--url=https://icp.administracionelectronica.gob.es/icpplus/alternate.html",
      "--proxy-file=proxies.local.txt",
      "--rotate-proxy-on-rate-limit",
    ]),
    /RATE_LIMIT_PROXY_ROTATION_REQUIRES_FIXTURE_URL/,
  );
  assert.throws(
    () => parseScoutArguments([
      "--url=https://example.com/public",
      "--proxy-file=proxies.local.txt",
      "--rotate-proxy-on-rate-limit",
    ]),
    /RATE_LIMIT_PROXY_ROTATION_REQUIRES_FIXTURE_URL/,
  );
});

test("rejects timer values that Node would overflow into a near-zero delay", () => {
  assert.throws(
    () => parseScoutArguments(["--delay-ms=1e308"]),
    /INVALID_DELAY_MS/,
  );
  assert.throws(
    () => parseScoutArguments(["--timeout-ms=2147483648"]),
    /INVALID_TIMEOUT_MS/,
  );
});

test("rejects source URL credentials, queries, and fragments before they can reach reports", () => {
  for (const source of [
    "https://fixture:secret@example.test/public",
    "https://example.test/public?token=fixture-secret",
    "https://example.test/public#fixture-secret",
  ]) {
    assert.throws(
      () => parseScoutArguments([`--url=${source}`]),
      /INVALID_SOURCE_URL/,
    );
  }
});

test("accepts an explicitly written default proxy port", async () => {
  const directory = await mkdtemp(join(tmpdir(), "default-port-proxy-"));
  const proxyFile = join(directory, "proxy.txt");
  try {
    await writeFile(proxyFile, "http://user:pass@127.0.0.1:80\n", "utf8");
    assert.deepEqual(await loadSingleProxy(proxyFile), {
      server: "http://127.0.0.1:80",
      username: "user",
      password: "pass",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
