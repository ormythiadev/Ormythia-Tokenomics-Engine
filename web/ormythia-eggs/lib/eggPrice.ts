// What $5 is in $ORM right now: the same sum the egg shop program does (programs/egg_shop/src/price.rs in the
// tokenomics repo), so the page shows what a purchase will charge. No imports: also used by the tests.

export const EGG_USD = 5;
const Q64 = 1n << 64n;
const WINDOW = 3600n; // the shop keeps an hour of recorded prices…
const MIN_RECORDS = 6; // …and needs at least 6
const BAND_BPS = 1000n; // a price above the hour’s median counts for at most 10%
const PYTH_MAX_AGE = 120n;

const CURVE_DISC = Uint8Array.of(23, 183, 248, 55, 96, 216, 172, 96);
const POOL_DISC = Uint8Array.of(241, 154, 109, 4, 17, 177, 109, 188);
const FEED_DISC = Uint8Array.of(189, 103, 252, 23, 152, 35, 243, 156);

export const same = (a: Uint8Array, b: Uint8Array) => a.length >= b.length && b.every((x, i) => a[i] === x);
export const u64 = (d: Uint8Array, o: number) => new DataView(d.buffer, d.byteOffset + o, 8).getBigUint64(0, true);
const u128 = (d: Uint8Array, o: number) => u64(d, o) | (u64(d, o + 8) << 64n);

type Data = Uint8Array | undefined;
export interface PriceAccounts { feed: Data; solUsd: Data; curve: Data; pool: Data; poolBase: Data; poolQuote: Data }

/** Median of the last hour’s recorded prices, or null with too few. Layout: disc 8 | 16 × (ts i64, price u128) | head | count | bump */
function median(d: Data, now: bigint): bigint | null {
  if (!d || !same(d, FEED_DISC)) return null;
  const v: bigint[] = [];
  for (let i = 0; i < d[8 + 16 * 24 + 1]; i++) {
    const ts = u64(d, 8 + i * 24);
    if (ts <= now && now - ts <= WINDOW) v.push(u128(d, 16 + i * 24));
  }
  if (v.length < MIN_RECORDS) return null;
  v.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return v[(v.length - 1) >> 1];
}

/** Lamports per raw $ORM × 2^64: the Pump curve, and the PumpSwap pool once the curve is complete. */
function spot(a: PriceAccounts): bigint | null {
  if (!a.curve || !same(a.curve, CURVE_DISC)) return null;
  let tokens = u64(a.curve, 8), lamports = u64(a.curve, 16);
  if (a.curve[48]) {
    if (!a.pool || !a.poolBase || !a.poolQuote || !same(a.pool, POOL_DISC)) return null;
    tokens = u64(a.poolBase, 64);
    lamports = u64(a.poolQuote, 64) + BigInt.asIntN(128, u128(a.pool, 245));
  }
  return tokens > 0n && lamports > 0n ? (lamports * Q64) / tokens : null;
}

/** Raw $ORM for one egg, or null when the shop would refuse to sell because it can’t price it safely. */
export function eggPrice(a: PriceAccounts, now: bigint): bigint | null {
  const m = median(a.feed, now), live = spot(a), p = a.solUsd;
  if (!m || !live || !p || p.length < 101 || p[40] !== 1) return null;
  const usd = BigInt.asIntN(64, u64(p, 73)), conf = u64(p, 81), at = u64(p, 93);
  const expo = new DataView(p.buffer, p.byteOffset + 89, 4).getInt32(0, true);
  if (usd <= 0n || expo > 0 || expo < -9 || conf * 10_000n > usd * 200n || at > now + 30n || now - at > PYTH_MAX_AGE) return null;
  const cap = m + (m * BAND_BPS) / 10_000n;
  const den = usd * (live < cap ? live : cap);
  const num = BigInt(EGG_USD) * 1_000_000_000n * 10n ** BigInt(-expo) * Q64;
  return (num + den - 1n) / den;
}
