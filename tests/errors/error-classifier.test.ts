import { describe, expect, it } from "vitest";

import { ErrorKind } from "../../src/domain/index.js";
import { ErrorClassifier } from "../../src/errors/error-classifier.js";

describe("ErrorClassifier", () => {
  const classifier = new ErrorClassifier();

  it("gives explicit blocking evidence global priority", () => {
    expect(
      classifier.classify({
        httpStatus: 429,
        semanticText: ["Access denied by intrusion prevention"],
        proxyErrorCode: "ERR_PROXY_CONNECTION_FAILED",
      }).kind,
    ).toBe(ErrorKind.BLOCKED);
  });

  it("classifies rate limiting before origin and proxy failures", () => {
    expect(
      classifier.classify({
        httpStatus: 429,
        retryAfter: "120",
        proxyErrorCode: "ERR_PROXY_CONNECTION_FAILED",
      }),
    ).toMatchObject({ kind: ErrorKind.RATE_LIMITED, retryAfterMs: 120_000 });
  });

  it("classifies origin 5xx before proxy diagnostics", () => {
    expect(
      classifier.classify({
        httpStatus: 503,
        proxyErrorCode: "ERR_PROXY_CONNECTION_FAILED",
      }).kind,
    ).toBe(ErrorKind.ORIGIN_ERROR);
  });

  it("requires an explicit proxy transport signal", () => {
    expect(
      classifier.classify({ navigationError: "net::ERR_CONNECTION_RESET" }).kind,
    ).toBe(ErrorKind.UNKNOWN_NETWORK);
    expect(
      classifier.classify({ navigationError: "ERR_EMPTY_RESPONSE" }).kind,
    ).toBe(ErrorKind.UNKNOWN_NETWORK);
    expect(
      classifier.classify({ proxyErrorCode: "ERR_EMPTY_RESPONSE" }).kind,
    ).toBe(ErrorKind.PROXY_TRANSPORT_ERROR);
    expect(
      classifier.classify({ proxyErrorCode: "ERR_PROXY_AUTH_UNSUPPORTED" }).kind,
    ).toBe(ErrorKind.PROXY_TRANSPORT_ERROR);
    expect(
      classifier.classify({ navigationError: "ERR_PROXY_CONNECTION_FAILED" }).kind,
    ).toBe(ErrorKind.PROXY_TRANSPORT_ERROR);
    expect(
      classifier.classify({ navigationError: "ERR_INVALID_AUTH_CREDENTIALS" }).kind,
    ).toBe(ErrorKind.PROXY_TRANSPORT_ERROR);
    expect(
      classifier.classify({ proxyErrorCode: "ERR_SOCKS_CONNECTION_FAILED" }).kind,
    ).toBe(ErrorKind.PROXY_TRANSPORT_ERROR);
  });

  it("classifies session and validation evidence explicitly", () => {
    expect(classifier.classify({ sessionExpired: true }).kind).toBe(
      ErrorKind.SESSION_EXPIRED,
    );
    expect(classifier.classify({ validationError: true }).kind).toBe(
      ErrorKind.VALIDATION_ERROR,
    );
  });
});
