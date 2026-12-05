// Reward scoring.
//
// HOURLY holder rewards (SOL, rewards vault):
//   weight = TWAB over the hour × age bracket          share = weight / Σ weights
//   • TWAB (time-weighted average balance) — a buy right before the snapshot only counts for the
//     time actually held. Linear in balance on purpose: splitting a bag across wallets gains
//     nothing (sybil-neutral).
//   • Age — coin-weighted average acquisition time. Buying more blends the new tokens in at age 0;
//     selling X% of a bag cuts its age by X%. Brackets (AGE_BRACKETS): ×1, ×2 from 30 days,
//     ×3 from 90 days, ×5 from 180 days. The bracket scales a holder's WEIGHT in the pool, not a
//     fixed payout: everyone's shares still add up to the hour's budget.
//   • Payouts too small to be worth a transaction are carried over (not lost) and paid once the
//     wallet's balance owed reaches the minimum.
//
// WEEKLY game rewards (tokens, rewards vault): share = game points / Σ game points, from the
// signed game feed only (linked wallets — FEEDS.md). Holding the token is not required.
import type { Payout } from "./merkle.ts";

export interface BalanceEvent {
  wallet: string; // owner wallet (aggregate all of its token accounts)
  ts: number; // unix seconds
  balance: bigint; // owner's balance AFTER this event, raw units
}

export interface HolderState {
  wallet: string;
  twab: bigint;
  endBalance: bigint;
  ageDays: number;
}

/** [minimum age in days, weight multiplier], highest first. */
export const AGE_BRACKETS: [number, number][] = [
  [180, 5],
  [90, 3],
  [30, 2],
  [0, 1],
];
export const ageWeight = (days: number) => AGE_BRACKETS.find(([d]) => days >= d)![1];

/** Replays full balance history (from launch) and returns per-wallet stats for [start, end). */
export function computeHolderStates(events: BalanceEvent[], epochStart: number, epochEnd: number): Map<string, HolderState> {
  const byWallet = new Map<string, BalanceEvent[]>();
  for (const e of events) {
    if (e.ts >= epochEnd) continue;
    let list = byWallet.get(e.wallet);
    if (!list) byWallet.set(e.wallet, (list = []));
    list.push(e);
  }
  const duration = BigInt(epochEnd - epochStart);
  const out = new Map<string, HolderState>();
  for (const [wallet, list] of byWallet) {
    list.sort((a, b) => a.ts - b.ts);
    let bal = 0n;
    let acq = 0; // coin-weighted average acquisition time
    let area = 0n; // ∑ balance × seconds inside the window
    let cursor = epochStart;
    for (const e of list) {
      if (e.ts > epochStart) {
        const from = Math.max(cursor, epochStart);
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
    area += bal * BigInt(epochEnd - Math.max(cursor, epochStart));
    out.set(wallet, {
      wallet,
      twab: area / duration,
      endBalance: bal,
      ageDays: bal > 0n ? Math.max(0, (epochEnd - acq) / 86_400) : 0,
    });
  }
  return out;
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

/** Splits `total` by `shares` in integer units (Σ ≤ total; rounding dust stays in the vault). */
export function split(total: bigint, shares: number[]): bigint[] {
  const SCALE = 1_000_000_000_000;
  const w = shares.map((s) => BigInt(Math.floor(s * SCALE)));
  const sumW = w.reduce((a, b) => a + b, 0n);
  return w.map((x) => (sumW === 0n ? 0n : (total * x) / sumW));
}

// ── Hourly holder SOL ──

export interface HourlyParams {
  epochStart: number; // the hour, [start, end)
  epochEnd: number;
  minTwab: bigint; // holders below this average balance don't earn
  minSolPayout: bigint; // smaller amounts carry over to later hours
  maxShareBps: number; // per-wallet cap of the hour's pool; 10_000 disables
  excluded: string[]; // pools, bonding curve, program vaults, team/CEX wallets
}
export const DEFAULT_HOURLY = { minSolPayout: 1_000_000n, maxShareBps: 10_000 }; // 0.001 SOL

export interface ScoredHolder extends HolderState {
  ageWeight: number;
  weight: number;
  share: number;
}

export function scoreHourly(events: BalanceEvent[], p: HourlyParams): ScoredHolder[] {
  const excluded = new Set(p.excluded);
  const eligible = [...computeHolderStates(events, p.epochStart, p.epochEnd).values()].filter(
    (s) => !excluded.has(s.wallet) && s.twab > 0n && s.twab >= p.minTwab && s.endBalance > 0n,
  );
  const scored = eligible
    .map((s) => ({ ...s, ageWeight: ageWeight(s.ageDays), weight: Number(s.twab) * ageWeight(s.ageDays), share: 0 }))
    .sort((a, b) => b.weight - a.weight || (a.wallet < b.wallet ? -1 : 1));
  const shares = cappedShares(scored.map((s) => s.weight), p.maxShareBps);
  scored.forEach((s, i) => (s.share = shares[i]));
  return scored;
}

/**
 * The hour's SOL budget split by weight, plus what each wallet was owed from earlier hours
 * (`carry`). Wallets owed ≥ minSolPayout are paid; the rest carry over. Σ paid ≤ budget.
 */
export function hourlyPayouts(
  events: BalanceEvent[],
  p: HourlyParams,
  budget: bigint,
  carry: Map<string, bigint> = new Map(),
): { scored: ScoredHolder[]; payouts: Payout[]; carry: Map<string, bigint> } {
  const scored = scoreHourly(events, p);
  return { scored, ...payoutsFromShares(scored, budget, carry, p.minSolPayout) };
}

/** The payout step of hourlyPayouts, on its own so the watchdog can redo it from a data file. */
export function payoutsFromShares(
  scored: { wallet: string; share: number }[],
  budget: bigint,
  carry: Map<string, bigint>,
  minSolPayout: bigint,
): { payouts: Payout[]; carry: Map<string, bigint> } {
  const carried = [...carry.values()].reduce((a, b) => a + b, 0n);
  const fresh = budget > carried ? budget - carried : 0n; // earlier earnings are paid first
  const owed = new Map(carry);
  split(fresh, scored.map((s) => s.share)).forEach((amt, i) => {
    if (amt > 0n) owed.set(scored[i].wallet, (owed.get(scored[i].wallet) ?? 0n) + amt);
  });
  const payouts: Payout[] = [];
  const next = new Map<string, bigint>();
  let left = budget;
  for (const [wallet, amt] of [...owed].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : a[0] < b[0] ? -1 : 1))) {
    if (amt >= minSolPayout && amt <= left) {
      payouts.push({ claimant: wallet, sol: amt, tokens: 0n });
      left -= amt;
    } else next.set(wallet, amt);
  }
  return { payouts, carry: next };
}

// ── Weekly game tokens ──

export interface GamePoints {
  wallet: string;
  points: number;
}

/** Tokens split by game points (excluded wallets and 0 points get nothing). */
export function gamePayouts(records: GamePoints[], totalTokens: bigint, excluded: string[] = [], maxShareBps = 10_000): Payout[] {
  const ex = new Set(excluded);
  const players = records.filter((r) => r.points > 0 && !ex.has(r.wallet)).sort((a, b) => b.points - a.points || (a.wallet < b.wallet ? -1 : 1));
  const amounts = split(totalTokens, cappedShares(players.map((r) => r.points), maxShareBps));
  return players.map((r, i) => ({ claimant: r.wallet, sol: 0n, tokens: amounts[i] })).filter((x) => x.tokens > 0n);
}
