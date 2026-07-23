import { createHash } from "node:crypto";

import {
  CAPABILITY_NAMES,
  hasCapability,
  type PageCapabilities,
} from "../recognition/capabilities.js";
import { templatePagePath } from "../recognition/capability-extractor.js";

const PUBLIC_SEMANTIC_MARKERS = new Set([
  "no hay citas disponibles",
  "cita confirmada",
  "justificante",
  "localizador",
  "información",
  "solicitar cita",
  "interaction required",
  "servicio no disponible",
]);

export function sanitizedPageFingerprint(capabilities: PageCapabilities): string {
  const canonical = JSON.stringify({
    path: templatePagePath(capabilities.path),
    semanticText: [...new Set(capabilities.semanticText)]
      .filter((marker) => PUBLIC_SEMANTIC_MARKERS.has(marker))
      .sort(),
    capabilities: CAPABILITY_NAMES.filter((name) => hasCapability(capabilities, name)),
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}
