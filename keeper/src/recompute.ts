// Recomputes a published distribution's payouts from the inputs embedded in its own data file,
// so the watchdog checks not just "the root matches the file" but "the file's payouts follow from
// signed data and from rules the watchdog pins itself". Pure (no network) — unit-tested. The
// watchdog adds the on-chain balance checks (scripts/watchdog.ts).
import { verifyFeed, type ConnectRecord, type PointsRecord } from "./feeds.ts";
import { dailyPayouts, DEFAULT_DAILY } from "./daily.ts";
import { ageWeight, cappedShares, gamePayouts, payoutsFromShares } from "./scoring.ts";
import type { DistributionFile } from "./merkle.ts";

const samePayouts = (file: DistributionFile, want: { claimant: string; sol: bigint; tokens: bigint }[]): string[] => {
  const got = new Map(file.leaves.map((l) => [l.claimant, BigInt(l.tokens)]));
  const issues: string[] = [];
  if (got.size !== want.length) issues.push(`file pays ${got.size} wallets, recomputation gives ${want.length}`);
  for (const w of want) {
    const g = got.get(w.claimant);
    if (g === undefined) issues.push(`recomputed payout for ${w.claimant} is missing from the file`);
    else if (g !== w.tokens) issues.push(`${w.claimant}: file pays ${g}, recomputation gives ${w.tokens}`);
    if (issues.length > 5) break;
  }
  return issues;
};

/** Rules the watchdog pins itself (from its own env / chain), never read from the publisher's file. */
export interface Pins {
  minHoldingRaw?: bigint; // daily: the file's minHolding may not be lower than this
  requiredExcluded?: string[]; // program vaults, pool, bonding curve, treasury lock, multisig vault
  maxPerWalletRaw?: bigint; // daily: the file's per-wallet cap may not exceed this (×2 for price moves)
  /** Daily: holdings the watchdog read itself (raw units). When set, the file's holdings must match. */
  independentHoldings?: Record<string, bigint>;
}

const missingExclusions = (p: any, pins: Pins): string[] => {
  const ex = new Set<string>(p.excluded ?? []);
  const missing = (pins.requiredExcluded ?? []).filter((w) => !ex.has(w));
  return missing.length ? [`the file's exclusion list drops ${missing.length} required wallet(s), e.g. ${missing[0]}`] : [];
};

