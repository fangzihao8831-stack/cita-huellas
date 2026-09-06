import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { BarcelonaSmsSession } from "../../src/sms/barcelona-sms-session.js";
import { JsonBarcelonaSmsPendingCleanupStore } from "../../src/sms/barcelona-sms-pending-cleanup-store.js";

describe("BarcelonaSmsSession", () => {
  it("uses one Spanish number and polls every twenty seconds for its code", async () => {
    let now = 0;
    const audit = vi.fn();
    const client = {
      balance: vi.fn(async () => 3.24),
      generateNumber: vi.fn(async () => ({
        providerNumber: "34653276494",
        contactNumber: "653276494",
      })),
      readSms: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce("Su código personal es 381944"),
      blacklistNumber: vi.fn(async () => undefined),
    };
    const sleep = vi.fn(async (milliseconds: number) => {
      now += milliseconds;
    });
    const session = new BarcelonaSmsSession({
      client,
      config: {
        username: "account-1",
        apiKey: "secret-key",
        country: "ES",
        website: "4146",
        pollIntervalMs: 20_000,
        timeoutMs: 180_000,
        minimumBalance: 2,
      },
      sleep,
      now: () => now,
      audit,
    });

    await expect(session.phoneForContact()).resolves.toBe("653276494");
    await expect(session.phoneForContact()).resolves.toBe("653276494");
    await expect(session.waitForCode()).resolves.toBe("381944");

    expect(client.generateNumber).toHaveBeenCalledTimes(1);
    expect(client.readSms).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(20_000);
    expect(client.blacklistNumber).not.toHaveBeenCalled();
    expect(audit.mock.calls.map(([event]) => event.event)).toEqual([
      "BALANCE_CHECKED",
      "NUMBER_ACQUIRED",
      "SMS_POLL",
      "SMS_POLL",
      "SMS_CODE_PARSED",
    ]);
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: "AUTOFICATIONS_SMS",
      event: "SMS_CODE_PARSED",
      codeLength: 6,
      messageLength: "Su código personal es 381944".length,
    }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain("381944");
    expect(JSON.stringify(audit.mock.calls)).not.toContain("653276494");
  });

  it("does not acquire a number when the balance is too low", async () => {
    const client = {
      balance: vi.fn(async () => 1.99),
      generateNumber: vi.fn(),
      readSms: vi.fn(),
      blacklistNumber: vi.fn(),
    };
    const session = new BarcelonaSmsSession({
      client,
      config: {
        username: "account-1",
        apiKey: "secret-key",
        country: "ES",
        website: "4146",
        pollIntervalMs: 20_000,
        timeoutMs: 180_000,
        minimumBalance: 2,
      },
    });

    await expect(session.phoneForContact()).rejects.toThrow(
      "AUTOFICATIONS_BALANCE_LOW",
    );
    expect(client.generateNumber).not.toHaveBeenCalled();
  });

  it("blacklists a number when no SMS arrives before the deadline", async () => {
    let now = 0;
    const client = {
      balance: vi.fn(async () => 3.24),
      generateNumber: vi.fn(async () => ({
        providerNumber: "34653276494",
        contactNumber: "653276494",
      })),
      readSms: vi.fn(async () => null),
      blacklistNumber: vi.fn(async () => undefined),
    };
    const sleep = vi.fn(async (milliseconds: number) => {
      now += milliseconds;
    });
    const session = new BarcelonaSmsSession({
      client,
      config: {
        username: "account-1",
        apiKey: "secret-key",
        country: "ES",
        website: "4146",
        pollIntervalMs: 20_000,
        timeoutMs: 40_000,
        minimumBalance: 2,
      },
      sleep,
      now: () => now,
    });

    await expect(session.waitForCode()).rejects.toThrow(
      "AUTOFICATIONS_SMS_TIMEOUT",
    );
    expect(client.readSms).toHaveBeenCalledTimes(3);
    expect(client.blacklistNumber).toHaveBeenCalledWith({
      country: "ES",
      website: "4146",
      providerNumber: "34653276494",
    });
  });

  it("releases an acquired number when an attempt ends before SMS", async () => {
    const client = {
      balance: vi.fn(async () => 3.24),
      generateNumber: vi.fn(async () => ({
        providerNumber: "34653276494",
        contactNumber: "653276494",
      })),
      readSms: vi.fn(),
      blacklistNumber: vi.fn(async () => undefined),
    };
    const session = new BarcelonaSmsSession({
      client,
      config: {
        username: "account-1",
        apiKey: "secret-key",
        country: "ES",
        website: "4146",
        pollIntervalMs: 20_000,
        timeoutMs: 180_000,
        minimumBalance: 2,
      },
    });

    await session.phoneForContact();
    await session.releaseIfUnused();
    await session.releaseIfUnused();

    expect(client.blacklistNumber).toHaveBeenCalledTimes(1);
  });

  it("waits for a pending number acquisition before releasing the remote activation", async () => {
    let resolveNumber!: (value: {
      providerNumber: string;
      contactNumber: string;
    }) => void;
    const number = new Promise<{
      providerNumber: string;
      contactNumber: string;
    }>((resolve) => { resolveNumber = resolve; });
    const client = {
      balance: vi.fn(async () => 3.24),
      generateNumber: vi.fn(async () => number),
      readSms: vi.fn(),
      blacklistNumber: vi.fn(async () => undefined),
    };
    const session = new BarcelonaSmsSession({
      client,
      config: {
        username: "account-1",
        apiKey: "secret-key",
        country: "ES",
        website: "4146",
        pollIntervalMs: 20_000,
        timeoutMs: 180_000,
        minimumBalance: 2,
      },
    });

    const phone = session.phoneForContact();
    const release = session.releaseIfUnused();
    await Promise.resolve();
    expect(client.blacklistNumber).not.toHaveBeenCalled();

    resolveNumber({ providerNumber: "34653276494", contactNumber: "653276494" });
    await expect(phone).resolves.toBe("653276494");
    await expect(release).resolves.toBeUndefined();
    expect(client.blacklistNumber).toHaveBeenCalledOnce();
  });

  it("journals a failed blacklist and retries it before allocating another number", async () => {
    const directory = await mkdtemp(join(process.cwd(), "tmp-sms-pending-"));
    try {
      const store = new JsonBarcelonaSmsPendingCleanupStore(
        join(directory, "pending.json"),
      );
      const activation = {
        country: "ES",
        website: "4146",
        providerNumber: "34653276494",
      };
      const failedClient = {
        balance: vi.fn(async () => 3.24),
        generateNumber: vi.fn(async () => ({
          providerNumber: activation.providerNumber,
          contactNumber: "653276494",
        })),
        readSms: vi.fn(),
        blacklistNumber: vi.fn(async () => {
          throw new Error("AUTOFICATIONS_NETWORK_ERROR");
        }),
      };
      const config = {
        username: "account-1",
        apiKey: "secret-key",
        country: "ES",
        website: "4146",
        pollIntervalMs: 20_000,
        timeoutMs: 180_000,
        minimumBalance: 2,
      };
      const first = new BarcelonaSmsSession({
        client: failedClient,
        config,
        pendingCleanup: store,
      });

      await first.phoneForContact();
      await expect(first.releaseIfUnused()).rejects.toThrow(
        "AUTOFICATIONS_NETWORK_ERROR",
      );
      await expect(store.list()).resolves.toHaveLength(1);

      const retryClient = {
        balance: vi.fn(async () => 3.24),
        generateNumber: vi.fn(async () => ({
          providerNumber: "34650000000",
          contactNumber: "650000000",
        })),
        readSms: vi.fn(),
        blacklistNumber: vi.fn(async () => undefined),
      };
      const second = new BarcelonaSmsSession({
        client: retryClient,
        config,
        pendingCleanup: store,
      });

      await expect(second.phoneForContact()).resolves.toBe("650000000");
      expect(retryClient.blacklistNumber).toHaveBeenCalledWith(activation);
      expect(retryClient.generateNumber).toHaveBeenCalledOnce();
      await expect(store.list()).resolves.toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
