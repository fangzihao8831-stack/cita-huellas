import { describe, expect, it } from "vitest";

import {
  AppointmentPreferenceTier,
  PageState,
} from "../../src/domain/index.js";
import {
  emptyCapabilities,
  markCapability,
  type CapabilityName,
} from "../../src/recognition/index.js";
import { HandlerRegistry, HandlerResolutionError } from "../../src/recognition/index.js";
import {
  createTomaDeHuellasHandlers,
  inspectEarliestSlot,
} from "../../src/handlers/index.js";
import type { FinalSubmitCommand } from "../../src/runtime/index.js";

const cases: readonly [PageState, CapabilityName][] = [
  [PageState.PROVINCE, "provinceSelection"],
  [PageState.PROCEDURE, "subProcedure"],
  [PageState.INFORMATION, "informationPage"],
  [PageState.ACCESS_BRANCH, "accessMethod"],
  [PageState.IDENTITY, "identityFields"],
  [PageState.OPTIONS, "actionMenu"],
  [PageState.OFFICE, "officeSelection"],
  [PageState.CONTACT, "contactFields"],
  [PageState.SLOT, "slotList"],
  [PageState.REVIEW, "reviewSummary"],
  [PageState.CONFIRMED, "successNumber"],
];

function dependencies(procedure = "POLICÍA – TOMA DE HUELLAS") {
  return {
    page: {} as never,
    bookingCase: {
      caseId: "case-1",
      procedure,
    } as never,
    runId: "run-1",
    selectedSlot: {
      remember: () => undefined,
    },
    finalSubmitDispatcher: {
      binding: { caseId: "case-1", runId: "run-1" },
      dispatch: async <T>(command: FinalSubmitCommand<T>) => command.perform(),
    },
  };
}

describe("Toma de Huellas handler matching", () => {
  it("exposes the shared preference tier for the selected ordinary slot", async () => {
    const descriptions = [
      "05/10/2026 14:00",
      "05/10/2026 10:00",
      "06/10/2026 14:00",
      "06/10/2026 10:00",
    ];
    const radios = descriptions.map((description) => ({
      isEnabled: async () => true,
      // inspectEarliestSlot delegates DOM text extraction to Locator.evaluate;
      // this unit double supplies the already-extracted description.
      evaluate: async () => description,
    }));
    const locator = {
      count: async () => radios.length,
      nth: (index: number) => radios[index],
    };

    const selected = await inspectEarliestSlot(locator as never, {
      acceptableDates: [],
      acceptableTimeRanges: [],
      appointmentWindow: {
        dateFrom: "2026-10-06",
        dateTo: "2026-10-06",
        dailyTimeRanges: [{ start: "09:00", end: "11:00" }],
      },
    });

    expect(selected.locator).toBe(radios[3]);
    expect(selected.preferenceTier).toBe(
      AppointmentPreferenceTier.IDEAL_DATE_IDEAL_TIME,
    );
    expect(selected.idealDate).toBe(true);
    expect(selected.idealTime).toBe(true);
  });

  it("keeps legacy acceptable time ranges end-exclusive", async () => {
    const radio = {
      isEnabled: async () => true,
      evaluate: async () => "06/10/2026 10:00",
    };
    const locator = {
      count: async () => 1,
      nth: () => radio,
    };

    await expect(inspectEarliestSlot(locator as never, {
      acceptableDates: ["2026-10-06"],
      acceptableTimeRanges: [{ start: "09:00", end: "10:00" }],
    })).rejects.toThrow("no slot satisfies");
  });

  it.each(cases)(
    "matches exactly one handler for %s using state + capabilities + procedure",
    (state, capability) => {
      const registry = new HandlerRegistry(
        createTomaDeHuellasHandlers(dependencies()),
      );
      const capabilities = markCapability(
        emptyCapabilities(),
        capability,
        "test:evidence",
      );

      expect(
        registry.resolve(state, capabilities, "POLICÍA – TOMA DE HUELLAS").id,
      ).toContain(state.toLocaleLowerCase("en"));
    },
  );

  it("does not match the same page for a different procedure", () => {
    const registry = new HandlerRegistry(
      createTomaDeHuellasHandlers(dependencies()),
    );
    const capabilities = markCapability(
      emptyCapabilities(),
      "provinceSelection",
      "test:evidence",
    );

    expect(() =>
      registry.resolve(PageState.PROVINCE, capabilities, "RENOVACIÓN DE ASILO"),
    ).toThrowError(HandlerResolutionError);
  });

  it("matches a non-huellas procedure when that is the configured choice", () => {
    const procedure = "POLICÍA-SOLICITUD ASILO";
    const registry = new HandlerRegistry(
      createTomaDeHuellasHandlers(dependencies(procedure)),
    );
    const capabilities = markCapability(
      emptyCapabilities(),
      "provinceSelection",
      "test:evidence",
    );

    expect(registry.resolve(PageState.PROVINCE, capabilities, procedure).id)
      .toContain("province");
  });

  it("requires the expected capability instead of matching on state alone", () => {
    const registry = new HandlerRegistry(
      createTomaDeHuellasHandlers(dependencies()),
    );

    expect(() =>
      registry.resolve(
        PageState.PROVINCE,
        emptyCapabilities(),
        "TOMA DE HUELLAS",
      ),
    ).toThrowError(HandlerResolutionError);
  });

  it("matches a procedure page that exposes only a dependent procedure group", () => {
    const registry = new HandlerRegistry(
      createTomaDeHuellasHandlers(dependencies()),
    );
    const capabilities = markCapability(
      emptyCapabilities(),
      "procedureGroup",
      "control:procedure-group-select",
    );

    expect(
      registry.resolve(
        PageState.PROCEDURE,
        capabilities,
        "POLICÍA – TOMA DE HUELLAS",
      ).id,
    ).toBe("toma-de-huellas:procedure");
  });

  it("keeps one entry handler when province, office and procedure controls share a page", () => {
    const registry = new HandlerRegistry(
      createTomaDeHuellasHandlers(dependencies()),
    );
    let capabilities = markCapability(
      emptyCapabilities(),
      "provinceSelection",
      "label:provincia",
    );
    capabilities = markCapability(
      capabilities,
      "upstreamOfficeCondition",
      "label:oficina",
    );
    capabilities = markCapability(
      capabilities,
      "procedureGroup",
      "label:grupo",
    );
    capabilities = markCapability(
      capabilities,
      "subProcedure",
      "label:tramite",
    );

    expect(
      registry.resolve(PageState.PROVINCE, capabilities, "TOMA DE HUELLAS").id,
    ).toBe("toma-de-huellas:province");
  });
});
