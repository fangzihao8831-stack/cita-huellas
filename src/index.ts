import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  runLiveBootstrap,
  type LiveBootstrapOptions,
} from "./app/live-bootstrap.js";

export async function main(options: LiveBootstrapOptions = {}): Promise<number> {
  return runLiveBootstrap(options);
}

export function isDirectInvocation(
  entry: string | undefined,
  moduleUrl = import.meta.url,
): boolean {
  return entry !== undefined && pathToFileURL(resolve(entry)).href === moduleUrl;
}

if (isDirectInvocation(process.argv[1])) {
  void main().then((exitCode) => {
    process.exitCode = exitCode;
  });
}

export * from "./app/index.js";
export * from "./batch/index.js";
export * from "./cancellation/index.js";
export * from "./notifications/index.js";
