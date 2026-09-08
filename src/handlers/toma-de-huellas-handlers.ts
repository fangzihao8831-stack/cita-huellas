import type { Locator, Page } from "playwright";

import {
  AppointmentIntent,
  PageState,
  appointmentDateIsIdeal,
  appointmentPreferenceTier,
  appointmentTimeIsIdeal,
  rankAppointmentCandidates,
  type BookingCase,
} from "../domain/index.js";
import {
  hasCapability,
  normalizeText,
  type HandlerContext,
  type HandlerResult,
} from "../recognition/index.js";
import {
  canResolveControls,
  findSemanticControl,
  isTransientControlResolutionError,
  requireSemanticControl,
  selectAnyOfficeOrRandomUsableOption,
  selectAnyOfficeOption,
  selectOptionBySemanticTarget,
  waitForPreferredSemanticControl,
  type SemanticControlSpec,
} from "./semantic-locator.js";
import {
  bookingProcedureTargets,
  findUniqueSelectByContext,
  findUniqueSelectContainingTarget,
  resolveDependentProcedureSelection,
} from "./adaptive-control-resolution.js";
import {
  identityDocumentInput,
  identityNameInput,
} from "./identity-input.js";
import type {
  HandlerPostconditionContext,
  TomaDeHuellasHandlerDependencies,
  VerifiedPageHandler,
} from "./types.js";
import type { AppointmentSelectionMetadata } from "../runtime/run-browser-context.js";
import type { ActionScreenshotLabel } from "../observability/page-change-monitor.js";
import {
  BrowserActionSequence,
} from "../runtime/index.js";
import {
  CONTROL_READINESS_TIMEOUT_MS,
  waitForControlReadiness,
} from "../runtime/control-readiness.js";

