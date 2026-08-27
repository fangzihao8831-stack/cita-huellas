export interface ActiveApplicantDocument {
  readonly current: string;
  readonly replacementCount: number;
  rotateAfterShadowBan(): void;
  recordAttemptOutcome(outcome: string): void;
  forAttempt<TApplicant extends { readonly documentNumber: string }>(
    applicant: TApplicant,
  ): TApplicant;
}

export function createActiveApplicantDocument(
  originalDocumentNumber: string,
  generateNie: () => string,
): ActiveApplicantDocument {
  let current = originalDocumentNumber;
  let replacementCount = 0;
  const used = new Set([originalDocumentNumber]);

  return {
    get current() {
      return current;
    },
    get replacementCount() {
      return replacementCount;
    },
    rotateAfterShadowBan() {
      let candidate: string | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const generated = generateNie();
        if (!used.has(generated)) {
          candidate = generated;
          break;
        }
      }
      if (candidate === undefined) throw new Error("UNIQUE_NIE_GENERATION_EXHAUSTED");
      current = candidate;
      used.add(candidate);
      replacementCount += 1;
    },
    recordAttemptOutcome(outcome: string) {
      if (outcome === "NIE_SHADOW_BANNED") this.rotateAfterShadowBan();
    },
    forAttempt<TApplicant extends { readonly documentNumber: string }>(
      applicant: TApplicant,
    ): TApplicant {
      return {
        ...applicant,
        documentNumber: current,
      };
    },
  };
}
