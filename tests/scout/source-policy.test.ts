import assert from "node:assert/strict";
import { test } from "vitest";

import {
  MAX_TIMER_DELAY_MS,
  MINIMUM_PUBLIC_DELAY_MS,
  conservativeScoutDelay,
} from "../../src/scout/source-policy.js";

test("only fully valid HTTP(S) fixture URLs may use a sub-public delay", () => {
  assert.equal(conservativeScoutDelay("https://fixture.invalid/entry", 0), 0);
  assert.equal(conservativeScoutDelay("http://127.0.0.1:4173/entry", 0), 0);

  for (const sourceUrl of [
    "ftp://fixture.invalid/entry",
    `https://user:secret${String.fromCharCode(64)}fixture.invalid/entry`,
    "https://fixture.invalid/entry?token=secret",
    "https://fixture.invalid/entry#secret",
    "not a URL",
  ]) {
    assert.equal(
      conservativeScoutDelay(sourceUrl, 0),
      MINIMUM_PUBLIC_DELAY_MS,
      sourceUrl,
    );
  }
});

test("caps all delay values at the largest reliable timer duration", () => {
  assert.equal(
    conservativeScoutDelay("https://fixture.invalid/entry", Number.MAX_SAFE_INTEGER),
    MAX_TIMER_DELAY_MS,
  );
  assert.equal(
    conservativeScoutDelay("https://example.com/entry", Number.MAX_SAFE_INTEGER),
    MAX_TIMER_DELAY_MS,
  );
});
