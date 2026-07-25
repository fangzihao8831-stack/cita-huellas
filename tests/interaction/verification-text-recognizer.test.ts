import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import {
  VerificationTextRecognizerError,
  recognizeVerificationText,
  type VerificationModelProcess,
  type VerificationModelSpawn,
} from "../../src/interaction/index.js";

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02,
]);

describe("recognizeVerificationText", () => {
  it("uses the model venv Python, sends the PNG through stdin and returns both passes", async () => {
    const process = fakeProcess();
    const spawn = vi.fn<VerificationModelSpawn>(() => process.child);
    const log = vi.fn();
    const promise = recognizeVerificationText(PNG, {
      modelEvalDir: String.raw`C:\Users\fangz\Downloads\captcha_model_eval`,
      fileExists: () => true,
      spawn,
      log,
    });

    await new Promise<void>((resolve) => process.child.stdin.once("finish", resolve));
    expect(Buffer.concat(process.stdinChunks)).toEqual(PNG);
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[0]).toBe(
      String.raw`C:\Users\fangz\Downloads\captcha_model_eval\.venv\Scripts\python.exe`,
    );
    expect(spawn.mock.calls[0]?.[1]).toEqual([
      expect.stringMatching(/scripts[\\/]recognize-verification\.py$/),
    ]);
    expect(spawn.mock.calls[0]?.[2]).toMatchObject({
      cwd: String.raw`C:\Users\fangz\Downloads\captcha_model_eval`,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    process.stderr.end("[verification-model] received_png_bytes=10");
    process.stdout.end(JSON.stringify({
      selected: { text: "5hfm8", confidence: 0.996938 },
      selected_pass: "raw",
      raw: { text: "5hfm8", confidence: 0.996938 },
      "stretch_1.15": { text: "5hfm8", confidence: 0.99452 },
      accepted: true,
      review: false,
    }));
    process.emitter.emit("close", 0, null);

    await expect(promise).resolves.toEqual({
      answer: "5hfm8",
      confidence: 0.996938,
      selectedPass: "raw",
      raw: { text: "5hfm8", confidence: 0.996938 },
      "stretch_1.15": { text: "5hfm8", confidence: 0.99452 },
      accepted: true,
      review: false,
    });
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("raw=5hfm8 confidence=0.996938"),
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("stretch_1.15=5hfm8 confidence=0.99452"),
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("accepted=true review=false"),
    );
    expect(log).toHaveBeenCalledWith(
      "[verification-model] received_png_bytes=10",
    );
  });

  it("keeps a disagreement as an unaccepted review result", async () => {
    const process = fakeProcess();
    const promise = recognizeVerificationText(PNG, {
      modelEvalDir: "MODEL",
      fileExists: () => true,
      spawn: () => process.child,
      log: () => undefined,
    });
    process.stdout.end(JSON.stringify({
      selected: { text: "abc12", confidence: 0.91 },
      selected_pass: "raw",
      raw: { text: "abc12", confidence: 0.91 },
      "stretch_1.15": { text: "abc13", confidence: 0.92 },
      accepted: false,
      review: true,
    }));
    process.emitter.emit("close", 0, null);

    await expect(promise).resolves.toMatchObject({
      answer: "abc12",
      accepted: false,
      review: true,
    });
  });

  it("reports a missing configured model directory before starting Python", async () => {
    const spawn = vi.fn<VerificationModelSpawn>();
    await expect(
      recognizeVerificationText(PNG, {
        modelEvalDir: "missing-model",
        fileExists: () => false,
        spawn,
      }),
    ).rejects.toMatchObject({
      code: "MODEL_DIR_INVALID",
    } satisfies Partial<VerificationTextRecognizerError>);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reports model process and malformed output failures specifically", async () => {
    const failed = fakeProcess();
    const failedPromise = recognizeVerificationText(PNG, {
      modelEvalDir: "MODEL",
      fileExists: () => true,
      spawn: () => failed.child,
      log: () => undefined,
    });
    failed.stderr.end("model boom");
    failed.emitter.emit("close", 2, null);
    await expect(failedPromise).rejects.toMatchObject({
      code: "MODEL_FAILED",
    } satisfies Partial<VerificationTextRecognizerError>);

    const malformed = fakeProcess();
    const malformedPromise = recognizeVerificationText(PNG, {
      modelEvalDir: "MODEL",
      fileExists: () => true,
      spawn: () => malformed.child,
      log: () => undefined,
    });
    malformed.stdout.end("{}");
    malformed.emitter.emit("close", 0, null);
    await expect(malformedPromise).rejects.toMatchObject({
      code: "MODEL_OUTPUT_INVALID",
    } satisfies Partial<VerificationTextRecognizerError>);
  });
});

function fakeProcess(): {
  readonly child: VerificationModelProcess;
  readonly stdinChunks: Buffer[];
  readonly emitter: EventEmitter;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
} {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinChunks: Buffer[] = [];
  stdin.on("data", (chunk: Buffer) => stdinChunks.push(Buffer.from(chunk)));
  return {
    child: Object.assign(emitter, {
      stdin,
      stdout,
      stderr,
      kill: vi.fn(() => true),
    }) as VerificationModelProcess,
    stdinChunks,
    emitter,
    stdout,
    stderr,
  };
}
