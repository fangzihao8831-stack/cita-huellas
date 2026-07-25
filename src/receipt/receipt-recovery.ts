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
  readonly destinationFor: (caseId: string) => string | Promise<string>;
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
    let destination: string;
    try {
      destination = await this.dependencies.destinationFor(input.caseId);
    } catch {
      throw new ReceiptConfigurationError();
    }
    const paths = validateExternalDestination(
      destination,
      this.dependencies.workspaceRoot,
    );
    const initialClock = this.readClock();
    const task = await this.dependencies.store.ensureTask({
      ...input,
      destination,
      now: initialClock.epochMs,
    });
    const lease = await this.dependencies.store.acquire({
      taskId: task.taskId,
      taskRunId: safeFactory(this.taskRunIdFactory),
      workerId: safeFactory(this.workerIdFactory),
      now: initialClock.epochMs,
      ttlMs: this.leaseTtlMs,
    });
    const temporaryPath = `${paths.destinationPath}.stage.${stageSuffix(lease)}`;
    let completed = false;
    let primaryError: unknown;
    try {
      const payload = await this.dependencies.store.loadPayload(
        lease,
        this.readClock().epochMs,
      );
      if (
        payload.caseId !== input.caseId ||
        payload.locator !== input.locator ||
        payload.destination !== destination
      ) {
        throw new Error("receipt task binding mismatch");
      }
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
            const recoveredMetadata = await this.verifyEncryptedArtifact(
              paths.destinationUri,
              task.taskId,
            );
            await this.dependencies.store.recordExistingVerifiedArtifact(
              lease,
              this.readClock().epochMs,
              recoveredMetadata,
            );
            const updated = await this.saved(
              lease,
              payload.caseId,
              paths.destinationUri,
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
          await this.verifyEncryptedArtifact(
            paths.destinationUri,
            task.taskId,
            {
              sha256: current.artifactSha256,
              byteLength: current.artifactByteLength,
            },
          );
        } catch {
          return {
            ...(await this.retryRequired(lease, payload.caseId)),
            alreadyComplete: false,
          };
        }
        const updated = await this.saved(
          lease,
          payload.caseId,
          paths.destinationUri,
        );
        completed = updated.status === ReceiptStatus.SAVED;
        return { ...updated, alreadyComplete: completed };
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
        metadata,
      );
      await this.dependencies.store.commitVerifiedArtifact(
        lease,
        this.readClock().epochMs,
        temporaryPath,
        paths.destinationPath,
        metadata,
      );
      const updated = await this.saved(
        lease,
        payload.caseId,
        paths.destinationUri,
      );
      completed = updated.status === ReceiptStatus.SAVED;
      return { ...updated, alreadyComplete: false };
    } catch (error) {
      primaryError = error;
      if (error instanceof ReceiptLeaseLostError) throw error;
      const result = await this.retryRequired(lease, input.caseId);
      return { ...result, alreadyComplete: false };
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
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
    receiptRef: string,
  ): Promise<Pick<ReceiptRecoveryResult, "status" | "taskId">> {
    const clock = this.readClock();
    await this.dependencies.store.assertFence(fence, clock.epochMs);
    try {
      await this.dependencies.updateConfirmationStatus({
        caseId,
        status: ReceiptStatus.SAVED,
        receiptRef,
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
    expected?: ReceiptArtifactMetadata,
  ): Promise<ReceiptArtifactMetadata> {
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
    return actual;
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
