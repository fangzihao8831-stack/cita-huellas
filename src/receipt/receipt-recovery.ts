import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  realpathSync,
} from "node:fs";
import { access, rm } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ReceiptStatus } from "../domain/index.js";
import type { EncryptedJsonStore } from "../security/encrypted-json-store.js";
import {
  ReceiptLeaseLostError,
  type ReceiptArtifactMetadata,
  type ReceiptTaskFence,
  type SqliteReceiptTaskStore,
} from "./sqlite-receipt-task-store.js";
import {
  receiptHasExpectedContent,
  receiptHasExpectedLocator,
  type ReceiptContentExpectation,
} from "./verified-pdf-exporter.js";

export interface ReceiptRecoveryInput {
  readonly caseId: string;
  readonly locator: string;
  readonly receiptStatus: ReceiptStatus;
}

export interface ReceiptArtifactEnvelope {
  readonly schemaVersion: 1;
  readonly taskId: string;
  readonly mediaType: "application/pdf" | "text/html";
  readonly contentEncoding: "base64";
  readonly content: string;
  readonly byteLength: number;
  readonly sha256: string;
}

interface ReceiptConfirmationStatusUpdate {
  readonly caseId: string;
  readonly status: ReceiptStatus.SAVED | ReceiptStatus.RETRY_REQUIRED;
  readonly receiptRef: string | null;
  readonly publishedPdfSha256: string | null;
  readonly publishedPdfByteLength: number | null;
  readonly fence: ReceiptTaskFence;
  readonly updatedAt: string;
}

interface ReceiptEncryptedStore {
  write(uri: string, value: unknown): Promise<void>;
  read(uri: string): Promise<unknown>;
}

/** Supplies the durable task identity to a browser-backed receipt downloader. */
interface ReceiptDownloadInput {
  readonly caseId: string;
  readonly locator: string;
}

export interface ReceiptRecoveryDependencies {
  readonly store: SqliteReceiptTaskStore;
  readonly downloader: (locator: string) => Promise<Buffer>;
  /** Preferred when the downloader must bind a fresh browser session to the case. */
  readonly downloaderFor?: (input: ReceiptDownloadInput) => Promise<Buffer>;
  readonly encryptedStore: ReceiptEncryptedStore | EncryptedJsonStore;
  readonly destinationFor: (
    caseId: string,
    locator: string,
  ) => string | Promise<string>;
  /**
   * Production composition supplies the durable confirmation fields. They are
   * verified before an artifact becomes the canonical encrypted archive.
   */
  readonly expectedReceiptFor?: (
    input: ReceiptDownloadInput,
  ) => ReceiptContentExpectation | Promise<ReceiptContentExpectation>;
  /** Optional verified, human-readable PDF copy. Its evidence becomes receiptRef metadata. */
  readonly publishVerifiedReceipt?: (input: {
    readonly caseId: string;
    readonly locator: string;
    readonly mediaType: ReceiptArtifactEnvelope["mediaType"];
    readonly bytes: Buffer;
    readonly sha256: string;
    readonly byteLength: number;
  }) => Promise<string | {
    readonly uri: string;
    readonly sha256: string;
    readonly byteLength: number;
  }>;
  readonly workspaceRoot: string;
  readonly updateConfirmationStatus: (
    update: ReceiptConfirmationStatusUpdate,
  ) => Promise<void>;
  readonly taskRunIdFactory?: () => string;
  readonly workerIdFactory?: () => string;
  readonly clock?: () => Date;
  readonly leaseTtlMs?: number;
}

export interface ReceiptRecoveryResult {
  readonly status: ReceiptStatus;
  readonly alreadyComplete: boolean;
  readonly taskId?: string;
}

export class ReceiptConfigurationError extends Error {
  constructor() {
    super("receipt recovery configuration is invalid");
    this.name = "ReceiptConfigurationError";
  }
}

const DEFAULT_RECEIPT_LEASE_TTL_MS = 5 * 60_000;

export class ReceiptRecoveryTask {
  private readonly clock: () => Date;
  private readonly taskRunIdFactory: () => string;
  private readonly workerIdFactory: () => string;
  private readonly leaseTtlMs: number;

