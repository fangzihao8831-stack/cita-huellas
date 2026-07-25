import { PageState } from "../domain/index.js";

export interface BrowserStatusReporterOptions {
  /** Seconds without a page change before the browser is considered stuck. */
  readonly stuckSeconds?: number;
  /** Seconds during which another failure of the same class is suppressed. */
  readonly repeatSeconds?: number;
}

type TimedEvent = {
  /** Unix time in milliseconds. Date.now() is used when omitted. */
  readonly at?: number;
};

export type BrowserStatusEvent =
  | (TimedEvent & { readonly kind: "SITE_OPENED" })
  | (TimedEvent & {
      readonly kind: "PAGE_STATE";
      readonly state: PageState;
    })
  | (TimedEvent & {
      readonly kind: "HTTP_STATUS";
      readonly status: number;
    })
  | (TimedEvent & { readonly kind: "LOAD_FAILED" })
  | (TimedEvent & {
      readonly kind: "NETWORK_TIMEOUT";
      readonly route: "DIRECT" | "PROXY";
    })
  | (TimedEvent & { readonly kind: "SITE_UNAVAILABLE" })
  | (TimedEvent & { readonly kind: "RECOVERED" })
  | (TimedEvent & { readonly kind: "TICK" })
  | (TimedEvent & { readonly kind: "RUN_ENDED" });

export type BrowserStatusCode =
  | "SITE_OPENED"
  | "PAGE_CHANGED"
  | "NO_SLOTS"
  | "SLOT_FOUND"
  | "CONFIRMATION"
  | "RECEIPT"
  | "UNKNOWN_PAGE"
  | "ACCESS_DENIED"
  | "LOAD_FAILED"
  | "NETWORK_TIMEOUT"
  | "PROXY_TIMEOUT"
  | "SITE_UNAVAILABLE"
  | "STUCK"
  | "RECOVERED"
  | "RUN_ENDED";

export interface BrowserStatusMessage {
  readonly code: BrowserStatusCode;
  readonly severity: "INFO" | "SUCCESS" | "WARNING" | "ERROR";
  readonly text: string;
  readonly observedAt: number;
}

type ProblemClass =
  | "ACCESS_DENIED"
  | "LOAD_FAILED"
  | "NETWORK_TIMEOUT"
  | "PROXY_TIMEOUT"
  | "SITE_UNAVAILABLE";

interface PageMessage {
  readonly code: BrowserStatusCode;
  readonly severity: BrowserStatusMessage["severity"];
  readonly text: string;
}

const DEFAULT_STUCK_SECONDS = 30;
const DEFAULT_REPEAT_SECONDS = 300;

function intervalSeconds(
  value: number | undefined,
  fallback: number,
  minimum: number,
): number {
  const seconds = value ?? fallback;
  if (!Number.isFinite(seconds) || seconds < minimum) {
    throw new RangeError("Invalid browser status interval");
  }
  return seconds;
}

function pageLabel(state: PageState): string {
  switch (state) {
    case PageState.PROVINCE:
      return "选择省份页面";
    case PageState.PROCEDURE:
      return "选择手续页面";
    case PageState.INFORMATION:
      return "预约说明页面";
    case PageState.ACCESS_BRANCH:
      return "预约入口页面";
    case PageState.IDENTITY:
      return "身份信息页面";
    case PageState.OPTIONS:
      return "预约选项页面";
    case PageState.OFFICE:
      return "选择办公室页面";
    case PageState.CONTACT:
      return "联系信息页面";
    case PageState.SLOT:
      return "选择预约时间页面";
    case PageState.REVIEW:
      return "预约信息确认页面";
    case PageState.SUBMITTING:
      return "预约提交页面";
    case PageState.CONFIRMED:
    case PageState.CONFIRMATION:
      return "预约确认页面";
    case PageState.RECEIPT:
      return "预约回执页面";
    case PageState.NO_SLOTS:
    case PageState.NO_AVAILABILITY:
      return "暂无预约页面";
    case PageState.INTERACTION_GATE:
    case PageState.INTERACTION_REQUIRED:
      return "网站验证页面";
    case PageState.BLOCKED:
      return "拒绝访问页面";
    case PageState.SITE_ERROR:
      return "网站异常页面";
    case PageState.UNKNOWN:
    case PageState.UNKNOWN_PAGE:
    case PageState.AMBIGUOUS_PAGE:
      return "未知页面";
  }
}

