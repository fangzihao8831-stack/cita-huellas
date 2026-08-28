import { describe, expect, it } from "vitest";

import {
  autoFicationsConfigFromUnifiedSettings,
  autoFicationsConfigForProvince,
  loadAutoFicationsConfig,
  loadBarcelonaAutoFicationsConfig,
} from "../../src/sms/autofications-config.js";

describe("AutoFications configuration", () => {
  it("uses only unified credentials with fixed safe provider defaults", () => {
    const config = autoFicationsConfigFromUnifiedSettings({
      username: " account-1 ", apiKey: " secret-key ",
    });
    expect(config).toEqual({
      username: "account-1", apiKey: "secret-key", country: "ES", website: "4146",
      pollIntervalMs: 20_000, timeoutMs: 180_000, minimumBalance: 2,
    });
    expect(autoFicationsConfigFromUnifiedSettings({ username: "", apiKey: "" }))
      .toBeNull();
    expect(autoFicationsConfigForProvince("MADRID", config)).toBeNull();
    expect(autoFicationsConfigForProvince("barcelona", config)).toBe(config);
  });

  it("rejects partial unified credentials without exposing the secret", () => {
    const secret = "must-not-leak";
    expect(() => autoFicationsConfigFromUnifiedSettings({ username: "", apiKey: secret }))
      .toThrow("INVALID_UNIFIED_SETTINGS:autoVerification credentials");
    try {
      autoFicationsConfigFromUnifiedSettings({ username: "", apiKey: secret });
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
  });
  it("loads the Barcelona service with a provider-safe polling interval", () => {
    expect(loadAutoFicationsConfig({
      AUTOFICATIONS_USERNAME: " account-1 ",
      AUTOFICATIONS_API_KEY: " secret-key ",
    })).toEqual({
      username: "account-1",
      apiKey: "secret-key",
      country: "ES",
      website: "4146",
      pollIntervalMs: 20_000,
      timeoutMs: 180_000,
      minimumBalance: 2,
    });
  });

  it("stays disabled when neither credential is configured", () => {
    expect(loadAutoFicationsConfig({})).toBeNull();
  });

  it("uses AutoFications only for Barcelona appointments", () => {
    expect(loadBarcelonaAutoFicationsConfig("MADRID", {})).toBeNull();
    expect(() => loadBarcelonaAutoFicationsConfig("BARCELONA", {}))
      .toThrow("AUTOFICATIONS_CONFIG_REQUIRED");
    expect(loadBarcelonaAutoFicationsConfig("barcelona", {
      AUTOFICATIONS_USERNAME: "account-1",
      AUTOFICATIONS_API_KEY: "secret-key",
    })).toMatchObject({ username: "account-1", country: "ES" });
  });

  it("rejects partial credentials and unsafe polling intervals", () => {
    expect(() => loadAutoFicationsConfig({
      AUTOFICATIONS_USERNAME: "account-1",
    })).toThrow("AUTOFICATIONS_API_KEY_REQUIRED");
    expect(() => loadAutoFicationsConfig({
      AUTOFICATIONS_USERNAME: "account-1",
      AUTOFICATIONS_API_KEY: "secret-key",
      AUTOFICATIONS_POLL_SECONDS: "19",
    })).toThrow("INVALID_AUTOFICATIONS_POLL_SECONDS");
  });
});