const PROVINCE: SemanticControlSpec = {
  role: "combobox",
  roleNames: ["Seleccione provincia", "Provincia"],
  labels: ["Seleccione provincia", "Provincia"],
  names: ["province", "provincia"],
  ids: ["province", "provincia"],
};
const PROCEDURE_GROUP: SemanticControlSpec = {
  role: "combobox",
  roleNames: ["Grupo de trámites", "Grupo", "Familia"],
  labels: ["Grupo de trámites", "Grupo", "Familia"],
  names: ["procedureGroup", "grupo", "familia"],
  ids: ["procedureGroup", "grupo", "familia"],
};
const OFFICE: SemanticControlSpec = {
  role: "combobox",
  roleNames: ["Oficina", "Seleccione oficina"],
  labels: ["Oficina", "Seleccione oficina"],
  names: ["office", "oficina", "sede", "idSede"],
  ids: ["office", "oficina", "sede", "idSede"],
};
const ACCEPT: SemanticControlSpec = {
  role: "button",
  roleNames: ["Aceptar", "Continuar", "Siguiente"],
  names: ["accept", "aceptar", "continuar"],
  ids: ["accept", "aceptar", "continuar"],
  texts: ["Aceptar", "Continuar", "Siguiente"],
};
const INFORMATION_CONTINUE: SemanticControlSpec = {
  role: "button",
  roleNames: ["Entrar", "Continuar", "Aceptar"],
  names: ["entrar", "continuar", "btnSubmit"],
  ids: ["entrar", "continuar", "btnSubmit"],
  texts: ["Entrar", "Continuar", "Aceptar"],
};
const DOCUMENT_TYPE: SemanticControlSpec = {
  role: "combobox",
  roleNames: ["Tipo de documento"],
  labels: ["Tipo de documento"],
  names: ["documentType", "tipoDocumento"],
  ids: ["documentType", "tipoDocumento"],
};
const DOCUMENT_NUMBER: SemanticControlSpec = {
  role: "textbox",
  roleNames: ["Número de documento", "NIE", "DNI", "Pasaporte"],
  labels: ["Número de documento", "NIE", "DNI", "Pasaporte"],
  names: ["documentNumber", "numeroDocumento", "nie", "dni", "pasaporte", "txtIdCitado"],
  ids: ["documentNumber", "numeroDocumento", "nie", "dni", "pasaporte", "txtIdCitado"],
};
const FULL_NAME: SemanticControlSpec = {
  role: "textbox",
  roleNames: ["Nombre completo", "Nombre y apellidos"],
  labels: ["Nombre completo", "Nombre y apellidos"],
  names: ["fullName", "nombre", "nombreCompleto", "txtDesCitado"],
  ids: ["fullName", "nombre", "nombreCompleto", "txtDesCitado"],
};
const NATIONALITY: SemanticControlSpec = {
  role: "combobox",
  roleNames: ["País de nacionalidad", "Nacionalidad"],
  labels: ["País de nacionalidad", "Nacionalidad"],
  names: ["nationality", "nacionalidad", "pais", "txtPaisNac"],
  ids: ["nationality", "nacionalidad", "pais", "txtPaisNac"],
};
const EMAIL: SemanticControlSpec = {
  role: "textbox",
  roleNames: ["Correo electrónico", "Email", "E-mail"],
  labels: ["Correo electrónico", "Email", "E-mail"],
  names: ["email", "correo", "emailUNO", "email1", "txtEmailCitado", "txtMailCitado"],
  ids: ["email", "correo", "emailUNO", "email1", "txtEmailCitado"],
};
const EMAIL_REPEAT: SemanticControlSpec = {
  role: "textbox",
  roleNames: [
    "Repite Correo electrónico",
    "Repita Correo electrónico",
    "Repetir correo electrónico",
    "Confirmar correo electrónico",
  ],
  labels: [
    "Repite Correo electrónico",
    "Repita Correo electrónico",
    "Repetir correo electrónico",
    "Confirmar correo electrónico",
  ],
  names: [
    "emailDOS",
    "email2",
    "emailRepeat",
    "repeatEmail",
    "correoRepetido",
  ],
  ids: [
    "emailDOS",
    "email2",
    "emailRepeat",
    "repeatEmail",
    "correoRepetido",
  ],
};
const PHONE: SemanticControlSpec = {
  role: "textbox",
  roleNames: ["Teléfono móvil", "Teléfono", "Móvil"],
  labels: ["Teléfono móvil", "Teléfono", "Móvil"],
  names: ["phone", "telefono", "movil", "txtTelefonoCitado", "telefonoCitado"],
  ids: ["phone", "telefono", "movil", "txtTelefonoCitado", "telefonoCitado"],
};
const NEXT: SemanticControlSpec = {
  role: "button",
  roleNames: ["Siguiente", "Aceptar", "Continuar"],
  names: ["siguiente", "accept", "continuar", "btnSiguiente"],
  ids: ["siguiente", "accept", "continuar", "btnSiguiente"],
  texts: ["Siguiente", "Aceptar", "Continuar"],
};
const REQUEST_APPOINTMENT: SemanticControlSpec = {
  role: "button",
  roleNames: ["Solicitar cita"],
  names: ["btnEnviar", "solicitarCita"],
  ids: ["btnEnviar", "solicitarCita"],
  texts: ["Solicitar cita"],
};
const CONSULT_APPOINTMENT: SemanticControlSpec = {
  role: "button",
  roleNames: ["Consultar Citas Confirmadas", "Consultar cita"],
  names: ["btnConsultar", "consultarCita"],
  ids: ["btnConsultar", "consultarCita"],
  texts: ["Consultar Citas Confirmadas", "Consultar cita"],
};
const REVIEW_SUBMIT: SemanticControlSpec = {
  role: "button",
  roleNames: ["Confirmar cita", "Confirmar"],
  names: ["confirmarCita", "submitAppointment", "btnConfirmar"],
  ids: ["confirmarCita", "submitAppointment", "btnConfirmar"],
  texts: ["Confirmar cita", "Confirmar"],
};
const CONFIRMED_CONTINUE: SemanticControlSpec = {
  role: "button",
  roleNames: ["Continuar", "Justificante", "Descargar justificante"],
  names: ["continuar", "justificante"],
  ids: ["continuar", "justificante"],
  texts: ["Continuar", "Justificante", "Descargar justificante"],
};
const ACCESS_WITHOUT_CLAVE: SemanticControlSpec = {
  ids: ["btnEntrar"],
  texts: [
    "Presentación sin Cl@ve",
    "Presentación sin Clave",
    "Sin certificado",
    "Acceso sin certificado",
  ],
  textSelector: "p, button, a[role=button], [role=button]",
};

type HandlerDefinition = {
  readonly state: PageState;
  readonly capability:
    | Parameters<typeof hasCapability>[1]
    | readonly Parameters<typeof hasCapability>[1][];
  readonly execute: (context: HandlerContext) => Promise<HandlerResult>;
  readonly precondition: (context: HandlerContext) => Promise<boolean>;
  readonly postStates: readonly PageState[];
};

export function controlsUnresolvedReason(state: PageState): string | null {
  switch (state) {
    case PageState.PROVINCE:
    case PageState.PROCEDURE:
    case PageState.INFORMATION:
    case PageState.ACCESS_BRANCH:
    case PageState.IDENTITY:
    case PageState.OPTIONS:
    case PageState.OFFICE:
    case PageState.CONTACT:
    case PageState.SLOT:
    case PageState.REVIEW:
    case PageState.CONFIRMED:
      return `${state}_CONTROLS_UNRESOLVED`;
    default:
      return null;
  }
}