  constructor(private readonly dependencies: ReceiptRecoveryDependencies) {
    this.clock = dependencies.clock ?? (() => new Date());
    this.taskRunIdFactory = dependencies.taskRunIdFactory ?? randomUUID;
    this.workerIdFactory = dependencies.workerIdFactory ?? randomUUID;
    this.leaseTtlMs = dependencies.leaseTtlMs ?? DEFAULT_RECEIPT_LEASE_TTL_MS;
    if (!Number.isSafeInteger(this.leaseTtlMs) || this.leaseTtlMs <= 0) {
      throw new ReceiptConfigurationError();
    }
  }

  async run(input: ReceiptRecoveryInput): Promise<ReceiptRecoveryResult> {
    validateInput(input);
    let requestedDestination: string;
    try {
      requestedDestination = await this.dependencies.destinationFor(
        input.caseId,
        input.locator,
      );
    } catch {
      throw new ReceiptConfigurationError();
    }
    const initialClock = this.readClock();
    const task = await this.dependencies.store.ensureTask({
      ...input,
      destination: requestedDestination,
      now: initialClock.epochMs,
    });
    const lease = await this.dependencies.store.acquire({
      taskId: task.taskId,
      taskRunId: safeFactory(this.taskRunIdFactory),
      workerId: safeFactory(this.workerIdFactory),
      now: initialClock.epochMs,
      ttlMs: this.leaseTtlMs,
    });
    let temporaryPath: string | null = null;
    let completed = false;
    let primaryError: unknown;
    try {
      const payload = await this.dependencies.store.loadPayload(
        lease,
        this.readClock().epochMs,
      );
      if (
        payload.caseId !== input.caseId ||
        payload.locator !== input.locator
      ) {
        throw new Error("receipt task binding mismatch");
      }
      const expectedContent = await this.expectedContent(payload);
      const paths = validateExternalDestination(
        payload.destination,
        this.dependencies.workspaceRoot,
      );
      temporaryPath = `${paths.destinationPath}.stage.${stageSuffix(lease)}`;
      const current = await this.dependencies.store.getTask(task.taskId);
      if (!current) throw new Error("receipt task state unavailable");

      const destinationExists = await fileExists(paths.destinationPath);
      if (
        current.artifactSha256 !== null ||
        current.artifactByteLength !== null ||
        current.status === ReceiptStatus.SAVED ||
        destinationExists
      ) {
        if (
          current.artifactSha256 === null &&
          current.artifactByteLength === null &&
          destinationExists
        ) {
          try {
            const recovered = await this.verifyEncryptedArtifact(
              paths.destinationUri,
              task.taskId,
              payload.locator,
              expectedContent,
            );
            await this.dependencies.store.recordExistingVerifiedArtifact(
              lease,
              this.readClock().epochMs,
              recovered,
            );
            const published = await this.publishReceipt(
              payload.caseId,
              payload.locator,
              recovered,
              paths.destinationUri,
            );
            const updated = await this.saved(
              lease,
              payload.caseId,
              published,
            );
            completed = updated.status === ReceiptStatus.SAVED;
            return { ...updated, alreadyComplete: completed };
          } catch (error) {
            if (error instanceof ReceiptLeaseLostError) throw error;
            return {
              ...(await this.retryRequired(lease, payload.caseId)),
              alreadyComplete: false,
            };
          }
        }
        if (
          current.artifactSha256 === null ||
          current.artifactByteLength === null ||
          !destinationExists
        ) {
          return {
            ...(await this.retryRequired(lease, payload.caseId)),
            alreadyComplete: false,
          };
        }
        try {
          const verified = await this.verifyEncryptedArtifact(
            paths.destinationUri,
            task.taskId,
            payload.locator,
            expectedContent,
            {
              sha256: current.artifactSha256,
              byteLength: current.artifactByteLength,
            },
          );
          const published = await this.publishReceipt(
            payload.caseId,
            payload.locator,
            verified,
            paths.destinationUri,
          );
          const updated = await this.saved(
            lease,
            payload.caseId,
            published,
          );
          completed = updated.status === ReceiptStatus.SAVED;
          return { ...updated, alreadyComplete: completed };
        } catch {
          return {
            ...(await this.retryRequired(lease, payload.caseId)),
            alreadyComplete: false,
          };
        }
      }

      await this.dependencies.store.heartbeat(
        lease,
        this.readClock().epochMs,
        this.leaseTtlMs,
      );
      const receipt = await (
        this.dependencies.downloaderFor
          ? this.dependencies.downloaderFor({
              caseId: payload.caseId,
              locator: payload.locator,
            })
          : this.dependencies.downloader(payload.locator)
      );
      const mediaType = validateReceiptBytes(receipt);
      if (!(await this.matchesExpectedReceipt(
        receipt,
        mediaType,
        payload.locator,
        expectedContent,
      ))) {
        throw new Error("receipt verification failed");
      }
      const metadata = receiptMetadata(receipt);
      const artifact: ReceiptArtifactEnvelope = {
        schemaVersion: 1,
        taskId: task.taskId,
        mediaType,
        contentEncoding: "base64",
        content: receipt.toString("base64"),
        byteLength: metadata.byteLength,
        sha256: metadata.sha256,
      };

      await this.dependencies.store.heartbeat(
        lease,
        this.readClock().epochMs,
        this.leaseTtlMs,
      );
      await this.dependencies.encryptedStore.write(
        pathToFileUri(temporaryPath),
        artifact,
      );
      await this.verifyEncryptedArtifact(
        pathToFileUri(temporaryPath),
        task.taskId,
        payload.locator,
        expectedContent,
        metadata,
      );
      await this.dependencies.store.commitVerifiedArtifact(
        lease,
        this.readClock().epochMs,
        temporaryPath,
        paths.destinationPath,
        metadata,
      );
      const published = await this.publishReceipt(
        payload.caseId,
        payload.locator,
        { ...metadata, bytes: receipt, mediaType },
        paths.destinationUri,
      );
      const updated = await this.saved(
        lease,
        payload.caseId,
        published,
      );
      completed = updated.status === ReceiptStatus.SAVED;
      return { ...updated, alreadyComplete: false };
    } catch (error) {
      primaryError = error;
      if (
        error instanceof ReceiptLeaseLostError ||
        error instanceof ReceiptConfigurationError
      ) throw error;
      const result = await this.retryRequired(lease, input.caseId);
      return { ...result, alreadyComplete: false };
    } finally {
      if (temporaryPath !== null) {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
      }
      try {
        await this.dependencies.store.release(lease, this.readClock().epochMs);
      } catch (releaseError) {
        if (releaseError instanceof ReceiptLeaseLostError) {
          if (primaryError instanceof ReceiptLeaseLostError) throw primaryError;
          throw releaseError;
        }
        if (primaryError === undefined && !completed) throw releaseError;
      }
    }
  }

