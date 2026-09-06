import { describe, expect, it } from "vitest";

import {
  createLiveBatchReporter,
} from "../../src/app/live-batch-reporter.js";

describe("live batch reporter", () => {
  it.each([
    ["WORKER_CLEANUP_RETRY", "正在重试清理，此工作线程暂停接收新任务。"],
    ["WORKER_CLEANUP_RECOVERED", "清理已确认完成，此工作线程可以继续接收任务。"],
  ] as const)("reports %s in human mode", (type, message) => {
    const output: string[] = [];
    const reporter = createLiveBatchReporter({
      environment: {},
      isTTY: true,
      writeOutput: (line) => output.push(line),
      writeError: () => undefined,
    });
    reporter.batchEvent({
      type,
      workerId: 1,
      applicantId: "private-applicant",
      cleanupFailure: "private error details",
    });
    expect(output).toEqual([message]);
  });

  it("uses concise redacted Chinese messages on an interactive terminal", () => {
    const output: string[] = [];
    const errors: string[] = [];
    const reporter = createLiveBatchReporter({
      environment: {},
      isTTY: true,
      writeOutput: (line) => output.push(line),
      writeError: (line) => errors.push(line),
    });

    reporter.batchEvent({
      type: "ATTEMPT_STARTED",
      workerId: 2,
      applicantId: "PERSON Name person@example.test X0000000A",
      routeId: "http://user:password@proxy.example.test:8080",
    });
    reporter.structuredLine(JSON.stringify({
      schemaVersion: 1,
      phase: "NAVIGATION_STATE",
      path: "https://secret.example.test/?token=credential",
      rawError: "browser exploded at https://secret.example.test",
    }));
    reporter.batchEvent({
      type: "ATTEMPT_FINISHED",
      workerId: 2,
      outcome: "PROXY_NO_RESPONSE",
    });
    reporter.batchEvent({
      type: "ATTEMPT_FINISHED",
      workerId: 2,
      outcome: "SHADOW_BAN",
      cleanupUncertain: true,
      cleanupFailure: "PROFILE_DELETE_FAILED",
    });
    reporter.complete({
      stopped: false,
      confirmedCount: 1,
      remainingCount: 2,
      totalEnabled: 7,
      selectedNew: 3,
      excludedByCaseLimit: 4,
      recovery: 1,
      remainingSelected: 2,
      routesExhausted: false,
      routes: ["http://user:password@proxy.example.test:8080"],
    });
    reporter.failed(
      "RAW_ERROR person@example.test https://secret.example.test password",
    );

    expect(reporter.format).toBe("human");
    expect(output).toEqual([
      "正在尝试预约。",
      "预约页面状态已更新。",
      "代理连接失败，关键网页资源未加载，已切换下一条路线。",
      "身份已自动轮换，稍后将继续预约。清理待确认。",
      "运行结束：已启用 7 人，本次选择新申请 3 人、安全恢复 1 人；已确认 1 项，本次剩余 2 项，数量限制未选 4 人。",
    ]);
    expect(errors).toEqual(["运行失败，请检查本机配置后重试。"]);
    expect([...output, ...errors].join("\n")).not.toMatch(
      /PERSON|person@example|X0000000A|user:password|secret\.example|RAW_ERROR|credential/,
    );
  });

  it("shows a fixed recovery message for a cleanup warning without uncertainty", () => {
    const output: string[] = [];
    const reporter = createLiveBatchReporter({
      environment: {},
      isTTY: true,
      writeOutput: (line) => output.push(line),
      writeError: () => undefined,
    });

    reporter.batchEvent({
      type: "ATTEMPT_FINISHED",
      workerId: 1,
      applicantId: "private-applicant",
      outcome: "SHADOW_BAN",
      cleanupFailure: "SMS_PENDING_CLEANUP_FAILED",
    });

    expect(output).toEqual(["身份已自动轮换，稍后将继续预约。清理重试已恢复。"]);
    expect(output.join("\n")).not.toContain("SMS_PENDING_CLEANUP_FAILED");
  });

  it("preserves exact structured JSON output outside an interactive terminal", () => {
    const output: string[] = [];
    const errors: string[] = [];
    const reporter = createLiveBatchReporter({
      environment: {},
      isTTY: false,
      writeOutput: (line) => output.push(line),
      writeError: (line) => errors.push(line),
    });
    const navigationLine =
      '{"schemaVersion":1,"phase":"NAVIGATION_STATE","state":"FORM"}';

    reporter.batchEvent({
      type: "ATTEMPT_FINISHED",
      workerId: 3,
      applicantId: "A",
      routeId: "direct",
      outcome: "NO_SLOTS",
    });
    reporter.batchEvent({
      type: "ATTEMPT_FINISHED",
      workerId: 3,
      applicantId: "A",
      routeId: "direct",
      outcome: "SHADOW_BAN",
      cleanupUncertain: true,
      cleanupFailure: "PROFILE_DELETE_FAILED",
    });
    reporter.profileSelected({
      workerId: 3,
      applicantId: "A",
      routeId: "PROXY_30",
      proxyPort: 10029,
      exitIp: "83.58.125.236",
      exitIpHash: `sha256:${"a".repeat(64)}`,
      logicalProfileId: `profile-${"b".repeat(64)}`,
      adsPowerProfileId: "k-remote-123",
      profileAction: "CREATED",
      preflightExitIpHash: `sha256:${"e".repeat(64)}`,
      browserExitSamples: ["83.58.125.236", "83.58.125.236", "83.58.125.236"],
      browserExitStable: true,
      mappingIdentitySource: "browser",
    });
    reporter.structuredLine(navigationLine);
    reporter.complete({
      stopped: false,
      confirmedCount: 1,
      remainingCount: 2,
      totalEnabled: 7,
      selectedNew: 3,
      excludedByCaseLimit: 4,
      recovery: 1,
      remainingSelected: 2,
      routesExhausted: false,
      routes: [],
    });
    reporter.failed("LIVE_NETWORK_ROUTE_REQUIRED");

    expect(reporter.format).toBe("json");
    expect(output).toEqual([
      '{"schemaVersion":1,"phase":"BATCH_RUN","event":"ATTEMPT_FINISHED","worker":3,"applicant":"559aead08264","route":"direct","outcome":"NO_SLOTS"}',
      '{"schemaVersion":1,"phase":"BATCH_RUN","event":"ATTEMPT_FINISHED","worker":3,"applicant":"559aead08264","route":"direct","outcome":"SHADOW_BAN","cleanupUncertain":true,"cleanupFailure":"PROFILE_DELETE_FAILED"}',
      `{"schemaVersion":1,"phase":"BATCH_RUN","event":"PROFILE_SELECTED","worker":3,"applicant":"559aead08264","route":"PROXY_30","proxyPort":10029,"exitIp":"83.58.125.236","exitIpHash":"sha256:${"a".repeat(64)}","logicalProfileId":"profile-${"b".repeat(64)}","adsPowerProfileId":"k-remote-123","profileAction":"CREATED","preflightExitIpHash":"sha256:${"e".repeat(64)}","browserExitSamples":["83.58.125.236","83.58.125.236","83.58.125.236"],"browserExitStable":true,"mappingIdentitySource":"browser"}`,
      navigationLine,
      '{"schemaVersion":1,"phase":"BATCH_COMPLETE","stopped":false,"confirmedCount":1,"remainingCount":2,"totalEnabled":7,"selectedNew":3,"excludedByCaseLimit":4,"recovery":1,"remainingSelected":2,"routesExhausted":false,"routes":[]}',
    ]);
    expect(errors).toEqual([
      '{"schemaVersion":1,"phase":"BATCH_FAILED","reason":"LIVE_NETWORK_ROUTE_REQUIRED"}',
    ]);
  });

  it("prints a useful profile selection in human mode without proxy credentials", () => {
    const output: string[] = [];
    const reporter = createLiveBatchReporter({
      environment: { CITA_OUTPUT_FORMAT: "human" },
      isTTY: true,
      writeOutput: (line) => output.push(line),
      writeError: () => undefined,
    });

    reporter.profileSelected({
      workerId: 1,
      applicantId: "private-applicant",
      routeId: "DIRECT",
      proxyPort: null,
      exitIp: "139.47.126.82",
      exitIpHash: `sha256:${"c".repeat(64)}`,
      logicalProfileId: `profile-${"d".repeat(64)}`,
      adsPowerProfileId: "k-remote-456",
      profileAction: "REUSED",
      preflightExitIpHash: `sha256:${"f".repeat(64)}`,
      browserExitSamples: ["139.47.126.82", "139.47.126.82", "139.47.126.82"],
      browserExitStable: true,
      mappingIdentitySource: "browser",
    });

    expect(output).toEqual([
      `出口 IP 139.47.126.82；IP Hash sha256:${"c".repeat(64)}；浏览器身份已连续确认 3 次；预检 Hash sha256:${"f".repeat(64)}；路线 DIRECT；逻辑 Profile profile-${"d".repeat(64)}；AdsPower Profile k-remote-456；profileAction REUSED（复用）。`,
    ]);
    expect(output.join("\n")).not.toContain("private-applicant");
  });

  it("reports a fixed local warning when profile selection logging fails", () => {
    const errors: string[] = [];
    const reporter = createLiveBatchReporter({
      environment: { CITA_OUTPUT_FORMAT: "json" },
      isTTY: false,
      writeOutput: () => undefined,
      writeError: (line) => errors.push(line),
    });

    reporter.profileSelectionLogFailed();

    expect(errors).toEqual([
      '{"schemaVersion":1,"phase":"BATCH_RUN","event":"PROFILE_SELECTION_LOG_FAILED"}',
    ]);
  });

  it("allows an explicit human or JSON override and rejects every other value", () => {
    const create = (value: string | undefined, isTTY: boolean) =>
      createLiveBatchReporter({
        environment: value === undefined ? {} : { CITA_OUTPUT_FORMAT: value },
        isTTY,
        writeOutput: () => undefined,
        writeError: () => undefined,
      });

    expect(create("human", false).format).toBe("human");
    expect(create("json", true).format).toBe("json");
    for (const value of ["", "Human", " human", "json ", "text"]) {
      expect(() => create(value, true), value).toThrowError(
        "CITA_OUTPUT_FORMAT_INVALID",
      );
    }
  });
});
