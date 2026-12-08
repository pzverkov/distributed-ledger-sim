import { test } from "node:test";
import assert from "node:assert/strict";
import { fmtRfc3339, fmtUnits } from "../src/lib/time.ts";

test("a debit balance keeps its sign", () => {
  assert.deepEqual([-4200, -5, 0, 5400].map(fmtUnits), ["-1h 10m 0s", "-5s", "0s", "1h 30m 0s"]);
});

test("timestamps read the same as the UTC clock, whatever the viewer's zone", () => {
  assert.equal(fmtRfc3339("2026-12-08T15:35:26.123+01:00"), "2026-12-08 14:35:26Z");
  assert.equal(fmtRfc3339("not a time"), "not a time");
});