  private async saved(
    fence: ReceiptTaskFence,
    caseId: string,
    published: {
      readonly uri: string;
      readonly sha256: string;
      readonly byteLength: number;
    },
  ): Promise<Pick<ReceiptRecoveryResult, "status" | "taskId">> {
    const clock = this.readClock();
    await this.dependencies.store.assertFence(fence, clock.epochMs);
    try {
      await this.dependencies.updateConfirmationStatus({
        caseId,
        status: ReceiptStatus.SAVED,
        receiptRef: published.uri,
        publishedPdfSha256: published.sha256,
        publishedPdfByteLength: published.byteLength,
        fence,
        updatedAt: clock.iso,
      });
    } catch {
      return this.retryRequired(fence, caseId);
    }
    await this.dependencies.store.markSaved(fence, this.readClock().epochMs);
    return { status: ReceiptStatus.SAVED, taskId: fence.taskId };
  }

  private async retryRequired(
    fence: ReceiptTaskFence,
    caseId: string,
  ): Promise<Pick<ReceiptRecoveryResult, "status" | "taskId">> {
    const clock = this.readClock();
    await this.dependencies.store.markRetryRequired(fence, clock.epochMs);
    try {
      await this.dependencies.updateConfirmationStatus({
        caseId,
        status: ReceiptStatus.RETRY_REQUIRED,
        receiptRef: null,
        publishedPdfSha256: null,
        publishedPdfByteLength: null,
        fence,
        updatedAt: clock.iso,
      });
    } catch {
      // Durable task state remains RETRY_REQUIRED. No external error is exposed.
    }
    return { status: ReceiptStatus.RETRY_REQUIRED, taskId: fence.taskId };
  }

