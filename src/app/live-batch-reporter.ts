import { createHash } from "node:crypto";

import type { LiveBatchEvent } from "../batch/live-batch-coordinator.js";

export type LiveOutputFormat = "human" | "json";

export interface LiveBatchCompletion {
  readonly stopped: boolean;
  readonly confirmedCount: number;
  readonly remainingCount: number;
  readonly totalEnabled: number;
  readonly selectedNew: number;
  readonly excludedByCaseLimit: number;
  readonly recovery: number;
  readonly remainingSelected: number;
  readonly routesExhausted: boolean;
  readonly routes: readonly unknown[];
}

export interface LiveBatchReporter {
  readonly format: LiveOutputFormat;
  batchEvent(event: LiveBatchEvent): void;
  profileSelected(event: LiveBatchProfileSelectedEvent): void;
  profileSelectionLogFailed(): void;
  structuredLine(line: string): void;
  complete(value: LiveBatchCompletion): void;
  failed(reason: string): void;
}

export interface LiveBatchProfileSelectedEvent {
  readonly workerId: number;
  readonly applicantId: string;
  readonly routeId: string;
  readonly proxyPort: number | null;
  readonly exitIp: string;
  readonly exitIpHash: string;
  readonly logicalProfileId: string;
  readonly adsPowerProfileId: string;
  readonly profileAction: "CREATED" | "REUSED";
  readonly preflightExitIpHash: string;
  readonly browserExitSamples: readonly string[];
  readonly browserExitStable: true;
  readonly mappingIdentitySource: "browser";
}

export function createLiveBatchReporter(options: {
  readonly environment: NodeJS.ProcessEnv;
  readonly isTTY: boolean;
  readonly writeOutput: (line: string) => void;
  readonly writeError: (line: string) => void;
}): LiveBatchReporter {
  const format = configuredLiveOutputFormat(
    options.environment.CITA_OUTPUT_FORMAT,
    options.isTTY,
  );
  const writeJson = (
    destination: (line: string) => void,
    value: Readonly<Record<string, unknown>>,
  ) => destination(JSON.stringify(value));
  return {
    format,
    batchEvent: (event) => {
      if (format === "json") {
        writeJson(options.writeOutput, {
          schemaVersion: 1,
          phase: "BATCH_RUN",
          event: event.type,
          worker: event.workerId,
          ...(event.applicantId === undefined
            ? {}
            : { applicant: shortFingerprint(event.applicantId) }),
          ...(event.routeId === undefined ? {} : { route: event.routeId }),
          ...(event.outcome === undefined ? {} : { outcome: event.outcome }),
          ...(event.cleanupUncertain === true ? { cleanupUncertain: true } : {}),
          ...(event.cleanupFailure === undefined
            ? {}
            : { cleanupFailure: safeCleanupFailure(event.cleanupFailure) }),
        });
        return;
      }
      options.writeOutput(humanBatchEvent(event));
    },
    profileSelected: (event) => {
      if (format === "json") {
        writeJson(options.writeOutput, {
          schemaVersion: 1,
          phase: "BATCH_RUN",
          event: "PROFILE_SELECTED",
          worker: event.workerId,
          applicant: shortFingerprint(event.applicantId),
          route: event.routeId,
          proxyPort: event.proxyPort,
          exitIp: event.exitIp,
          exitIpHash: event.exitIpHash,
          logicalProfileId: event.logicalProfileId,
          adsPowerProfileId: event.adsPowerProfileId,
          profileAction: event.profileAction,
          preflightExitIpHash: event.preflightExitIpHash,
          browserExitSamples: event.browserExitSamples,
          browserExitStable: event.browserExitStable,
          mappingIdentitySource: event.mappingIdentitySource,
        });
        return;
      }
      const route = event.proxyPort === null
        ? event.routeId
        : `${event.routeId}（端口 ${event.proxyPort}）`;
      const action = event.profileAction === "CREATED" ? "新建" : "复用";
      options.writeOutput(
        `出口 IP ${event.exitIp}；IP Hash ${event.exitIpHash}；浏览器身份已连续确认 ${event.browserExitSamples.length} 次；预检 Hash ${event.preflightExitIpHash}；路线 ${route}；逻辑 Profile ${event.logicalProfileId}；AdsPower Profile ${event.adsPowerProfileId}；profileAction ${event.profileAction}（${action}）。`,
      );
    },
    profileSelectionLogFailed: () => {
      if (format === "json") {
        writeJson(options.writeError, {
          schemaVersion: 1,
          phase: "BATCH_RUN",
          event: "PROFILE_SELECTION_LOG_FAILED",
        });
        return;
      }
      options.writeError("Profile 选择日志输出失败，预约流程已继续。");
    },
    structuredLine: (line) => {
      if (format === "json") {
        options.writeOutput(line);
        return;
      }
      options.writeOutput(humanStructuredLine(line));
    },
    complete: (value) => {
      if (format === "json") {
        writeJson(options.writeOutput, {
          schemaVersion: 1,
          phase: "BATCH_COMPLETE",
          ...value,
        });
        return;
      }
      options.writeOutput(
        `运行结束：已启用 ${value.totalEnabled} 人，本次选择新申请 ${value.selectedNew} 人、安全恢复 ${value.recovery} 人；已确认 ${value.confirmedCount} 项，本次剩余 ${value.remainingSelected} 项，数量限制未选 ${value.excludedByCaseLimit} 人。`,
      );
    },
    failed: (reason) => {
      if (format === "json") {
        writeJson(options.writeError, {
          schemaVersion: 1,
          phase: "BATCH_FAILED",
          reason,
        });
        return;
      }
      options.writeError("运行失败，请检查本机配置后重试。");
    },
  };
}