function pageMessage(state: PageState): PageMessage {
  switch (state) {
    case PageState.NO_SLOTS:
    case PageState.NO_AVAILABILITY:
      return {
        code: "NO_SLOTS",
        severity: "INFO",
        text: "当前没有可预约时间，等待下一轮",
      };
    case PageState.SLOT:
      return {
        code: "SLOT_FOUND",
        severity: "SUCCESS",
        text: "发现可预约时间，正在继续预约",
      };
    case PageState.CONFIRMED:
    case PageState.CONFIRMATION:
      return {
        code: "CONFIRMATION",
        severity: "SUCCESS",
        text: "已经进入确认页面，正在获取预约回执",
      };
    case PageState.RECEIPT:
      return {
        code: "RECEIPT",
        severity: "SUCCESS",
        text: "已经进入回执页面，正在保存预约回执",
      };
    case PageState.UNKNOWN:
    case PageState.UNKNOWN_PAGE:
    case PageState.AMBIGUOUS_PAGE:
      return {
        code: "UNKNOWN_PAGE",
        severity: "WARNING",
        text: "无法识别当前页面",
      };
    case PageState.BLOCKED:
      return {
        code: "ACCESS_DENIED",
        severity: "ERROR",
        text: "网站拒绝访问",
      };
    case PageState.SITE_ERROR:
      return {
        code: "SITE_UNAVAILABLE",
        severity: "ERROR",
        text: "预约网站当前不可用",
      };
    case PageState.PROVINCE:
    case PageState.PROCEDURE:
    case PageState.INFORMATION:
    case PageState.ACCESS_BRANCH:
    case PageState.IDENTITY:
    case PageState.OPTIONS:
    case PageState.OFFICE:
    case PageState.CONTACT:
    case PageState.REVIEW:
    case PageState.SUBMITTING:
    case PageState.INTERACTION_GATE:
    case PageState.INTERACTION_REQUIRED:
      return {
        code: "PAGE_CHANGED",
        severity: "INFO",
        text: `当前进入：${pageLabel(state)}`,
      };
  }
}

function isWaitingPage(state: PageState): boolean {
  return state === PageState.NO_SLOTS || state === PageState.NO_AVAILABILITY;
}

/**
 * Turns browser observations into privacy-safe, human-readable status messages.
 *
 * This class does not perform I/O. Call `observe` for page changes and browser
 * failures, call it with `TICK` on a timer, and send only non-null results to
 * the live-status webhook.
 */
export class BrowserStatusReporter {
  readonly #stuckMs: number;
  readonly #repeatMs: number;
  readonly #lastProblemAt = new Map<ProblemClass, number>();

  #currentPage: PageState | null = null;
  #pageEnteredAt = 0;
  #stuck = false;
  #activeProblem = false;
  #lastVisibleKey: string | null = null;

  public constructor(options: BrowserStatusReporterOptions = {}) {
    this.#stuckMs =
      intervalSeconds(options.stuckSeconds, DEFAULT_STUCK_SECONDS, 1) * 1_000;
    this.#repeatMs =
      intervalSeconds(options.repeatSeconds, DEFAULT_REPEAT_SECONDS, 0) * 1_000;
  }

