import { readdir, readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";

type SensitiveKind =
  | "EMAIL"
  | "PHONE"
  | "IDENTITY_DOCUMENT"
  | "UUID"
  | "SESSION_SECRET"
  | "AUTHORIZATION_SECRET"
  | "BIDI_CONTROL"
  | "KNOWN_LOCAL_SECRET";

export interface SensitiveFinding {
  readonly kind: SensitiveKind;
  readonly path: string;
  readonly line: number;
}

type Rule = {
  readonly kind: SensitiveKind;
  readonly pattern: RegExp;
  readonly replacement: string;
  readonly allow?: (match: string) => boolean;
};

const RULES: readonly Rule[] = [
  {
    kind: "BIDI_CONTROL",
    pattern: /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    replacement: "[BIDI_CONTROL_REDACTED]",
  },
  {
    kind: "EMAIL",
    pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    replacement: "[EMAIL_REDACTED]",
    allow: (match) => /@example\.(test|invalid)$/i.test(match),
  },
  {
    kind: "IDENTITY_DOCUMENT",
    pattern: /\b(?:[XYZ]\d{7}[A-Z]|\d{8}[A-Z])\b/gi,
    replacement: "[IDENTITY_DOCUMENT_REDACTED]",
    allow: (match) => /^(?:X0{7}[A-Z]|0{8}[A-Z])$/i.test(match),
  },
  {
    kind: "PHONE",
    pattern: /(?<!\d)(?:\+34[\s.-]?)?[6789](?:[\s.-]?\d){8}(?!\d)/g,
    replacement: "[PHONE_REDACTED]",
    allow: (match) => /^(?:\+34)?0+$/.test(match.replace(/[\s.-]/g, "")),
  },
  {
    kind: "UUID",
    pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi,
    replacement: "[UUID_REDACTED]",
  },
  {
    kind: "SESSION_SECRET",
    pattern: /\b(?:JSESSIONID|SESSION(?:_?ID)?|TOKEN)\s*[=:]\s*["']?(?=[A-Za-z0-9._~+/=-]{8,}["']?(?:\s|[;,}&]|$))(?=[A-Za-z0-9._~+/=-]*(?:\d|[~+/=-]))[A-Za-z0-9._~+/=-]{8,}["']?/gi,
    replacement: "[SESSION_SECRET_REDACTED]",
    allow: (match) => /redacted|placeholder|fixture|not-persisted|secret-token/i.test(match),
  },
  {
    kind: "AUTHORIZATION_SECRET",
    pattern: /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{12,}|(?:api[_-]?key|proxy[_-]?password)\s*[=:]\s*[^\s;"']{8,})/gi,
    replacement: "[AUTHORIZATION_SECRET_REDACTED]",
    allow: (match) => /redacted|placeholder/i.test(match),
  },
];

function lineAt(text: string, offset: number): number {
  return text.slice(0, offset).split(/\r?\n/).length;
}

export function scanText(
  text: string,
  path = "<memory>",
  exactSecrets: readonly string[] = [],
): SensitiveFinding[] {
  const findings: SensitiveFinding[] = [];
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    for (const match of text.matchAll(rule.pattern)) {
      if (rule.allow?.(match[0])) continue;
      findings.push({ kind: rule.kind, path, line: lineAt(text, match.index) });
    }
  }
  for (const secret of exactSecrets) {
    if (secret.length < 5 || /redacted|placeholder/i.test(secret)) continue;
    let offset = text.indexOf(secret);
    while (offset >= 0) {
      findings.push({
        kind: "KNOWN_LOCAL_SECRET",
        path,
        line: lineAt(text, offset),
      });
      offset = text.indexOf(secret, offset + secret.length);
    }
  }
  return findings;
}

export function redactText(text: string): string {
  let redacted = text;
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    redacted = redacted.replace(rule.pattern, (match) =>
      rule.allow?.(match) ? match : rule.replacement,
    );
  }
  return redacted;
}

const TEXT_EXTENSIONS = new Set([
  ".css",
  ".csv",
  ".html",
  ".js",
  ".json",
  ".md",
  ".mjs",
  ".svg",
  ".ts",
  ".txt",
  ".xml",
  ".yml",
  ".yaml",
]);

async function filesBelow(path: string): Promise<string[]> {
  const info = await stat(path);
  if (info.isFile()) return [path];
  const entries = await readdir(path, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (["node_modules", ".git", "dist"].includes(entry.name)) continue;
    files.push(...(await filesBelow(resolve(path, entry.name))));
  }
  return files;
}

export async function scanFiles(
  paths: readonly string[],
  options: {
    readonly exactSecrets?: readonly string[];
    readonly patternRules?: boolean;
  } = {},
): Promise<SensitiveFinding[]> {
  const findings: SensitiveFinding[] = [];
  for (const path of paths) {
    for (const file of await filesBelow(resolve(path))) {
      if (!TEXT_EXTENSIONS.has(extname(file).toLowerCase())) continue;
      const text = await readFile(file, "utf8");
      const fileFindings = scanText(text, file, options.exactSecrets);
      findings.push(
        ...(options.patternRules === false
          ? fileFindings.filter(({ kind }) => kind === "KNOWN_LOCAL_SECRET")
          : fileFindings.filter(({ kind }) =>
              !(kind === "EMAIL" && /(?:^|[\\/])package-lock\.json$/i.test(file)),
            )),
      );
    }
  }
  return findings;
}
