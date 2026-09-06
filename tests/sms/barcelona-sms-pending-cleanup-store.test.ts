import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { JsonBarcelonaSmsPendingCleanupStore } from
  "../../src/sms/barcelona-sms-pending-cleanup-store.js";

describe("Barcelona SMS pending cleanup store", () => {
  it("deduplicates activations and persists updates across store instances", async () => {
    const directory = await mkdtemp(join(process.cwd(), "tmp-sms-store-"));
    try {
      const file = join(directory, "pending.json");
      const first = new JsonBarcelonaSmsPendingCleanupStore(file);
      const a = {
        country: "ES",
        website: "4146",
        providerNumber: "34653276494",
      };
      const b = {
        country: "ES",
        website: "4146",
        providerNumber: "34650000000",
      };
      await Promise.all([first.enqueue(a), first.enqueue(a), first.enqueue(b)]);

      const second = new JsonBarcelonaSmsPendingCleanupStore(file);
      await expect(second.list()).resolves.toHaveLength(2);
      await second.remove(a);
      await expect(first.list()).resolves.toEqual([
        expect.objectContaining({ activation: b }),
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails closed on malformed durable state", async () => {
    const directory = await mkdtemp(join(process.cwd(), "tmp-sms-store-"));
    try {
      const file = join(directory, "pending.json");
      await writeFile(file, "{not-json}", "utf8");
      await expect(new JsonBarcelonaSmsPendingCleanupStore(file).list())
        .rejects.toThrow("AUTOFICATIONS_PENDING_CLEANUP_INVALID");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
