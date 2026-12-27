// 24 purchases against the real compiled program (programs/egg_shop/tests/eggs.rs), repeated in TypeScript.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { eggPrice } from "../src/egg-price.ts";

test("the egg price is the program's, to the last unit", () => {
  const vectors = JSON.parse(readFileSync(new URL("./egg-price-vectors.json", import.meta.url), "utf8"));
  assert.equal(vectors.length, 24);
  for (const [i, v] of vectors.entries()) {
    const a = Object.fromEntries(["feed", "solUsd", "curve", "pool", "poolBase", "poolQuote"].map((k) => [k, v[k] && Uint8Array.from(Buffer.from(v[k], "hex"))]));
    assert.equal(String(eggPrice(a as any, BigInt(v.now))), v.price, `purchase ${i}`);
  }
});