/** Daily airdrop: feed signed by the pinned connects key; payouts = dailyPayouts(feed, holdings, freeBalance). */
export function recomputeDaily(file: DistributionFile, connectsSigner: string, pins: Pins = {}): string[] {
  const p: any = (file as any).params ?? {};
  const cf = p.connectsFeed;
  if (!cf?.envelope) return ["no embedded connects feed"];
  let records: ConnectRecord[];
  try {
    // judged as of the moment it was used (an old root's feed is naturally old today)
    records = verifyFeed(cf.envelope, { source: "connects", expectedSigner: connectsSigner, now: Number(cf.envelope.epochEnd) + 1 }).payload.records as ConnectRecord[];
  } catch (e) {
    return [`connects feed: ${(e as Error).message}`];
  }
  const feedWallets = new Set(records.map((r) => r.wallet));
  const outsiders = file.leaves.filter((l) => !feedWallets.has(l.claimant)).map((l) => l.claimant);
  if (outsiders.length) return [`${outsiders.length} paid wallet(s) are not in the signed connects feed, e.g. ${outsiders[0]}`];
  const issues = missingExclusions(p, pins);
  if (pins.minHoldingRaw !== undefined && BigInt(p.minHolding ?? "0") < pins.minHoldingRaw)
    issues.push(`the file lowers the minimum holding to ${p.minHolding} (watchdog requires ≥ ${pins.minHoldingRaw})`);
  if (Number(p.budgetBps ?? DEFAULT_DAILY.budgetBps) > 10_000) issues.push(`budgetBps ${p.budgetBps} > 100%`);
  if (pins.maxPerWalletRaw !== undefined && BigInt(p.maxPerWallet ?? "0") > pins.maxPerWalletRaw * 2n)
    issues.push(`the file raises the per-wallet cap to ${p.maxPerWallet} (watchdog expects ≈ ${pins.maxPerWalletRaw})`);
  if (!p.holdings || p.freeBalance === undefined) return [...issues, "file has no holdings / freeBalance to recompute from"];
  if (pins.independentHoldings) {
    for (const r of records) {
      const claimed = BigInt(p.holdings[r.wallet]?.holding ?? "0");
      const seen = pins.independentHoldings[r.wallet];
      if (seen === undefined) issues.push(`watchdog could not read an independent holding for ${r.wallet}`);
      else if (claimed !== seen) issues.push(`${r.wallet}: file holding ${claimed} differs from the watchdog's own balance ${seen}`);
      if (issues.length > 8) break;
    }
  }
  const connects = records.map((r) => {
    const independent = pins.independentHoldings?.[r.wallet];
    const holding = independent ?? BigInt(p.holdings[r.wallet]?.holding ?? "0");
    const twab = BigInt(p.holdings[r.wallet]?.dayTwab ?? "0");
    return { wallet: r.wallet, streakDays: r.streakDays, holding, dayTwab: twab < holding ? twab : holding };
  });
  const want = dailyPayouts(connects, BigInt(p.freeBalance), {
    ...DEFAULT_DAILY,
    budgetBps: Number(p.budgetBps ?? DEFAULT_DAILY.budgetBps),
    minHolding: BigInt(p.minHolding),
    maxPerWallet: BigInt(p.maxPerWallet),
    excluded: p.excluded ?? [],
  });
  return [...issues, ...samePayouts(file, want)];
}

/** Weekly game tokens: feed signed by the pinned game key; payouts = gamePayouts(points, budget). */
export function recomputeWeekly(file: DistributionFile, gameSigner: string, pins: Pins = {}): string[] {
  const p: any = (file as any).params ?? {};
  const g = p.feeds?.game;
  if (!g?.envelope) return ["no embedded game feed"];
  let records: PointsRecord[];
  try {
    records = verifyFeed(g.envelope, { source: "game", expectedSigner: gameSigner, now: Number(g.envelope.epochEnd) + 1 }).payload.records as PointsRecord[];
  } catch (e) {
    return [`game feed: ${(e as Error).message}`];
  }
  const feedWallets = new Set(records.map((r) => r.wallet));
  const outsiders = file.leaves.filter((l) => !feedWallets.has(l.claimant)).map((l) => l.claimant);
  if (outsiders.length) return [`${outsiders.length} paid wallet(s) are not in the signed game feed, e.g. ${outsiders[0]}`];
  const issues = missingExclusions(p, pins);
  if (p.totalTokensAvailable === undefined) return [...issues, "file has no totalTokensAvailable to recompute from"];
  if (Number(p.tokenBps ?? 10_000) > 10_000) issues.push(`tokenBps ${p.tokenBps} > 100%`);
  const total = (BigInt(p.totalTokensAvailable) * BigInt(p.tokenBps ?? 10_000)) / 10_000n;
  return [...issues, ...samePayouts(file, gamePayouts(records, total, p.excluded ?? [], Number(p.maxShareBps ?? 10_000)))];
}

export interface CarryOptions {
  epoch: bigint; // this root's epoch
  minSolPayout: bigint; // from the watchdog's env, not the file
  /** Empty hours that can really lie between the previous root and this one, from CHAIN times
   * (publish times), never from the file's own epoch fields. */
  maxEmptyHours: number;
}

/**
 * Hourly: the carry-over a root starts from must be what the previous root (epoch − 1) carried
 * out, plus what accrued in hours that paid nobody in between. Such an hour only happens when every
 * share is below the minimum payout, so a wallet accrues less than `minSolPayout` per empty hour,
 * and the number of empty hours is bounded by the chain time between the two roots.
 */
