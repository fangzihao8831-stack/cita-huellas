import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import type {
  InteractionCheckpoint,
  InteractionEvent,
  InteractionEventSource,
} from "./provider.js";

const DEFAULT_MAX_BYTES = 64 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_MAX_WAIT_MS = 15 * 60_000;
const MAX_CONFIGURED_BYTES = 1024 * 1024;

export interface FileInteractionEventSourceOptions {
  readonly workspaceRoot: string;
  readonly maxBytes?: number;
  readonly pollIntervalMs?: number;
  readonly maxWaitMs?: number;
}

export class InteractionEventSourceConfigurationError extends Error {
  public constructor(message = "interaction event source configuration is invalid") {
    super(message);
    this.name = "InteractionEventSourceConfigurationError";
  }
}

export class InteractionEventSourceDataError extends Error {
  public constructor(message = "interaction event source data is invalid") {
    super(message);
    this.name = "InteractionEventSourceDataError";
  }
}

/**
 * A local, externally managed interaction event rendezvous. The event file is
 * treated solely as untrusted data and is never interpreted as instructions.
 */
export class FileInteractionEventSource implements InteractionEventSource {
  private constructor(
    private readonly path: string,
    private readonly workspaceRoot: string,
    private readonly maxBytes: number,
    private readonly pollIntervalMs: number,
    private readonly maxWaitMs: number,
  ) {}

  public static async create(
    uri: string,
    options: FileInteractionEventSourceOptions,
  ): Promise<FileInteractionEventSource> {
    const path = parseFileUri(uri);
    const workspaceRoot = resolve(requirePath(options?.workspaceRoot));
    if (isWithin(workspaceRoot, path)) {
      throw new InteractionEventSourceConfigurationError();
    }
    const maxBytes = boundedInteger(
      options.maxBytes ?? DEFAULT_MAX_BYTES,
      "maxBytes",
      MAX_CONFIGURED_BYTES,
    );
    const pollIntervalMs = boundedInteger(
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      "pollIntervalMs",
      60_000,
    );
    const maxWaitMs = boundedInteger(
      options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS,
      "maxWaitMs",
      15 * 60_000,
    );
    await assertSafePath(path, workspaceRoot, true);
    const source = new FileInteractionEventSource(
      path,
      workspaceRoot,
      maxBytes,
      pollIntervalMs,
      maxWaitMs,
    );
    try {
      await source.readEvent();
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return source;
  }

  public async next(
    _checkpoint: InteractionCheckpoint,
    signal?: AbortSignal,
  ): Promise<InteractionEvent | null> {
    throwIfAborted(signal);
    const deadline = Date.now() + this.maxWaitMs;
    for (;;) {
      try {
        return await this.readEvent();
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      await delay(Math.min(this.pollIntervalMs, remaining), undefined, { signal });
    }
  }

  private async readEvent(): Promise<InteractionEvent> {
    await assertSafePath(this.path, this.workspaceRoot, false);
    const before = await lstat(this.path);
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new InteractionEventSourceConfigurationError();
    }
    if (before.size > this.maxBytes) throw new InteractionEventSourceDataError();

    const handle = await open(this.path, "r");
    try {
      const opened = await handle.stat();
      if (
        !opened.isFile() ||
        opened.size > this.maxBytes ||
        opened.dev !== before.dev ||
        opened.ino !== before.ino
      ) {
        throw new InteractionEventSourceDataError();
      }
      const bytes = await handle.readFile();
      if (bytes.length > this.maxBytes) throw new InteractionEventSourceDataError();
      const after = await lstat(this.path);
      if (
        after.isSymbolicLink() ||
        after.dev !== opened.dev ||
        after.ino !== opened.ino
      ) {
        throw new InteractionEventSourceConfigurationError();
      }
      return parseEvent(bytes);
    } finally {
      await handle.close();
    }
  }
}

function parseFileUri(uri: string): string {
  try {
    const parsed = new URL(uri);
    if (
      parsed.protocol !== "file:" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      throw new InteractionEventSourceConfigurationError();
    }
    return resolve(fileURLToPath(parsed));
  } catch (error) {
    if (error instanceof InteractionEventSourceConfigurationError) throw error;
    throw new InteractionEventSourceConfigurationError();
  }
}

async function assertSafePath(
  path: string,
  workspaceRoot: string,
  allowMissing: boolean,
): Promise<void> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || (allowMissing && !stat.isFile())) {
      throw new InteractionEventSourceConfigurationError();
    }
    const [realSource, realWorkspace] = await Promise.all([
      realpath(path),
      realpath(workspaceRoot),
    ]);
    if (
      normalizePath(realSource) !== normalizePath(path) ||
      isWithin(realWorkspace, realSource)
    ) {
      throw new InteractionEventSourceConfigurationError();
    }
  } catch (error) {
    if (error instanceof InteractionEventSourceConfigurationError) throw error;
    if (allowMissing && isMissing(error)) {
      await assertSafeMissingParent(path, workspaceRoot);
      return;
    }
    throw error;
  }
}

