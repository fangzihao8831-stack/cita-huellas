import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";

export interface VerificationRecognitionPass {
  readonly text: string;
  readonly confidence: number;
}

export type VerificationRecognitionSelectedPass =
  | "raw"
  | "stretch_0.95"
  | "stretch_1.15"
  | "invert"
  | "content_x1.45";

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
  | "MODEL_INPUT_INVALID"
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
  /** Production callers set false so environment cannot replace the bundled model. */
  readonly allowEnvironmentModelOverride?: boolean;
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
  readonly passes: Readonly<
    Record<VerificationRecognitionSelectedPass, VerificationRecognitionPass>
  >;
  readonly consensus_support: number;
  readonly consensus_family_count: number;
  readonly valid_pass_count: number;
  readonly accepted: boolean;
  readonly review: boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_MODEL_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_MODEL_IMAGE_WIDTH = 2_048;
const MAX_MODEL_IMAGE_HEIGHT = 2_048;
const MAX_MODEL_IMAGE_PIXELS = 2_000_000;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const REPOSITORY_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const DEFAULT_MODEL_DIR = resolve(
  REPOSITORY_ROOT,
  "tools",
  "captcha-model",
);
const SCRIPT_PATH = resolve(
  REPOSITORY_ROOT,
  "scripts",
  "recognize-verification.py",
);

