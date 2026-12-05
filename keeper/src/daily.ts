// Daily airdrop for wallets that connected to the game website that day.
//
// Connections must be proven with a signed message (Sign-In With Solana) so a
// wallet can't be claimed by someone who doesn't own it. Each day pays out 100% of
// the airdrop vault's free tokens (everything routed to it since the last drop).
//
// Share = holding × streak bonus, where holding = min(the wallet's time-weighted average
// balance over that day, its balance now). Weighting by holding (not one share per wallet)
// makes sybil farms pointless: 1,000 wallets with 1,000 tokens each earn exactly what one
// wallet with 1,000,000 tokens earns. Eligibility needs at least `minHolding` (1,000 tokens
// by default) at the latest snapshot, which is cheap for real players to reach.
import type { Payout } from "./merkle.ts";

export interface DailyConnect {
  wallet: string;
  streakDays: number; // consecutive days connected, including today
  holding: bigint; // token balance at the latest snapshot (eligibility: ≥ minHolding)
  dayTwab?: bigint; // time-weighted average balance over the feed's day (weight = min(dayTwab, holding))
}

export interface DailyParams {
  budgetBps: number; // of the airdrop vault's FREE balance per day (10_000 = all of it)
  minHolding: bigint;
  streakBonusPerDay: number; // +10% per streak day …
  streakMaxDays: number; // … up to 7 days (= 1.7×)
  maxPerWallet: bigint; // optional cap per wallet per day; the excess is re-spread over the others
  excluded: string[];
}

export const DEFAULT_DAILY: Omit<DailyParams, "minHolding" | "maxPerWallet" | "excluded"> = {
  budgetBps: 10_000,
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
  const weights = eligible.map((c) => {
    const base = c.dayTwab !== undefined && c.dayTwab < c.holding ? c.dayTwab : c.holding;
    return base * BigInt(Math.round((1 + p.streakBonusPerDay * Math.min(c.streakDays, p.streakMaxDays)) * SCALE));
  });
  // Water-filling: wallets that hit maxPerWallet are fixed at the cap and the rest of the budget is
  // re-split among the others, so the whole budget goes out unless EVERY wallet is capped.
  const amounts = new Array<bigint>(eligible.length).fill(0n);
  const capped = new Array<boolean>(eligible.length).fill(false);
  let left = budget;
  for (;;) {
    const sumW = weights.reduce((a, w, i) => (capped[i] ? a : a + w), 0n);
    if (sumW === 0n) break;
    let changed = false;
    for (let i = 0; i < eligible.length; i++) {
      if (capped[i]) continue;
      amounts[i] = (left * weights[i]) / sumW;
      if (amounts[i] >= p.maxPerWallet) {
        amounts[i] = p.maxPerWallet;
        capped[i] = true;
        changed = true;
      }
    }
    if (!changed) break;
    left = budget - amounts.reduce((a, x, i) => (capped[i] ? a + x : a), 0n);
  }
  return eligible.map((c, i) => ({ claimant: c.wallet, sol: 0n, tokens: amounts[i] })).filter((x) => x.tokens > 0n);
}