async function assertSafeMissingParent(
  path: string,
  workspaceRoot: string,
): Promise<void> {
  let ancestor = dirname(path);
  for (;;) {
    try {
      const stat = await lstat(ancestor);
      const [realAncestor, realWorkspace] = await Promise.all([
        realpath(ancestor),
        realpath(workspaceRoot),
      ]);
      if (
        stat.isSymbolicLink() ||
        normalizePath(realAncestor) !== normalizePath(ancestor) ||
        isWithin(realWorkspace, realAncestor)
      ) {
        throw new InteractionEventSourceConfigurationError();
      }
      return;
    } catch (error) {
      if (error instanceof InteractionEventSourceConfigurationError) throw error;
      if (!isMissing(error)) throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) {
        throw new InteractionEventSourceConfigurationError();
      }
      ancestor = parent;
    }
  }
}

function parseEvent(bytes: Buffer): InteractionEvent {
  let value: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    value = JSON.parse(text) as unknown;
  } catch {
    throw new InteractionEventSourceDataError();
  }
  if (!isRecord(value)) throw new InteractionEventSourceDataError();
  assertExactKeys(value, [
    "eventId",
    "runId",
    "workerId",
    "checkpointId",
    "leaseVersion",
    "result",
    "integrityProof",
  ]);
  const proof = value.integrityProof;
  if (!isRecord(proof)) throw new InteractionEventSourceDataError();
  assertExactKeys(proof, ["algorithm", "keyId", "signature"]);
  if (
    !identifier(value.eventId) ||
    !identifier(value.runId) ||
    !identifier(value.workerId) ||
    !identifier(value.checkpointId) ||
    !Number.isSafeInteger(value.leaseVersion) ||
    Number(value.leaseVersion) <= 0 ||
    !(value.result === "COMPLETED" ||
      value.result === "CANCELLED" ||
      value.result === "TIMEOUT") ||
    proof.algorithm !== "HMAC-SHA256" ||
    !keyReference(proof.keyId) ||
    typeof proof.signature !== "string" ||
    !/^[0-9a-f]{64}$/.test(proof.signature)
  ) {
    throw new InteractionEventSourceDataError();
  }
  return value as unknown as InteractionEvent;
}

function assertExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((entry, index) => entry !== wanted[index])
  ) {
    throw new InteractionEventSourceDataError();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256;
}

function keyReference(value: unknown): value is string {
  return identifier(value) && /^(?:env|file):.+/.test(value);
}

function requirePath(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InteractionEventSourceConfigurationError();
  }
  return value;
}

function boundedInteger(value: number, _field: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new InteractionEventSourceConfigurationError();
  }
  return value;
}

function normalizePath(path: string): string {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isWithin(parent: string, candidate: string): boolean {
  const from = normalizePath(parent);
  const to = normalizePath(candidate);
  const path = relative(from, to);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

function isMissing(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const error = new Error("interaction event wait was aborted");
  error.name = "AbortError";
  throw error;
}
