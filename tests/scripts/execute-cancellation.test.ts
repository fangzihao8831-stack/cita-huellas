import { describe, expect, it, vi } from "vitest";

import { runCancellationWithRuntime } from "../../scripts/execute-cancellation.js";

describe("cancellation CLI runtime ownership", () => {
  it("retains the runtime and fails when its AdsPower cleanup fails", async () => {
    const events: string[] = [];
    const runtime = {
      session: { page: vi.fn(async () => ({}) as never) },
      close: vi.fn(async () => {
        events.push("runtime.close");
        throw new Error("ADSPOWER_STOP_UNPROVEN");
      }),
    };
    const handle = { session: runtime.session, runtime };
    const open = vi.fn(async () => handle);
    const run = vi.fn(async (session: typeof runtime.session) => {
      events.push(session === runtime.session ? "cancellation" : "wrong-session");
      return "cancelled" as const;
    });
    const retain = vi.fn(async () => {
      events.push("retain-pending");
    });

    await expect(runCancellationWithRuntime(open as never, run as never, retain as never))
      .rejects.toThrow("ADSPOWER_STOP_UNPROVEN");
    expect(open).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith(handle.session);
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(retain).toHaveBeenCalledWith(handle.runtime);
    expect(events).toEqual(["cancellation", "runtime.close", "retain-pending"]);
  });

  it("closes a successful cancellation runtime before returning", async () => {
    const events: string[] = [];
    const runtime = {
      session: { page: vi.fn(async () => ({}) as never) },
      close: vi.fn(async () => { events.push("runtime.close"); }),
    };

    await expect(runCancellationWithRuntime(
      (async () => ({ session: runtime.session, runtime })) as never,
      (async () => { events.push("cancellation"); return "cancelled" as const; }) as never,
      (async () => { events.push("retain-pending"); }) as never,
    )).resolves.toBe("cancelled");

    expect(events).toEqual(["cancellation", "runtime.close"]);
  });

  it("collects controlled diagnostics before closing a failed cancellation runtime", async () => {
    const events: string[] = [];
    const runtime = {
      session: { page: vi.fn(async () => ({}) as never) },
      close: vi.fn(async () => { events.push("runtime.close"); }),
    };

    await expect(runCancellationWithRuntime(
      (async () => ({ session: runtime.session, runtime })) as never,
      (async () => {
        events.push("cancellation");
        throw new Error("BUSINESS_FAILED");
      }) as never,
      (async () => { events.push("retain-pending"); }) as never,
      (async (session: unknown) => {
        expect(session).toBe(runtime.session);
        events.push("diagnostics");
      }) as never,
    )).rejects.toThrow("BUSINESS_FAILED");

    expect(events).toEqual(["cancellation", "diagnostics", "runtime.close"]);
  });

  it("does not replace a business failure when controlled diagnostics fail", async () => {
    const events: string[] = [];
    const runtime = {
      session: { page: vi.fn(async () => ({}) as never) },
      close: vi.fn(async () => { events.push("runtime.close"); }),
    };

    await expect(runCancellationWithRuntime(
      (async () => ({ session: runtime.session, runtime })) as never,
      (async () => {
        events.push("cancellation");
        throw new Error("BUSINESS_FAILED");
      }) as never,
      (async () => { events.push("retain-pending"); }) as never,
      (async () => {
        events.push("diagnostics");
        throw new Error("DIAGNOSTICS_FAILED");
      }) as never,
    )).rejects.toThrow("BUSINESS_FAILED");

    expect(events).toEqual(["cancellation", "diagnostics", "runtime.close"]);
  });
});
