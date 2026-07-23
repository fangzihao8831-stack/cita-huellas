import { normalizeText } from "../recognition/normalize.js";

export interface ProvinceProfile {
  readonly code: string;
  readonly aliases: readonly string[];
  readonly textDifferences: readonly string[];
  readonly officeAliases: Readonly<Record<string, readonly string[]>>;
  readonly procedureAliases: readonly string[];
  readonly fixtureVerifiedFallbacks: readonly string[];
}

const PROFILES: readonly ProvinceProfile[] = [
  {
    code: "ASTURIAS",
    aliases: ["ASTURIAS", "PRINCIPADO DE ASTURIAS"],
    textDifferences: ["POLICIA TOMA DE HUELLAS EXPEDICION DE TARJETA"],
    officeAliases: {},
    procedureAliases: [
      "POLICIA TOMA DE HUELLAS",
      "POLICIA TOMA DE HUELLAS EXPEDICION DE TARJETA",
    ],
    fixtureVerifiedFallbacks: ["select[name=tramite]", "#btnAceptar"],
  },
  {
    code: "BARCELONA",
    aliases: ["BARCELONA"],
    textDifferences: ["NO HAY CITAS DISPONIBLES"],
    officeAliases: {},
    procedureAliases: ["POLICIA TOMA DE HUELLAS"],
    fixtureVerifiedFallbacks: ["text=No hay citas disponibles"],
  },
];

export function resolveProvinceAlias(value: string): string | null {
  const normalized = normalizeText(value);
  return (
    PROFILES.find(({ aliases }) =>
      aliases.some((alias) => normalizeText(alias) === normalized),
    )?.code ?? null
  );
}

export function provinceProfile(code: string): ProvinceProfile | null {
  return PROFILES.find((profile) => profile.code === code) ?? null;
}
