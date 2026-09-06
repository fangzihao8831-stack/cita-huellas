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
    discardForRejection: vi.fn(async () => undefined),
  };
}

describe("AdsPower live context", () => {
  it.each([undefined, false, true])("starts the leased profile with headless=%s and binds one blank page", async (headless) => {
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
      ...(headless === undefined ? {} : { headless }),
      binding: { caseId: "case-1", runId: "run-1" },
    }, {
      connectOverCDP: vi.fn(async (url) => {
        expect(url).toBe("ws://ads-power");
        return browser as never;
      }),
      createMaximizedPage: createPage as never,
    });

    expect(profileLease.start).toHaveBeenCalledOnce();
    expect(profileLease.start).toHaveBeenCalledWith({ headless: headless ?? false });
    expect(browser.contexts).toHaveBeenCalledOnce();
    expect(inherited.close).toHaveBeenCalledOnce();
    expect(createPage).toHaveBeenCalledWith(context);
    expect(session.session.binding).toEqual({ caseId: "case-1", runId: "run-1" });
    expect(session.session.browserContext).toBe(context);
    expect(browser.newContext).not.toHaveBeenCalled();
    expect(context.newContext).not.toHaveBeenCalled();
  });

  it("rebinds a reset run in the same CDP context without starting AdsPower again", async () => {
    const pageCounts: number[] = [];
    const pages: Array<{ url: () => string; close: () => Promise<void> }> = [];
    const page = {
      url: () => "about:blank",
      close: vi.fn(async () => {
        const index = pages.indexOf(page);
        if (index >= 0) pages.splice(index, 1);
      }),
    };
    const dockPage = {
      url: () => "about:blank",
      close: vi.fn(async () => {
        const index = pages.indexOf(dockPage);
        if (index >= 0) pages.splice(index, 1);
      }),
    };
    const resetDockPage = {
      url: () => "about:blank",
      close: vi.fn(async () => {
        const index = pages.indexOf(resetDockPage);
        if (index >= 0) pages.splice(index, 1);
      }),
    };
    pages.push(page);
    const context = {
      pages: vi.fn(() => {
        pageCounts.push(pages.length);
        return pages;
      }),
      newPage: vi.fn(async () => {
        pages.push(resetDockPage);
        return resetDockPage;
      }),
      close: vi.fn(async () => undefined),
    };
    let connected = true;
    const browser = {
      contexts: vi.fn(() => [context]),
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => { connected = false; }),
    };
    const profileLease = lease();
    const createPage = vi.fn(async () => {
      pages.push(dockPage);
      return dockPage as never;
    });
    const launched = await launchAdsPowerLiveRunContext({
      lease: profileLease,
      binding: { caseId: "case-first", runId: "run-first" },
    }, {
      connectOverCDP: vi.fn(async () => browser as never),
      createMaximizedPage: createPage as never,
    });
    const owner = createAdsPowerLiveRuntimeOwner({
      session: launched.session,
      browser: launched.browser,
      profileLease,
      createMaximizedPage: createPage as never,
    });

    await owner.resetForReuse();
    const rebound = await owner.openRun({
      caseId: "case-second",
      runId: "run-second",
    });

    expect(profileLease.start).toHaveBeenCalledOnce();
    expect(createPage).toHaveBeenCalledOnce();
    expect(context.newPage).toHaveBeenCalledOnce();
    expect(pageCounts.every((count) => count >= 1)).toBe(true);
    expect(pages).toHaveLength(1);
    expect(dockPage.close).toHaveBeenCalledOnce();
    expect(await rebound.page()).toBe(resetDockPage);
    expect(rebound.binding).toEqual({ caseId: "case-second", runId: "run-second" });
    await owner.close();
    expect(profileLease.stop).toHaveBeenCalledOnce();
    expect(profileLease.release).toHaveBeenCalledOnce();
  });

  it("parks a new page before closing the last restored page during initial attach", async () => {
    let disconnected = false;
    const pages: Array<{ url: () => string; close: () => Promise<void> }> = [];
    const restored = {
      url: () => "about:blank",
      close: vi.fn(async () => {
        pages.splice(0, pages.indexOf(restored) + 1);
        if (pages.length === 0) disconnected = true;
      }),
    };
    const parked = {
      url: () => "about:blank",
      close: vi.fn(async () => {
        const index = pages.indexOf(parked);
        if (index >= 0) pages.splice(index, 1);
        if (pages.length === 0) disconnected = true;
      }),
    };
    pages.push(restored);
    const context = {
      pages: vi.fn(() => {
        if (disconnected) throw new Error("CONTEXT_DISCONNECTED");
        return pages;
      }),
      newPage: vi.fn(async () => {
        if (disconnected) throw new Error("CONTEXT_DISCONNECTED");
        pages.push(parked);
        return parked;
      }),
      close: vi.fn(async () => { disconnected = true; }),
    };
    const browser = {
      contexts: vi.fn(() => [context]),
      isConnected: vi.fn(() => !disconnected),
      close: vi.fn(async () => { disconnected = true; }),
    };
    const profileLease = lease();

    const launched = await launchAdsPowerLiveRunContext({
      lease: profileLease,
      binding: { caseId: "case-park-first", runId: "run-park-first" },
    }, {
      connectOverCDP: vi.fn(async () => browser as never),
      createMaximizedPage: vi.fn(async (selectedContext) => selectedContext.newPage()) as never,
    });

    expect(restored.close).toHaveBeenCalledOnce();
    expect(pages).toEqual([parked]);
    expect(await launched.session.page()).toBe(parked);
    await launched.session.close();
  });

  it("serializes concurrent owner rebinds so only one binding becomes active", async () => {
    const page = { url: vi.fn(() => "about:blank") };
    const context = {
      pages: vi.fn(() => [page]),
      close: vi.fn(async () => undefined),
    };
    let connected = true;
    const browser = {
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => { connected = false; }),
    };
    const profileLease = lease();
    const owner = createAdsPowerLiveRuntimeOwner({
      session: {
        browserContext: context,
        resetForReuse: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      } as never,
      browser: browser as never,
      profileLease,
    });

    await owner.resetForReuse();
    const first = owner.openRun({ caseId: "case-first", runId: "run-first" });
    const second = owner.openRun({ caseId: "case-second", runId: "run-second" });

    await expect(first).resolves.toMatchObject({
      binding: { caseId: "case-first", runId: "run-first" },
    });
    await expect(second).rejects.toThrow("ADSPOWER_RUNTIME_RUN_ACTIVE");
  });

  it("does not reactivate a run when owner close starts during openRun", async () => {
    const page = { url: vi.fn(() => "about:blank") };
    const context = {
      pages: vi.fn(() => [page]),
      close: vi.fn(async () => undefined),
    };
    let connected = true;
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    const browser = {
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => {
        await closeGate;
        connected = false;
      }),
    };
    const profileLease = lease();
    const owner = createAdsPowerLiveRuntimeOwner({
      session: {
        browserContext: context,
        resetForReuse: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      } as never,
      browser: browser as never,
      profileLease,
    });

    await owner.resetForReuse();
    const opening = owner.openRun({ caseId: "case-race", runId: "run-race" });
    const closing = owner.close();
    releaseClose();

    await expect(opening).rejects.toThrow("ADSPOWER_RUNTIME_CLOSED");
    await expect(closing).resolves.toBeUndefined();
    expect(profileLease.stop).toHaveBeenCalledOnce();
    expect(profileLease.release).toHaveBeenCalledOnce();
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
    let connected = true;
    const browser = {
      contexts: vi.fn(() => [firstContext, secondContext]),
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => { connected = false; }),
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
    let connected = true;
    const browser = {
      contexts: vi.fn(() => []),
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => { connected = false; }),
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

  it("deletes a rejected route profile only after CDP close is proven", async () => {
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
    profileLease.discardForRejection.mockImplementation(async () => {
      order.push("discard");
    });
    const session = { close: vi.fn(async () => { order.push("session"); }) };
    const transport = { close: vi.fn(async () => { order.push("transport"); }) };
    const owner = createAdsPowerLiveRuntimeOwner({
      session: session as never,
      browser: browser as never,
      profileLease,
      transport,
    });

    await owner.discardForRejection();

    expect(order).toEqual(["session", "cdp", "discard", "transport"]);
    expect(profileLease.discardForRejection).toHaveBeenCalledOnce();
    expect(profileLease.stop).not.toHaveBeenCalled();
    expect(profileLease.release).not.toHaveBeenCalled();
  });

  it("does not claim rejection cleanup when the lease still reports actual ownership", async () => {
    let connected = true;
    const browser = {
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => { connected = false; }),
    };
    const profileLease = lease();
    Object.defineProperty(profileLease, "isActuallyHeld", {
      configurable: true,
      get: () => true,
    });
    const transport = { close: vi.fn(async () => undefined) };
    const owner = createAdsPowerLiveRuntimeOwner({
      session: { close: vi.fn(async () => undefined) } as never,
      browser: browser as never,
      profileLease,
      transport,
    });

    await expect(owner.discardForRejection()).rejects.toThrow(
      "PERSISTENT_PROFILE_LEASE_RELEASE_UNPROVEN",
    );
    expect(owner.rejectionCleanupComplete).toBe(false);
    expect(transport.close).not.toHaveBeenCalled();
  });

  it("upgrades an in-flight generic close when rejection discard arrives", async () => {
    let releaseSessionClose!: () => void;
    const sessionCloseGate = new Promise<void>((resolve) => { releaseSessionClose = resolve; });
    let connected = true;
    const browser = {
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => { connected = false; }),
    };
    const profileLease = lease();
    const session = {
      close: vi.fn(async () => { await sessionCloseGate; }),
    };
    const owner = createAdsPowerLiveRuntimeOwner({
      session: session as never,
      browser: browser as never,
      profileLease,
    });

    const genericClose = owner.close();
    await vi.waitFor(() => expect(session.close).toHaveBeenCalledOnce());
    const rejectionClose = owner.discardForRejection();
    releaseSessionClose();

    await expect(Promise.all([genericClose, rejectionClose])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(profileLease.discardForRejection).toHaveBeenCalledOnce();
    expect(profileLease.stop).not.toHaveBeenCalled();
    expect(profileLease.release).not.toHaveBeenCalled();
    expect(owner.rejectionCleanupComplete).toBe(true);
  });

  it("settles a rejection discard registered while generic profile release is in flight", async () => {
    const order: string[] = [];
    let releaseProfile!: () => void;
    const releaseGate = new Promise<undefined>((resolve) => {
      releaseProfile = () => resolve(undefined);
    });
    let connected = true;
    const browser = {
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => { connected = false; }),
    };
    const profileLease = lease();
    let deleteCalls = 0;
    profileLease.release.mockImplementation(async () => {
      order.push("release-start");
      await releaseGate;
      order.push("release-end");
    });
    profileLease.discardForRejection.mockImplementation(async () => {
      deleteCalls += 1;
      order.push("discard");
    });
    const owner = createAdsPowerLiveRuntimeOwner({
      session: { close: vi.fn(async () => undefined) } as never,
      browser: browser as never,
      profileLease,
    });

    const genericClose = owner.close();
    await vi.waitFor(() => expect(profileLease.release).toHaveBeenCalledOnce());
    const firstDiscard = owner.discardForRejection();
    const secondDiscard = owner.discardForRejection();

    await vi.waitFor(() => expect(profileLease.discardForRejection).toHaveBeenCalledOnce());
    expect(order).toEqual(["release-start", "discard"]);
    expect(secondDiscard).toBe(firstDiscard);
    expect(deleteCalls).toBe(1);
    expect(owner.rejectionCleanupComplete).toBe(false);

    releaseProfile();
    await expect(Promise.all([genericClose, firstDiscard])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(order).toEqual(["release-start", "discard", "release-end"]);
    expect(deleteCalls).toBe(1);
    expect(owner.rejectionCleanupComplete).toBe(true);
  });

  it("retains the runtime lease when a late rejection delete fails before release completes", async () => {
    let connected = true;
    const browser = {
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => { connected = false; }),
    };
    const profileLease = lease();
    let releaseProfile!: () => void;
    const releaseGate = new Promise<undefined>((resolve) => {
      releaseProfile = () => resolve(undefined);
    });
    let releasePromise: Promise<undefined> | undefined;
    profileLease.release.mockImplementation(
      () => releasePromise ??= releaseGate,
    );
    const discardFailure = new Error("DELETE_FAILED");
    profileLease.discardForRejection
      .mockRejectedValueOnce(discardFailure)
      .mockResolvedValueOnce(undefined);
    const owner = createAdsPowerLiveRuntimeOwner({
      session: { close: vi.fn(async () => undefined) } as never,
      browser: browser as never,
      profileLease,
    });

    let genericSettled = false;
    const genericClose = owner.close();
    void genericClose.then(
      () => { genericSettled = true; },
      () => { genericSettled = true; },
    );
    await vi.waitFor(() => expect(profileLease.release).toHaveBeenCalledOnce());
    const firstDiscard = owner.discardForRejection();

    await expect(firstDiscard).rejects.toBe(discardFailure);
    expect(genericSettled).toBe(false);
    expect(owner.rejectionCleanupComplete).toBe(false);

    releaseProfile();
    await expect(genericClose).rejects.toBe(discardFailure);
    expect(profileLease.release).toHaveBeenCalledOnce();

    await expect(owner.discardForRejection()).resolves.toBeUndefined();
    expect(profileLease.discardForRejection).toHaveBeenCalledTimes(2);
    expect(profileLease.release).toHaveBeenCalledOnce();
    expect(owner.rejectionCleanupComplete).toBe(true);
  });

  it("allows repeated late rejection failures to retry without double release", async () => {
    let connected = true;
    const browser = {
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => { connected = false; }),
    };
    const profileLease = lease();
    let releaseProfile!: () => void;
    const releaseGate = new Promise<undefined>((resolve) => {
      releaseProfile = () => resolve(undefined);
    });
    let releasePromise: Promise<undefined> | undefined;
    profileLease.release.mockImplementation(
      () => releasePromise ??= releaseGate,
    );
    const firstFailure = new Error("DELETE_FAILED_1");
    const secondFailure = new Error("DELETE_FAILED_2");
    profileLease.discardForRejection
      .mockRejectedValueOnce(firstFailure)
      .mockRejectedValueOnce(secondFailure)
      .mockResolvedValueOnce(undefined);
    const owner = createAdsPowerLiveRuntimeOwner({
      session: { close: vi.fn(async () => undefined) } as never,
      browser: browser as never,
      profileLease,
    });

    const genericClose = owner.close();
    await vi.waitFor(() => expect(profileLease.release).toHaveBeenCalledOnce());
    await expect(owner.discardForRejection()).rejects.toBe(firstFailure);
    expect(owner.rejectionCleanupComplete).toBe(false);

    releaseProfile();
    await expect(genericClose).rejects.toBe(firstFailure);

    await expect(owner.discardForRejection()).rejects.toBe(secondFailure);
    expect(owner.rejectionCleanupComplete).toBe(false);
    await expect(owner.discardForRejection()).resolves.toBeUndefined();

    expect(profileLease.discardForRejection).toHaveBeenCalledTimes(3);
    expect(profileLease.release).toHaveBeenCalledOnce();
    expect(owner.rejectionCleanupComplete).toBe(true);
  });

  it("rejects a rejection discard that arrives after generic close released the lease", async () => {
    let connected = true;
    const browser = {
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => { connected = false; }),
    };
    const profileLease = lease();
    const owner = createAdsPowerLiveRuntimeOwner({
      session: { close: vi.fn(async () => undefined) } as never,
      browser: browser as never,
      profileLease,
    });

    await expect(owner.close()).resolves.toBeUndefined();
    await expect(owner.discardForRejection()).rejects.toThrow(
      "ADSPOWER_PROFILE_DISCARD_LEASE_RELEASED",
    );
    expect(profileLease.discardForRejection).not.toHaveBeenCalled();
    expect(owner.rejectionCleanupComplete).toBe(false);
  });

  it("keeps rejection cleanup unproven after failure and retries the delete", async () => {
    let connected = true;
    const browser = {
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => { connected = false; }),
    };
    const profileLease = lease();
    const discardFailure = new Error("PROFILE_DISCARD_FAILED");
    profileLease.discardForRejection
      .mockRejectedValueOnce(discardFailure)
      .mockResolvedValueOnce(undefined);
    const owner = createAdsPowerLiveRuntimeOwner({
      session: { close: vi.fn(async () => undefined) } as never,
      browser: browser as never,
      profileLease,
    });

    const genericClose = owner.close();
    const rejectionClose = owner.discardForRejection();
    await expect(genericClose).rejects.toBe(discardFailure);
    await expect(rejectionClose).rejects.toBe(discardFailure);
    expect(owner.rejectionCleanupComplete).toBe(false);

    await expect(owner.discardForRejection()).resolves.toBeUndefined();
    expect(profileLease.discardForRejection).toHaveBeenCalledTimes(2);
    expect(owner.rejectionCleanupComplete).toBe(true);
  });

  it("does not stop or release a protected profile after a rejection", async () => {
    let connected = true;
    const browser = {
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => { connected = false; }),
    };
    const profileLease = lease();
    profileLease.discardForRejection.mockRejectedValueOnce(
      new Error("ADSPOWER_PROFILE_DISCARD_PROTECTED"),
    );
    const transport = { close: vi.fn(async () => undefined) };
    const owner = createAdsPowerLiveRuntimeOwner({
      session: { close: vi.fn(async () => undefined) } as never,
      browser: browser as never,
      profileLease,
      transport,
    });

    await expect(owner.discardForRejection()).rejects.toThrow(
      "ADSPOWER_PROFILE_DISCARD_PROTECTED",
    );
    expect(profileLease.stop).not.toHaveBeenCalled();
    expect(profileLease.release).not.toHaveBeenCalled();
    expect(transport.close).not.toHaveBeenCalled();
  });

  it("allows terminal cleanup to retry after rejected-profile deletion fails", async () => {
    let connected = true;
    const browser = {
      isConnected: vi.fn(() => connected),
      close: vi.fn(async () => { connected = false; }),
    };
    const profileLease = lease();
    const discardFailure = new Error("PROFILE_DISCARD_FAILED");
    profileLease.discardForRejection
      .mockRejectedValueOnce(discardFailure)
      .mockResolvedValueOnce(undefined);
    const transport = { close: vi.fn(async () => undefined) };
    const owner = createAdsPowerLiveRuntimeOwner({
      session: { close: vi.fn(async () => undefined) } as never,
      browser: browser as never,
      profileLease,
      transport,
    });

    await expect(owner.discardForRejection()).rejects.toBe(discardFailure);
    await expect(owner.close()).resolves.toBeUndefined();

    expect(profileLease.discardForRejection).toHaveBeenCalledTimes(2);
    expect(profileLease.stop).not.toHaveBeenCalled();
    expect(profileLease.release).not.toHaveBeenCalled();
    expect(transport.close).toHaveBeenCalledOnce();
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

  it("does not stop or release a profile while CDP remains connected", async () => {
    const profileLease = lease();
    const browser = {
      isConnected: vi.fn(() => true),
      close: vi.fn(async () => undefined),
    };
    const transport = { close: vi.fn(async () => undefined) };
    const owner = createAdsPowerLiveRuntimeOwner({
      session: { close: vi.fn(async () => undefined) } as never,
      browser: browser as never,
      profileLease,
      transport,
    });

    await expect(owner.close()).rejects.toThrow("ADSPOWER_CDP_STILL_CONNECTED");
    expect(profileLease.stop).not.toHaveBeenCalled();
    expect(profileLease.release).not.toHaveBeenCalled();
    expect(transport.close).not.toHaveBeenCalled();
  });

  it("keeps a lease held when initial attach cannot prove CDP disconnected", async () => {
    const profileLease = lease();
    const browser = {
      contexts: vi.fn(() => [{ pages: vi.fn(() => []) }]),
      isConnected: vi.fn(() => true),
      close: vi.fn(async () => undefined),
    };

    await expect(launchAdsPowerLiveRunContext({
      lease: profileLease,
      binding: { caseId: "case-attach-uncertain", runId: "run-attach-uncertain" },
    }, {
      connectOverCDP: vi.fn(async () => browser as never),
      createMaximizedPage: vi.fn(async () => {
        throw new Error("PARKING_PAGE_CREATE_FAILED");
      }) as never,
    })).rejects.toThrow("PARKING_PAGE_CREATE_FAILED");

    expect(browser.close).toHaveBeenCalledOnce();
    expect(profileLease.stop).not.toHaveBeenCalled();
    expect(profileLease.release).not.toHaveBeenCalled();
  });

  it("keeps ordinary release retryable until the lease is actually released", async () => {
    let held = true;
    let connected = true;
    const profileLease = lease();
    Object.defineProperty(profileLease, "isActuallyHeld", { get: () => held });
    const session = { close: vi.fn(async () => { throw new Error("CONTEXT_CLOSE_FAILED"); }) };
    const browser = {
      isConnected: () => connected,
      close: vi.fn(async () => { connected = false; }),
    };
    const transport = { close: vi.fn(async () => undefined) };
    const owner = createAdsPowerLiveRuntimeOwner({
      session: session as never, browser: browser as never, profileLease, transport,
    });
    await expect(owner.close()).rejects.toThrow("PERSISTENT_PROFILE_LEASE_RELEASE_UNPROVEN");
    expect(transport.close).not.toHaveBeenCalled();
    held = false;
    await expect(owner.close()).resolves.toBeUndefined();
    expect(profileLease.release).toHaveBeenCalledTimes(2);
    expect(session.close).toHaveBeenCalledOnce();
    expect(browser.close).toHaveBeenCalledOnce();
    expect(profileLease.stop).toHaveBeenCalledOnce();
    expect(transport.close).toHaveBeenCalledOnce();
  });

  it("accepts proven remote cleanup after Playwright close reports an error", async () => {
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

    await expect(owner.close()).resolves.toBeUndefined();
    expect(order).toEqual(["session", "cdp", "stop", "release", "transport"]);
    await expect(owner.close()).resolves.toBeUndefined();
    expect(session.close).toHaveBeenCalledOnce();
  });
});
