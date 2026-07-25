import { spawn as nodeSpawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";

export interface VerificationRecognitionPass {
  readonly text: string;
  readonly confidence: number;
}

export type VerificationRecognitionSelectedPass = "raw" | "stretch_1.15";

export interface VerificationTextRecognition {
  readonly answer: string;
  readonly confidence: number;
  readonly selectedPass: VerificationRecognitionSelectedPass;
  readonly raw: VerificationRecognitionPass;
  readonly "stretch_1.15": VerificationRecognitionPass;
  readonly accepted: boolean;
  readonly review: boolean;
}

export type VerificationTextRecognizerErrorCode =
  | "MODEL_DIR_NOT_CONFIGURED"
  | "MODEL_DIR_INVALID"
  | "MODEL_PYTHON_NOT_FOUND"
  | "MODEL_SCRIPT_NOT_FOUND"
  | "MODEL_START_FAILED"
  | "MODEL_TIMEOUT"
  | "MODEL_FAILED"
  | "MODEL_OUTPUT_INVALID";

export class VerificationTextRecognizerError extends Error {
  constructor(
    readonly code: VerificationTextRecognizerErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "VerificationTextRecognizerError";
  }
}

export interface VerificationModelProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
}

export type VerificationModelSpawn = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly stdio: readonly ["pipe", "pipe", "pipe"];
    readonly windowsHide: true;
  },
) => VerificationModelProcess;

export interface VerificationTextRecognizerOptions {
  readonly modelEvalDir?: string;
  readonly timeoutMs?: number;
  readonly log?: (message: string) => void;
  /** Test seam for proving the exact executable, arguments and stdin bytes. */
  readonly spawn?: VerificationModelSpawn;
  /** Test seam for deterministic path validation. */
  readonly fileExists?: (path: string) => boolean;
}

interface ModelOutput {
  readonly selected: VerificationRecognitionPass;
  readonly selected_pass: VerificationRecognitionSelectedPass;
  readonly raw: VerificationRecognitionPass;
  readonly "stretch_1.15": VerificationRecognitionPass;
  readonly accepted: boolean;
  readonly review: boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const SCRIPT_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../scripts/recognize-verification.py",
);

export async function recognizeVerificationText(
  image: Buffer,
  options: VerificationTextRecognizerOptions = {},
): Promise<VerificationTextRecognition> {
  const configuredDir =
    options.modelEvalDir ?? process.env.CAPTCHA_MODEL_EVAL_DIR;
  if (configuredDir === undefined || configuredDir.trim() === "") {
    throw new VerificationTextRecognizerError(
      "MODEL_DIR_NOT_CONFIGURED",
      "CAPTCHA_MODEL_EVAL_DIR is not configured",
    );
  }
  const modelEvalDir = isAbsolute(configuredDir)
    ? resolve(configuredDir)
    : resolve(process.cwd(), configuredDir);
  const pythonPath = join(
    modelEvalDir,
    ".venv",
    "Scripts",
    "python.exe",
  );
  const fileExists = options.fileExists ?? existsSync;
  if (!fileExists(modelEvalDir)) {
    throw new VerificationTextRecognizerError(
      "MODEL_DIR_INVALID",
      `CAPTCHA_MODEL_EVAL_DIR does not exist: ${modelEvalDir}`,
    );
  }
  if (!fileExists(pythonPath)) {
    throw new VerificationTextRecognizerError(
      "MODEL_PYTHON_NOT_FOUND",
      `model Python was not found: ${pythonPath}`,
    );
  }
  if (!fileExists(SCRIPT_PATH)) {
    throw new VerificationTextRecognizerError(
      "MODEL_SCRIPT_NOT_FOUND",
      `recognition bridge was not found: ${SCRIPT_PATH}`,
    );
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("timeoutMs must be a positive safe integer");
  }

  const log = options.log ?? console.info;
  log(`[verification-model] CAPTCHA_MODEL_EVAL_DIR=${modelEvalDir}`);
  log(`[verification-model] python=${pythonPath}`);
  log(`[verification-model] input_png_bytes=${image.length}`);

  const spawn = options.spawn ?? defaultSpawn;
  const processResult = await runModelProcess(
    spawn,
    pythonPath,
    modelEvalDir,
    image,
    timeoutMs,
  );
  for (const line of processResult.stderr.split(/\r?\n/)) {
    if (line.trim() !== "") log(line);
  }
  const parsed = parseModelOutput(processResult.stdout);
  log(
    `[verification-model] raw=${parsed.raw.text} confidence=${parsed.raw.confidence}`,
  );
  log(
    `[verification-model] stretch_1.15=${parsed["stretch_1.15"].text} confidence=${parsed["stretch_1.15"].confidence}`,
  );
  log(
    `[verification-model] selected=${parsed.selected.text} confidence=${parsed.selected.confidence} accepted=${parsed.accepted} review=${parsed.review}`,
  );

  return {
    answer: parsed.selected.text,
    confidence: parsed.selected.confidence,
    selectedPass: parsed.selected_pass,
    raw: parsed.raw,
    "stretch_1.15": parsed["stretch_1.15"],
    accepted: parsed.accepted,
    review: parsed.review,
  };
}

