// Daily airdrop for wallets that connected to the game website that day.
//
// Connections must be proven with a signed message (Sign-In With Solana) so a
// wallet can't be claimed by someone who doesn't own it. To blunt sybil farms
// (thousands of empty wallets "connecting"), eligibility requires holding at
// least `minHolding` tokens, and the budget is a small slice of the vault each
// day so it drips for months instead of emptying on day one.
import type { Payout } from "./merkle.ts";

export interface DailyConnect {
  wallet: string;
  streakDays: number; // consecutive days connected, including today
  holding: bigint; // token balance at the daily snapshot
}

export interface DailyParams {
  budgetBps: number; // of the airdrop vault's FREE balance per day (333 ≈ 1/30)
  minHolding: bigint;
  streakBonusPerDay: number; // +10% per streak day …
  streakMaxDays: number; // … up to 7 days (= 1.7×)
  maxPerWallet: bigint; // hard cap per wallet per day
  excluded: string[];
}

export const DEFAULT_DAILY: Omit<DailyParams, "minHolding" | "maxPerWallet" | "excluded"> = {
  budgetBps: 333,
  streakBonusPerDay: 0.1,
  streakMaxDays: 7,
};

export function dailyBudget(freeBalance: bigint, budgetBps: number): bigint {
  return (freeBalance * BigInt(budgetBps)) / 10_000n;
}

export function dailyPayouts(connects: DailyConnect[], freeBalance: bigint, p: DailyParams): Payout[] {
  const excluded = new Set(p.excluded);
  const seen = new Set<string>();
  const eligible = connects.filter((c) => {
    if (excluded.has(c.wallet) || c.holding < p.minHolding || seen.has(c.wallet)) return false;
    seen.add(c.wallet);
    return true;
  });
  if (eligible.length === 0) return [];
  const budget = dailyBudget(freeBalance, p.budgetBps);
  const SCALE = 1_000_000;
  const weights = eligible.map((c) =>
    BigInt(Math.round((1 + p.streakBonusPerDay * Math.min(c.streakDays, p.streakMaxDays)) * SCALE)),
  );
  const sumW = weights.reduce((a, b) => a + b, 0n);
  return eligible
    .map((c, i) => {
      let tokens = (budget * weights[i]) / sumW;
      if (tokens > p.maxPerWallet) tokens = p.maxPerWallet;
      return { claimant: c.wallet, sol: 0n, tokens };
    })
    .filter((x) => x.tokens > 0n);
}
