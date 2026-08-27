import { describe, expect, it, vi } from "vitest";

import { createActiveApplicantDocument } from "../../src/app/active-applicant-document.js";

describe("createActiveApplicantDocument", () => {
  const applicant = {
    id: "applicant-a",
    fullName: "Applicant A",
    documentNumber: "X0000000T",
  };

  it("starts with the applicant's original NIE and leaves the source record unchanged", () => {
    const active = createActiveApplicantDocument(applicant.documentNumber, vi.fn());

    expect(active.current).toBe("X0000000T");
    expect(active.replacementCount).toBe(0);
    expect(active.forAttempt(applicant)).toEqual(applicant);
    expect(applicant.documentNumber).toBe("X0000000T");
  });

  it("keeps the current NIE after a no-slots attempt and across later routes", () => {
    const generateNie = vi.fn(() => "Y1234567X");
    const active = createActiveApplicantDocument(applicant.documentNumber, generateNie);
    active.rotateAfterShadowBan();

    const firstRouteAttempt = active.forAttempt(applicant);
    // NO_SLOTS does not call rotateAfterShadowBan.
    const nextRouteAttempt = active.forAttempt(applicant);

    expect(firstRouteAttempt.documentNumber).toBe("Y1234567X");
    expect(nextRouteAttempt.documentNumber).toBe("Y1234567X");
    expect(active.replacementCount).toBe(1);
    expect(generateNie).toHaveBeenCalledOnce();
  });

  it("rotates again after a second shadow ban and exposes the latest NIE to later attempts", () => {
    const generateNie = vi.fn()
      .mockReturnValueOnce("Y1234567X")
      .mockReturnValueOnce("Z7654321R");
    const active = createActiveApplicantDocument(applicant.documentNumber, generateNie);

    active.rotateAfterShadowBan();
    expect(active.forAttempt(applicant).documentNumber).toBe("Y1234567X");
    active.rotateAfterShadowBan();

    expect(active.current).toBe("Z7654321R");
    expect(active.replacementCount).toBe(2);
    expect(active.forAttempt(applicant).documentNumber).toBe("Z7654321R");
    expect(applicant.documentNumber).toBe("X0000000T");
  });

  it("rotates only for shadow bans and keeps the latest NIE after no slots", () => {
    const generateNie = vi.fn()
      .mockReturnValueOnce("Y1234567X")
      .mockReturnValueOnce("Z7654321R");
    const active = createActiveApplicantDocument(applicant.documentNumber, generateNie);

    const sequence = [active.forAttempt(applicant).documentNumber];
    active.recordAttemptOutcome("NIE_SHADOW_BANNED");
    sequence.push(active.forAttempt(applicant).documentNumber);
    active.recordAttemptOutcome("NO_SLOTS");
    sequence.push(active.forAttempt(applicant).documentNumber);
    active.recordAttemptOutcome("NIE_SHADOW_BANNED");
    sequence.push(active.forAttempt(applicant).documentNumber);

    expect(sequence).toEqual([
      "X0000000T",
      "Y1234567X",
      "Y1234567X",
      "Z7654321R",
    ]);
    expect(active.replacementCount).toBe(2);
  });

  it("never reuses an NIE already used during the current process", () => {
    const generateNie = vi.fn()
      .mockReturnValueOnce("X0000000T")
      .mockReturnValueOnce("Y1234567X")
      .mockReturnValueOnce("X0000000T")
      .mockReturnValueOnce("Y1234567X")
      .mockReturnValueOnce("Z7654321R");
    const active = createActiveApplicantDocument(applicant.documentNumber, generateNie);

    active.rotateAfterShadowBan();
    active.rotateAfterShadowBan();

    expect(active.current).toBe("Z7654321R");
    expect(active.replacementCount).toBe(2);
    expect(generateNie).toHaveBeenCalledTimes(5);
  });
});
