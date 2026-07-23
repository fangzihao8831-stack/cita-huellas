export const CAPABILITY_NAMES = [
  "provinceSelection",
  "procedureGroup",
  "subProcedure",
  "informationPage",
  "accessMethod",
  "identityFields",
  "actionMenu",
  "upstreamOfficeCondition",
  "officeSelection",
  "contactFields",
  "slotList",
  "reviewSummary",
  "successNumber",
  "receiptEntry",
  "noSlotsBody",
  "interactionGate",
  "rateLimitedPage",
  "blockedPage",
  "errorPage",
] as const;

export type CapabilityName = (typeof CAPABILITY_NAMES)[number];

export interface PageCapabilities {
  readonly title: string;
  readonly path: string;
  readonly headings: readonly string[];
  readonly semanticText: readonly string[];
  readonly evidence: Readonly<Record<CapabilityName, readonly string[]>>;
}

export function emptyCapabilities(
  metadata: Partial<Pick<PageCapabilities, "title" | "path" | "headings" | "semanticText">> = {},
): PageCapabilities {
  return {
    title: metadata.title ?? "",
    path: metadata.path ?? "",
    headings: metadata.headings ?? [],
    semanticText: metadata.semanticText ?? [],
    evidence: CAPABILITY_NAMES.reduce<Record<CapabilityName, readonly string[]>>(
      (record, name) => {
        record[name] = [];
        return record;
      },
      {} as Record<CapabilityName, readonly string[]>,
    ),
  };
}

export function hasCapability(
  capabilities: PageCapabilities,
  name: CapabilityName,
): boolean {
  return capabilities.evidence[name].length > 0;
}

export function markCapability(
  capabilities: PageCapabilities,
  name: CapabilityName,
  evidence: string,
): PageCapabilities {
  return {
    ...capabilities,
    evidence: {
      ...capabilities.evidence,
      [name]: [...capabilities.evidence[name], evidence],
    },
  };
}
