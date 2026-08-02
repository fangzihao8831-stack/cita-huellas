import { createHash } from "node:crypto";
import { resolve } from "node:path";

import {
  applicantTargets,
  readLocalApplicants,
} from "../src/security/local-applicant-source.js";

const source = await readLocalApplicants(
  resolve(process.cwd(), "applicant.local.json"),
);

console.log(JSON.stringify({
  schemaVersion: 2,
  applicantCount: source.applicants.length,
  enabledCount: source.applicants.filter(({ enabled }) => enabled).length,
  disabledCount: source.applicants.filter(({ enabled }) => !enabled).length,
  applicants: source.applicants.map((applicant) => ({
    applicant: createHash("sha256")
      .update(applicant.id, "utf8")
      .digest("hex")
      .slice(0, 12),
    enabled: applicant.enabled,
    targetCount: applicantTargets(applicant).length,
  })),
}));