export function configuredLiveOutputFormat(
  value: string | undefined,
  isTTY: boolean,
): LiveOutputFormat {
  if (value === undefined) return isTTY ? "human" : "json";
  if (value === "human" || value === "json") return value;
  throw new Error("CITA_OUTPUT_FORMAT_INVALID");
}

function humanBatchEvent(event: LiveBatchEvent): string {
  switch (event.type) {
    case "ATTEMPT_STARTED":
      return "正在尝试预约。";
    case "ATTEMPT_FINISHED": {
      const message = event.outcome === "CONFIRMED"
        ? "预约已确认。"
        : event.outcome === "STOPPED_AT_CHECKPOINT"
        ? "已在选择的步骤停止。"
        : event.outcome === "NO_SLOTS"
        ? "暂时没有可预约时段。"
        : event.outcome === "SHADOW_BAN"
        ? "身份已自动轮换，稍后将继续预约。"
        : event.outcome === "PROXY_NO_RESPONSE"
        ? "代理连接失败，关键网页资源未加载，已切换下一条路线。"
        : "本次尝试未完成，稍后会继续。";
      return event.cleanupUncertain === true
        ? `${message}清理待确认。`
        : event.cleanupFailure === undefined
          ? message
          : `${message}清理重试已恢复。`;
    }
    case "APPLICANT_DISABLED":
      return "已完成一项预约。";
    case "APPLICANT_DISABLE_FAILED":
      return "预约已确认，正在等待本机状态更新。";
    case "WAITING_FOR_ROUTE":
      return "正在等待可用网络。";
    case "WORKER_CLEANUP_RETRY":
      return "正在重试清理，此工作线程暂停接收新任务。";
    case "WORKER_CLEANUP_RECOVERED":
      return "清理已确认完成，此工作线程可以继续接收任务。";
    case "STOPPED":
      return "运行已停止。";
  }
}

function safeCleanupFailure(value: string): string {
  return /^[A-Z0-9_]+$/.test(value) ? value : "CLEANUP_FAILED";
}

function humanStructuredLine(line: string): string {
  try {
    const value = JSON.parse(line) as {
      readonly phase?: unknown;
      readonly event?: unknown;
    };
    if (value.phase === "NAVIGATION_STATE") {
      return "预约页面状态已更新。";
    }
    if (
      value.phase === "BATCH_RUN" &&
      value.event === "INSPECTION_HOLD"
    ) {
      return "调试查看等待已启用。";
    }
  } catch {
    // Human output never echoes untrusted structured output.
  }
  return "运行状态已更新。";
}

function shortFingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}
