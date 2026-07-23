export interface ProcedureOption {
  readonly code: string;
  readonly name: string;
  readonly websiteText: string;
}

export const PROCEDURE_OPTIONS: readonly ProcedureOption[] = [
  {
    code: "certificados_concordancia",
    name: "姓名一致证明",
    websiteText: "POLICIA - CERTIFICADOS CONCORDANCIA",
  },
  {
    code: "recogida_tie",
    name: "领取外国人身份证（TIE）",
    websiteText: "POLICIA - RECOGIDA DE TARJETA DE IDENTIDAD DE EXTRANJERO (TIE)",
  },
  {
    code: "titulos_viaje",
    name: "旅行证件",
    websiteText: "POLICIA - TÍTULOS DE VIAJE",
  },
  {
    code: "documentos_asilo",
    name: "庇护申请人证件签发或续期",
    websiteText:
      "POLICIA-EXPEDICIÓN/RENOVACIÓN DE DOCUMENTOS DE SOLICITANTES DE ASILO",
  },
  {
    code: "carta_invitacion",
    name: "邀请函",
    websiteText: "POLICIA-CARTA DE INVITACIÓN",
  },
  {
    code: "certificados_nie",
    name: "NIE 证明及号码分配",
    websiteText: "POLICIA-CERTIFICADOS Y ASIGNACION NIE (NO COMUNITARIOS)",
  },
  {
    code: "informacion_comisaria",
    name: "警察局手续咨询",
    websiteText: "POLICIA-INFORMACION DE TRÁMITES DE LA COMISARÍA DE POLICIA",
  },
  {
    code: "cedula_inscripcion",
    name: "登记证",
    websiteText: "POLICÍA - CÉDULA DE INSCRIPCIÓN",
  },
  {
    code: "solicitud_apatrida",
    name: "无国籍身份申请",
    websiteText: "POLICÍA - SOLICITUD DE APATRIDA",
  },
  {
    code: "proteccion_temporal_ucrania",
    name: "乌克兰临时保护申请",
    websiteText:
      "POLICÍA - UCRANIA: SOLICITUD PROTECCIÓN TEMPORAL DESPLAZADOS",
  },
  {
    code: "tarjeta_conflicto_ucrania",
    name: "乌克兰冲突流离失所者卡",
    websiteText: "POLICÍA TARJETA CONFLICTO UCRANIA",
  },
  {
    code: "documentos_apatrida",
    name: "无国籍申请证件签发或续期",
    websiteText:
      "POLICÍA-EXPEDICIÓN/RENOVACIÓN DE DOCUMENTOS DE SOLICITUD DE APATRIDA",
  },
  {
    code: "recogida_tarjeta_roja",
    name: "领取红卡（国际保护）",
    websiteText:
      "POLICÍA-RECOGIDA DE TARJETA ROJA (PROTECCIÓN INTERNACIONAL)",
  },
  {
    code: "solicitud_asilo",
    name: "庇护申请",
    websiteText: "POLICÍA-SOLICITUD ASILO",
  },
  {
    code: "toma_huellas",
    name: "按指纹及制卡",
    websiteText:
      "POLICÍA-TOMA DE HUELLAS (EXPEDICIÓN DE TARJETA) INICIAL, RENOVACIÓN, DUPLICADO Y LEY 14/2013",
  },
];

const BY_CODE = new Map(
  PROCEDURE_OPTIONS.map((option) => [option.code, option.websiteText]),
);

export function resolveProcedureChoice(choice: string): string {
  const trimmed = choice.trim();
  if (trimmed.length === 0) throw new Error("procedure choice is empty");
  const code = trimmed.toLocaleLowerCase("en").replace(/[\s-]+/g, "_");
  return BY_CODE.get(code) ?? trimmed;
}
