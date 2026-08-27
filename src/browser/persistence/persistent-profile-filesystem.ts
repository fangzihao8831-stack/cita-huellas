import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

export interface BoundedFile {
  readonly bytes: Buffer;
  readonly mode: number;
}

export async function readBoundedRegularFile(
  path: string,
  maxBytes: number,
): Promise<BoundedFile> {
  await assertNoLinkedAncestors(dirname(path));
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) throw new Error("FILE_NOT_REGULAR");
  if (process.platform === "win32" && before.ino === 0n) {
    throw new Error("PERSISTENT_PROFILE_NO_SAFE_NOFOLLOW");
  }
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const handle = await open(path, fsConstants.O_RDONLY | noFollow);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) throw new Error("FILE_NOT_REGULAR");
    const after = await lstat(path, { bigint: true });
    if (!after.isFile() || after.isSymbolicLink() ||
      !sameFileIdentity(before, info) || !sameFileIdentity(info, after)) {
      throw new Error("FILE_IDENTITY_CHANGED");
    }
    if (info.size > BigInt(maxBytes)) throw new Error("FILE_BUDGET_EXCEEDED");
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const { bytesRead } = await handle.read(
        buffer,
        total,
        maxBytes + 1 - total,
        total,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) throw new Error("FILE_BUDGET_EXCEEDED");
    return { bytes: buffer.subarray(0, total), mode: Number(info.mode) };
  } finally {
    await handle.close();
  }
}

export async function assertNoLinkedAncestors(path: string): Promise<void> {
  let current = resolve(path);
  while (true) {
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error("UNSAFE_PROFILE_ROOT");
      }
    } catch (error) {
      if (!isErrorCode(error, "ENOENT")) throw error;
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return false;
    throw error;
  }
}

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function isDirectChild(root: string, candidate: string): boolean {
  const child = relative(resolve(root), resolve(candidate));
  return child !== "" && !isAbsolute(child) && !child.startsWith("..") &&
    !child.includes("/") && !child.includes("\\");
}

export function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function sameFileIdentity(
  left: { readonly dev: bigint; readonly ino: bigint },
  right: { readonly dev: bigint; readonly ino: bigint },
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}
