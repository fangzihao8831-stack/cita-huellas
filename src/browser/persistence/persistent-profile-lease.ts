import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:net";
import { resolve } from "node:path";

export interface FileLease {
  /** True only while this handle still owns the OS endpoint. */
  readonly isActuallyHeld: boolean;
  readonly release: () => Promise<void>;
  /** Reacquires the same endpoint after this handle has been released. */
  readonly reacquire?: () => Promise<FileLease>;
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
  const reacquireOptions: FileLeaseOptions = {
    busyError: options.busyError,
    endpointSecret: Uint8Array.from(options.endpointSecret),
    ...(options.waitMilliseconds === undefined ? {} : { waitMilliseconds: options.waitMilliseconds }),
  };
  server.on("close", () => {
    if (!releasing && !released) ownershipLost = true;
  });
  server.on("error", () => {
    ownershipLost = true;
  });

  const lease: FileLease = Object.freeze({
    get isActuallyHeld(): boolean {
      return !released && !ownershipLost && server.listening;
    },
    release: (): Promise<void> => {
      // A close can fail transiently while the endpoint is still owned by
      // this process. Do not cache that rejected promise forever: callers
      // (notably the post-delete profile lifecycle) must be able to retry the
      // same release operation.
      releasePromise ??= performRelease().catch((error) => {
        releasePromise = undefined;
        throw error;
      });
      return releasePromise;
    },
    reacquire: async (): Promise<FileLease> => {
      if (lease.isActuallyHeld) return lease;
      return acquireFileLease(resourceKey, reacquireOptions);
    },
  });
  return lease;

  async function performRelease(): Promise<void> {
    if (released) return;
    if (ownershipLost) {
      // If the OS has already removed our endpoint, there is no lock left for
      // this lease to release. This is a safe terminal state; importantly, we
      // never close an endpoint that may now belong to another process.
      if (!server.listening) {
        released = true;
        return;
      }
      // The server is still ours. An error event may have been transient, so
      // retry the close while retaining the ownership proof from this handle.
      ownershipLost = false;
    }
    releasing = true;
    try {
      await new Promise<void>((resolveClose, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolveClose();
        });
      });
      released = true;
    } catch (error) {
      if (!server.listening) {
        // `server.close()` may report ERR_SERVER_NOT_RUNNING after another
        // close event has already removed this process's endpoint. Confirming
        // that our handle is no longer listening is enough to finish safely.
        released = true;
        return;
      }
      ownershipLost = false;
      // Keep the established error category for callers while leaving the
      // lease eligible for another release attempt.
      throw new Error("PERSISTENT_PROFILE_LEASE_OWNERSHIP_LOST", { cause: error });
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
