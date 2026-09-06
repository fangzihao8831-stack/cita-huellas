import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  VerificationTextRecognizerError,
  recognizeVerificationText,
  type VerificationModelProcess,
  type VerificationModelSpawn,
} from "../../src/interaction/verification-text-recognizer.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const MAX_MODEL_INPUT_BYTES = 8 * 1024 * 1024;
const REPOSITORY_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const REPOSITORY_MODEL_DIR = join(
  REPOSITORY_ROOT,
  "tools",
  "captcha-model",
);
const REPOSITORY_MODEL_PYTHON = join(
  REPOSITORY_MODEL_DIR,
  ".venv",
  "Scripts",
  "python.exe",
);
const REPOSITORY_MODEL_SAMPLE = join(
  REPOSITORY_ROOT,
  "tests",
  "fixtures",
  "verification",
  "3rp8n.png",
);
const REPOSITORY_MODEL_SAMPLE_MANIFEST = join(
  REPOSITORY_ROOT,
  "tests",
  "fixtures",
  "verification",
  "manifest.json",
);
const REPOSITORY_MODEL_SCRIPT = join(
  REPOSITORY_ROOT,
  "scripts",
  "recognize-verification.py",
);
const REPOSITORY_MODEL_ONNX = join(
  REPOSITORY_MODEL_DIR,
  "model",
  "common.onnx",
);
const REPOSITORY_MODEL_CHARSET = join(
  REPOSITORY_MODEL_DIR,
  "model",
  "charset-beta.json",
);
const MODEL_RUNTIME_AVAILABLE =
  existsSync(REPOSITORY_MODEL_PYTHON) &&
  existsSync(REPOSITORY_MODEL_SAMPLE) &&
  existsSync(REPOSITORY_MODEL_ONNX) &&
  existsSync(REPOSITORY_MODEL_CHARSET);
