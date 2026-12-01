// Weekly holder-reward scoring: size × age × (game + community activity).
//
//   score = TWAB × ageMultiplier × activityMultiplier
//
// • TWAB (time-weighted average balance over the epoch) — rewards size, but a
//   buy-right-before-snapshot only counts for the time actually held. Linear in
//   balance on purpose: splitting a bag across wallets gains nothing (sybil-neutral).
// • Age — coin-weighted average acquisition time. Buying more blends the new
//   tokens in at age 0; selling X% of a bag cuts its age by X%. Full bonus after
//   `ageFullDays` (default 90 → up to 2×).
// • Activity — game-site and community-hub points, ranked by percentile among
//   eligible holders, capped (default up to +25% each). It MULTIPLIES holdings,
//   so farming points with an empty wallet earns nothing.
import type { Payout } from "./merkle.ts";

export interface BalanceEvent {
  wallet: string; // owner wallet (aggregate all of its token accounts)
  ts: number; // unix seconds
  balance: bigint; // owner's balance AFTER this event, raw units
}

export interface ActivityRecord {
  wallet: string;
  gamePoints: number; // from the game website for this epoch
  communityPoints: number; // from the community hub / Discord bot for this epoch
}

export interface WeeklyParams {
  epochStart: number;
  epochEnd: number;
  minTwab: bigint;
  ageFullDays: number;
  ageMaxBonus: number;
  gameMaxBonus: number;
  communityMaxBonus: number;
  minSolPayout: bigint; // below this, SOL rolls over (also avoids rent-exempt failures)
  minTokenPayout: bigint;
  maxShareBps: number; // per-wallet cap of the pool; 10_000 disables
  excluded: string[]; // pools, bonding curve, program vaults, team/CEX wallets
}

export const DEFAULT_WEEKLY: Omit<WeeklyParams, "epochStart" | "epochEnd" | "excluded" | "minTwab"> = {
  ageFullDays: 90,
  ageMaxBonus: 1.0,
  gameMaxBonus: 0.25,
  communityMaxBonus: 0.25,
  minSolPayout: 1_000_000n, // 0.001 SOL
  minTokenPayout: 1n,
  maxShareBps: 10_000,
};

export interface HolderState {
  wallet: string;
  twab: bigint;
  endBalance: bigint;
  ageDays: number;
}

export interface ScoredHolder extends HolderState {
  ageMult: number;
  activityMult: number;
  score: number;
}

/** Replays full balance history (from launch) and returns per-wallet epoch stats. */
export function computeHolderStates(events: BalanceEvent[], p: WeeklyParams): Map<string, HolderState> {
  const byWallet = new Map<string, BalanceEvent[]>();
  for (const e of events) {
    if (e.ts >= p.epochEnd) continue;
    let list = byWallet.get(e.wallet);
    if (!list) byWallet.set(e.wallet, (list = []));
    list.push(e);
  }
  const duration = BigInt(p.epochEnd - p.epochStart);
  const out = new Map<string, HolderState>();
  for (const [wallet, list] of byWallet) {
    list.sort((a, b) => a.ts - b.ts);
    let bal = 0n;
    let acq = 0; // coin-weighted average acquisition time
    let area = 0n; // ∑ balance × seconds inside the epoch window
    let cursor = p.epochStart;
    for (const e of list) {
      if (e.ts > p.epochStart) {
        const from = Math.max(cursor, p.epochStart);
        if (e.ts > from) area += bal * BigInt(e.ts - from);
        cursor = e.ts;
      }
      if (e.balance > bal) {
        const delta = e.balance - bal;
        acq = (Number(bal) * acq + Number(delta) * e.ts) / Number(e.balance);
      } else if (e.balance < bal) {
        const soldFrac = Number(bal - e.balance) / Number(bal);
        acq = e.balance === 0n ? e.ts : acq + (e.ts - acq) * soldFrac;
      }
      bal = e.balance;
    }
    area += bal * BigInt(p.epochEnd - Math.max(cursor, p.epochStart));
    out.set(wallet, {
      wallet,
      twab: area / duration,
      endBalance: bal,
      ageDays: bal > 0n ? Math.max(0, (p.epochEnd - acq) / 86_400) : 0,
    });
  }
  return out;
}