function procedureMatchesConfigured(
  observedProcedure: string,
  configuredProcedure: string,
): boolean {
  const observed = normalizeText(observedProcedure);
  const configured = normalizeText(configuredProcedure);
  if (observed.length === 0 || configured.length === 0) return false;
  if (observed === configured) return true;
  const isHuellas = (value: string) =>
    value === "huellas" || /\btoma de huellas?\b/.test(value);
  return isHuellas(observed) && isHuellas(configured);
}

class TomaActionHandler implements VerifiedPageHandler {
  public readonly id: string;

  public constructor(
    private readonly definition: HandlerDefinition,
    private readonly configuredProcedure: string,
    private readonly page: Page,
    private readonly controlReadinessTimeoutMs: number,
  ) {
    this.id = `toma-de-huellas:${definition.state.toLocaleLowerCase("en")}`;
  }

  public supports(context: HandlerContext): boolean {
    const requiredCapabilities = Array.isArray(this.definition.capability)
      ? this.definition.capability
      : [this.definition.capability];
    return (
      context.state === this.definition.state &&
      requiredCapabilities.some((capability) =>
        hasCapability(context.capabilities, capability)
      ) &&
      procedureMatchesConfigured(context.procedure, this.configuredProcedure)
    );
  }

  public verifyPrecondition(context: HandlerContext): Promise<boolean> {
    return waitForControlReadiness(
      this.page,
      () => this.definition.precondition(context),
      {
        timeoutMs: this.controlReadinessTimeoutMs,
        isTransientError: isTransientControlResolutionError,
      },
    );
  }

  public execute(context: HandlerContext): Promise<HandlerResult> {
    return this.definition.execute(context);
  }

  public async verifyPostcondition(
    context: HandlerPostconditionContext,
  ): Promise<boolean> {
    if (!context.result.changed) return false;
    if (
      context.afterState === PageState.NO_SLOTS ||
      context.afterState === PageState.INTERACTION_GATE
    ) {
      return true;
    }
    return this.definition.postStates.includes(context.afterState);
  }
}

async function click(
  actions: BrowserActionSequence,
  page: Page,
  locator: Locator,
  marker: string,
): Promise<HandlerResult> {
  await actions.click(page, locator);
  return { changed: true, marker };
}

async function visibleEmailControlCount(page: Page): Promise<number> {
  const controls = page.locator("input:not([type=hidden]), textarea");
  let count = 0;
  for (let index = 0; index < await controls.count(); index += 1) {
    const control = controls.nth(index);
    if (!(await control.isVisible())) continue;
    const description = await control.evaluate((element) => {
      const field = element as HTMLInputElement | HTMLTextAreaElement;
      const labelled = Array.from(field.labels ?? []).map(
        (label) => label.textContent ?? "",
      );
      return [
        element.getAttribute("type") ?? "",
        element.getAttribute("name") ?? "",
        element.id,
        element.getAttribute("aria-label") ?? "",
        element.getAttribute("placeholder") ?? "",
        ...labelled,
      ].join(" ");
    });
    const normalized = normalizeText(description);
    if (normalized.includes("email") || normalized.includes("correo")) count += 1;
  }
  return count;
}

async function findProcedureOffice(page: Page): Promise<Locator | null> {
  return await findSemanticControl(page, OFFICE) ??
    await findUniqueSelectByContext(page, [
      "oficina",
      "seleccione oficina",
      "selecciona oficina",
      "sede",
    ]);
}

async function selectProcedureOfficeIfPresent(
  page: Page,
  bookingCase: TomaDeHuellasHandlerDependencies["bookingCase"],
  actions: BrowserActionSequence,
  randomOfficeIndex: TomaDeHuellasHandlerDependencies["randomOfficeIndex"],
): Promise<boolean> {
  const office = await findProcedureOffice(page);
  if (!office) return false;
  await selectOffice(office, bookingCase, actions, true, randomOfficeIndex);
  return true;
}

async function selectDependentProcedure(
  page: Page,
  bookingCase: TomaDeHuellasHandlerDependencies["bookingCase"],
  waitMs: number,
  actions: BrowserActionSequence,
): Promise<Locator | null> {
  return resolveDependentProcedureSelection(page, bookingCase, {
    waitMs,
    selectOption: (select, targets) =>
      selectOptionBySemanticTarget(select, targets, false, actions),
  });
}

async function selectOffice(
  office: Locator,
  bookingCase: TomaDeHuellasHandlerDependencies["bookingCase"],
  actions: BrowserActionSequence,
  allowRandomConcreteFallback = false,
  randomOfficeIndex: TomaDeHuellasHandlerDependencies["randomOfficeIndex"] = undefined,
): Promise<void> {
  if (bookingCase.acceptableOffices.length === 0) {
    await (allowRandomConcreteFallback
      ? selectAnyOfficeOrRandomUsableOption(office, randomOfficeIndex, actions)
      : selectAnyOfficeOption(office, actions));
    return;
  }
  await selectOptionBySemanticTarget(
    office,
    bookingCase.acceptableOffices,
    false,
    actions,
  );
}

