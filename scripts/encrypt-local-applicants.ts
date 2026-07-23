import { resolve } from "node:path";

import { prepareEncryptedApplicantVault } from "../src/security/applicant-vault.js";

const workspaceRoot = process.cwd();
const localAppData = process.env.LOCALAPPDATA;
const roamingAppData = process.env.APPDATA;
if (!localAppData || !roamingAppData) {
  throw new Error("LOCALAPPDATA and APPDATA are required");
}

const result = await prepareEncryptedApplicantVault({
  workspaceRoot,
  source: resolve(workspaceRoot, "applicant.local.json"),
  destination: resolve(localAppData, "cita-huellas", "data", "applicants.enc.json"),
  keyPath: resolve(roamingAppData, "cita-huellas", "keys", "applicants.key"),
});

console.log(
  `Encrypted applicant vault prepared (${result.enabledCount}/${result.applicantCount} enabled).`,
);
