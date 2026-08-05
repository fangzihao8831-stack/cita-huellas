import { describe, expect, it, vi } from "vitest";

import {
  LatestLiveBrowserRetention,
  keepLiveBrowserOpen,
} from "../../src/app/live-browser-retention.js";

describe("live browser retention", () => {
  it("honors the documented key and the existing local compatibility key", () => {
    expect(keepLiveBrowserOpen({ CITA_LIVE_KEEP_BROWSER_OPEN: "1" })).toBe(true);
    expect(keepLiveBrowserOpen({ CITA_KEEP_BROWSER_OPEN: "1" })).toBe(true);
    expect(keepLiveBrowserOpen({ CITA_LIVE_KEEP_BROWSER_OPEN: "0" })).toBe(false);
    expect(keepLiveBrowserOpen({})).toBe(false);
  });

  it("keeps the newest finished browser and closes the previous one", async () => {
    const retention = new LatestLiveBrowserRetention();
    const first = { close: vi.fn(async () => undefined) };
    const second = { close: vi.fn(async () => undefined) };

    await retention.retain(first);
    expect(first.close).not.toHaveBeenCalled();

    await retention.retain(second);
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).not.toHaveBeenCalled();

    await retention.close();
    expect(second.close).toHaveBeenCalledOnce();
  });
});
