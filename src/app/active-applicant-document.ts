import { isFlaggedOutcome } from "../domain/enums.js";

export interface ActiveApplicantDocument {
  readonly current: string;
  readonly currentPhone: string;
  readonly replacementCount: number;
  rotateAfterShadowBan(): void;
  recordAttemptOutcome(outcome: string): void;
  forAttempt<TApplicant extends { readonly documentNumber: string; readonly phone: string }>(
    applicant: TApplicant,
  ): TApplicant;
}

export function createActiveApplicantDocument(
  originalDocumentNumber: string,
  originalPhone: string,
  generateNie: () => string,
  generatePhone: () => string,
): ActiveApplicantDocument {
  let current = originalDocumentNumber;
  let currentPhone = originalPhone;
  let replacementCount = 0;
  const usedNies = new Set([originalDocumentNumber]);
  const usedPhones = new Set([originalPhone]);

  return {
    get current() {
      return current;
    },
    get currentPhone() {
      return currentPhone;
    },
    get replacementCount() {
      return replacementCount;
    },
    rotateAfterShadowBan() {
      let candidateNie: string | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const generated = generateNie();
        if (!usedNies.has(generated)) {
          candidateNie = generated;
          break;
        }
      }
      if (candidateNie === undefined) throw new Error("UNIQUE_NIE_GENERATION_EXHAUSTED");
      let candidatePhone: string | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const generated = generatePhone();
        if (!usedPhones.has(generated)) {
          candidatePhone = generated;
          break;
        }
      }
      if (candidatePhone === undefined) throw new Error("UNIQUE_PHONE_GENERATION_EXHAUSTED");
      current = candidateNie;
      currentPhone = candidatePhone;
      usedNies.add(candidateNie);
      usedPhones.add(candidatePhone);
      replacementCount += 1;
    },
    recordAttemptOutcome(outcome: string) {
      if (isFlaggedOutcome(outcome)) this.rotateAfterShadowBan();
    },
    forAttempt<TApplicant extends { readonly documentNumber: string; readonly phone: string }>(
      applicant: TApplicant,
    ): TApplicant {
      return {
        ...applicant,
        documentNumber: current,
        phone: currentPhone,
      };
    },
  };
}