export function checkCarryChain(file: DistributionFile, previous: DistributionFile | null, o: CarryOptions): string[] {
  const p: any = (file as any).params ?? {};
  const carriedIn: Record<string, string> = p.carriedIn ?? {};
  const accrued: Record<string, string> = p.accruedSinceLastRoot ?? {};
  const issues: string[] = [];
  let out: Record<string, string> = {};
  if (o.epoch > 1n) {
    if (p.carriedFromEpoch == null || BigInt(p.carriedFromEpoch) !== o.epoch - 1n) issues.push(`carry-over must chain from root #${o.epoch - 1n}, file says ${p.carriedFromEpoch ?? "none"}`);
    if (!previous) {
      if (Object.keys(carriedIn).length) issues.push(`previous root #${o.epoch - 1n} is not available to check ${Object.keys(carriedIn).length} carried-over amount(s)`);
      return issues;
    }
    out = (previous as any).params?.carriedOut ?? {};
  }
  const emptyHours = Number(p.emptyHours ?? 0);
  if (!Number.isInteger(emptyHours) || emptyHours < 0 || emptyHours > o.maxEmptyHours) issues.push(`claims ${p.emptyHours} empty hours, at most ${o.maxEmptyHours} fit between the roots`);
  const maxAccrual = o.minSolPayout * BigInt(Math.max(0, Math.min(emptyHours, o.maxEmptyHours)));
  for (const [w, v] of Object.entries(accrued)) {
    if (BigInt(v) >= maxAccrual + 1n && BigInt(v) > 0n) issues.push(`${w} accrued ${v} in empty hours — more than the minimum payout allows`);
    if (issues.length > 5) return issues;
  }
  for (const [w, v] of Object.entries(carriedIn)) {
    const allowed = BigInt(out[w] ?? "0") + BigInt(accrued[w] ?? "0");
    if (BigInt(v) > allowed) issues.push(`${w} carried in ${v} but root #${o.epoch - 1n} carried out ${out[w] ?? "0"} (+${accrued[w] ?? "0"} accrued)`);
    if (issues.length > 5) break;
  }
  return issues;
}

export interface HourlyCheckOptions {
  minSolPayout: bigint; // watchdog env HOURLY_MIN_SOL
  botTopUpMax: bigint;
  botKeys: string[]; // the on-chain keeper and publisher
  maxShareBps: number; // watchdog env HOURLY_MAX_SHARE_BPS (the publisher's setting)
  requiredExcluded: string[]; // vaults, pool, curve, treasury lock, multisig vault, burn, extra
  publishedAt: number; // chain: claimsOpenAt − the hourly challenge period
  launchTs?: number; // watchdog env LAUNCH_TS: no holding can be older than the coin
  supply: bigint; // the mint's total supply
}

/**
 * Hourly: the holder payouts AND the carry-over must follow exactly from the scores in the file
 * (weight = TWAB × age bracket, capped shares, carry first, the watchdog's own minimum payout and
 * share cap), every score must be plausible (one per wallet, not an excluded wallet, not older
 * than the coin, totals within the supply, the hour matching the publish time), and bot top-ups go
 * only to the real bots. The watchdog then checks the payees against their on-chain balances.
 */