  public observe(event: BrowserStatusEvent): BrowserStatusMessage | null {
    const at =
      event.at === undefined || !Number.isFinite(event.at)
        ? Date.now()
        : event.at;

    switch (event.kind) {
      case "SITE_OPENED":
        return this.#siteOpened(at);
      case "PAGE_STATE":
        return this.#pageObserved(event.state, at);
      case "HTTP_STATUS":
        return this.#httpObserved(event.status, at);
      case "LOAD_FAILED":
        return this.#problem(
          "LOAD_FAILED",
          "预约网站加载失败",
          at,
        );
      case "NETWORK_TIMEOUT":
        return event.route === "PROXY"
          ? this.#problem(
              "PROXY_TIMEOUT",
              "代理连接超时，正在重新进入",
              at,
            )
          : this.#problem(
              "NETWORK_TIMEOUT",
              "浏览器连接超时，正在重新进入",
              at,
            );
      case "SITE_UNAVAILABLE":
        return this.#problem(
          "SITE_UNAVAILABLE",
          "预约网站当前不可用",
          at,
        );
      case "RECOVERED":
        return this.#recovered(at);
      case "TICK":
        return this.#tick(at);
      case "RUN_ENDED":
        return this.#runEnded(at);
    }
  }

  #siteOpened(at: number): BrowserStatusMessage | null {
    if (this.#stuck || this.#activeProblem) {
      this.#clearProblem(at);
      this.#lastVisibleKey = "RECOVERED:SITE_OPENED";
      return this.#message(
        "RECOVERED",
        "SUCCESS",
        "浏览器已经恢复，已重新进入预约网站",
        at,
      );
    }
    if (this.#lastVisibleKey === "SITE_OPENED") return null;

    this.#currentPage = null;
    this.#pageEnteredAt = at;
    this.#lastVisibleKey = "SITE_OPENED";
    return this.#message(
      "SITE_OPENED",
      "INFO",
      "浏览器已进入预约网站",
      at,
    );
  }

  #pageObserved(state: PageState, at: number): BrowserStatusMessage | null {
    if (state === PageState.BLOCKED) {
      this.#recordPage(state, at);
      return this.#problem("ACCESS_DENIED", "网站拒绝访问", at);
    }
    if (state === PageState.SITE_ERROR) {
      this.#recordPage(state, at);
      return this.#problem(
        "SITE_UNAVAILABLE",
        "预约网站当前不可用",
        at,
      );
    }

    const changed = this.#currentPage !== state;
    if (!changed) return this.#tick(at);

    const recovering = this.#stuck || this.#activeProblem;
    this.#recordPage(state, at);
    if (recovering) {
      this.#clearProblem(at);
      this.#lastVisibleKey = `RECOVERED:PAGE:${state}`;
      return this.#message(
        "RECOVERED",
        "SUCCESS",
        `浏览器已经恢复，当前进入：${pageLabel(state)}`,
        at,
      );
    }

    const page = pageMessage(state);
    this.#lastVisibleKey = `PAGE:${state}`;
    return this.#message(page.code, page.severity, page.text, at);
  }

  #httpObserved(status: number, at: number): BrowserStatusMessage | null {
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      return this.#problem("LOAD_FAILED", "预约网站加载失败", at);
    }
    if (status >= 200 && status < 400) {
      if (this.#stuck || this.#activeProblem) return this.#recovered(at);
      if (this.#lastVisibleKey === null) return this.#siteOpened(at);
      return null;
    }
    if (status === 401 || status === 403 || status === 429) {
      return this.#problem(
        "ACCESS_DENIED",
        `网站拒绝访问：HTTP ${status}`,
        at,
      );
    }
    if (status >= 500) {
      return this.#problem(
        "SITE_UNAVAILABLE",
        `预约网站当前不可用：HTTP ${status}`,
        at,
      );
    }
    if (status >= 400) {
      return this.#problem(
        "LOAD_FAILED",
        `预约网站加载失败：HTTP ${status}`,
        at,
      );
    }
    return null;
  }

  #problem(
    problem: ProblemClass,
    text: string,
    at: number,
  ): BrowserStatusMessage | null {
    this.#activeProblem = true;
    this.#stuck = false;
    const previous = this.#lastProblemAt.get(problem);
    if (previous !== undefined && at - previous < this.#repeatMs) return null;

    this.#lastProblemAt.set(problem, at);
    this.#lastVisibleKey = `PROBLEM:${problem}`;
    const code: BrowserStatusCode = problem;
    return this.#message(code, "ERROR", text, at);
  }

  #tick(at: number): BrowserStatusMessage | null {
    if (
      this.#currentPage === null ||
      this.#stuck ||
      this.#activeProblem ||
      isWaitingPage(this.#currentPage) ||
      at - this.#pageEnteredAt < this.#stuckMs
    ) {
      return null;
    }

    this.#stuck = true;
    this.#lastVisibleKey = `STUCK:${this.#currentPage}`;
    const seconds = this.#stuckMs / 1_000;
    return this.#message(
      "STUCK",
      "WARNING",
      `浏览器卡在：${pageLabel(this.#currentPage)}，超过${seconds}秒没有变化`,
      at,
    );
  }

  #recovered(at: number): BrowserStatusMessage | null {
    if (!this.#stuck && !this.#activeProblem) return null;

    const current = this.#currentPage;
    this.#clearProblem(at);
    this.#lastVisibleKey = `RECOVERED:${current ?? "RUNNING"}`;
    return this.#message(
      "RECOVERED",
      "SUCCESS",
      current === null
        ? "浏览器已经恢复，继续运行"
        : `浏览器已经恢复，继续处理：${pageLabel(current)}`,
      at,
    );
  }

  #runEnded(at: number): BrowserStatusMessage | null {
    if (this.#lastVisibleKey === "RUN_ENDED") return null;

    this.#currentPage = null;
    this.#pageEnteredAt = at;
    this.#stuck = false;
    this.#activeProblem = false;
    this.#lastVisibleKey = "RUN_ENDED";
    return this.#message(
      "RUN_ENDED",
      "INFO",
      "本轮浏览器运行结束",
      at,
    );
  }

  #recordPage(state: PageState, at: number): void {
    if (this.#currentPage !== state) {
      this.#currentPage = state;
      this.#pageEnteredAt = at;
    }
  }

  #clearProblem(at: number): void {
    this.#stuck = false;
    this.#activeProblem = false;
    this.#pageEnteredAt = at;
  }

  #message(
    code: BrowserStatusCode,
    severity: BrowserStatusMessage["severity"],
    text: string,
    observedAt: number,
  ): BrowserStatusMessage {
    return { code, severity, text, observedAt };
  }
}
