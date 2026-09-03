import { loadUnifiedSettings, writeUnifiedSettings, type UnifiedSettingsSnapshot } from "../src/config/unified-settings.js";
import { UNIFIED_SETTINGS_DEFINITIONS } from "../src/config/unified-settings-definitions.js";

const parsed = parseArguments(process.argv.slice(2));
const current = await loadUnifiedSettings(process.cwd());
const next = structuredClone(current) as Mutable<UnifiedSettingsSnapshot>;
for (const edit of parsed) {
  const definition = UNIFIED_SETTINGS_DEFINITIONS.find(({ path }) => path === edit.path);
  if (definition === undefined) throw new Error("INVALID_UNIFIED_SETTINGS_FIELD");
  if (definition.kind === "secret" && edit.source !== "environment") {
    throw new Error(`SECRET_REQUIRES_ENVIRONMENT:${definition.path}`);
  }
  setPath(next as unknown as Record<string, unknown>, edit.path, parseValue(definition, edit.value));
}
await writeUnifiedSettings(process.cwd(), next);
console.log(`已保存设置：${parsed.map(({ path }) => path).join(", ")}`);

function parseArguments(args: readonly string[]): readonly { path: string; value: string; source: "argument" | "environment" }[] {
  const edits: { path: string; value: string; source: "argument" | "environment" }[] = [];
  let path: string | undefined;
  for (const arg of args) {
    if (arg.startsWith("--set=") && path === undefined) path = arg.slice(6);
    else if (arg.startsWith("--value=") && path !== undefined) {
      edits.push({ path, value: arg.slice(8), source: "argument" });
      path = undefined;
    }
    else if (arg.startsWith("--value-env=") && path !== undefined) {
      const name = arg.slice("--value-env=".length);
      if (!/^CITA_SETTINGS_[A-Z0-9_]+$/.test(name) || process.env[name] === undefined) throw new Error("INVALID_UNIFIED_SETTINGS_SECRET_SOURCE");
      edits.push({ path, value: process.env[name]!, source: "environment" });
      path = undefined;
    }
    else throw new Error("INVALID_UNIFIED_SETTINGS_ARGUMENT");
  }
  if (path !== undefined || edits.length === 0) throw new Error("UNIFIED_SETTINGS_FIELD_AND_VALUE_REQUIRED");
  if (new Set(edits.map(({ path }) => path)).size !== edits.length) throw new Error("DUPLICATE_UNIFIED_SETTINGS_FIELD");
  return edits;
}

function parseValue(definition: typeof UNIFIED_SETTINGS_DEFINITIONS[number], source: string): unknown {
  if (definition.kind === "string" || definition.kind === "secret") return source;
  if (definition.kind === "boolean") {
    if (source === "true") return true;
    if (source === "false") return false;
  }
  if (definition.kind === "enum" && definition.choices?.includes(source)) return source;
  if (definition.kind === "enum-list") {
    const values = source.split(",").map((item) => item.trim());
    if (values.length > 0 && values.every((item) => definition.choices!.includes(item)) &&
      new Set(values).size === values.length) return values;
  }
  if (definition.kind === "nullable-integer" && source === "null") return null;
  if ((definition.kind === "integer" || definition.kind === "nullable-integer") && /^\d+$/.test(source)) {
    const value = Number(source);
    if (Number.isSafeInteger(value) && value >= definition.minimum! && value <= definition.maximum!) return value;
  }
  throw new Error(`INVALID_UNIFIED_SETTINGS:${definition.path}`);
}

function setPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  const leaf = parts.pop()!;
  let target = root;
  for (const part of parts) target = target[part] as Record<string, unknown>;
  target[leaf] = value;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };
