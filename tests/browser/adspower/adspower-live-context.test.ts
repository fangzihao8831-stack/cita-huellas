import { describe, expect, it, vi } from "vitest";

import {
  createAdsPowerLiveRuntimeOwner,
  launchAdsPowerLiveRunContext,
} from "../../../src/browser/adspower/adspower-live-context.js";

function lease() {
  return {
    logicalProfileId: "profile-logical",
    profileId: "profile-logical",
    exitIpHash: `sha256:${"a".repeat(64)}`,
    adsPowerProfileId: "remote-1",
    profileAction: "REUSED" as const,
    phase: "ready" as const,
    requiresReset: false as const,
    lifecycle: "ready" as const,
    state: "ready" as const,
    start: vi.fn(async () => ({ profileId: "remote-1", cdpUrl: "ws://ads-power" })),
    stop: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
}

describe("AdsPower live context", () => {
  it("starts the leased profile, attaches to its default context, and binds one blank page", async () => {
    const inherited = { close: vi.fn(async () => undefined) };
    const page = { url: () => "about:blank", close: vi.fn(async () => undefined) };
    const pages = [inherited];
    const context = {
      pages: vi.fn(() => pages),
      newPage: vi.fn(async () => {
        pages.splice(0, pages.length, page);
        return page;
      }),
      newContext: vi.fn(() => { throw new Error("must not create a context"); }),
    };
    const browser = {
      contexts: vi.fn(() => [context]),
      newContext: vi.fn(() => { throw new Error("must not create a context"); }),
    };
    const profileLease = lease();
    const createPage = vi.fn(async (selectedContext: unknown) => {
      pages.splice(0, pages.length, page);
      expect(selectedContext).toBe(context);
      return page as never;
    });
    const session = await launchAdsPowerLiveRunContext({
      lease: profileLease,
      binding: { caseId: "case-1", runId: "run-1" },
    }, {
      connectOverCDP: vi.fn(async (url) => {
        expect(url).toBe("ws://ads-power");
        return browser as never;
      }),
      createMaximizedPage: createPage as never,
    });

    expect(profileLease.start).toHaveBeenCalledOnce();
    expect(browser.contexts).toHaveBeenCalledOnce();
    expect(inherited.close).toHaveBeenCalledOnce();
    expect(createPage).toHaveBeenCalledWith(context);
    expect(session.session.binding).toEqual({ caseId: "case-1", runId: "run-1" });
    expect(session.session.browserContext).toBe(context);
    expect(browser.newContext).not.toHaveBeenCalled();
    expect(context.newContext).not.toHaveBeenCalled();
  });

  it("rejects an AdsPower CDP connection that exposes more than one context and cleans its lease", async () => {
    const page = { url: () => "about:blank", close: vi.fn(async () => undefined) };
    const inherited = {
      close: vi.fn(async () => { firstPages.splice(0, 1); }),
    };
    const firstPages = [inherited];
    const firstContext = {
      pages: vi.fn(() => firstPages),
      newPage: vi.fn(async () => {
        firstPages.push(page);
        return page;
      }),
    };
    const secondContext = {
      pages: vi.fn(() => []),
      newPage: vi.fn(async () => page),
    };
    const browser = {
      contexts: vi.fn(() => [firstContext, secondContext]),
      isConnected: vi.fn(() => true),
      close: vi.fn(async () => undefined),
    };
    const profileLease = lease();
    const stop = profileLease.stop;
    const release = profileLease.release;

    await expect(launchAdsPowerLiveRunContext({
      lease: profileLease,
      binding: { caseId: "case-many-contexts", runId: "run-many-contexts" },
    }, {
      connectOverCDP: vi.fn(async () => browser as never),
    })).rejects.toThrow("ADSPOWER_DEFAULT_CONTEXT_AMBIGUOUS");

    expect(stop).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("rejects a CDP connection without a default context and cleans its lease", async () => {
    const browser = {
      contexts: vi.fn(() => []),
      isConnected: vi.fn(() => true),
      close: vi.fn(async () => undefined),
    };
    const profileLease = lease();

    await expect(launchAdsPowerLiveRunContext({
      lease: profileLease,
      binding: { caseId: "case-no-context", runId: "run-no-context" },
    }, {
      connectOverCDP: vi.fn(async () => browser as never),
    })).rejects.toThrow("ADSPOWER_DEFAULT_CONTEXT_MISSING");

    expect(profileLease.stop).toHaveBeenCalledOnce();
    expect(profileLease.release).toHaveBeenCalledOnce();
  });

  it("cleans the CDP session, stops and releases the profile, then closes the route", async () => {
    const order: string[] = [];
    let connected = true;
    const browser = {
      isConnected: () => connected,
      close: vi.fn(async () => {
        order.push("cdp");
        connected = false;
      }),
    };
    const profileLease = lease();
    profileLease.stop.mockImplementation(async () => { order.push("stop"); });
    profileLease.release.mockImplementation(async () => { order.push("release"); });
    const session = { close: vi.fn(async () => { order.push("session"); }) };
    const transport = { close: vi.fn(async () => { order.push("transport"); }) };
    const owner = createAdsPowerLiveRuntimeOwner({
      session: session as never,
      browser: browser as never,
      profileLease,
      transport,
    });

    await owner.close();
    await owner.close();

    expect(order).toEqual(["session", "cdp", "stop", "release", "transport"]);
    expect(profileLease.stop).toHaveBeenCalledOnce();
    expect(profileLease.release).toHaveBeenCalledOnce();
  });

  it("keeps the profile lease when AdsPower inactivity cannot be proven", async () => {
    const profileLease = lease();
    profileLease.stop.mockRejectedValue(new Error("PERSISTENT_PROFILE_STATE_UNKNOWN"));
    let connected = true;
    const browser = {
      isConnected: () => connected,
      close: vi.fn(async () => { connected = false; }),
    };
    const transport = { close: vi.fn(async () => undefined) };
    const owner = createAdsPowerLiveRuntimeOwner({
      session: { close: vi.fn(async () => undefined) } as never,
      browser: browser as never,
      profileLease,
      transport,
    });

    await expect(owner.close()).rejects.toThrow("PERSISTENT_PROFILE_STATE_UNKNOWN");
    expect(profileLease.release).not.toHaveBeenCalled();
    expect(transport.close).not.toHaveBeenCalled();
  });

  it("still stops the remote profile after Playwright close reports an error", async () => {
    const order: string[] = [];
    let connected = true;
    const profileLease = lease();
    const browser = {
      isConnected: () => connected,
      close: vi.fn(async () => {
        order.push("cdp");
        connected = false;
        throw new Error("CDP_CLOSE_FAILED");
      }),
    };
    const session = {
      close: vi.fn(async () => {
        order.push("session");
        throw new Error("CONTEXT_CLOSE_FAILED");
      }),
    };
    const transport = { close: vi.fn(async () => { order.push("transport"); }) };
    profileLease.stop.mockImplementation(async () => { order.push("stop"); });
    profileLease.release.mockImplementation(async () => { order.push("release"); });
    const owner = createAdsPowerLiveRuntimeOwner({
      session: session as never,
      browser: browser as never,
      profileLease,
      transport,
    });

    await expect(owner.close()).rejects.toThrow("CONTEXT_CLOSE_FAILED");
    expect(order).toEqual(["session", "cdp", "stop", "release", "transport"]);
  });
});
