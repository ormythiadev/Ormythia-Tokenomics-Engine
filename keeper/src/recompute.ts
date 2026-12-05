// Recomputes a published distribution's payouts from the inputs embedded in its own data file,
// so the watchdog checks not just "the root matches the file" but "the file's payouts follow from
// signed data". A stolen publisher key can no longer pay arbitrary wallets in a daily / weekly
// root without also holding the game's feed signing key. Pure (no network) — unit-tested.
import { verifyFeed, type ConnectRecord, type PointsRecord } from "./feeds.ts";
import { dailyPayouts, DEFAULT_DAILY } from "./daily.ts";
import { gamePayouts } from "./scoring.ts";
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

/** Daily airdrop: feed signed by the pinned connects key; payouts = dailyPayouts(feed, holdings, freeBalance). */
export function recomputeDaily(file: DistributionFile, connectsSigner: string, now?: number): string[] {
  const p: any = (file as any).params ?? {};
  const cf = p.connectsFeed;
  if (!cf?.envelope) return ["no embedded connects feed"];
  let records: ConnectRecord[];
  try {
    records = verifyFeed(cf.envelope, { source: "connects", expectedSigner: connectsSigner, maxAgeSecs: 10 * 86_400, now }).payload.records as ConnectRecord[];
  } catch (e) {
    return [`connects feed: ${(e as Error).message}`];
  }
  const feedWallets = new Set(records.map((r) => r.wallet));
  const outsiders = file.leaves.filter((l) => !feedWallets.has(l.claimant)).map((l) => l.claimant);
  if (outsiders.length) return [`${outsiders.length} paid wallet(s) are not in the signed connects feed, e.g. ${outsiders[0]}`];
  if (!p.holdings || p.freeBalance === undefined) return []; // older file format: membership check only
  const connects = records.map((r) => ({
    wallet: r.wallet,
    streakDays: r.streakDays,
    holding: BigInt(p.holdings[r.wallet]?.holding ?? "0"),
    dayTwab: BigInt(p.holdings[r.wallet]?.dayTwab ?? "0"),
  }));
  const want = dailyPayouts(connects, BigInt(p.freeBalance), {
    ...DEFAULT_DAILY,
    budgetBps: Number(p.budgetBps ?? DEFAULT_DAILY.budgetBps),
    minHolding: BigInt(p.minHolding),
    maxPerWallet: BigInt(p.maxPerWallet),
    excluded: p.excluded ?? [],
  });
  return samePayouts(file, want);
}

/** Weekly game tokens: feed signed by the pinned game key; payouts = gamePayouts(points, budget). */
export function recomputeWeekly(file: DistributionFile, gameSigner: string, now?: number): string[] {
  const p: any = (file as any).params ?? {};
  const g = p.feeds?.game;
  if (!g?.envelope) return ["no embedded game feed"];
  let records: PointsRecord[];
  try {
    records = verifyFeed(g.envelope, { source: "game", expectedSigner: gameSigner, maxAgeSecs: 30 * 86_400, now }).payload.records as PointsRecord[];
  } catch (e) {
    return [`game feed: ${(e as Error).message}`];
  }
  const feedWallets = new Set(records.map((r) => r.wallet));
  const outsiders = file.leaves.filter((l) => !feedWallets.has(l.claimant)).map((l) => l.claimant);
  if (outsiders.length) return [`${outsiders.length} paid wallet(s) are not in the signed game feed, e.g. ${outsiders[0]}`];
  if (p.totalTokensAvailable === undefined) return [];
  const total = (BigInt(p.totalTokensAvailable) * BigInt(p.tokenBps ?? 10_000)) / 10_000n;
  return samePayouts(file, gamePayouts(records, total, p.excluded ?? [], Number(p.maxShareBps ?? 10_000)));
}

/**
 * Hourly: the carry-over a root starts from must be what the previous root carried out, plus what
 * accrued in hours that paid nobody. Such an hour only happens when every share is below the
 * minimum payout, so a wallet can accrue less than `minSolPayout` per empty hour.
 */
export function checkCarryChain(file: DistributionFile, previous: DistributionFile | null): string[] {
  const p: any = (file as any).params ?? {};
  const carriedIn: Record<string, string> = p.carriedIn ?? {};
  if (p.carriedFromEpoch == null) return Object.keys(carriedIn).length && previous ? ["claims carried-over amounts without naming the root they came from"] : [];
  if (!previous) return []; // the earlier root's account is already closed — nothing left to compare
  const out: Record<string, string> = (previous as any).params?.carriedOut ?? {};
  const accrued: Record<string, string> = p.accruedSinceLastRoot ?? {};
  const maxAccrual = BigInt(p.minSolPayout ?? "0") * BigInt(Number(p.emptyHours ?? 0));
  const issues: string[] = [];
  for (const [w, v] of Object.entries(accrued)) {
    if (BigInt(v) > maxAccrual) issues.push(`${w} accrued ${v} in ${p.emptyHours ?? 0} empty hour(s) — more than the minimum payout allows`);
  }
  for (const [w, v] of Object.entries(carriedIn)) {
    const allowed = BigInt(out[w] ?? "0") + BigInt(accrued[w] ?? "0");
    if (BigInt(v) > allowed) issues.push(`${w} carried in ${v} but root #${p.carriedFromEpoch} carried out ${out[w] ?? "0"} (+${accrued[w] ?? "0"} accrued)`);
    if (issues.length > 5) break;
  }
  return issues;
}