export function createTomaDeHuellasHandlers(
  dependencies: TomaDeHuellasHandlerDependencies,
): readonly VerifiedPageHandler[] {
  const { page, bookingCase } = dependencies;
  const actions = dependencies.actionSequence ?? new BrowserActionSequence({
    delayMs: dependencies.actionDelayMs ?? 0,
    initialDwellMs: dependencies.actionDelayMs ?? 0,
    ...(dependencies.actionSleep === undefined
      ? {}
      : { sleep: dependencies.actionSleep }),
  });
  const captureFilled = async (
    label: ActionScreenshotLabel,
  ): Promise<void> => {
    try {
      await dependencies.captureFilled?.(label);
    } catch {
      // Diagnostics must never alter the appointment flow.
    }
  };
  const definitions: HandlerDefinition[] = [
    {
      state: PageState.PROVINCE,
      capability: "provinceSelection",
      precondition: async (context) => {
        const required: SemanticControlSpec[] = [PROVINCE, ACCEPT];
        if (hasCapability(context.capabilities, "procedureGroup")) {
          required.push(PROCEDURE_GROUP);
        }
        if (!(await canResolveControls(page, required))) return false;
        return !hasCapability(context.capabilities, "officeSelection") ||
          (await findProcedureOffice(page)) !== null;
      },
      execute: async () => {
        const province = await requireSemanticControl(page, PROVINCE, "province");
        await selectOptionBySemanticTarget(
          province,
          [bookingCase.provincePreference],
          false,
          actions,
        );

        // The live entry page can be a composite form. Fill its optional
        // controls in visual dependency order, but submit the form only once.
        const officeSelected = await selectProcedureOfficeIfPresent(
          page,
          bookingCase,
          actions,
          dependencies.randomOfficeIndex,
        );
        const hasProcedureGroup =
          (await findSemanticControl(page, PROCEDURE_GROUP)) !== null;
        const procedure = await selectDependentProcedure(
          page,
          bookingCase,
          officeSelected || hasProcedureGroup ? 3_000 : 0,
          actions,
        );
        const accept = await requireSemanticControl(page, ACCEPT, "entry submit");
        await captureFilled("province-filled");
        return click(
          actions,
          page,
          accept,
          "entry-selection-complete",
        );
      },
      postStates: [PageState.PROCEDURE, PageState.INFORMATION],
    },
    {
      state: PageState.PROCEDURE,
      capability: ["procedureGroup", "subProcedure"],
      precondition: async () =>
        await canResolveControls(page, [ACCEPT]) &&
        ((await findUniqueSelectContainingTarget(
          page,
          bookingProcedureTargets(bookingCase),
        )) !== null ||
          (await findProcedureOffice(page)) !== null ||
          (await findSemanticControl(page, PROCEDURE_GROUP)) !== null),
      execute: async () => {
        const officeSelected = await selectProcedureOfficeIfPresent(
          page,
          bookingCase,
          actions,
          dependencies.randomOfficeIndex,
        );
        const hasProcedureGroup =
          (await findSemanticControl(page, PROCEDURE_GROUP)) !== null;
        const procedure = await selectDependentProcedure(
          page,
          bookingCase,
          officeSelected || hasProcedureGroup ? 3_000 : 0,
          actions,
        );
        if (!procedure) throw new Error("required control not found: procedure");
        const accept = await requireSemanticControl(page, ACCEPT, "procedure submit");
        await captureFilled("procedure-filled");
        return click(
          actions,
          page,
          accept,
          "procedure-selected",
        );
      },
      postStates: [
        PageState.INFORMATION,
        PageState.ACCESS_BRANCH,
        PageState.IDENTITY,
        PageState.NO_SLOTS,
      ],
    },
    {
      state: PageState.INFORMATION,
      capability: "informationPage",
      precondition: async () =>
        await canResolveControls(page, [INFORMATION_CONTINUE]) ||
        await canResolveControls(page, [ACCESS_WITHOUT_CLAVE]),
      execute: async () => {
        const control = await waitForPreferredSemanticControl(
          page,
          ACCESS_WITHOUT_CLAVE,
          INFORMATION_CONTINUE,
          "information continue",
          3_000,
        );
        await captureFilled("information-ready");
        return click(actions, page, control, "information-accepted");
      },
      postStates: [
        PageState.ACCESS_BRANCH,
        PageState.IDENTITY,
        PageState.CONTACT,
        PageState.SLOT,
      ],
    },
    {
      state: PageState.ACCESS_BRANCH,
      capability: "accessMethod",
      precondition: async () => canResolveControls(page, [ACCESS_WITHOUT_CLAVE]),
      execute: async () => {
        const control = await requireSemanticControl(
          page,
          ACCESS_WITHOUT_CLAVE,
          "access branch",
        );
        await captureFilled("access-branch-ready");
        return click(actions, page, control, "access-branch-selected");
      },
      postStates: [PageState.IDENTITY],
    },
    {
      state: PageState.IDENTITY,
      capability: "identityFields",
      precondition: async () =>
        canResolveControls(page, [DOCUMENT_NUMBER, FULL_NAME, ACCEPT]),
      execute: async () => {
        const documentType = await findSemanticControl(page, DOCUMENT_TYPE);
        if (documentType) {
          await selectOptionBySemanticTarget(
            documentType,
            [bookingCase.documentType],
            false,
            actions,
          );
        }
        const documentNumber = await requireSemanticControl(
          page,
          DOCUMENT_NUMBER,
          "document number",
        );
        await actions.fill(
          page,
          documentNumber,
          identityDocumentInput(bookingCase.documentNumber),
        );
        const fullName = await requireSemanticControl(page, FULL_NAME, "full name");
        await actions.fill(
          page,
          fullName,
          identityNameInput(bookingCase.fullName),
        );
        const nationality = await findSemanticControl(page, NATIONALITY);
        if (nationality) {
          await selectOptionBySemanticTarget(
            nationality,
            [bookingCase.nationality],
            bookingCase.nationality.trim().length === 0,
            actions,
          );
        }
        const accept = await requireSemanticControl(page, ACCEPT, "identity submit");
        await captureFilled("identity-filled");
        return click(
          actions,
          page,
          accept,
          "identity-entered",
        );
      },
      postStates: [PageState.OPTIONS],
    },
    {
      state: PageState.OPTIONS,
      capability: "actionMenu",
      precondition: async () =>
        canResolveControls(
          page,
          [
            bookingCase.appointmentIntent === AppointmentIntent.CREATE_NEW
              ? REQUEST_APPOINTMENT
              : CONSULT_APPOINTMENT,
          ],
        ),
      execute: async () => {
        const recovery =
          bookingCase.appointmentIntent === AppointmentIntent.RECOVER_EXISTING;
        const control = await requireSemanticControl(
          page,
          recovery ? CONSULT_APPOINTMENT : REQUEST_APPOINTMENT,
          recovery ? "consult appointment" : "request appointment",
        );
        await captureFilled("options-ready");
        return click(
          actions,
          page,
          control,
          recovery ? "existing-appointment-requested" : "new-appointment-requested",
        );
      },
      postStates: [
        PageState.OFFICE,
        PageState.IDENTITY,
        PageState.CONFIRMED,
        PageState.RECEIPT,
      ],
    },
    {
      state: PageState.OFFICE,
      capability: "officeSelection",
      precondition: async () => canResolveControls(page, [OFFICE, NEXT]),
      execute: async () => {
        const office = await requireSemanticControl(page, OFFICE, "office");
        try {
          await office.evaluate((element) => {
            if (!(element instanceof HTMLSelectElement)) return;
            const list = document.createElement("div");
            list.dataset.citaOfficeOptions = "expanded";
            list.setAttribute("role", "listbox");
            list.setAttribute("aria-label", "Opciones de oficina disponibles");
            Object.assign(list.style, {
              background: "white",
              border: "1px solid #777",
              color: "black",
              display: "block",
              font: "inherit",
              marginTop: "4px",
              maxHeight: "none",
              padding: "2px",
              width: `${Math.max(element.getBoundingClientRect().width, 320)}px`,
            });
            for (const option of element.options) {
              const row = document.createElement("div");
              row.setAttribute("role", "option");
              row.setAttribute("aria-selected", String(option.selected));
              row.textContent = option.textContent?.trim() ?? "";
              Object.assign(row.style, {
                background: option.selected ? "#cfe8ff" : "white",
                padding: "4px 8px",
              });
              list.append(row);
            }
            element.insertAdjacentElement("afterend", list);
          });
          await captureFilled("office-options-expanded");
        } finally {
          await page.locator("[data-cita-office-options]").evaluateAll((elements) => {
            for (const element of elements) element.remove();
          }).catch(() => undefined);
        }
        await selectOffice(
          office,
          bookingCase,
          actions,
          true,
          dependencies.randomOfficeIndex,
        );
        const next = await requireSemanticControl(page, NEXT, "office continue");
        await captureFilled("office-filled");
        return click(
          actions,
          page,
          next,
          "office-selected",
        );
      },
      postStates: [PageState.INFORMATION, PageState.CONTACT, PageState.SLOT],
    },
    {
      state: PageState.CONTACT,
      capability: "contactFields",
      precondition: async () => {
        if (!(await canResolveControls(page, [EMAIL, PHONE, NEXT]))) return false;
        return (await visibleEmailControlCount(page)) <= 1 ||
          (await findSemanticControl(page, EMAIL_REPEAT)) !== null;
      },
      execute: async () => {
        const email = await requireSemanticControl(page, EMAIL, "email");
        await actions.fill(page, email, bookingCase.email);
        const emailRepeat = await findSemanticControl(page, EMAIL_REPEAT);
        if (emailRepeat) await actions.fill(page, emailRepeat, bookingCase.email);
        else if (await visibleEmailControlCount(page) > 1) {
          throw new Error("required control not found: repeated email");
        }
        const phone = await requireSemanticControl(page, PHONE, "phone");
        const contactPhone = dependencies.contactPhoneProvider === undefined
          ? bookingCase.phone
          : await dependencies.contactPhoneProvider();
        await actions.fill(page, phone, contactPhone);
        const next = await requireSemanticControl(page, NEXT, "contact continue");
        await captureFilled("contact-filled");
        return click(
          actions,
          page,
          next,
          "contact-entered",
        );
      },
      postStates: [PageState.SLOT],
    },
    {
      state: PageState.SLOT,
      capability: "slotList",
      precondition: async () =>
        (await hasSelectableSlot(page)) && canResolveControls(page, [NEXT]),
      execute: async () => {
        await captureFilled("slot-options-visible");
        const selected = await inspectEarliestSlot(
          page.getByRole("radio"),
          bookingCase,
        );
        await actions.check(page, selected.locator);
        await dependencies.selectedSlot.rememberSelection?.({
          date: selected.date,
          time: selected.time,
          preferenceTier: selected.preferenceTier,
          idealDate: selected.idealDate,
          idealTime: selected.idealTime,
        });
        // Deliberately retain only a constant run-local marker, never a live
        // slot value/token that could be replayed by another run.
        dependencies.selectedSlot.remember("selected-in-this-run");
        const next = await requireSemanticControl(page, NEXT, "slot continue");
        await captureFilled("slot-filled");
        await click(
          actions,
          page,
          next,
          "slot-selected",
        );
        const confirmation = await waitForSlotConfirmation(page);
        if (confirmation) {
          await captureFilled("slot-confirmation-ready");
          await click(actions, page, confirmation, "slot-reservation-confirmed");
        }
        return { changed: true, marker: "slot-selected" };
      },
      postStates: [PageState.REVIEW],
    },
    {
      state: PageState.REVIEW,
      capability: "reviewSummary",
      precondition: async () => {
        if (bookingCase.appointmentIntent !== AppointmentIntent.CREATE_NEW) {
          return false;
        }
        const binding = dependencies.finalSubmitDispatcher.binding;
        if (binding.caseId !== bookingCase.caseId || binding.runId !== dependencies.runId) {
          return false;
        }
        return canResolveControls(page, [REVIEW_SUBMIT]);
      },
      execute: async () => {
        if (bookingCase.appointmentIntent === AppointmentIntent.RECOVER_EXISTING) {
          throw new Error("RECOVER_EXISTING must never execute review submit");
        }
        for (const agreement of await requiredReviewAgreements(page)) {
          await actions.check(page, agreement);
        }
        const submit = await requireSemanticControl(
          page,
          REVIEW_SUBMIT,
          "final submit",
        );
        await captureFilled("review-filled");
        await dependencies.finalSubmitDispatcher.dispatch({
          bookingCaseId: bookingCase.caseId,
          operation: bookingCase.appointmentIntent,
          perform: async () => actions.click(page, submit),
        });
        return { changed: true, marker: "final-submit-dispatched" };
      },
      postStates: [PageState.CONFIRMED, PageState.RECEIPT],
    },
    {
      state: PageState.CONFIRMED,
      capability: "successNumber",
      precondition: async () => canResolveControls(page, [CONFIRMED_CONTINUE]),
      execute: async () => {
        const control = await requireSemanticControl(
          page,
          CONFIRMED_CONTINUE,
          "confirmation continue",
        );
        await captureFilled("confirmed-ready");
        return click(actions, page, control, "confirmation-observed");
      },
      postStates: [PageState.RECEIPT],
    },
  ];

  return definitions.map(
    (definition) => new TomaActionHandler(
      definition,
      bookingCase.procedure,
      page,
      dependencies.controlReadinessTimeoutMs ?? CONTROL_READINESS_TIMEOUT_MS,
    ),
  );
}