function runModelProcess(
  spawn: VerificationModelSpawn,
  pythonPath: string,
  modelEvalDir: string,
  image: Buffer,
  timeoutMs: number,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let child: VerificationModelProcess;
    try {
      child = spawn(pythonPath, [SCRIPT_PATH], {
        cwd: modelEvalDir,
        env: {
          ...process.env,
          CAPTCHA_MODEL_EVAL_DIR: modelEvalDir,
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      rejectPromise(
        new VerificationTextRecognizerError(
          "MODEL_START_FAILED",
          `model could not be started: ${errorMessage(error)}`,
          { cause: error },
        ),
      );
      return;
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout.push(Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr.push(Buffer.from(chunk));
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      rejectPromise(
        new VerificationTextRecognizerError(
          "MODEL_TIMEOUT",
          `model did not finish within ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
    timer.unref();

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(
        new VerificationTextRecognizerError(
          "MODEL_START_FAILED",
          `model could not be started: ${error.message}`,
          { cause: error },
        ),
      );
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const errorOutput = Buffer.concat(stderr).toString("utf8").trim();
      if (code !== 0) {
        rejectPromise(
          new VerificationTextRecognizerError(
            "MODEL_FAILED",
            `model exited with code ${String(code)} signal ${String(signal)}${
              errorOutput === "" ? "" : `: ${errorOutput}`
            }`,
          ),
        );
        return;
      }
      resolvePromise({
        stdout: Buffer.concat(stdout).toString("utf8").trim(),
        stderr: errorOutput,
      });
    });
    child.stdin.end(image);
  });
}

function parseModelOutput(output: string): ModelOutput {
  try {
    const value: unknown = JSON.parse(output);
    if (!isModelOutput(value)) throw new Error("unexpected result shape");
    return value;
  } catch (error) {
    throw new VerificationTextRecognizerError(
      "MODEL_OUTPUT_INVALID",
      `model returned invalid JSON: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

function isModelOutput(value: unknown): value is ModelOutput {
  if (typeof value !== "object" || value === null) return false;
  const result = value as Record<string, unknown>;
  return (
    isPass(result.selected) &&
    (result.selected_pass === "raw" ||
      result.selected_pass === "stretch_1.15") &&
    isPass(result.raw) &&
    isPass(result["stretch_1.15"]) &&
    typeof result.accepted === "boolean" &&
    typeof result.review === "boolean" &&
    result.accepted === !result.review
  );
}

function isPass(value: unknown): value is VerificationRecognitionPass {
  if (typeof value !== "object" || value === null) return false;
  const pass = value as Record<string, unknown>;
  return (
    typeof pass.text === "string" &&
    /^[0-9a-z]*$/.test(pass.text) &&
    typeof pass.confidence === "number" &&
    Number.isFinite(pass.confidence) &&
    pass.confidence >= 0 &&
    pass.confidence <= 1
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const defaultSpawn: VerificationModelSpawn = (
  command,
  args,
  options,
) =>
  nodeSpawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: [...options.stdio],
    windowsHide: options.windowsHide,
  });
