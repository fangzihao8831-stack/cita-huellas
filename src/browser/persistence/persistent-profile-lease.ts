import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:net";
import { resolve } from "node:path";

export interface FileLease {
  readonly release: () => Promise<void>;
}

export interface FileLeaseOptions {
  readonly busyError: string;
  readonly endpointSecret: Uint8Array;
  readonly waitMilliseconds?: number;
}

/**
 * An OS-owned local IPC endpoint is the lease. There is no lock file, PID,
 * stale timeout, reclamation, or filesystem cleanup: the kernel releases the
 * endpoint when its process exits, including an ungraceful exit.
 */
export async function acquireFileLease(
  resourceKey: string,
  options: FileLeaseOptions,
): Promise<FileLease> {
  const waitMilliseconds = options.waitMilliseconds ?? 0;
  if (!Number.isSafeInteger(waitMilliseconds) || waitMilliseconds < 0 ||
    waitMilliseconds > 60_000 || options.busyError.length === 0) {
    throw new Error("INVALID_PERSISTENT_PROFILE_LEASE_OPTIONS");
  }

  const endpoint = deriveIpcLeaseEndpoint(resourceKey, options.endpointSecret);
  const deadline = Date.now() + waitMilliseconds;
  let server: Server;
  while (true) {
    try {
      server = await listen(endpoint);
      break;
    } catch (error) {
      if (!isErrorCode(error, "EADDRINUSE")) {
        throw new Error("PERSISTENT_PROFILE_LEASE_ACQUIRE_FAILED");
      }
      if (Date.now() >= deadline) throw new Error(options.busyError);
      await delay(Math.min(20, Math.max(1, deadline - Date.now())));
    }
  }

  let released = false;
  let releasing = false;
  let ownershipLost = false;
  let releasePromise: Promise<void> | undefined;
  server.on("close", () => {
    if (!releasing && !released) ownershipLost = true;
  });
  server.on("error", () => {
    ownershipLost = true;
  });

  return Object.freeze({
    release: (): Promise<void> => {
      releasePromise ??= performRelease();
      return releasePromise;
    },
  });

  async function performRelease(): Promise<void> {
    if (released) return;
    if (ownershipLost) throw new Error("PERSISTENT_PROFILE_LEASE_OWNERSHIP_LOST");
    releasing = true;
    try {
      await new Promise<void>((resolveClose, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolveClose();
        });
      });
      released = true;
    } catch {
      ownershipLost = true;
      throw new Error("PERSISTENT_PROFILE_LEASE_OWNERSHIP_LOST");
    } finally {
      releasing = false;
    }
  }
}

export function deriveIpcLeaseEndpoint(
  resourceKey: string,
  endpointSecret: Uint8Array,
): string {
  if (typeof resourceKey !== "string" || resourceKey.length === 0) {
    throw new Error("INVALID_PERSISTENT_PROFILE_LEASE_RESOURCE");
  }
  if (endpointSecret.byteLength !== 32) {
    throw new Error("INVALID_PERSISTENT_PROFILE_LEASE_SECRET");
  }
  const normalized = process.platform === "win32"
    ? resolve(resourceKey).toLowerCase()
    : resolve(resourceKey);
  const digest = createHmac("sha256", endpointSecret)
    .update("cita-huellas-ipc-lease-v2\0", "utf8")
    .update(normalized, "utf8")
    .digest("hex");
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\cita-huellas-profile-lease-${digest}`;
  }
  if (process.platform === "linux") {
    return `\0cita-huellas-profile-lease-${digest}`;
  }
  throw new Error("PERSISTENT_PROFILE_IPC_LEASE_UNSUPPORTED");
}

function listen(endpoint: string): Promise<Server> {
  return new Promise((resolveListen, reject) => {
    const server = createServer((socket) => socket.destroy());
    const onError = (error: Error): void => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.removeListener("error", onError);
      resolveListen(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(endpoint);
  });
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
