// node --test scripts/roll.test.ts  — the roll engine matches the published odds and is deterministic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BODIES, RARITIES, THEMES } from "../src/game/catalog.ts";
import { eggSeed, rollFromSeed } from "../src/game/roll.ts";

const N = 200_000;
const seedOf = (i: number) => new Uint8Array(createHash("sha256").update(`test-${i}`).digest());
const rolls = Array.from({ length: N }, (_, i) => rollFromSeed(seedOf(i)));

test("same seed → same Ormythian", () => {
  assert.deepEqual(rollFromSeed(seedOf(7)), rollFromSeed(seedOf(7)));
});

test("egg seed binds wallet, egg number and blockhash", async () => {
  const w = new Uint8Array(32).fill(1), h = new Uint8Array(32).fill(2);
  const a = await eggSeed(w, 1, h), b = await eggSeed(w, 2, h), c = await eggSeed(w, 1, new Uint8Array(32).fill(3));
  assert.notDeepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.deepEqual(a, await eggSeed(w, 1, h));
});

test("bodies are equally likely (20% each)", () => {
  for (const b of BODIES) {
    const p = rolls.filter((r) => r.body === b.id).length / N;
    assert.ok(Math.abs(p - 0.2) < 0.005, `${b.id}: ${p}`);
  }
});

test("each trait's rarity follows 50 / 30 / 15 / 4 / 1 %", () => {
  const traits = rolls.flatMap((r) => r.traits);
  RARITIES.forEach((rar, i) => {
    const p = traits.filter((t) => t.rarity === i).length / traits.length;
    const want = rar.weight / 1000;
    assert.ok(Math.abs(p - want) < Math.max(0.003, want * 0.06), `${rar.id}: ${(p * 100).toFixed(3)}% vs ${want * 100}%`);
  });
});

test("themes are equally likely and full sets appear ≈ 1 in 625", () => {
  const traits = rolls.flatMap((r) => r.traits);
  THEMES.forEach((_, i) => assert.ok(Math.abs(traits.filter((t) => t.theme === i).length / traits.length - 0.2) < 0.004));
  const sets = rolls.filter((r) => r.fullSet !== null).length / N;
  assert.ok(sets > 0.0012 && sets < 0.0021, `full sets ${(sets * 100).toFixed(3)}%`);
});

test("aura appears ≈ 0.1% of hatches", () => {
  const p = rolls.filter((r) => r.aura !== null).length / N;
  assert.ok(p > 0.0007 && p < 0.0013, `aura ${(p * 100).toFixed(3)}%`);
});

test("full set gives +20% to every attribute", () => {
  const r = rolls.find((x) => x.fullSet !== null)!;
  for (const k of Object.keys(r.stats) as (keyof typeof r.stats)[]) assert.equal(r.stats[k], Math.round(r.baseStats[k] * 1.2));
});

test("colors are spread over the whole wheel", () => {
  const hues = new Set(rolls.slice(0, 5000).map((r) => r.color.hue));
  assert.ok(hues.size > 350);
});
