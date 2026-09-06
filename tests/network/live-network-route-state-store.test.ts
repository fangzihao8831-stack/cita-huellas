import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { createLiveNetworkRoutes } from "../../src/network/live-network-route.js";
import { LiveNetworkRoutePool } from "../../src/network/live-network-route-pool.js";
import {
  LIVE_NETWORK_ROUTE_STATE_LEASE_SECRET,
  LiveNetworkRouteStateStore,
  type LiveNetworkRouteOwnerState,
} from "../../src/network/live-network-route-state-store.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.allSettled(roots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
  })));
});

describe("LiveNetworkRouteStateStore", () => {
  it("keeps an interrupted route unavailable across restart until its owner is proven closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const path = join(root, "network", "route-state.json");
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const store = new LiveNetworkRouteStateStore(path);
    const owner: LiveNetworkRouteOwnerState = {
      workerId: 1,
      leaseId: "lease-1",
      adsPowerProfileId: "profile-1",
    };

    await store.save([{
      id: route.id,
      fingerprint: route.fingerprint(),
      kind: route.kind,
      state: "IN_USE",
      cooldownUntil: null,
      failureCount: 2,
    }], new Map([[route.fingerprint(), owner]]));

    const stillOwned = await store.restore([route], async () => "UNKNOWN");
    expect(stillOwned).toEqual([
      expect.objectContaining({ fingerprint: route.fingerprint(), state: "IN_USE" }),
    ]);

    const closed = await store.restore([route], async () => "CLOSED");
    expect(closed).toEqual([
      expect.objectContaining({
        fingerprint: route.fingerprint(),
        state: "AVAILABLE",
        cooldownUntil: null,
      }),
    ]);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      schemaVersion: 1,
      routes: [expect.objectContaining({ state: "AVAILABLE" })],
    });
  });

  it("fails closed when an interrupted route has no profile owner to verify", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const store = new LiveNetworkRouteStateStore(join(root, "state.json"));
    await store.save([{
      id: route.id,
      fingerprint: route.fingerprint(),
      kind: route.kind,
      state: "IN_USE",
      cooldownUntil: null,
      failureCount: 0,
    }]);

    await expect(store.restore([route], async () => "CLOSED")).resolves.toEqual([
      expect.objectContaining({ state: "IN_USE" }),
    ]);
  });

  it("never persists route credentials or proxy URLs", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const path = join(root, "state.json");
    const route = createLiveNetworkRoutes([
      "socks5://secret-user:secret-pass@proxy.example:1080",
    ], { includeDirect: false })[0]!;
    const store = new LiveNetworkRouteStateStore(path);
    await store.save([{
      id: route.id,
      fingerprint: route.fingerprint(),
      kind: route.kind,
      state: "IN_USE",
      cooldownUntil: null,
      failureCount: 0,
    }]);
    const content = await readFile(path, "utf8");
    expect(content).not.toContain("secret-user");
    expect(content).not.toContain("secret-pass");
    expect(content).not.toContain("proxy.example");
  });

  it("reclaims an abandoned pre-profile reservation after its process is gone", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const store = new LiveNetworkRouteStateStore(join(root, "state.json"));
    await store.save([{
      id: route.id,
      fingerprint: route.fingerprint(),
      kind: route.kind,
      state: "IN_USE",
      cooldownUntil: null,
      failureCount: 0,
    }], new Map([[route.fingerprint(), {
      workerId: 1,
      leaseId: "lease-reserving",
      processId: 999_999,
      phase: "RESERVING",
    }]]));

    await expect(store.restore([route], undefined, {
      processOwnerAlive: () => false,
    })).resolves.toEqual([
      expect.objectContaining({ state: "AVAILABLE" }),
    ]);
  });

  it("does not reclaim a bound owner when its status cannot be proven", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const store = new LiveNetworkRouteStateStore(join(root, "state.json"));
    await store.save([{
      id: route.id,
      fingerprint: route.fingerprint(),
      kind: route.kind,
      state: "IN_USE",
      cooldownUntil: null,
      failureCount: 0,
    }], new Map([[route.fingerprint(), {
      workerId: 1,
      leaseId: "lease-bound",
      processId: 999_999,
      phase: "BOUND",
    }]]));

    await expect(store.restore([route], async () => "UNKNOWN", {
      processOwnerAlive: () => false,
    })).resolves.toEqual([
      expect.objectContaining({ state: "IN_USE" }),
    ]);
  });

  it("keeps a failed proxy disabled for this run but resets it on restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const path = join(root, "state.json");
    const route = createLiveNetworkRoutes(["http://proxy.test:8080"], {
      includeDirect: false,
    })[0]!;
    let now = Date.parse("2026-09-04T10:00:00.000Z");
    const store = new LiveNetworkRouteStateStore(path);
    const pool = new LiveNetworkRoutePool([route], {
      clock: () => new Date(now),
      onStateChange: (snapshots, owners) => store.save(snapshots, owners),
      leaseIdFactory: () => "proxy-no-response-lease",
    });

    const proxyLease = await pool.acquire({
      workerId: 1,
      processId: process.pid,
      phase: "RESERVING",
    });
    await pool.release(proxyLease!, "PROXY_NO_RESPONSE");
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      routes: [expect.objectContaining({
        fingerprint: route.fingerprint(),
        state: "DISABLED",
        cooldownUntil: null,
      })],
    });

    now += 7 * 24 * 60 * 60 * 1_000;
    expect(pool.acquire()).toBeNull();

    const restored = await store.restore([route]);
    expect(restored).toEqual([
      expect.objectContaining({
        fingerprint: route.fingerprint(),
        state: "AVAILABLE",
        cooldownUntil: null,
        failureCount: 0,
      }),
    ]);
    const restarted = new LiveNetworkRoutePool([route], {
      clock: () => new Date(now),
      initialState: restored,
      leaseIdFactory: () => "restarted-lease",
    });
    expect(restarted.acquire()?.route.id).toBe(route.id);
  });

  it("restarts from direct after clearing the previous run's cooldowns", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const routes = createLiveNetworkRoutes(["http://proxy.test:8080"], { includeDirect: true });
    const store = new LiveNetworkRouteStateStore(join(root, "state.json"));
    await store.save(routes.map((route) => ({
      id: route.id, fingerprint: route.fingerprint(), kind: route.kind,
      state: "COOLDOWN", cooldownUntil: "2099-01-01T00:00:00.000Z", failureCount: 5,
    })));
    const restored = await store.restore(routes);
    expect(restored.every((route) => route.state === "AVAILABLE" &&
      route.cooldownUntil === null && route.failureCount === 0)).toBe(true);
    const pool = new LiveNetworkRoutePool(routes, { initialState: restored,
      onStateChange: (snapshots, owners) => store.save(snapshots, owners) });
    expect((await pool.acquire({ workerId: 1, processId: process.pid,
      phase: "RESERVING" }))?.route.id).toBe("DIRECT");
  });

  it.each(["COOLDOWN", "DISABLED"] as const)(
    "does not reset %s until an uncertain browser is proven closed", async (state) => {
      const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
      roots.push(root);
      const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
      const store = new LiveNetworkRouteStateStore(join(root, "state.json"));
      await store.save([{
        id: route.id, fingerprint: route.fingerprint(), kind: route.kind,
        state, cooldownUntil: state === "COOLDOWN" ? "2099-01-01T00:00:00.000Z" : null,
        failureCount: 3, cleanupUncertain: true,
      }], new Map([[route.fingerprint(), {
        workerId: 1, leaseId: "leftover", adsPowerProfileId: "profile-leftover",
      }]]));
      for (const status of ["ACTIVE", "UNKNOWN"] as const) {
        expect(await store.restore([route], async () => status)).toEqual([
          expect.objectContaining({ state, cleanupUncertain: true }),
        ]);
      }
      expect(await store.restore([route], async () => "CLOSED")).toEqual([
        expect.objectContaining({ state: "AVAILABLE", cooldownUntil: null, failureCount: 0 }),
      ]);
    },
  );

  it("keeps the bound Profile owner through an atomic uncertain disposition and clears it after close", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const path = join(root, "state.json");
    const route = createLiveNetworkRoutes(["http://proxy.test:8080"], {
      includeDirect: false,
    })[0]!;
    const fingerprint = route.fingerprint();
    const owner: LiveNetworkRouteOwnerState = {
      workerId: 1,
      leaseId: "lease-owner",
      adsPowerProfileId: "profile-owner",
      processId: process.pid,
      phase: "BOUND",
    };
    const store = new LiveNetworkRouteStateStore(path);
    await store.save([{
      id: route.id,
      fingerprint,
      kind: route.kind,
      state: "IN_USE",
      cooldownUntil: null,
      failureCount: 0,
    }], new Map([[fingerprint, owner]]));

    const pool = new LiveNetworkRoutePool([route], {
      clock: () => new Date(0),
      cooldownMs: 900_000,
      onStateChange: (snapshots, owners) => store.save(snapshots, owners),
      leaseIdFactory: () => "lease-owner",
    });
    const lease = await pool.acquire({
      workerId: 1,
      processId: process.pid,
      phase: "RESERVING",
    });
    await store.bindOwner(fingerprint, owner);
    await pool.release(lease!, "SHADOW_BAN", { cleanupUncertain: true });

    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      routes: [expect.objectContaining({
        state: "COOLDOWN",
        cleanupUncertain: true,
        owner: expect.objectContaining({ adsPowerProfileId: "profile-owner" }),
      })],
    });

    await pool.clearCleanupUncertain(fingerprint);

    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      routes: [expect.objectContaining({
        state: "COOLDOWN",
        cooldownUntil: "1970-01-01T00:15:00.000Z",
      })],
    });
    expect(JSON.parse(await readFile(path, "utf8")).routes[0]).not.toHaveProperty("owner");
    expect(JSON.parse(await readFile(path, "utf8")).routes[0]).not.toHaveProperty("cleanupUncertain");
  });

  it("clears the bound Profile owner after an uncertain proxy blacklist is closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const path = join(root, "state.json");
    const route = createLiveNetworkRoutes(["http://proxy.test:8080"], {
      includeDirect: false,
    })[0]!;
    const fingerprint = route.fingerprint();
    const owner: LiveNetworkRouteOwnerState = {
      workerId: 1,
      leaseId: "lease-owner",
      adsPowerProfileId: "profile-owner",
      processId: process.pid,
      phase: "BOUND",
    };
    const store = new LiveNetworkRouteStateStore(path);
    await store.save([{
      id: route.id,
      fingerprint,
      kind: route.kind,
      state: "IN_USE",
      cooldownUntil: null,
      failureCount: 0,
    }], new Map([[fingerprint, owner]]));
    const pool = new LiveNetworkRoutePool([route], {
      onStateChange: (snapshots, owners) => store.save(snapshots, owners),
      leaseIdFactory: () => "lease-owner",
    });
    const lease = await pool.acquire({
      workerId: 1,
      processId: process.pid,
      phase: "RESERVING",
    });
    await store.bindOwner(fingerprint, owner);

    await pool.release(lease!, "PROXY_NO_RESPONSE", { cleanupUncertain: true });
    expect(JSON.parse(await readFile(path, "utf8")).routes[0])
      .toMatchObject({ owner: { adsPowerProfileId: "profile-owner" }, cleanupUncertain: true });

    await pool.clearCleanupUncertain(fingerprint);

    expect(JSON.parse(await readFile(path, "utf8")).routes[0]).toMatchObject({
      state: "DISABLED",
      cooldownUntil: null,
    });
    expect(JSON.parse(await readFile(path, "utf8")).routes[0]).not.toHaveProperty("owner");
    expect(JSON.parse(await readFile(path, "utf8")).routes[0]).not.toHaveProperty("cleanupUncertain");
  });

  it("serializes state replacement across concurrent processes", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const path = join(root, "state.json");
    const module = pathToFileURL(
      join(process.cwd(), "src", "network", "live-network-route-state-store.ts"),
    ).href;
    const script = `
      import { LiveNetworkRouteStateStore } from ${JSON.stringify(module)};
      const path = process.argv[1];
      const id = process.argv[2];
      await new LiveNetworkRouteStateStore(path).save([{
        id,
        fingerprint: id,
        kind: "PROXY",
        state: "COOLDOWN",
        cooldownUntil: "2026-09-04T15:00:00.000Z",
        failureCount: 1,
      }]);
    `;
    const statuses = await Promise.all(
      ["route-a", "route-b", "route-c", "route-d"].map((id) =>
        new Promise<number>((resolve, reject) => {
          const child = spawn(process.execPath, [
            "--import", "tsx", "--input-type=module", "--eval", script, path, id,
          ], { cwd: process.cwd(), stdio: "ignore" });
          child.once("error", reject);
          child.once("exit", (code) => resolve(code ?? -1));
        })
      ),
    );

    expect(statuses).toEqual([0, 0, 0, 0]);
    const persisted = JSON.parse(await readFile(path, "utf8")) as {
      readonly routes: readonly { readonly id: string }[];
    };
    expect(new Set(persisted.routes.map(({ id }) => id))).toEqual(
      new Set(["route-a", "route-b", "route-c", "route-d"]),
    );
  }, 15_000);

  it("does not let a live OS lease be treated as a stale route lock by another process", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const path = join(root, "state.json");
    const ready = join(root, "holder.ready");
    const release = join(root, "holder.release");
    const module = pathToFileURL(
      join(process.cwd(), "src", "browser", "persistence", "persistent-profile-lease.ts"),
    ).href;
    const routeStateModule = pathToFileURL(
      join(process.cwd(), "src", "network", "live-network-route-state-store.ts"),
    ).href;
    const holderScript = `
      import { writeFile, access } from "node:fs/promises";
      import { acquireFileLease } from ${JSON.stringify(module)};
      import { LIVE_NETWORK_ROUTE_STATE_LEASE_SECRET } from ${JSON.stringify(routeStateModule)};
      const [resource, readyPath, releasePath] = process.argv.slice(1);
      const lease = await acquireFileLease(resource, {
        busyError: "HOLDER_BUSY",
        endpointSecret: LIVE_NETWORK_ROUTE_STATE_LEASE_SECRET,
        waitMilliseconds: 5_000,
      });
      await writeFile(readyPath, "ready", "utf8");
      while (true) {
        try { await access(releasePath); break; } catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
      }
      await lease.release();
    `;
    const child = spawn(process.execPath, [
      "--import", "tsx", "--input-type=module", "--eval", holderScript,
      path, ready, release,
    ], { cwd: process.cwd(), stdio: "ignore" });
    const exited = new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? -1));
    });
    await waitForFile(ready);

    const store = new LiveNetworkRouteStateStore(path);
    const pendingSave = store.save([{
      id: "route-a",
      fingerprint: "route-a",
      kind: "PROXY",
      state: "COOLDOWN",
      cooldownUntil: "2026-09-04T15:00:00.000Z",
      failureCount: 1,
    }]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    await writeFile(release, "release", "utf8");
    await expect(pendingSave).resolves.toBeUndefined();
    await expect(exited).resolves.toBe(0);
    await expect(readFile(path, "utf8")).resolves.toContain("route-a");
  }, 15_000);

  it("keeps a blacklist written by another process while owner verification is paused", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const path = join(root, "state.json");
    const verifyStarted = join(root, "verify.started");
    const releaseVerify = join(root, "verify.release");
    const childStarted = join(root, "child.started");
    const childDone = join(root, "child.done");
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const fingerprint = route.fingerprint();
    const oldOwner: LiveNetworkRouteOwnerState = {
      workerId: 1,
      leaseId: "old-lease",
      adsPowerProfileId: "old-profile",
      processId: process.pid,
      phase: "BOUND",
    };
    const store = new LiveNetworkRouteStateStore(path);
    await store.save([{
      id: route.id,
      fingerprint,
      kind: route.kind,
      state: "IN_USE",
      cooldownUntil: null,
      failureCount: 0,
    }], new Map([[fingerprint, oldOwner]]));
    const module = pathToFileURL(
      join(process.cwd(), "src", "network", "live-network-route-state-store.ts"),
    ).href;
    const childScript = `
      import { writeFile } from "node:fs/promises";
      import { LiveNetworkRouteStateStore } from ${JSON.stringify(module)};
      const [statePath, startedPath, donePath] = process.argv.slice(1);
      const childStore = new LiveNetworkRouteStateStore(statePath);
      await writeFile(startedPath, "started", "utf8");
      await childStore.save([{
        id: ${JSON.stringify(route.id)},
        fingerprint: ${JSON.stringify(fingerprint)},
        kind: "DIRECT",
        state: "DISABLED",
        cooldownUntil: null,
        failureCount: 4,
      }]);
      await writeFile(donePath, "done", "utf8");
    `;
    let child: ChildProcess | undefined;
    let exited: Promise<number> | undefined;
    try {
      const restoring = store.restore([route], async () => {
        await writeFile(verifyStarted, "started", "utf8");
        while (true) {
          try { await access(releaseVerify); break; } catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
        }
        return "CLOSED";
      });
      await waitForFile(verifyStarted);
      child = spawn(process.execPath, [
        "--import", "tsx", "--input-type=module", "--eval", childScript,
        path, childStarted, childDone,
      ], { cwd: process.cwd(), stdio: "ignore" });
      exited = childExit(child);
      await waitForFile(childStarted);
      await expect(access(childDone)).rejects.toMatchObject({ code: "ENOENT" });

      await writeFile(releaseVerify, "release", "utf8");
      await expect(restoring).resolves.toEqual([
        expect.objectContaining({ state: "AVAILABLE" }),
      ]);
      await expect(exited).resolves.toBe(0);
      await expect(access(childDone)).resolves.toBeUndefined();
      await expect(store.load()).resolves.toEqual([
        expect.objectContaining({ state: "DISABLED", cooldownUntil: null }),
      ]);
    } finally {
      await writeFile(releaseVerify, "release", "utf8").catch(() => undefined);
      if (child !== undefined && exited !== undefined) {
        await terminateAndWait(child, exited);
      }
    }
  }, 15_000);

  it("keeps a newly bound owner written while owner verification is paused", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const path = join(root, "state.json");
    const verifyStarted = join(root, "verify.started");
    const releaseVerify = join(root, "verify.release");
    const childStarted = join(root, "child.started");
    const childDone = join(root, "child.done");
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const fingerprint = route.fingerprint();
    const store = new LiveNetworkRouteStateStore(path);
    await store.save([{
      id: route.id,
      fingerprint,
      kind: route.kind,
      state: "IN_USE",
      cooldownUntil: null,
      failureCount: 0,
    }], new Map([[fingerprint, {
      workerId: 1,
      leaseId: "old-lease",
      adsPowerProfileId: "old-profile",
      phase: "BOUND" as const,
    }]]));
    const module = pathToFileURL(
      join(process.cwd(), "src", "network", "live-network-route-state-store.ts"),
    ).href;
    const childScript = `
      import { writeFile } from "node:fs/promises";
      import { LiveNetworkRouteStateStore } from ${JSON.stringify(module)};
      const [statePath, startedPath, donePath] = process.argv.slice(1);
      const childStore = new LiveNetworkRouteStateStore(statePath);
      await writeFile(startedPath, "started", "utf8");
      await childStore.save([{
        id: ${JSON.stringify(route.id)},
        fingerprint: ${JSON.stringify(fingerprint)},
        kind: "DIRECT",
        state: "IN_USE",
        cooldownUntil: null,
        failureCount: 1,
      }], new Map([[${JSON.stringify(fingerprint)}, {
        workerId: 2,
        leaseId: "new-lease",
        adsPowerProfileId: "new-profile",
        phase: "BOUND",
      }]]));
      await writeFile(donePath, "done", "utf8");
    `;
    let child: ChildProcess | undefined;
    let exited: Promise<number> | undefined;
    try {
      const restoring = store.restore([route], async () => {
        await writeFile(verifyStarted, "started", "utf8");
        while (true) {
          try { await access(releaseVerify); break; } catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
        }
        return "CLOSED";
      });
      await waitForFile(verifyStarted);
      child = spawn(process.execPath, [
        "--import", "tsx", "--input-type=module", "--eval", childScript,
        path, childStarted, childDone,
      ], { cwd: process.cwd(), stdio: "ignore" });
      exited = childExit(child);
      await waitForFile(childStarted);
      await expect(access(childDone)).rejects.toMatchObject({ code: "ENOENT" });

      await writeFile(releaseVerify, "release", "utf8");
      await expect(restoring).resolves.toEqual([
        expect.objectContaining({ state: "AVAILABLE" }),
      ]);
      await expect(exited).resolves.toBe(0);
      await expect(access(childDone)).resolves.toBeUndefined();
      const persisted = await store.load();
      expect(persisted[0]).toMatchObject({ state: "IN_USE" });
      expect(JSON.parse(await readFile(path, "utf8")).routes[0]).toMatchObject({
        state: "IN_USE",
        owner: { leaseId: "new-lease", adsPowerProfileId: "new-profile" },
      });
    } finally {
      await writeFile(releaseVerify, "release", "utf8").catch(() => undefined);
      if (child !== undefined && exited !== undefined) {
        await terminateAndWait(child, exited);
      }
    }
  }, 15_000);

  it("fails closed when reservation process liveness is unknown", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const store = new LiveNetworkRouteStateStore(join(root, "state.json"));
    await store.save([{
      id: route.id,
      fingerprint: route.fingerprint(),
      kind: route.kind,
      state: "IN_USE",
      cooldownUntil: null,
      failureCount: 0,
    }], new Map([[route.fingerprint(), {
      workerId: 1,
      leaseId: "lease-reserving",
      processId: 42,
      phase: "RESERVING" as const,
    }]]));

    await expect(store.restore([route], undefined, {
      processOwnerAlive: () => { throw Object.assign(new Error("permission"), { code: "EPERM" }); },
    })).resolves.toEqual([
      expect.objectContaining({ state: "IN_USE" }),
    ]);
  });

  it("persists IN_USE and its RESERVING owner in one route acquire transaction", async () => {
    const root = await mkdtemp(join(tmpdir(), "cita-route-state-"));
    roots.push(root);
    const path = join(root, "state.json");
    const route = createLiveNetworkRoutes([], { includeDirect: true })[0]!;
    const store = new LiveNetworkRouteStateStore(path);
    const pool = new LiveNetworkRoutePool([route], {
      onStateChange: (snapshots, owners) => store.save(snapshots, owners),
      leaseIdFactory: () => "reservation-lease",
    });

    const lease = await pool.acquire({
      workerId: 3,
      processId: process.pid,
      phase: "RESERVING",
    });
    expect(lease).toMatchObject({
      leaseId: "reservation-lease",
      route: { id: "DIRECT" },
    });
    await expect(store.load()).resolves.toEqual([
      expect.objectContaining({ state: "IN_USE" }),
    ]);
    expect(JSON.parse(await readFile(path, "utf8")).routes[0]).toMatchObject({
      state: "IN_USE",
      owner: {
        workerId: 3,
        leaseId: "reservation-lease",
        processId: process.pid,
        phase: "RESERVING",
      },
    });

    await pool.release(lease!, "NO_COOLDOWN");
  });
});

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      await access(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`TEST_FILE_NOT_READY:${path}`);
}

function childExit(child: ChildProcess): Promise<number> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? -1));
  });
}

async function terminateAndWait(
  child: ChildProcess,
  exited: Promise<number>,
): Promise<void> {
  if (child.exitCode === null) child.kill();
  await Promise.race([
    exited.catch(() => -1),
    new Promise<number>((resolve) => setTimeout(() => resolve(-1), 5_000)),
  ]);
  if (child.exitCode === null) {
    child.kill();
    await Promise.race([
      exited.catch(() => -1),
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 1_000)),
    ]);
  }
  if (child.exitCode === null) {
    throw new Error("TEST_CHILD_NOT_TERMINATED");
  }
}