  private async verifyEncryptedArtifact(
    uri: string,
    expectedTaskId: string,
    expectedLocator: string,
    expectedContent: ReceiptContentExpectation | null,
    expected?: ReceiptArtifactMetadata,
  ): Promise<ReceiptArtifactMetadata & {
    readonly bytes: Buffer;
    readonly mediaType: ReceiptArtifactEnvelope["mediaType"];
  }> {
    const value = await this.dependencies.encryptedStore.read(uri);
    if (!isRecord(value)) throw new Error("receipt verification failed");
    if (
      value.schemaVersion !== 1 ||
      value.taskId !== expectedTaskId ||
      value.contentEncoding !== "base64" ||
      (value.mediaType !== "application/pdf" && value.mediaType !== "text/html") ||
      typeof value.content !== "string" ||
      typeof value.byteLength !== "number" ||
      typeof value.sha256 !== "string" ||
      (expected !== undefined &&
        (value.byteLength !== expected.byteLength || value.sha256 !== expected.sha256))
    ) {
      throw new Error("receipt verification failed");
    }
    const bytes = strictBase64(value.content);
    const detectedMediaType = validateReceiptBytes(bytes);
    if (!(await this.matchesExpectedReceipt(
      bytes,
      detectedMediaType,
      expectedLocator,
      expectedContent,
    ))) {
      throw new Error("receipt verification failed");
    }
    const actual = receiptMetadata(bytes);
    if (
      detectedMediaType !== value.mediaType ||
      actual.byteLength !== value.byteLength ||
      actual.sha256 !== value.sha256 ||
      (expected !== undefined &&
        (actual.byteLength !== expected.byteLength || actual.sha256 !== expected.sha256))
    ) {
      throw new Error("receipt verification failed");
    }
    return { ...actual, bytes, mediaType: detectedMediaType };
  }

  private async expectedContent(
    input: ReceiptDownloadInput,
  ): Promise<ReceiptContentExpectation | null> {
    if (!this.dependencies.expectedReceiptFor) return null;
    const expected = await this.dependencies.expectedReceiptFor(input);
    if (
      expected.locator !== input.locator ||
      typeof expected.fullName !== "string" ||
      expected.fullName.trim() === ""
    ) throw new Error("receipt verification failed");
    return expected;
  }

  private matchesExpectedReceipt(
    bytes: Buffer,
    mediaType: ReceiptArtifactEnvelope["mediaType"],
    locator: string,
    expected: ReceiptContentExpectation | null,
  ): Promise<boolean> {
    return expected === null
      ? receiptHasExpectedLocator(bytes, mediaType, locator)
      : receiptHasExpectedContent(bytes, mediaType, expected);
  }

  private async publishReceipt(
    caseId: string,
    locator: string,
    verified: ReceiptArtifactMetadata & {
      readonly bytes: Buffer;
      readonly mediaType: ReceiptArtifactEnvelope["mediaType"];
    },
    fallbackRef: string,
  ): Promise<{
    readonly uri: string;
    readonly sha256: string;
    readonly byteLength: number;
  }> {
    if (!this.dependencies.publishVerifiedReceipt) {
      return {
        uri: fallbackRef,
        sha256: verified.sha256,
        byteLength: verified.byteLength,
      };
    }
    const published = await this.dependencies.publishVerifiedReceipt({
      caseId,
      locator,
      mediaType: verified.mediaType,
      bytes: verified.bytes,
      sha256: verified.sha256,
      byteLength: verified.byteLength,
    });
    return typeof published === "string"
      ? {
          uri: published,
          sha256: verified.sha256,
          byteLength: verified.byteLength,
        }
      : published;
  }

