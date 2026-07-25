import { describe, expect, it } from "vitest";

import { PageState } from "../../src/domain/index.js";
import {
  BrowserStatusReporter,
  type BrowserStatusMessage,
} from "../../src/notifications/browser-status-reporter.js";

function text(message: BrowserStatusMessage | null): string | null {
  return message?.text ?? null;
}

describe("BrowserStatusReporter", () => {
  it("reports the real browser journey and ignores repeated page observations", () => {
    const reporter = new BrowserStatusReporter({
      stuckSeconds: 30,
      repeatSeconds: 300,
    });

    expect(text(reporter.observe({ kind: "SITE_OPENED", at: 0 }))).toBe(
      "浏览器已进入预约网站",
    );
    expect(
      text(
        reporter.observe({
          kind: "PAGE_STATE",
          state: PageState.PROVINCE,
          at: 1_000,
        }),
      ),
    ).toBe("当前进入：选择省份页面");
    expect(
      reporter.observe({
        kind: "PAGE_STATE",
        state: PageState.PROVINCE,
        at: 2_000,
      }),
    ).toBeNull();

    expect(
      text(
        reporter.observe({
          kind: "PAGE_STATE",
          state: PageState.NO_SLOTS,
          at: 3_000,
        }),
      ),
    ).toBe("当前没有可预约时间，等待下一轮");
    expect(
      text(
        reporter.observe({
          kind: "PAGE_STATE",
          state: PageState.SLOT,
          at: 4_000,
        }),
      ),
    ).toBe("发现可预约时间，正在继续预约");
    expect(
      text(
        reporter.observe({
          kind: "PAGE_STATE",
          state: PageState.CONFIRMATION,
          at: 5_000,
        }),
      ),
    ).toBe("已经进入确认页面，正在获取预约回执");
    expect(
      text(
        reporter.observe({
          kind: "PAGE_STATE",
          state: PageState.RECEIPT,
          at: 6_000,
        }),
      ),
    ).toBe("已经进入回执页面，正在保存预约回执");
    expect(text(reporter.observe({ kind: "RUN_ENDED", at: 7_000 }))).toBe(
      "本轮浏览器运行结束",
    );
    expect(reporter.observe({ kind: "RUN_ENDED", at: 8_000 })).toBeNull();
  });

  it("classifies HTTP and browser failures without exposing raw details", () => {
    const reporter = new BrowserStatusReporter({
      stuckSeconds: 30,
      repeatSeconds: 300,
    });

    expect(
      text(reporter.observe({ kind: "HTTP_STATUS", status: 403, at: 0 })),
    ).toBe("网站拒绝访问：HTTP 403");
    expect(
      text(reporter.observe({ kind: "LOAD_FAILED", at: 1_000 })),
    ).toBe("预约网站加载失败");
    expect(
      text(
        reporter.observe({
          kind: "NETWORK_TIMEOUT",
          route: "DIRECT",
          at: 2_000,
        }),
      ),
    ).toBe("浏览器连接超时，正在重新进入");
    expect(
      text(
        reporter.observe({
          kind: "NETWORK_TIMEOUT",
          route: "PROXY",
          at: 3_000,
        }),
      ),
    ).toBe("代理连接超时，正在重新进入");
    expect(
      text(reporter.observe({ kind: "HTTP_STATUS", status: 503, at: 4_000 })),
    ).toBe("预约网站当前不可用：HTTP 503");
    expect(
      text(reporter.observe({ kind: "SITE_UNAVAILABLE", at: 304_000 })),
    ).toBe("预约网站当前不可用");

    const allOutput = [
      reporter.observe({ kind: "HTTP_STATUS", status: 403, at: 601_000 }),
      reporter.observe({ kind: "LOAD_FAILED", at: 602_000 }),
    ]
      .map(text)
      .join(" ");
    expect(allOutput).not.toMatch(
      /[?&=]|NIE|correo|email|tel[eé]fono|预约号|https?:\/\//i,
    );
  });

  it("deduplicates each failure class for repeatSeconds", () => {
    const reporter = new BrowserStatusReporter({
      stuckSeconds: 30,
      repeatSeconds: 60,
    });

    expect(
      reporter.observe({ kind: "HTTP_STATUS", status: 403, at: 0 }),
    ).not.toBeNull();
    expect(
      reporter.observe({ kind: "HTTP_STATUS", status: 401, at: 59_999 }),
    ).toBeNull();
    expect(
      reporter.observe({ kind: "HTTP_STATUS", status: 403, at: 60_000 }),
    ).not.toBeNull();

    expect(
      reporter.observe({ kind: "NETWORK_TIMEOUT", route: "DIRECT", at: 61_000 }),
    ).not.toBeNull();
    expect(
      reporter.observe({ kind: "NETWORK_TIMEOUT", route: "DIRECT", at: 62_000 }),
    ).toBeNull();
    expect(
      reporter.observe({ kind: "NETWORK_TIMEOUT", route: "PROXY", at: 63_000 }),
    ).not.toBeNull();
  });

  it("reports one stuck message and one recovery when the page advances", () => {
    const reporter = new BrowserStatusReporter({
      stuckSeconds: 30,
      repeatSeconds: 300,
    });

    reporter.observe({
      kind: "PAGE_STATE",
      state: PageState.OFFICE,
      at: 10_000,
    });
    expect(reporter.observe({ kind: "TICK", at: 39_999 })).toBeNull();
    expect(text(reporter.observe({ kind: "TICK", at: 40_000 }))).toBe(
      "浏览器卡在：选择办公室页面，超过30秒没有变化",
    );
    expect(reporter.observe({ kind: "TICK", at: 80_000 })).toBeNull();

    expect(
      text(
        reporter.observe({
          kind: "PAGE_STATE",
          state: PageState.CONTACT,
          at: 81_000,
        }),
      ),
    ).toBe("浏览器已经恢复，当前进入：联系信息页面");
    expect(
      reporter.observe({
        kind: "PAGE_STATE",
        state: PageState.CONTACT,
        at: 82_000,
      }),
    ).toBeNull();
  });

  it("reports an unknown page becoming stuck and explicit same-page recovery", () => {
    const reporter = new BrowserStatusReporter({
      stuckSeconds: 5,
      repeatSeconds: 60,
    });

    expect(
      text(
        reporter.observe({
          kind: "PAGE_STATE",
          state: PageState.UNKNOWN_PAGE,
          at: 0,
        }),
      ),
    ).toBe("无法识别当前页面");
    expect(text(reporter.observe({ kind: "TICK", at: 5_000 }))).toBe(
      "浏览器卡在：未知页面，超过5秒没有变化",
    );
    expect(text(reporter.observe({ kind: "RECOVERED", at: 6_000 }))).toBe(
      "浏览器已经恢复，继续处理：未知页面",
    );
    expect(reporter.observe({ kind: "RECOVERED", at: 7_000 })).toBeNull();
  });

  it("does not call a no-slots waiting page stuck", () => {
    const reporter = new BrowserStatusReporter({
      stuckSeconds: 5,
      repeatSeconds: 60,
    });

    reporter.observe({
      kind: "PAGE_STATE",
      state: PageState.NO_AVAILABILITY,
      at: 0,
    });
    expect(reporter.observe({ kind: "TICK", at: 60_000 })).toBeNull();
  });

  it("reports recovery once after an observable browser failure", () => {
    const reporter = new BrowserStatusReporter({
      stuckSeconds: 30,
      repeatSeconds: 300,
    });

    reporter.observe({
      kind: "PAGE_STATE",
      state: PageState.PROCEDURE,
      at: 0,
    });
    reporter.observe({ kind: "LOAD_FAILED", at: 1_000 });

    expect(
      text(
        reporter.observe({
          kind: "PAGE_STATE",
          state: PageState.INFORMATION,
          at: 2_000,
        }),
      ),
    ).toBe("浏览器已经恢复，当前进入：预约说明页面");
    expect(reporter.observe({ kind: "RECOVERED", at: 3_000 })).toBeNull();
  });
});