export async function recognizeVerificationText(
  image: Buffer,
  options: VerificationTextRecognizerOptions = {},
): Promise<VerificationTextRecognition> {
  validateModelInput(image);
  const configuredDir = [
    options.modelEvalDir,
    ...(options.allowEnvironmentModelOverride === false
      ? []
      : [process.env.CAPTCHA_MODEL_EVAL_DIR]),
  ].find((value) => value !== undefined && value.trim() !== "");
  const modelDir =
    configuredDir === undefined
      ? DEFAULT_MODEL_DIR
      : isAbsolute(configuredDir)
        ? resolve(configuredDir)
        : resolve(process.cwd(), configuredDir);
  const pythonPath = join(
    modelDir,
    ".venv",
    ...(process.platform === "win32"
      ? ["Scripts", "python.exe"]
      : ["bin", "python"]),
  );
  const fileExists = options.fileExists ?? existsSync;
  if (!fileExists(modelDir)) {
    throw new VerificationTextRecognizerError(
      "MODEL_DIR_INVALID",
      `verification model directory does not exist: ${modelDir}`,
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
  log(`[verification-model] model_dir=${modelDir}`);
  log(`[verification-model] python=${pythonPath}`);
  log(`[verification-model] input_png_bytes=${image.length}`);

  const spawn = options.spawn ?? defaultSpawn;
  const processResult = await runModelProcess(
    spawn,
    pythonPath,
    modelDir,
    image,
    timeoutMs,
  );
  const stderrBytes = Buffer.byteLength(processResult.stderr, "utf8");
  if (stderrBytes > 0) {
    log(
      `[verification-model] stderr_summary=present bytes=${stderrBytes} ` +
      `sha256=${sha256(processResult.stderr)}`,
    );
  }
  const parsed = parseModelOutput(processResult.stdout);
  log(
    `[verification-model] raw_length=${parsed.raw.text.length} ` +
      `confidence=${parsed.raw.confidence}`,
  );
  log(
    `[verification-model] stretch_1.15_length=${parsed["stretch_1.15"].text.length} ` +
      `confidence=${parsed["stretch_1.15"].confidence}`,
  );
  for (const [name, pass] of Object.entries(parsed.passes)) {
    if (name === "raw" || name === "stretch_1.15") continue;
    log(
      `[verification-model] pass=${name} length=${pass.text.length} ` +
        `confidence=${pass.confidence}`,
    );
  }
  log(
    `[verification-model] selected_length=${parsed.selected.text.length} ` +
      `confidence=${parsed.selected.confidence} accepted=${parsed.accepted} ` +
      `review=${parsed.review} consensus=${parsed.consensus_support}/` +
      `${parsed.valid_pass_count} families=${parsed.consensus_family_count}`,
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

function validateModelInput(image: Buffer): void {
  const invalid = (reason: string): never => {
    throw new VerificationTextRecognizerError(
      "MODEL_INPUT_INVALID",
      `verification model input is invalid: ${reason}`,
    );
  };
  if (!Buffer.isBuffer(image)) {
    invalid("input must be a Buffer");
  }
  if (image.length > MAX_MODEL_INPUT_BYTES) {
    invalid(`input exceeds ${MAX_MODEL_INPUT_BYTES} bytes`);
  }
  if (
    image.length < 33 ||
    !image.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    invalid("input is not a complete PNG");
  }
  if (
    image.readUInt32BE(8) !== 13 ||
    image.toString("ascii", 12, 16) !== "IHDR"
  ) {
    invalid("PNG does not start with a valid IHDR chunk");
  }

  const width = image.readUInt32BE(16);
  const height = image.readUInt32BE(20);
  if (width === 0 || height === 0) {
    invalid("PNG width and height must be positive");
  }
  if (width > MAX_MODEL_IMAGE_WIDTH) {
    invalid(`PNG width ${width} exceeds ${MAX_MODEL_IMAGE_WIDTH}`);
  }
  if (height > MAX_MODEL_IMAGE_HEIGHT) {
    invalid(`PNG height ${height} exceeds ${MAX_MODEL_IMAGE_HEIGHT}`);
  }
  if (width * height > MAX_MODEL_IMAGE_PIXELS) {
    invalid(
      `PNG pixel count ${width * height} exceeds ${MAX_MODEL_IMAGE_PIXELS}`,
    );
  }
}

function runModelProcess(
  spawn: VerificationModelSpawn,
  pythonPath: string,
  modelDir: string,
  image: Buffer,
  timeoutMs: number,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let child: VerificationModelProcess;
    try {
      child = spawn(pythonPath, ["-I", "-B", SCRIPT_PATH], {
        cwd: modelDir,
        env: {
          ...process.env,
          CAPTCHA_MODEL_EVAL_DIR: modelDir,
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONNOUSERSITE: "1",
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
    child.stdin.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      rejectPromise(
        new VerificationTextRecognizerError(
          "MODEL_FAILED",
          `model input could not be written: ${error.message}`,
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
              errorOutput === ""
                ? ""
                : ` stderr_bytes=${Buffer.byteLength(errorOutput, "utf8")} ` +
                  `stderr_sha256=${sha256(errorOutput)}`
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
    try {
      child.stdin.end(image);
    } catch (error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      rejectPromise(
        new VerificationTextRecognizerError(
          "MODEL_FAILED",
          `model input could not be written: ${errorMessage(error)}`,
          { cause: error },
        ),
      );
    }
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
  if (
    !(
    isPass(result.selected) &&
    isSelectedPass(result.selected_pass) &&
    isPass(result.raw) &&
    isPass(result["stretch_1.15"]) &&
    typeof result.accepted === "boolean" &&
    typeof result.review === "boolean" &&
    result.accepted === !result.review
    )
  ) {
    return false;
  }

  const selectedPass = result.selected_pass;
  if (
    !isPassMap(result.passes) ||
    !Number.isSafeInteger(result.consensus_support) ||
    !Number.isSafeInteger(result.consensus_family_count) ||
    !Number.isSafeInteger(result.valid_pass_count)
  ) {
    return false;
  }
  const consensusSupport = result.consensus_support as number;
  const consensusFamilyCount = result.consensus_family_count as number;
  const validPassCount = result.valid_pass_count as number;
  const passes = result.passes as Readonly<
    Record<VerificationRecognitionSelectedPass, VerificationRecognitionPass>
  >;
  const selected = result.selected as VerificationRecognitionPass;
  const validPassNames = VERIFICATION_PASS_NAMES.filter(
    (name) => passes[name].text.length === 5,
  );
  const selectedPassNames = validPassNames.filter(
    (name) => passes[name].text === selected.text,
  );
  const actualFamilyCount = new Set(
    selectedPassNames.map((name) => VERIFICATION_PASS_FAMILIES[name]),
  ).size;
  const competingSupport = new Map<string, number>();
  for (const name of validPassNames) {
    const text = passes[name].text;
    if (text === selected.text) continue;
    competingSupport.set(text, (competingSupport.get(text) ?? 0) + 1);
  }
  const runnerUpSupport = Math.max(0, ...competingSupport.values());
  if (
    consensusSupport < 0 ||
    consensusFamilyCount < 0 ||
    validPassCount < 0 ||
    consensusSupport !== selectedPassNames.length ||
    consensusFamilyCount !== actualFamilyCount ||
    validPassCount !== validPassNames.length ||
    consensusSupport < runnerUpSupport ||
    !samePass(result.raw, passes.raw) ||
    !samePass(result["stretch_1.15"], passes["stretch_1.15"]) ||
    !samePass(selected, passes[selectedPass])
  ) {
    return false;
  }
  const recomputedAccepted =
    selected.text.length === 5 &&
    consensusSupport >= 3 &&
    consensusFamilyCount >= 3 &&
    consensusSupport > runnerUpSupport &&
    consensusSupport * 2 > validPassCount;
  return result.accepted === recomputedAccepted;
}

const VERIFICATION_PASS_NAMES = [
  "raw",
  "stretch_0.95",
  "stretch_1.15",
  "invert",
  "content_x1.45",
] as const satisfies readonly VerificationRecognitionSelectedPass[];
const VERIFICATION_PASS_FAMILIES = {
  raw: "baseline",
  "stretch_0.95": "geometry",
  "stretch_1.15": "geometry",
  invert: "polarity",
  "content_x1.45": "content",
} as const satisfies Readonly<
  Record<
    VerificationRecognitionSelectedPass,
    "baseline" | "geometry" | "polarity" | "content"
  >
>;

function isSelectedPass(
  value: unknown,
): value is VerificationRecognitionSelectedPass {
  return (
    typeof value === "string" &&
    (VERIFICATION_PASS_NAMES as readonly string[]).includes(value)
  );
}

function isPassMap(
  value: unknown,
): value is Readonly<
  Record<VerificationRecognitionSelectedPass, VerificationRecognitionPass>
> {
  if (typeof value !== "object" || value === null) return false;
  const passes = value as Record<string, unknown>;
  return VERIFICATION_PASS_NAMES.every((name) => isPass(passes[name]));
}

function samePass(
  left: VerificationRecognitionPass,
  right: VerificationRecognitionPass,
): boolean {
  return left.text === right.text && left.confidence === right.confidence;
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

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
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
