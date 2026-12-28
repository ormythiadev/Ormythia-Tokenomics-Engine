// Personal token locks. A holder who locks tokens moves them to the lock's own address, which can't
// use the hourly SOL. The locks named ONE BY ONE in keeper/locks.json count for the wallet that made
// them, as if the tokens had never left it: same balance, same holding age.
//
// Nothing else counts: liquidity-pool tokens, project vaults and any lock not in the list are never
// credited, no more than the listed amount is credited, and a lock's own address is never paid.
// Hourly SOL only: the daily airdrop doesn't credit locks.
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import type { BalanceEvent } from "./scoring.ts";

export interface PersonalLock {
  lock: string; // the address that owns the locked token account (the lock contract's own address)
  account: string; // the token account the locked tokens sit in (scripts/check-lock.ts verifies it)
  wallet: string; // whose tokens they are: this wallet earns
  amount: string; // raw units locked; never credited beyond this
}

export function parseLocks(raw: unknown): PersonalLock[] {
  if (!Array.isArray(raw)) throw new Error("locks.json must be a JSON array ([] if none)");
  const seen = new Set<string>();
  for (const l of raw) {
    for (const k of ["lock", "account", "wallet"]) {
      try {
        if (new PublicKey(l[k]).toBase58() !== l[k]) throw 0;
      } catch {
        throw new Error(`locks.json: "${k}" is not an address: ${l?.[k]}`);
      }
    }
    if (typeof l.amount !== "string" || !/^[1-9]\d*$/.test(l.amount)) throw new Error(`locks.json: "amount" must be raw units as text: ${l.amount}`);
    if (l.lock === l.wallet) throw new Error(`locks.json: ${l.lock} can't be both the lock and the wallet`);
    if (seen.has(l.lock)) throw new Error(`locks.json: lock ${l.lock} is listed twice`);
    seen.add(l.lock);
  }
  if (raw.some((l) => seen.has(l.wallet))) throw new Error("locks.json: a listed lock can't be the wallet of another");
  return raw as PersonalLock[];
}

export const personalLocks = (): PersonalLock[] => parseLocks(JSON.parse(readFileSync(new URL("../locks.json", import.meta.url), "utf8")));

/** A pool, vault or other excluded address can be neither a lock nor the wallet a lock counts for. */
export function assertLocksAllowed(locks: PersonalLock[], excluded: Iterable<string>): void {
  const ex = new Set(excluded);
  for (const l of locks) for (const a of [l.lock, l.account, l.wallet]) if (ex.has(a)) throw new Error(`locks.json: ${a} is on the exclusion list (pool, vault or excluded wallet) and can't be credited`);
}

/**
 * Balance history as if the locked tokens were still in their wallets. Snapshots record the lock and
 * the wallet at the same moment, so moving tokens into (or back out of) the lock is no change at all.
 * Works on the past too: a lock listed late is credited from the day it was made.
 */
export function creditLocks(events: BalanceEvent[], locks: PersonalLock[]): BalanceEvent[] {
  let out = events;
  for (const { lock, wallet, amount } of locks) {
    const cap = BigInt(amount);
    const mine = out.filter((e) => e.wallet === lock || e.wallet === wallet).sort((a, b) => a.ts - b.ts);
    if (!mine.some((e) => e.wallet === lock)) continue;
    let own = 0n;
    let locked = 0n;
    let was = 0n;
    let wasRest = 0n;
    const merged: BalanceEvent[] = [];
    for (let i = 0; i < mine.length; i++) {
      const e = mine[i];
      if (e.wallet === lock) locked = e.balance;
      else own = e.balance;
      if (i + 1 < mine.length && mine[i + 1].ts === e.ts) continue; // the whole snapshot first
      const credited = locked < cap ? locked : cap;
      if (own + credited !== was) merged.push({ wallet, ts: e.ts, balance: (was = own + credited) });
      if (locked - credited !== wasRest) merged.push({ wallet: lock, ts: e.ts, balance: (wasRest = locked - credited) });
    }
    out = [...out.filter((e) => e.wallet !== lock && e.wallet !== wallet), ...merged];
  }
  return out;
}

/** Locks a data file credits that aren't in our own list (or differ from it). */
export function unknownLocks(fileLocks: unknown, ours: PersonalLock[]): string[] {
  if (fileLocks === undefined) return [];
  if (!Array.isArray(fileLocks)) return ["the file's list of credited locks is malformed"];
  const key = (l: any) => [l?.lock, l?.account, l?.wallet, l?.amount].join("|");
  const known = new Set(ours.map(key));
  return fileLocks.filter((l) => !known.has(key(l))).map((l) => `the file credits a lock that isn't in locks.json: ${l?.lock} for ${l?.wallet}`);
}
