import { afterEach, describe, expect, it, vi } from "vitest";
import { AdsPowerTrashClient, requestAdsPowerTrashInPage } from "../../../src/browser/adspower/adspower-trash.js";

afterEach(() => vi.unstubAllGlobals());

describe("AdsPower authenticated trash requests", () => {
  it("does not export malformed response objects from the logged-in renderer", async () => {
    vi.stubGlobal("location", { origin: "https://app-global.adspower.net" });
    vi.stubGlobal("document", { cookie: "LOCAL_KEY_IN_WEBSITE=current-session" });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      code: 0, data: { list: [{ fbcc_user_id: { secret: "private" }, batch_id: "0" }] },
    })));
    await expect(requestAdsPowerTrashInPage({ operation: "find", profileId: "old", page: 1 }))
      .rejects.toThrow("ADSPOWER_TRASH_RESPONSE_INVALID");
  });

  it("rejects incomplete or duplicate rows instead of proving absence", async () => {
    for (const list of [
      [{ groupId: "0" }],
      [{ profileId: null, groupId: "0" }],
      [{ profileId: 123, groupId: "0" }],
      [{ profileId: "old", groupId: 0 }],
      [{ profileId: "old", groupId: "0" }, { profileId: "old", groupId: "0" }],
    ]) {
      const client = new AdsPowerTrashClient({ evaluate: async () => ({ http: 200, code: 0, list }) });
      await expect(client.findTrashedProfile("old")).rejects.toThrow("ADSPOWER_TRASH_RESPONSE_INVALID");
    }
  });

  it("uses the current cookie before stale local storage and sends a single form-encoded ID", async () => {
    vi.stubGlobal("location", { origin: "https://app-global.adspower.net" });
    vi.stubGlobal("document", { cookie: "LOCAL_KEY_IN_WEBSITE=current-session" });
    vi.stubGlobal("localStorage", { getItem: () => "stale-session" });
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ code: 0, data: {} })));
    vi.stubGlobal("fetch", fetcher);
    const result = await requestAdsPowerTrashInPage({ operation: "restore", profileId: "k1gta2gu", groupId: "0", page: 1 });
    expect(result.code).toBe(0);
    const [url, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api-global.adspower.net/fbcc/user/recovery-user");
    expect(options.headers).toMatchObject({ Cpl: "current-session" });
    const fields = new URLSearchParams(options.body as string);
    expect(fields.get("ids")).toBe("k1gta2gu");
    expect(fields.get("move_batch_id")).toBe("0");
    expect(JSON.stringify(result)).not.toContain("current-session");
  });

  it("refuses to use credentials on a non-AdsPower origin", async () => {
    vi.stubGlobal("location", { origin: "https://attacker.example" });
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await expect(requestAdsPowerTrashInPage({ operation: "find", profileId: "old", page: 1 }))
      .rejects.toThrow("ADSPOWER_TRASH_ORIGIN_INVALID");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not interpret auth failures or malformed data as missing", async () => {
    for (const value of [{ http: 200, code: 1001 }, { http: 200, code: 0 }, { http: 200, code: 0, list: [{}] }]) {
      const client = new AdsPowerTrashClient({ evaluate: async () => value });
      await expect(client.findTrashedProfile("old")).rejects.toThrow();
    }
  });

  it("only proves absence after exhausting all returned pages", async () => {
    const client = new AdsPowerTrashClient({ evaluate: async (input) => ({
      http: 200, code: 0,
      list: input.page === 1 ? Array.from({ length: 50 }, (_, i) => ({ profileId: `other${i}`, groupId: "0" })) : [],
    }) });
    await expect(client.findTrashedProfile("old")).resolves.toBeNull();
  });

  it("finds the original ID and group without exposing other profile fields", async () => {
    const client = new AdsPowerTrashClient({ evaluate: async () => ({ http: 200, code: 0,
      list: [{ profileId: "old", groupId: "7" }],
    }) });
    await expect(client.findTrashedProfile("old")).resolves.toEqual({ profileId: "old", groupId: "7" });
    await expect(client.restoreProfile("", "0")).rejects.toThrow();
    await expect(client.restoreProfile("old", "all")).rejects.toThrow();
  });
});
