// Deterministic egg rolls. An egg's seed is
//   sha256("ormythia/egg/v1" ‖ buyer wallet (32 bytes) ‖ egg number (1 byte) ‖ blockhash of the purchase's block (32 bytes))
// so nobody can choose or re-roll the result, and anyone can recompute it from the chain.
// The seed feeds a small PRNG; values are drawn in a FIXED order (never change it, or every hatch changes):
//   body → color (hue, saturation, lightness, accent hue) → for each slot in SLOTS order: rarity, theme → aura check → aura → stat jitter
import {
  AURAS, AURA_CHANCE_PER_MILLE, AURA_STAT_BONUS, BODIES, RARITIES, SET_BONUS, SLOTS, STATS, THEMES, traitName,
  type BodyId, type RarityIndex, type SlotId, type StatId, type ThemeIndex,
} from "./catalog.ts";

export const SEED_DOMAIN = "ormythia/egg/v1";

export interface Trait {
  slot: SlotId;
  rarity: RarityIndex;
  theme: ThemeIndex;
  name: string;
}
export interface Ormythian {
  seedHex: string;
  body: BodyId;
  color: { hue: number; sat: number; light: number; accentHue: number };
  traits: Trait[];
  aura: number | null; // index into AURAS
  fullSet: ThemeIndex | null;
  stats: Record<StatId, number>; // final, after aura and set bonus
  baseStats: Record<StatId, number>; // before the set bonus
  power: number;
  topRarity: RarityIndex;
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

export async function eggSeed(wallet: Uint8Array, eggNumber: number, blockhash: Uint8Array): Promise<Uint8Array> {
  if (wallet.length !== 32 || blockhash.length !== 32) throw new Error("wallet and blockhash must be 32 bytes");
  const dom = new TextEncoder().encode(SEED_DOMAIN);
  const buf = new Uint8Array(dom.length + 32 + 1 + 32);
  buf.set(dom, 0);
  buf.set(wallet, dom.length);
  buf[dom.length + 32] = eggNumber;
  buf.set(blockhash, dom.length + 33);
  return sha256(buf);
}

/** sfc32 PRNG seeded from the first 16 bytes of the seed (plus 12 warm-up rounds). */
function prng(seed: Uint8Array) {
  const v = new DataView(seed.buffer, seed.byteOffset, seed.byteLength);
  let a = v.getUint32(0, true), b = v.getUint32(4, true), c = v.getUint32(8, true), d = v.getUint32(12, true);
  const next = () => {
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
  for (let i = 0; i < 12; i++) next();
  return { float: next, int: (n: number) => Math.floor(next() * n) };
}

function rollRarity(r: number): RarityIndex {
  let acc = 0;
  for (let i = 0; i < RARITIES.length; i++) {
    acc += RARITIES[i].weight;
    if (r < acc) return i as RarityIndex;
  }
  return 0;
}

export function rollFromSeed(seed: Uint8Array): Ormythian {
  const rng = prng(seed);
  const body = BODIES[rng.int(BODIES.length)];
  const color = { hue: rng.int(360), sat: 30 + rng.int(56), light: 34 + rng.int(30), accentHue: rng.int(360) };
  const traits: Trait[] = SLOTS.map((s) => {
    const rarity = rollRarity(rng.int(1000));
    const theme = rng.int(THEMES.length) as ThemeIndex;
    return { slot: s.id, rarity, theme, name: traitName(s.id, theme, rarity) };
  });
  const aura = rng.int(1000) < AURA_CHANCE_PER_MILLE ? rng.int(AURAS.length) : null;
  if (aura === null) rng.int(AURAS.length); // keep the draw order identical either way

  const fullSet = traits.every((t) => t.theme === traits[0].theme) ? traits[0].theme : null;
  const baseStats = { ...body.base } as Record<StatId, number>;
  for (const t of traits) {
    const slot = SLOTS.find((s) => s.id === t.slot)!;
    baseStats[slot.stat] += RARITIES[t.rarity].stat; // the slot's own attribute gets the full rarity bonus
    for (const st of STATS) baseStats[st.id] += Math.floor(RARITIES[t.rarity].stat / 4); // and a little to all
  }
  for (const st of STATS) baseStats[st.id] += rng.int(4); // 0–3 natural variation
  if (aura !== null) for (const st of STATS) baseStats[st.id] += AURA_STAT_BONUS;
  const mult = fullSet !== null ? 1 + SET_BONUS : 1;
  const stats = Object.fromEntries(STATS.map((st) => [st.id, Math.round(baseStats[st.id] * mult)])) as Record<StatId, number>;
  return {
    seedHex: [...seed].map((x) => x.toString(16).padStart(2, "0")).join(""),
    body: body.id,
    color,
    traits,
    aura,
    fullSet,
    stats,
    baseStats,
    power: STATS.reduce((a, st) => a + stats[st.id], 0),
    topRarity: Math.max(...traits.map((t) => t.rarity)) as RarityIndex,
  };
}

/** A random preview egg (not an owned egg): for the "simulate a hatch" button and the bestiary. */
export async function previewOrmythian(label: string): Promise<Ormythian> {
  return rollFromSeed(await sha256(new TextEncoder().encode(`ormythia/preview/${label}`)));
}

/** Build a specific creature (bestiary): forces body / traits / aura on top of a seeded color. */
export function composeOrmythian(base: Ormythian, over: Partial<Pick<Ormythian, "body" | "aura">> & { traits?: Partial<Trait>[] }): Ormythian {
  const traits = base.traits.map((t, i) => {
    const o = over.traits?.[i] ?? {};
    const rarity = (o.rarity ?? t.rarity) as RarityIndex;
    const theme = (o.theme ?? t.theme) as ThemeIndex;
    return { ...t, rarity, theme, name: traitName(t.slot, theme, rarity) };
  });
  const fullSet = traits.every((t) => t.theme === traits[0].theme) ? traits[0].theme : null;
  return { ...base, body: over.body ?? base.body, aura: over.aura === undefined ? base.aura : over.aura, traits, fullSet, topRarity: Math.max(...traits.map((t) => t.rarity)) as RarityIndex };
}

const NAME_A = ["Ael", "Bry", "Cael", "Dra", "Eir", "Fen", "Gal", "Hal", "Ith", "Jor", "Kae", "Lun", "Myr", "Nyx", "Or", "Pyr", "Qua", "Rhy", "Syl", "Thal", "Ul", "Vae", "Wyn", "Xan", "Yr", "Zeph"];
const NAME_B = ["a", "e", "i", "o", "y", "ae", "ia", "ou"];
const NAME_C = ["ra", "nth", "los", "ris", "dor", "vex", "mir", "thas", "wen", "lix", "rion", "sha", "vyn", "dra", "kor", "phe"];
/** A name derived from the seed (bytes 24–27, not the roll PRNG, so it never changes any trait). */
export function ormName(o: Ormythian): string {
  const b = (i: number) => parseInt(o.seedHex.slice(i * 2, i * 2 + 2), 16);
  return NAME_A[b(24) % NAME_A.length] + NAME_B[b(25) % NAME_B.length] + NAME_C[b(26) % NAME_C.length];
}

/** Stats for a composed (non-rolled) Ormythian, e.g. showcase builds: same rules as a roll, no natural variation. */
export function statsFor(o: Pick<Ormythian, "body" | "traits" | "aura">): { stats: Record<StatId, number>; power: number; fullSet: ThemeIndex | null } {
  const body = BODIES.find((b) => b.id === o.body)!;
  const base = { ...body.base } as Record<StatId, number>;
  for (const t of o.traits) {
    const slot = SLOTS.find((s) => s.id === t.slot)!;
    base[slot.stat] += RARITIES[t.rarity].stat;
    for (const st of STATS) base[st.id] += Math.floor(RARITIES[t.rarity].stat / 4);
  }
  if (o.aura !== null) for (const st of STATS) base[st.id] += AURA_STAT_BONUS;
  const fullSet = o.traits.every((t) => t.theme === o.traits[0].theme) ? o.traits[0].theme : null;
  const mult = fullSet !== null ? 1 + SET_BONUS : 1;
  const stats = Object.fromEntries(STATS.map((st) => [st.id, Math.round(base[st.id] * mult)])) as Record<StatId, number>;
  return { stats, power: STATS.reduce((a, st) => a + stats[st.id], 0), fullSet };
}