/** Percentile rank in (0, 1] among wallets with > 0 points; 0 points → 0. */
function percentiles(values: Map<string, number>): Map<string, number> {
  const pos = [...values].filter(([, v]) => v > 0).sort((a, b) => a[1] - b[1]);
  const out = new Map<string, number>();
  let i = 0;
  while (i < pos.length) {
    let j = i;
    while (j + 1 < pos.length && pos[j + 1][1] === pos[i][1]) j++;
    const pct = (j + 1) / pos.length; // ties share the top rank of their group
    for (let k = i; k <= j; k++) out.set(pos[k][0], pct);
    i = j + 1;
  }
  return out;
}

export function scoreWeekly(
  events: BalanceEvent[],
  activity: ActivityRecord[],
  p: WeeklyParams,
): ScoredHolder[] {
  const excluded = new Set(p.excluded);
  const states = computeHolderStates(events, p);
  const eligible = [...states.values()].filter(
    (s) => !excluded.has(s.wallet) && s.twab >= p.minTwab && s.endBalance > 0n,
  );
  const elig = new Set(eligible.map((s) => s.wallet));
  const act = activity.filter((a) => elig.has(a.wallet));
  const gamePct = percentiles(new Map(act.map((a) => [a.wallet, a.gamePoints])));
  const commPct = percentiles(new Map(act.map((a) => [a.wallet, a.communityPoints])));

  return eligible
    .map((s) => {
      const ageMult = 1 + p.ageMaxBonus * Math.min(s.ageDays / p.ageFullDays, 1);
      const activityMult =
        1 +
        p.gameMaxBonus * (gamePct.get(s.wallet) ?? 0) +
        p.communityMaxBonus * (commPct.get(s.wallet) ?? 0);
      return { ...s, ageMult, activityMult, score: Number(s.twab) * ageMult * activityMult };
    })
    .sort((a, b) => b.score - a.score || (a.wallet < b.wallet ? -1 : 1));
}

/** Water-filling cap: no wallet exceeds `capBps` of the pool; excess is re-spread. */
export function cappedShares(scores: number[], capBps: number): number[] {
  const n = scores.length;
  const cap = capBps / 10_000;
  if (n === 0) return [];
  if (cap * n < 1) return scores.map(() => 1 / n); // cap infeasible → equal split
  const shares = new Array<number>(n).fill(0);
  const capped = new Array<boolean>(n).fill(false);
  let remaining = 1;
  for (;;) {
    const free = scores.reduce((s, v, i) => (capped[i] ? s : s + v), 0);
    let changed = false;
    for (let i = 0; i < n; i++) {
      if (capped[i]) continue;
      shares[i] = free > 0 ? (remaining * scores[i]) / free : 0;
      if (shares[i] > cap) {
        capped[i] = true;
        shares[i] = cap;
        changed = true;
      }
    }
    if (!changed) return shares;
    remaining = 1 - shares.reduce((s, v, i) => (capped[i] ? s + v : s), 0);
  }
}

/** Integer allocation; Σ payouts ≤ totals. Leftover dust stays in the vault for next epoch. */
export function allocate(
  wallets: string[],
  shares: number[],
  totalSol: bigint,
  totalTokens: bigint,
  minSol: bigint,
  minTokens: bigint,
): Payout[] {
  const SCALE = 1_000_000_000_000;
  const w = shares.map((s) => BigInt(Math.floor(s * SCALE)));
  const sumW = w.reduce((a, b) => a + b, 0n);
  if (sumW === 0n) return [];
  const out: Payout[] = [];
  wallets.forEach((claimant, i) => {
    let sol = (totalSol * w[i]) / sumW;
    let tokens = (totalTokens * w[i]) / sumW;
    if (sol < minSol) sol = 0n;
    if (tokens < minTokens) tokens = 0n;
    if (sol > 0n || tokens > 0n) out.push({ claimant, sol, tokens });
  });
  return out;
}

export function weeklyPayouts(
  events: BalanceEvent[],
  activity: ActivityRecord[],
  p: WeeklyParams,
  totalSol: bigint,
  totalTokens: bigint,
): { scored: ScoredHolder[]; payouts: Payout[] } {
  const scored = scoreWeekly(events, activity, p);
  const shares = cappedShares(
    scored.map((s) => s.score),
    p.maxShareBps,
  );
  const payouts = allocate(
    scored.map((s) => s.wallet),
    shares,
    totalSol,
    totalTokens,
    p.minSolPayout,
    p.minTokenPayout,
  );
  return { scored, payouts };
}
