import { access, readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { scanFiles } from "../src/privacy/sensitive-scanner.js";

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const SENSITIVE_SOURCE_KEYS = new Set([
  "id",
  "fullName",
  "documentNumber",
  "email",
  "phone",
]);

function collectSensitiveStrings(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(collectSensitiveStrings);
  if (!value || typeof value !== "object") return [];
  const secrets: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    if (SENSITIVE_SOURCE_KEYS.has(key) && typeof child === "string" && child.length >= 5) {
      secrets.push(child);
    } else if (Array.isArray(child) || (child && typeof child === "object")) {
      secrets.push(...collectSensitiveStrings(child));
    }
  }
  return secrets;
}

const root = process.cwd();
const applicantPath = resolve(root, "applicant.local.json");
const exactSecrets = (await exists(applicantPath))
  ? [...new Set(collectSensitiveStrings(JSON.parse(await readFile(applicantPath, "utf8"))))]
  : [];
const runFile = promisify(execFile);
let scanPaths: string[] = [];
try {
  const { stdout } = await runFile(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
  );
  const candidates = stdout
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((path) => resolve(root, path));
  scanPaths = (
    await Promise.all(
      candidates.map(async (path) => ({ path, exists: await exists(path) })),
    )
  ).filter(({ exists }) => exists).map(({ path }) => path);
} catch {
  const fallback = [
    "src", "scripts", "tests", "config", "fixtures", "reports",
    ".env.example", "README.md", "package.json", "package-lock.json",
    "playwright.config.ts", "vitest.config.ts", "tsconfig.json", "tsconfig.build.json",
  ].map((path) => resolve(root, path));
  for (const path of fallback) if (await exists(path)) scanPaths.push(path);
}

const findings = await scanFiles(scanPaths, { exactSecrets, patternRules: true });
if (findings.length > 0) {
  for (const finding of findings) {
    console.error(`${finding.kind}\t${finding.path}:${finding.line}`);
  }
  console.error(`Sensitive-data scan failed with ${findings.length} finding(s).`);
  process.exitCode = 1;
} else {
  console.log(
    `Sensitive-data scan passed for ${scanPaths.length} tracked path(s).`,
  );
}