const LABELED_SAMPLE = (JSON.parse(
  readFileSync(REPOSITORY_MODEL_SAMPLE_MANIFEST, "utf8"),
) as {
  readonly samples: readonly [{
    readonly file: string;
    readonly sha256: string;
    readonly expected: Readonly<Record<string, unknown>>;
  }];
}).samples[0];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("recognizeVerificationText", () => {
  it("keeps the verification sample with test fixtures", () => {
    expect(existsSync(REPOSITORY_MODEL_SAMPLE)).toBe(true);
    expect(LABELED_SAMPLE.file).toBe("3rp8n.png");
    expect(createHash("sha256")
      .update(readFileSync(REPOSITORY_MODEL_SAMPLE))
      .digest("hex")).toBe(LABELED_SAMPLE.sha256);
  });

  it("uses the repository model by default, sends the PNG through stdin and returns both passes", async () => {
    vi.stubEnv("CAPTCHA_MODEL_EVAL_DIR", "");
    const process = fakeProcess();
    const spawn = vi.fn<VerificationModelSpawn>(() => process.child);
    const log = vi.fn();
    const promise = recognizeVerificationText(PNG, {
      fileExists: () => true,
      spawn,
      log,
    });
    void promise.catch(() => undefined);

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(spawn).toHaveBeenCalledOnce();
    expect(Buffer.concat(process.stdinChunks)).toEqual(PNG);
    expect(spawn.mock.calls[0]?.[0]).toBe(
      join(REPOSITORY_MODEL_DIR, ".venv", "Scripts", "python.exe"),
    );
    expect(spawn.mock.calls[0]?.[1]).toEqual([
      "-I",
      "-B",
      expect.stringMatching(/scripts[\\/]recognize-verification\.py$/),
    ]);
    expect(spawn.mock.calls[0]?.[2]).toMatchObject({
      cwd: REPOSITORY_MODEL_DIR,
      env: {
        CAPTCHA_MODEL_EVAL_DIR: REPOSITORY_MODEL_DIR,
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONNOUSERSITE: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    process.stderr.end(
      `[verification-model] received_png_bytes=${PNG.length}`,
    );
    process.stdout.end(JSON.stringify({
      selected: { text: "5hfm8", confidence: 0.996938 },
      selected_pass: "raw",
      raw: { text: "5hfm8", confidence: 0.996938 },
      "stretch_1.15": { text: "5hfm8", confidence: 0.99452 },
      passes: {
        raw: { text: "5hfm8", confidence: 0.996938 },
        "stretch_0.95": { text: "5hfm8", confidence: 0.995 },
        "stretch_1.15": { text: "5hfm8", confidence: 0.99452 },
        invert: { text: "5hfm8", confidence: 0.993 },
        "content_x1.45": { text: "5hfm8", confidence: 0.992 },
      },
      consensus_support: 5,
      consensus_family_count: 4,
      valid_pass_count: 5,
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
      expect.stringContaining("raw_length=5 confidence=0.996938"),
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("stretch_1.15_length=5 confidence=0.99452"),
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("accepted=true review=false"),
    );
    expect(log).toHaveBeenCalledWith(
      `[verification-model] input_png_bytes=${PNG.length}`,
    );
  });

  it("never writes OCR text or model stderr into structured logs", async () => {
    const process = fakeProcess();
    const logs: string[] = [];
    const promise = recognizeVerificationText(PNG, {
      modelEvalDir: "MODEL",
      fileExists: () => true,
      spawn: () => process.child,
      log: (line) => logs.push(line),
    });
    process.stderr.end("stderr contains pii12 and private details");
    process.stdout.end(JSON.stringify({
      selected: { text: "pii12", confidence: 0.996 },
      selected_pass: "raw",
      raw: { text: "pii12", confidence: 0.996 },
      "stretch_1.15": { text: "pii12", confidence: 0.995 },
      passes: {
        raw: { text: "pii12", confidence: 0.996 },
        "stretch_0.95": { text: "pii12", confidence: 0.995 },
        "stretch_1.15": { text: "pii12", confidence: 0.995 },
        invert: { text: "pii12", confidence: 0.994 },
        "content_x1.45": { text: "pii12", confidence: 0.993 },
      },
      consensus_support: 5,
      consensus_family_count: 4,
      valid_pass_count: 5,
      accepted: true,
      review: false,
    }));
    process.emitter.emit("close", 0, null);

    await expect(promise).resolves.toMatchObject({ answer: "pii12" });
    const structured = logs.join("\n");
    expect(structured).not.toContain("pii12");
    expect(structured).not.toContain("private details");
    expect(structured).toContain("stderr_summary=present");
    expect(structured).toContain("selected_length=5");
  });

  it("can force the bundled model even when the process environment requests another directory", async () => {
    vi.stubEnv("CAPTCHA_MODEL_EVAL_DIR", "ENVIRONMENT-MODEL");
    const process = fakeProcess();
    const spawn = vi.fn<VerificationModelSpawn>(() => process.child);
    const promise = recognizeVerificationText(PNG, {
      allowEnvironmentModelOverride: false,
      fileExists: () => true,
      spawn,
      log: () => undefined,
    });
    void promise.catch(() => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(spawn.mock.calls[0]?.[0]).toBe(
      join(REPOSITORY_MODEL_DIR, ".venv", "Scripts", "python.exe"),
    );
    process.stdout.end("{}");
    process.emitter.emit("close", 0, null);
    await expect(promise).rejects.toBeInstanceOf(VerificationTextRecognizerError);
  });

  it("rejects malformed, oversized and over-dimension PNG input before spawning Python", async () => {
    const oversized = Buffer.alloc(MAX_MODEL_INPUT_BYTES + 1);
    PNG.copy(oversized);
    const invalidInputs = [
      Buffer.from("not a png"),
      oversized,
      pngWithDimensions(2_049, 1),
      pngWithDimensions(1, 2_049),
      pngWithDimensions(1_500, 1_500),
    ];
    const spawn = vi.fn<VerificationModelSpawn>();

    for (const input of invalidInputs) {
      await expect(
        recognizeVerificationText(input, {
          fileExists: () => true,
          spawn,
        }),
      ).rejects.toMatchObject({
        code: "MODEL_INPUT_INVALID",
      } satisfies Partial<VerificationTextRecognizerError>);
    }
    expect(spawn).not.toHaveBeenCalled();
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
      passes: {
        raw: { text: "abc12", confidence: 0.91 },
        "stretch_0.95": { text: "abc12", confidence: 0.9 },
        "stretch_1.15": { text: "abc13", confidence: 0.92 },
        invert: { text: "abc13", confidence: 0.89 },
        "content_x1.45": { text: "abc1", confidence: 0.99 },
      },
      consensus_support: 2,
      consensus_family_count: 2,
      valid_pass_count: 4,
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

  it("accepts a five-character majority spanning three preprocessing families", async () => {
    const process = fakeProcess();
    const promise = recognizeVerificationText(PNG, {
      modelEvalDir: "MODEL",
      fileExists: () => true,
      spawn: () => process.child,
      log: () => undefined,
    });
    process.stdout.end(JSON.stringify({
      selected: { text: "3rp8n", confidence: 0.99 },
      selected_pass: "content_x1.45",
      raw: { text: "3p8n", confidence: 0.97 },
      "stretch_1.15": { text: "3rp8n", confidence: 0.96 },
      passes: {
        raw: { text: "3p8n", confidence: 0.97 },
        "stretch_0.95": { text: "3rp8n", confidence: 0.98 },
        "stretch_1.15": { text: "3rp8n", confidence: 0.96 },
        invert: { text: "3rp8n", confidence: 0.97 },
        "content_x1.45": { text: "3rp8n", confidence: 0.99 },
      },
      consensus_support: 4,
      consensus_family_count: 3,
      valid_pass_count: 4,
      accepted: true,
      review: false,
    }));
    process.emitter.emit("close", 0, null);

    await expect(promise).resolves.toMatchObject({
      answer: "3rp8n",
      selectedPass: "content_x1.45",
      accepted: true,
      review: false,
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

  it("reports a missing Python executable inside an existing model directory", async () => {
    const modelDir = resolve("model-without-python");
    const spawn = vi.fn<VerificationModelSpawn>();

    await expect(
      recognizeVerificationText(PNG, {
        modelEvalDir: modelDir,
        fileExists: (path) => path === modelDir,
        spawn,
      }),
    ).rejects.toMatchObject({
      code: "MODEL_PYTHON_NOT_FOUND",
    } satisfies Partial<VerificationTextRecognizerError>);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("turns model stdin pipe errors into a controlled recognition failure", async () => {
    const process = fakeProcess();
    const promise = recognizeVerificationText(PNG, {
      modelEvalDir: "MODEL",
      fileExists: () => true,
      spawn: () => process.child,
      log: () => undefined,
    });

    process.child.stdin.emit("error", new Error("write EPIPE"));

    await expect(promise).rejects.toMatchObject({
      code: "MODEL_FAILED",
      message: expect.stringContaining("write EPIPE"),
    } satisfies Partial<VerificationTextRecognizerError>);
    expect(process.child.kill).toHaveBeenCalledOnce();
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
      message: expect.stringMatching(/code 2.*stderr_bytes=10.*stderr_sha256=/),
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

    const missingConsensus = fakeProcess();
    const missingConsensusPromise = recognizeVerificationText(PNG, {
      modelEvalDir: "MODEL",
      fileExists: () => true,
      spawn: () => missingConsensus.child,
      log: () => undefined,
    });
    missingConsensus.stdout.end(JSON.stringify({
      selected: { text: "abc12", confidence: 0.99 },
      selected_pass: "raw",
      raw: { text: "abc12", confidence: 0.99 },
      "stretch_1.15": { text: "abc12", confidence: 0.98 },
      accepted: true,
      review: false,
    }));
    missingConsensus.emitter.emit("close", 0, null);
    await expect(missingConsensusPromise).rejects.toMatchObject({
      code: "MODEL_OUTPUT_INVALID",
    } satisfies Partial<VerificationTextRecognizerError>);

    const inconsistent = fakeProcess();
    const inconsistentPromise = recognizeVerificationText(PNG, {
      modelEvalDir: "MODEL",
      fileExists: () => true,
      spawn: () => inconsistent.child,
      log: () => undefined,
    });
    inconsistent.stdout.end(JSON.stringify({
      selected: { text: "abc12", confidence: 0.99 },
      selected_pass: "content_x1.45",
      raw: { text: "abc1", confidence: 0.9 },
      "stretch_1.15": { text: "abc12", confidence: 0.91 },
      passes: {
        raw: { text: "abc1", confidence: 0.9 },
        "stretch_0.95": { text: "abc12", confidence: 0.92 },
        "stretch_1.15": { text: "abc12", confidence: 0.91 },
        invert: { text: "abc12", confidence: 0.93 },
        "content_x1.45": { text: "abc12", confidence: 0.99 },
      },
      consensus_support: 4,
      consensus_family_count: 2,
      valid_pass_count: 4,
      accepted: true,
      review: false,
    }));
    inconsistent.emitter.emit("close", 0, null);
    await expect(inconsistentPromise).rejects.toMatchObject({
      code: "MODEL_OUTPUT_INVALID",
    } satisfies Partial<VerificationTextRecognizerError>);

    const suppressedAcceptance = fakeProcess();
    const suppressedAcceptancePromise = recognizeVerificationText(PNG, {
      modelEvalDir: "MODEL",
      fileExists: () => true,
      spawn: () => suppressedAcceptance.child,
      log: () => undefined,
    });
    suppressedAcceptance.stdout.end(JSON.stringify({
      selected: { text: "abc12", confidence: 0.99 },
      selected_pass: "content_x1.45",
      raw: { text: "abc1", confidence: 0.9 },
      "stretch_1.15": { text: "abc12", confidence: 0.91 },
      passes: {
        raw: { text: "abc1", confidence: 0.9 },
        "stretch_0.95": { text: "abc12", confidence: 0.92 },
        "stretch_1.15": { text: "abc12", confidence: 0.91 },
        invert: { text: "abc12", confidence: 0.93 },
        "content_x1.45": { text: "abc12", confidence: 0.99 },
      },
      consensus_support: 4,
      consensus_family_count: 3,
      valid_pass_count: 4,
      accepted: false,
      review: true,
    }));
    suppressedAcceptance.emitter.emit("close", 0, null);
    await expect(suppressedAcceptancePromise).rejects.toMatchObject({
      code: "MODEL_OUTPUT_INVALID",
    } satisfies Partial<VerificationTextRecognizerError>);
  });

  it("kills a timed-out model once and ignores its later close event", async () => {
    vi.useFakeTimers();
    const process = fakeProcess();
    const promise = recognizeVerificationText(PNG, {
      modelEvalDir: "MODEL",
      fileExists: () => true,
      spawn: () => process.child,
      log: () => undefined,
      timeoutMs: 1_000,
    });
    const rejection = expect(promise).rejects.toMatchObject({
      code: "MODEL_TIMEOUT",
    } satisfies Partial<VerificationTextRecognizerError>);

    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;
    expect(process.child.kill).toHaveBeenCalledOnce();

    process.emitter.emit("close", 0, null);
    expect(process.child.kill).toHaveBeenCalledOnce();
  });

  it.runIf(MODEL_RUNTIME_AVAILABLE)(
    "recognizes the labeled repository sample without review",
    async () => {
      vi.stubEnv("CAPTCHA_MODEL_EVAL_DIR", "");

      const result = await recognizeVerificationText(
        readFileSync(REPOSITORY_MODEL_SAMPLE),
        {
          log: () => undefined,
          timeoutMs: 60_000,
        },
      );

      expect(result.answer).toBe("3rp8n");
      expect(result.accepted).toBe(true);
      expect(result.review).toBe(false);
      expect(result.confidence).toBe(0.989787);
      expect(result.selectedPass).toBe("content_x1.45");
      expect(result.raw).toEqual({
        text: "3p8n",
        confidence: 0.974353,
      });
      expect(result["stretch_1.15"]).toEqual({
        text: "3rp8n",
        confidence: 0.969682,
      });
    },
    60_000,
  );

  it.runIf(MODEL_RUNTIME_AVAILABLE)(
    "keeps every labeled-sample pass byte-for-byte compatible with the pinned model",
    () => {
      const result = spawnSync(
        REPOSITORY_MODEL_PYTHON,
        [REPOSITORY_MODEL_SCRIPT],
        {
          cwd: REPOSITORY_MODEL_DIR,
          input: readFileSync(REPOSITORY_MODEL_SAMPLE),
          encoding: "utf8",
          timeout: 60_000,
          windowsHide: true,
        },
      );

      expect(result.status).toBe(0);
      expect(result.stderr.trim()).toBe(
        "[verification-model] received_png_bytes=948",
      );
      expect(JSON.parse(result.stdout)).toEqual(LABELED_SAMPLE.expected);
    },
    60_000,
  );

  it.runIf(MODEL_RUNTIME_AVAILABLE)(
    "enforces byte, PNG decode, dimension and pixel limits inside the Python bridge",
    () => {
      const oversized = Buffer.alloc(MAX_MODEL_INPUT_BYTES + 1);
      PNG.copy(oversized);
      const invalidInputs = [
        {
          input: Buffer.alloc(0),
          message: /no verification image was received on stdin/,
        },
        {
          input: Buffer.from("not a png"),
          message: /not a complete PNG/,
        },
        {
          input: oversized,
          message: /exceeds the 8388608-byte input limit/,
        },
        {
          input: pngWithDimensions(2_049, 1),
          message: /width 2049 exceeds 2048/,
        },
        {
          input: pngWithDimensions(1, 2_049),
          message: /height 2049 exceeds 2048/,
        },
        {
          input: pngWithDimensions(1_500, 1_500),
          message: /pixel count 2250000 exceeds 2000000/,
        },
        {
          input: PNG.subarray(0, 33),
          message: /could not be decoded/,
        },
      ];

      for (const { input, message } of invalidInputs) {
        const result = spawnSync(
          REPOSITORY_MODEL_PYTHON,
          [REPOSITORY_MODEL_SCRIPT],
          {
            cwd: REPOSITORY_MODEL_DIR,
            input,
            encoding: "utf8",
            timeout: 10_000,
            windowsHide: true,
          },
        );
        expect(result.status).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).toMatch(message);
      }
    },
    30_000,
  );
});

function pngWithDimensions(width: number, height: number): Buffer {
  const png = Buffer.from(PNG);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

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
