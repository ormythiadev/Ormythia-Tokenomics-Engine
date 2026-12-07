import { test } from "node:test";
import assert from "node:assert/strict";
import { fmtPrice, fmtUsd, milestone } from "../src/price.ts";

test("tiny prices use subscript-zero shorthand", () => {
  assert.equal(fmtPrice(0.000002329), "$0.0₅2329");
  assert.equal(fmtPrice(0.00000003778, ""), "0.0₇3778");
  assert.equal(fmtPrice(0.0123), "$0.0123");
  assert.equal(fmtPrice(1.5), "$1.5");
});
test("market caps", () => {
  assert.equal(fmtUsd(2329.14), "$2.3K");
  assert.equal(fmtUsd(512_000), "$512.0K");
  assert.equal(fmtUsd(50_000_000), "$50.00M");
});
test("milestone progress", () => {
  assert.equal(milestone(2329).next?.mc, 100_000);
  assert.equal(milestone(250_000).next?.mc, 500_000);
  assert.equal(milestone(50_000).bar, "██████░░░░░░");
  assert.equal(milestone(60_000_000).next, null);
});
