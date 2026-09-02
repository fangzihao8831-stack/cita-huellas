import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  discoverAdsPowerEndpoint,
  resolveAdsPowerLocalApiPath,
  validateAdsPowerEndpoint,
} from "../../../src/browser/adspower/adspower-endpoint.js";

describe("AdsPower local API endpoint discovery", () => {
  it("reads the endpoint from APPDATA and removes only the trailing slash", async () => {
    const root = await mkdtemp(join(tmpdir(), "adspower-endpoint-"));
    const path = resolveAdsPowerLocalApiPath({ APPDATA: root });
    await mkdir(join(root, "adspower_global", "cwd_global", "source"), {
      recursive: true,
    });
    await writeFile(path, "\nhttp://127.0.0.1:61234///\n", "utf8");

    await expect(discoverAdsPowerEndpoint({ env: { APPDATA: root } }))
      .resolves.toBe("http://127.0.0.1:61234");
  });

  it("does not bake a port into the discovered path", () => {
    expect(resolveAdsPowerLocalApiPath({ APPDATA: "C:\\fixture" }))
      .toBe("C:\\fixture\\adspower_global\\cwd_global\\source\\local_api");
  });

  it("rejects missing, malformed, credential-bearing, or unsafe endpoints", async () => {
    await expect(discoverAdsPowerEndpoint({
      env: { APPDATA: "C:\\missing" },
    })).rejects.toThrow("ADSPOWER_ENDPOINT_UNAVAILABLE");
    expect(() => validateAdsPowerEndpoint("not a URL"))
      .toThrow("ADSPOWER_ENDPOINT_INVALID");
    expect(() => validateAdsPowerEndpoint("http://user:pass@127.0.0.1:1"))
      .toThrow("ADSPOWER_ENDPOINT_INVALID");
    expect(() => validateAdsPowerEndpoint("file:///tmp/local_api"))
      .toThrow("ADSPOWER_ENDPOINT_INVALID");
  });
});
