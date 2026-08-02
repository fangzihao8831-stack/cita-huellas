import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { createPreparedLiveCaseRunner } from "../../src/app/live-case-runner.js";
import { ErrorKind, PageState, type BookingCase } from "../../src/domain/index.js";

describe("prepared live case runner", () => {
  it.each([
    "CONFIRMATION_PARSE_FAILED",
    "RECEIPT_SAVE_FAILED",
  ] as const)("keeps post-submit %s as ACTION_REQUIRED without classifying it as a retry", async (reason) => {
    let stopOperatorWait!: () => void;
    const operatorStopped = new Promise<void>((resolve) => {
      stopOperatorWait = resolve;
    });
    const waitUntilOperatorStops = vi.fn(() => operatorStopped);
    const close = vi.fn(async () => undefined);
    const readRunErrorKind = vi.fn(async () => null);
    const hasCompletedReceipt = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const executor = {
      run: vi.fn(async (options) => {
        const runtime = await options.runtimeFactory?.({
          environment: options.environment ?? {},
          workspaceRoot: "C:\\workspace",
        });
        expect(options.waitForActionRequiredOperatorStop).toBe(true);
        await runtime?.waitUntilOperatorStops?.();
        options.writeLine?.(JSON.stringify({
          phase: "PRODUCTION_RUN",
          outcome: "ACTION_REQUIRED",
          reason,
          runId: "run-post-submit",
          submitted: true,
        }));
        return 0;
      }),
    };
    const runner = createPreparedLiveCaseRunner({
      executor,
      runtime: {
        create: vi.fn(async () => ({
          run: vi.fn(),
          waitUntilOperatorStops,
          close,
        })),
      },
      repositories: {
        readCase: vi.fn(async () => ({ caseId: "case-a" } as BookingCase)),
        readRunErrorKind,
        hasCompletedReceipt,
      },
    });

    const running = runner.run({
      preparedCase: preparedCaseFixture(),
      inspectionHoldMs: 0,
    });
    await vi.waitFor(() => expect(waitUntilOperatorStops).toHaveBeenCalledOnce());
    expect(close).not.toHaveBeenCalled();
    stopOperatorWait();

    await expect(running).resolves.toEqual({
      exitCode: 0,
      outcome: "ACTION_REQUIRED",
    });

    expect(waitUntilOperatorStops).toHaveBeenCalledOnce();
    expect(hasCompletedReceipt).toHaveBeenCalledOnce();
    expect(readRunErrorKind).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(["RESOLVES", "REJECTS"] as const)(
    "awaits one shared abort close operation when cleanup $case",
    async (closeOutcome) => {
      const abort = new AbortController();
      let finishClose!: () => void;
      let failClose!: (error: Error) => void;
      const closePending = new Promise<void>((resolve, reject) => {
        finishClose = resolve;
        failClose = reject;
      });
      const close = vi.fn(() => closePending);
      const publish = vi.fn();
      const flush = vi.fn(async () => undefined);
      const drainBooked = vi.fn(async () => undefined);
      let runtimeCreated!: () => void;
      const created = new Promise<void>((resolve) => {
        runtimeCreated = resolve;
      });
      const runner = createPreparedLiveCaseRunner({
        executor: {
          run: vi.fn(async (options) => {
            await options.runtimeFactory?.({
              environment: options.environment ?? {},
              workspaceRoot: "C:\\workspace",
            });
            runtimeCreated();
            await new Promise<void>((resolve) => {
              if (abort.signal.aborted) resolve();
              else abort.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
            options.writeLine?.(JSON.stringify({
              phase: "PRODUCTION_RUN",
              reason: "FAILED",
            }));
            return 0;
          }),
        },
        runtime: {
          create: vi.fn(async () => ({ run: vi.fn(), close })),
        },
        repositories: {
          readCase: vi.fn(async () => null),
          readRunErrorKind: vi.fn(async () => null),
          hasCompletedReceipt: vi.fn(async () => false),
        },
        notifications: {
          publish,
          observe: vi.fn(async () => undefined),
          flush,
          drainBooked,
        },
      });

      const running = runner.run({
        preparedCase: preparedCaseFixture(),
        signal: abort.signal,
      });
      await created;
      abort.abort();
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      let settled = false;
      void running.finally(() => {
        settled = true;
      }).catch(() => undefined);
      await Promise.resolve();
      expect(settled).toBe(false);

      if (closeOutcome === "RESOLVES") {
        finishClose();
        await expect(running).resolves.toMatchObject({ outcome: "OTHER_FAILURE" });
      } else {
        failClose(new Error("runtime close failed"));
        await expect(running).rejects.toThrow("runtime close failed");
      }
      expect(close).toHaveBeenCalledOnce();
      expect(publish).toHaveBeenLastCalledWith({ kind: "RUN_ENDED" });
      expect(flush).toHaveBeenCalledOnce();
      expect(drainBooked).toHaveBeenCalledTimes(2);
    },
  );

  it("carries a selected stop point through the same start executor and keeps action-required browser ownership there", async () => {
    const close = vi.fn(async () => undefined);
    const hasCompletedReceipt = vi.fn(async () => true);
    const executor = {
      run: vi.fn(async (options) => {
        expect(options.environment).toMatchObject({
          CITA_RUN_UNTIL: "REVIEW",
        });
        expect(options.waitForActionRequiredOperatorStop).toBe(true);
        await options.runtimeFactory?.({
          environment: options.environment ?? {},
          workspaceRoot: "C:\\workspace",
        });
        options.writeLine?.(JSON.stringify({
          phase: "PRODUCTION_RUN",
          reason: "RUN_UNTIL_STOP",
          runId: "run-stop",
        }));
        return 0;
      }),
    };
    const runner = createPreparedLiveCaseRunner({
      executor,
      runtime: {
        create: vi.fn(async () => ({
          run: vi.fn(),
          close,
        })),
      },
      repositories: {
        readCase: vi.fn(async () => ({ caseId: "case-a" } as BookingCase)),
        readRunErrorKind: vi.fn(async () => null),
        hasCompletedReceipt,
      },
    });

    await expect(runner.run({
      preparedCase: preparedCaseFixture(),
      runUntil: "REVIEW",
    })).resolves.toMatchObject({ outcome: "RUN_UNTIL_STOPPED" });

    expect(executor.run).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("maps a no-slots production result and owns repository, notification, and runtime cleanup", async () => {
    const runtimeClose = vi.fn(async () => undefined);
    const runtime = {
      run: vi.fn(),
      close: runtimeClose,
    };
    const discardUnclaimedForCase = vi.fn(async () => undefined);
    const publish = vi.fn();
    const flush = vi.fn(async () => undefined);
    const drainBooked = vi.fn(async () => undefined);
    const state = {
      caseId: "case-a",
      nextRunAt: "2030-01-02T03:04:05.000Z",
    } as BookingCase;
    const executor = {
      run: vi.fn(async (options) => {
        await options.runtimeFactory?.({
          environment: options.environment ?? {},
          workspaceRoot: "C:\\workspace",
        });
        options.writeLine?.("diagnostic");
        options.writeLine?.(JSON.stringify({
          phase: "PRODUCTION_RUN",
          reason: "NO_SLOTS",
          runId: "run-a",
        }));
        return 0;
      }),
    };
    const runner = createPreparedLiveCaseRunner({
      executor,
      runtime: {
        create: vi.fn(async () => runtime),
      },
      repositories: {
        readCase: vi.fn(async () => state),
        readRunErrorKind: vi.fn(async () => null),
        discardUnclaimedForCase,
        hasCompletedReceipt: vi.fn(async () => false),
      },
      notifications: {
        publish,
        observe: vi.fn(async () => undefined),
        flush,
        drainBooked,
      },
    });
    const output: string[] = [];

    const result = await runner.run({
      preparedCase: {
        caseId: "case-a",
        interactionEventUri: "file:///interaction.json",
        bookingCaseUri: "file:///cases.json",
        bookingCaseKeyPath: "C:\\keys\\booking.key",
        bookingKey: Buffer.alloc(32, 1).toString("base64"),
      },
      baseEnvironment: { ORIGINAL: "kept" },
      route: {
        kind: "DIRECT",
        environment: (environment) => ({ ...environment, ROUTED: "yes" }),
      },
      signal: new AbortController().signal,
      writeLine: (line) => output.push(line),
    });

    expect(result).toEqual({
      exitCode: 0,
      outcome: "NO_SLOTS",
      nextEligibleAt: Date.parse("2030-01-02T03:04:05.000Z"),
    });
    expect(executor.run).toHaveBeenCalledWith(expect.objectContaining({
      environment: expect.objectContaining({
        ORIGINAL: "kept",
        ROUTED: "yes",
        LIVE_ACCEPTANCE: "YES",
        BOOKING_CASE_ID: "case-a",
        BOOKING_CASE_KEY_REF: pathToFileURL("C:\\keys\\booking.key").href,
        INTERACTION_PROVIDER_URI: "file:///interaction.json",
      }),
    }));
    const executorEnvironment = executor.run.mock.calls[0]?.[0].environment;
    expect(executorEnvironment).not.toHaveProperty("CAPTCHA_MODEL_EVAL_DIR");
    expect(output).toEqual([
      "diagnostic",
      expect.stringContaining("\"reason\":\"NO_SLOTS\""),
    ]);
    expect(discardUnclaimedForCase).toHaveBeenCalledOnce();
    expect(runtimeClose).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledWith({
      kind: "PAGE_STATE",
      state: PageState.NO_SLOTS,
    });
    expect(publish).toHaveBeenLastCalledWith({ kind: "RUN_ENDED" });
    expect(flush).toHaveBeenCalledOnce();
    expect(drainBooked).toHaveBeenCalledTimes(2);
  });

  it("passes through an explicitly configured captcha model directory", async () => {
    const executor = {
      run: vi.fn(async (options) => {
        options.writeLine?.(JSON.stringify({
          phase: "PRODUCTION_RUN",
          reason: "FAILED",
        }));
        return 0;
      }),
    };
    const runner = createPreparedLiveCaseRunner({
      executor,
      runtime: {
        create: vi.fn(async () => ({
          run: vi.fn(),
          close: vi.fn(async () => undefined),
        })),
      },
      repositories: {
        readCase: vi.fn(async () => null),
        readRunErrorKind: vi.fn(async () => null),
        hasCompletedReceipt: vi.fn(async () => false),
      },
    });

    await runner.run({
      preparedCase: preparedCaseFixture(),
      baseEnvironment: {
        CAPTCHA_MODEL_EVAL_DIR: "C:\\models\\explicit",
      },
    });

    expect(executor.run).toHaveBeenCalledWith(expect.objectContaining({
      environment: expect.objectContaining({
        CAPTCHA_MODEL_EVAL_DIR: "C:\\models\\explicit",
      }),
    }));
  });

  it("leaves runtime cleanup with the executor when it owns the runtime", async () => {
    const close = vi.fn(async () => {
      throw new Error("close failed");
    });
    const runtime = { run: vi.fn(), close };
    const executor = {
      run: vi.fn(async (options) => {
        const created = await options.runtimeFactory?.({
          environment: options.environment ?? {},
          workspaceRoot: "C:\\workspace",
        });
        expect(created).toBe(runtime);
        try {
          await created?.close();
        } catch {
          options.writeLine?.(JSON.stringify({
            phase: "PRODUCTION_RUNTIME",
          }));
          return 1;
        }
        return 0;
      }),
    };
    const publish = vi.fn();
    const runner = createPreparedLiveCaseRunner({
      executor,
      runtime: { create: vi.fn(async () => runtime) },
      repositories: {
        readCase: vi.fn(async () => null),
        readRunErrorKind: vi.fn(async () => null),
        hasCompletedReceipt: vi.fn(async () => false),
      },
      notifications: {
        publish,
        observe: vi.fn(async () => undefined),
        flush: vi.fn(async () => undefined),
        drainBooked: vi.fn(async () => undefined),
      },
    });

    const result = await runner.run({
      preparedCase: preparedCaseFixture(),
      runtimeOwnership: "EXECUTOR",
      trackCaseState: false,
    });

    expect(result).toEqual({
      exitCode: 1,
      outcome: "CONFIGURATION_INVALID",
    });
    expect(close).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenLastCalledWith({ kind: "RUN_ENDED" });
  });

  it("publishes a load failure when a tracked batch result has no run error", async () => {
    const publish = vi.fn();
    const runner = createPreparedLiveCaseRunner({
      executor: {
        run: vi.fn(async (options) => {
          await options.runtimeFactory?.({
            environment: options.environment ?? {},
            workspaceRoot: "C:\\workspace",
          });
          options.writeLine?.(JSON.stringify({
            phase: "PRODUCTION_RUN",
            reason: "FAILED",
          }));
          return 0;
        }),
      },
      runtime: {
        create: vi.fn(async () => ({
          run: vi.fn(),
          close: vi.fn(async () => undefined),
        })),
      },
      repositories: {
        readCase: vi.fn(async () => null),
        readRunErrorKind: vi.fn(async () => null),
        hasCompletedReceipt: vi.fn(async () => false),
      },
      notifications: {
        publish,
        observe: vi.fn(async () => undefined),
        flush: vi.fn(async () => undefined),
        drainBooked: vi.fn(async () => undefined),
      },
    });

    await expect(runner.run({
      preparedCase: preparedCaseFixture(),
    })).resolves.toMatchObject({ outcome: "OTHER_FAILURE" });

    expect(publish).toHaveBeenCalledWith({ kind: "LOAD_FAILED" });
  });

  it("maps an existing appointment to a paused batch result", async () => {
    const publish = vi.fn();
    const readRunErrorKind = vi.fn(async () => ErrorKind.EXISTING_APPOINTMENT);
    const runner = createPreparedLiveCaseRunner({
      executor: {
        run: vi.fn(async (options) => {
          await options.runtimeFactory?.({
            environment: options.environment ?? {},
            workspaceRoot: "C:\\workspace",
          });
          options.writeLine?.(JSON.stringify({
            phase: "PRODUCTION_RUN",
            reason: "EXISTING_APPOINTMENT_DETECTED",
            runId: "run-existing-appointment",
          }));
          return 0;
        }),
      },
      runtime: {
        create: vi.fn(async () => ({
          run: vi.fn(),
          close: vi.fn(async () => undefined),
        })),
      },
      repositories: {
        readCase: vi.fn(async () => ({ caseId: "case-a" } as BookingCase)),
        readRunErrorKind,
        hasCompletedReceipt: vi.fn(async () => false),
      },
      notifications: {
        publish,
        observe: vi.fn(async () => undefined),
        flush: vi.fn(async () => undefined),
        drainBooked: vi.fn(async () => undefined),
      },
    });

    await expect(runner.run({
      preparedCase: preparedCaseFixture(),
    })).resolves.toMatchObject({ outcome: "EXISTING_APPOINTMENT" });

    expect(readRunErrorKind).toHaveBeenCalledWith("run-existing-appointment");
    expect(publish).toHaveBeenCalledWith({ kind: "TICK" });
  });
});

function preparedCaseFixture() {
  return {
    caseId: "case-a",
    interactionEventUri: "file:///interaction.json",
    bookingCaseUri: "file:///cases.json",
    bookingCaseKeyPath: "C:\\keys\\booking.key",
    bookingKey: Buffer.alloc(32, 1).toString("base64"),
  };
}