export function recomputeHourly(file: DistributionFile, o: HourlyCheckOptions): string[] {
  const p: any = (file as any).params ?? {};
  const scores: any[] = p.scores ?? [];
  const issues: string[] = [];
  // the hour itself: exactly one hour, ending shortly before it was published
  const start = Number(p.epochStart);
  const end = Number(p.epochEnd);
  if (end - start !== 3600) issues.push(`the scored window is ${end - start}s, not one hour`);
  if (!(o.publishedAt - end >= -120 && o.publishedAt - end <= 2 * 3600)) issues.push(`the scored hour ended ${new Date(end * 1000).toISOString()}, which doesn't fit the root's publish time`);
  if (Number(p.maxShareBps ?? 10_000) !== o.maxShareBps) issues.push(`the file's per-wallet share cap (${p.maxShareBps}) differs from the configured ${o.maxShareBps}`);
  issues.push(...missingExclusions(p, { requiredExcluded: o.requiredExcluded }));
  const req = new Set(o.requiredExcluded);
  const seen = new Set<string>();
  let sumTwab = 0n;
  let sumEnd = 0n;
  const maxAge = o.launchTs ? (end - o.launchTs) / 86_400 + 1 : Infinity;
  const weights = scores.map((x) => Number(BigInt(x.twab)) * ageWeight(Number(x.ageDays)));
  scores.forEach((x, i) => {
    if (seen.has(x.wallet)) issues.push(`wallet ${x.wallet} is scored more than once`);
    seen.add(x.wallet);
    if (req.has(x.wallet)) issues.push(`excluded wallet ${x.wallet} is scored`);
    if (!(BigInt(x.twab) > 0n && BigInt(x.endBalance) > 0n)) issues.push(`score for ${x.wallet} has no balance`);
    if (!(Number(x.ageDays) >= 0 && Number(x.ageDays) <= maxAge)) issues.push(`score for ${x.wallet}: holding age ${Number(x.ageDays).toFixed(1)} days is older than the coin`);
    if (Number(x.ageWeight) !== ageWeight(Number(x.ageDays))) issues.push(`score for ${x.wallet}: age bracket ×${x.ageWeight} doesn't match ${Number(x.ageDays).toFixed(1)} days`);
    if (Math.abs(Number(x.weight) - weights[i]) > Math.max(1, weights[i] * 1e-9)) issues.push(`score for ${x.wallet}: weight doesn't match TWAB × age`);
    sumTwab += BigInt(x.twab);
    sumEnd += BigInt(x.endBalance);
  });
  if (sumTwab > o.supply || sumEnd > o.supply) issues.push("the scores add up to more tokens than exist");
  if (issues.length) return issues.slice(0, 6);
  const shares = cappedShares(weights, o.maxShareBps);
  if (shares.some((s, i) => Math.abs(s - Number(scores[i].share)) > 1e-9)) return ["scores' shares don't match their weights"];
  const tops: Record<string, string> = p.botTopUps ?? {};
  const topSum = Object.values(tops).reduce((a, v) => a + BigInt(v), 0n);
  for (const [w, v] of Object.entries(tops)) {
    if (!o.botKeys.includes(w)) issues.push(`"bot top-up" to ${w}, which is not the on-chain keeper or publisher`);
    if (BigInt(v) > o.botTopUpMax) issues.push(`bot top-up to ${w} is ${v}, above the ${o.botTopUpMax} cap`);
  }
  const carryIn = new Map<string, bigint>(Object.entries(p.carriedIn ?? {}).map(([k, v]) => [k, BigInt(v as string)]));
  const budget = BigInt(p.budget ?? "0") - topSum;
  const { payouts, carry } = payoutsFromShares(scores.map((x, i) => ({ wallet: x.wallet, share: shares[i] })), budget, carryIn, o.minSolPayout);
  const want = new Map(payouts.map((x) => [x.claimant, x.sol]));
  const got = file.leaves.filter((l) => !(l.claimant in tops));
  if (got.length !== want.size) issues.push(`file pays ${got.length} holders, recomputation from its scores gives ${want.size}`);
  for (const l of got) {
    const w = want.get(l.claimant);
    if (w === undefined) issues.push(`${l.claimant} is paid but recomputation from the scores doesn't pay it`);
    else if (w !== BigInt(l.sol)) issues.push(`${l.claimant}: file pays ${l.sol}, recomputation gives ${w}`);
    if (issues.length > 5) return issues;
  }
  // the carry-over handed to the next hour must be exactly what this hour leaves unpaid
  const out: Record<string, string> = p.carriedOut ?? {};
  const outKeys = Object.keys(out);
  if (outKeys.length !== carry.size || outKeys.some((w) => carry.get(w)?.toString() !== out[w]))
    issues.push(`carriedOut doesn't match what this hour leaves unpaid (${outKeys.length} listed, ${carry.size} recomputed)`);
  return issues;
}