async function hasSelectableSlot(page: Page): Promise<boolean> {
  const radios = page.getByRole("radio");
  for (let index = 0; index < (await radios.count()); index += 1) {
    const radio = radios.nth(index);
    if ((await radio.isVisible()) && (await radio.isEnabled())) return true;
  }
  return false;
}

async function requiredReviewAgreements(page: Page): Promise<Locator[]> {
  const checkboxes = page.locator('input[type="checkbox"]');
  const agreements: Locator[] = [];
  for (let index = 0; index < await checkboxes.count(); index += 1) {
    const checkbox = checkboxes.nth(index);
    if (
      !(await checkbox.isVisible().catch(() => false)) ||
      !(await checkbox.isEnabled().catch(() => false))
    ) continue;
    if (await reviewAgreementIsRequired(checkbox)) agreements.push(checkbox);
  }
  return agreements;
}

async function reviewAgreementIsRequired(checkbox: Locator): Promise<boolean> {
  return checkbox.evaluate((element) => {
    if (!(element instanceof HTMLInputElement)) return false;
    if (element.required || element.getAttribute("aria-required") === "true") {
      return true;
    }
    if (element.matches('#chkTotal, input[name="chkTotal"]')) return true;

    const labelledBy = element.getAttribute("aria-labelledby");
    const labelledText = labelledBy === null
      ? ""
      : labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
    const forLabel = element.id.length === 0
      ? null
      : document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
    const requiredContainer = element.closest(
      ".required, [aria-required=\"true\"], [data-required=\"true\"]",
    );
    const description = [
      element.name,
      element.id,
      element.getAttribute("aria-label") ?? "",
      labelledText,
      forLabel?.textContent ?? "",
      element.closest("label")?.textContent ?? "",
    ].join(" ")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLocaleLowerCase("es");
    if (
      requiredContainer !== null ||
      /\brequired\b|\bobligatori[oa]\b/.test(description)
    ) return true;
    if (/\b(newsletter|publicidad|marketing|promocion(?:es)?)\b/.test(description)) {
      return false;
    }
    if (
      /\bno\s+(?:deseo|autorizo|acepto|quiero|consiento)\b/.test(description) ||
      /\b(rechaz[oa]|incorrect[oa]s?)\b/.test(description)
    ) return false;
    if (
      /\b(correo|email)\b/.test(description) &&
      /\b(cita|datos?)\b/.test(description)
    ) return true;
    if (/\b(recibir|comunicaciones?)\b/.test(description)) return false;
    return /\b(estoy\s+conforme|confirmo|declaro)\b/.test(description) &&
      /\b(datos?|informacion|cita|pantalla|correct[oa]s?)\b/.test(description);
  });
}

