import { describe, expect, it } from "vitest";

import {
  parseAdsPowerProfileStatus,
  parseAdsPowerProfilePage,
} from "../../../src/browser/adspower/adspower-response-parsers.js";

describe("AdsPower response parsers", () => {
  it("requires ws.puppeteer when status is Active", () => {
    expect(() => parseAdsPowerProfileStatus("profile-1", {
      status: "Active",
    })).toThrow("CDP_URL_INVALID");
  });

  it("allows Inactive status without a CDP field", () => {
    expect(parseAdsPowerProfileStatus("profile-1", {
      status: "Inactive",
    })).toEqual({ profileId: "profile-1", status: "INACTIVE" });
  });

  it("accepts page_size and total_count from a real profile catalog response", () => {
    expect(parseAdsPowerProfilePage({
      list: [{
        profile_id: "profile-1",
        profile_no: "1",
        name: "",
        remark: "",
        group_id: "0",
        user_proxy_config: { proxy_soft: "no_proxy" },
      }],
      page: 1,
      page_size: 100,
      total_count: 1,
    }, 100)).toMatchObject({ total: 1, hasMore: false });
  });
});
