import { randomInt } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const BASE_DIR = String.raw`C:\Users\fangz\OneDrive\文档\cita huellas`;
export const OUTPUT_FILE = join(BASE_DIR, "generated_ids.txt");

const LETTER_TABLE = "TRWAGMYFPDXBNJZSQVHLCKE";
const NIE_PREFIXES = ["X", "Y", "Z"] as const;

export interface OutputFileIO {
  mkdir(path: string): Promise<void>;
  writeFile(path: string, contents: string): Promise<void>;
}

const nodeFileIO: OutputFileIO = {
  async mkdir(path) {
    await mkdir(path, { recursive: true });
  },
  async writeFile(path, contents) {
    await writeFile(path, contents, { encoding: "utf8" });
  },
};

function checksumLetter(value: number): string {
  return LETTER_TABLE[value % 23]!;
}

function validateCount(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

export function dni(): string {
  const number = randomInt(100_000_000);
  const digits = number.toString().padStart(8, "0");

  return `${digits}${checksumLetter(number)}`;
}

export function nie(): string {
  const prefixValue = randomInt(NIE_PREFIXES.length);
  const prefix = NIE_PREFIXES[prefixValue]!;
  const number = randomInt(10_000_000);
  const digits = number.toString().padStart(7, "0");
  const checksumNumber = prefixValue * 10_000_000 + number;

  return `${prefix}${digits}${checksumLetter(checksumNumber)}`;
}

export function phone(): string {
  const firstDigit = randomInt(6, 8);
  const remainingDigits = randomInt(100_000_000).toString().padStart(8, "0");

  return `${firstDigit}${remainingDigits}`;
}

export async function saveGeneratedIds(
  dniCount = 10,
  nieCount = 10,
  fileIO: OutputFileIO = nodeFileIO,
): Promise<string> {
  validateCount("dniCount", dniCount);
  validateCount("nieCount", nieCount);

  const ids = [
    ...Array.from({ length: dniCount }, dni),
    ...Array.from({ length: nieCount }, nie),
  ];
  const contents = ids.length === 0 ? "" : `${ids.join("\n")}\n`;

  await fileIO.mkdir(BASE_DIR);
  await fileIO.writeFile(OUTPUT_FILE, contents);

  return OUTPUT_FILE;
}