async function waitForSlotConfirmation(
  page: Page,
  timeoutMs = 1_500,
): Promise<Locator | null> {
  const deadlineAt = Date.now() + timeoutMs;
  do {
    const buttons = page.locator("button:visible");
    const matching: Locator[] = [];
    for (let index = 0; index < await buttons.count(); index += 1) {
      const button = buttons.nth(index);
      if (normalizeText(await button.innerText()) === "si") {
        matching.push(button);
      }
    }
    if (matching.length === 1) return matching[0]!;
    if (matching.length > 1) {
      throw new Error("slot confirmation control is ambiguous");
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return null;
    await page.waitForTimeout(Math.min(50, remainingMs));
  } while (true);
}

export async function findEarliestSlot(
  locator: Locator,
  bookingCase: Pick<
    BookingCase,
    "acceptableDates" | "acceptableTimeRanges" | "appointmentWindow"
  >,
): Promise<Locator> {
  return (await inspectEarliestSlot(locator, bookingCase)).locator;
}

/** The preference facts attached to the run-local selected slot. */
export type AppointmentSlotSelection = AppointmentSelectionMetadata;

export interface InspectedAppointmentSlot extends AppointmentSlotSelection {
  readonly locator: Locator;
}

/**
 * Inspect and rank every enabled ordinary slot with the domain policy. The
 * returned locator is still the only browser handle; the other fields are
 * sanitized run-local facts useful to recovery and timeline consumers.
 */
export async function inspectEarliestSlot(
  locator: Locator,
  bookingCase: Pick<
    BookingCase,
    "acceptableDates" | "acceptableTimeRanges" | "appointmentWindow"
  >,
): Promise<InspectedAppointmentSlot> {
  const count = await locator.count();
  if (count === 0) throw new Error("no selectable slots were found");

  const observed: Array<{
    readonly locator: Locator;
    readonly date: string;
    readonly time: string;
  }> = [];
  for (let index = 0; index < count; index += 1) {
    const radio = locator.nth(index);
    if (!(await radio.isEnabled())) continue;
    const label = await slotDescription(radio);
    const date = slotDate(label);
    const time = slotTime(label);
    // An unparseable live candidate cannot be selected or used as a fallback.
    if (date === null || time === null) continue;
    if (!legacySlotMatches(bookingCase, date, time)) continue;
    observed.push({ locator: radio, date, time });
  }

  const ranked = rankAppointmentCandidates(
    observed,
    bookingCase.appointmentWindow,
  );
  const selected = ranked[0];
  if (selected === undefined) {
    throw new Error("no slot satisfies the booking case preferences");
  }
  const preferenceTier = appointmentPreferenceTier(
    selected,
    bookingCase.appointmentWindow,
  );
  if (preferenceTier === null) {
    // rankAppointmentCandidates already excludes this case; keep the guard
    // here so a future classifier change still fails closed at the boundary.
    throw new Error("no slot satisfies the booking case preferences");
  }
  return {
    locator: selected.locator,
    date: selected.date,
    time: selected.time,
    preferenceTier,
    idealDate: appointmentDateIsIdeal(selected.date, bookingCase.appointmentWindow),
    idealTime: appointmentTimeIsIdeal(selected.time, bookingCase.appointmentWindow),
  };
}

async function slotDescription(radio: Locator): Promise<string> {
  return radio.evaluate((element) => {
    const descriptions: string[] = [];
    const values: Array<string | null | undefined> = [];
    values.push(element.getAttribute("aria-label"));
    values.push(element.getAttribute("title"));
    const id = element.id;
    const explicit = id
      ? document.querySelector(`label[for=${JSON.stringify(id)}]`)
      : null;
    values.push(
      explicit instanceof HTMLElement ? explicit.innerText : explicit?.textContent,
    );
    const wrappingLabel = element.closest("label");
    values.push(wrappingLabel?.innerText);

    let ancestor = element.parentElement;
    for (let depth = 0; depth < 6 && ancestor; depth += 1) {
      values.push(ancestor.innerText || ancestor.textContent);
      ancestor = ancestor.parentElement;
    }
    for (const value of values) {
      const normalized = (value ?? "").replace(/\s+/g, " ").trim();
      if (normalized.length > 0 && !descriptions.includes(normalized)) {
        descriptions.push(normalized);
      }
    }
    for (const description of descriptions) {
      const dates = description.match(
        /(?:\d{4}[./-]\d{1,2}[./-]\d{1,2}|\d{1,2}[./-]\d{1,2}[./-]\d{4})/g,
      );
      const times = description.match(/(?:[01]?\d|2[0-3]):[0-5]\d/g);
      if (dates?.length === 1 && times?.length === 1) return description;
    }
    return (
      descriptions[0] ??
      (element.getAttribute("value") ?? "").replace(/\s+/g, " ").trim()
    );
  });
}

function legacySlotMatches(
  bookingCase: Pick<BookingCase, "acceptableDates" | "acceptableTimeRanges" | "appointmentWindow">,
  date: string,
  time: string,
): boolean {
  // Task 1 keeps these fields for callers that still construct a legacy
  // BookingCase. A normalized appointmentWindow is authoritative whenever it
  // is present, so an ideal date never becomes a hard time filter.
  if (bookingCase.appointmentWindow !== undefined) return true;
  const dateMatches = bookingCase.acceptableDates.length === 0 ||
    bookingCase.acceptableDates.includes(date);
  const timeMatches = bookingCase.acceptableTimeRanges.length === 0 ||
    bookingCase.acceptableTimeRanges.some(
      ({ start, end }) => time >= start && time < end,
    );
  return dateMatches && timeMatches;
}

function slotDate(label: string): string | null {
  const iso = label.match(
    /(\d{4})[./-](\d{1,2})[./-](\d{1,2})/,
  );
  if (iso) return validSlotDate(iso[1], iso[2], iso[3]);
  const european = label.match(
    /(\d{1,2})[./-](\d{1,2})[./-](\d{4})/,
  );
  return european
    ? validSlotDate(european[3], european[2], european[1])
    : null;
}

function slotTime(label: string): string | null {
  const match = label.match(/([01]?\d|2[0-3]):([0-5]\d)/);
  return match ? `${match[1]!.padStart(2, "0")}:${match[2]}` : null;
}

function validSlotDate(
  yearValue: string | undefined,
  monthValue: string | undefined,
  dayValue: string | undefined,
): string | null {
  if (!yearValue || !monthValue || !dayValue) return null;
  const year = Number.parseInt(yearValue, 10);
  const month = Number.parseInt(monthValue, 10);
  const day = Number.parseInt(dayValue, 10);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  if (
    yearValue.length !== 4 ||
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth[month - 1]!
  ) {
    return null;
  }
  return [
    year.toString().padStart(4, "0"),
    month.toString().padStart(2, "0"),
    day.toString().padStart(2, "0"),
  ].join("-");
}