  private readClock(): { epochMs: number; iso: string } {
    let value: Date;
    try {
      value = this.clock();
    } catch {
      throw new ReceiptConfigurationError();
    }
    if (!(value instanceof Date) || !Number.isSafeInteger(value.getTime())) {
      throw new ReceiptConfigurationError();
    }
    return { epochMs: value.getTime(), iso: value.toISOString() };
  }
}

function validateInput(input: ReceiptRecoveryInput): void {
  if (!input || typeof input !== "object") throw new ReceiptConfigurationError();
  if (
    typeof input.caseId !== "string" || input.caseId.trim() === "" ||
    typeof input.locator !== "string" || input.locator.trim() === "" ||
    !Object.values(ReceiptStatus).includes(input.receiptStatus)
  ) {
    throw new ReceiptConfigurationError();
  }
}

function safeFactory(factory: () => string): string {
  let value: string;
  try {
    value = factory();
  } catch {
    throw new ReceiptConfigurationError();
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new ReceiptConfigurationError();
  }
  return value;
}

function receiptMetadata(bytes: Buffer): ReceiptArtifactMetadata {
  return {
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    byteLength: bytes.length,
  };
}

function validateReceiptBytes(
  bytes: Buffer,
): ReceiptArtifactEnvelope["mediaType"] {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new Error("receipt verification failed");
  }
  const head = bytes.subarray(0, Math.min(bytes.length, 64)).toString("ascii");
  const tail = bytes.subarray(Math.max(0, bytes.length - 128)).toString("ascii");
  if (head.startsWith("%PDF-") && tail.includes("%%EOF")) {
    return "application/pdf";
  }
  const text = bytes.toString("utf8").trim().toLocaleLowerCase("en");
  if (
    (text.startsWith("<!doctype html") || text.startsWith("<html")) &&
    text.endsWith("</html>")
  ) {
    return "text/html";
  }
  throw new Error("receipt verification failed");
}

function strictBase64(value: string): Buffer {
  if (
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw new Error("receipt verification failed");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new Error("receipt verification failed");
  }
  return bytes;
}

function validateExternalDestination(
  destination: string,
  workspaceRoot: string,
): { destinationPath: string; destinationUri: string } {
  try {
    const destinationPath = localPath(destination);
    const workspacePath = resolve(workspaceRoot);
    const resolvedDestination = resolve(destinationPath);
    if (isWithin(workspacePath, resolvedDestination)) {
      throw new ReceiptConfigurationError();
    }
    const workspaceReal = realpathSync(workspacePath);
    const ancestorReal = realpathSync(nearestExistingAncestor(dirname(resolvedDestination)));
    if (isWithin(workspaceReal, ancestorReal)) {
      throw new ReceiptConfigurationError();
    }
    return {
      destinationPath: resolvedDestination,
      destinationUri: pathToFileUri(resolvedDestination),
    };
  } catch (error) {
    if (error instanceof ReceiptConfigurationError) throw error;
    throw new ReceiptConfigurationError();
  }
}

function localPath(uriOrPath: string): string {
  if (typeof uriOrPath !== "string" || uriOrPath.trim() === "") {
    throw new ReceiptConfigurationError();
  }
  if (uriOrPath.startsWith("file:")) return fileURLToPath(uriOrPath);
  if (/^[a-z][a-z0-9+.-]*:/i.test(uriOrPath) && !/^[a-z]:[\\/]/i.test(uriOrPath)) {
    throw new ReceiptConfigurationError();
  }
  return uriOrPath;
}

function nearestExistingAncestor(path: string): string {
  let current = resolve(path);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) throw new ReceiptConfigurationError();
    current = parent;
  }
  return current;
}

function isWithin(parent: string, candidate: string): boolean {
  const path = relative(resolve(parent), resolve(candidate));
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

function pathToFileUri(path: string): string {
  return pathToFileURL(resolve(path)).href;
}

function stageSuffix(fence: ReceiptTaskFence): string {
  return createHash("sha256")
    .update(fence.taskId)
    .update("\0")
    .update(fence.taskRunId)
    .update("\0")
    .update(fence.workerId)
    .update("\0")
    .update(String(fence.leaseVersion))
    .digest("hex")
    .slice(0, 24);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
