import { test } from "node:test";
import assert from "node:assert/strict";
import { base58Encode } from "../src/base58.ts";
import { assertLocksAllowed, creditLocks, parseLocks, personalLocks, unknownLocks, type PersonalLock } from "../src/locks.ts";
import { computeHolderStates, DEFAULT_HOURLY, hourlyPayouts, type BalanceEvent } from "../src/scoring.ts";

const DAY = 86_400;
const w = (n: number) => base58Encode(new Uint8Array(32).fill(n));
const [ME, LOCK, ACCOUNT, POOL, OTHER, THEIR_LOCK] = [1, 2, 3, 4, 5, 6].map(w);
const T0 = 1_796_000_000;
const NOW = T0 + 100 * DAY;
const mine: PersonalLock = { lock: LOCK, account: ACCOUNT, wallet: ME, amount: "900" };
const e = (wallet: string, ts: number, balance: bigint): BalanceEvent => ({ wallet, ts, balance });
// 1000 held from T0; 900 of them locked on day 40; a pool, another holder and that holder's own lock beside it
const before = [e(ME, T0, 1000n), e(POOL, T0, 5000n), e(OTHER, T0, 1000n)];
const locked = [...before, e(ME, T0 + 40 * DAY, 100n), e(LOCK, T0 + 40 * DAY, 900n), e(OTHER, T0 + 40 * DAY, 100n), e(THEIR_LOCK, T0 + 40 * DAY, 900n)];
const pay = (events: BalanceEvent[], excluded: string[]) => {
  const r = hourlyPayouts(events, { ...DEFAULT_HOURLY, epochStart: NOW - 3600, epochEnd: NOW, minTwab: 1n, excluded }, 1_000_000_000n);
  return new Map(r.payouts.map((p) => [p.claimant, p.sol]));
};

test("a listed lock changes nothing for its wallet: same balance, same age, same SOL", () => {
  const a = computeHolderStates(before, NOW - 3600, NOW).get(ME);
  const b = computeHolderStates(creditLocks(locked, [mine]), NOW - 3600, NOW).get(ME);
  assert.deepEqual(b, a);
  const wallets = [e(ME, T0, 1000n), e(OTHER, T0, 1000n)];
  const lockedOnlyMine = [...wallets, e(ME, T0 + 40 * DAY, 100n), e(LOCK, T0 + 40 * DAY, 900n)];
  assert.deepEqual(pay(creditLocks(lockedOnlyMine, [mine]), [LOCK]), pay(wallets, []));
});

test("without the listing, locking costs age and pays the lock's address", () => {
  const s = computeHolderStates(locked, NOW - 3600, NOW);
  assert.equal(s.get(ME)!.endBalance, 100n);
  assert.ok(pay(locked, [POOL]).get(LOCK)! > 0n);
});

test("only the listed lock counts: not the pool, not somebody else's lock; the lock is never paid", () => {
  const out = creditLocks(locked, [mine]);
  const s = computeHolderStates(out, NOW - 3600, NOW);
  assert.equal(s.get(POOL)!.endBalance, 5000n);
  assert.equal(s.get(OTHER)!.endBalance, 100n);
  assert.equal(s.get(THEIR_LOCK)!.endBalance, 900n);
  const p = pay(out, [POOL, LOCK]);
  assert.ok(p.get(ME)! > 0n && !p.has(POOL) && !p.has(LOCK));
});

test("never more than the listed amount, however much arrives at the lock", () => {
  const s = computeHolderStates(creditLocks([...locked, e(LOCK, T0 + 50 * DAY, 9_000_000n)], [mine]), NOW - 3600, NOW);
  assert.equal(s.get(ME)!.endBalance, 1000n);
  assert.equal(s.get(LOCK)!.endBalance, 8_999_100n);
});

test("getting the tokens back at the end keeps balance and age; selling still costs age", () => {
  const back = [...locked, e(ME, T0 + 90 * DAY, 1000n), e(LOCK, T0 + 90 * DAY, 0n)];
  const s = computeHolderStates(creditLocks(back, [mine]), NOW - 3600, NOW).get(ME)!;
  assert.equal(s.endBalance, 1000n);
  assert.equal(Math.round(s.ageDays), 100);
  const sold = computeHolderStates(creditLocks([...back, e(ME, T0 + 95 * DAY, 500n)], [mine]), NOW - 3600, NOW).get(ME)!;
  assert.ok(sold.ageDays < s.ageDays);
});

test("two locks of one wallet add up; no lock leaves the history alone", () => {
  const second: PersonalLock = { lock: THEIR_LOCK, account: w(7), wallet: ME, amount: "900" };
  assert.equal(computeHolderStates(creditLocks(locked, [mine, second]), NOW - 3600, NOW).get(ME)!.endBalance, 1900n);
  assert.equal(creditLocks(locked, []), locked);
  assert.equal(creditLocks(before, [mine]), before);
});

test("the list refuses pools, vaults, doubles and broken lines", () => {
  assert.throws(() => assertLocksAllowed([{ ...mine, lock: POOL }], [POOL]), /exclusion list/);
  assert.throws(() => assertLocksAllowed([{ ...mine, account: POOL }], [POOL]), /exclusion list/);
  assert.throws(() => assertLocksAllowed([{ ...mine, wallet: POOL }], [POOL]), /exclusion list/);
  assert.throws(() => parseLocks([mine, mine]), /twice/);
  assert.throws(() => parseLocks([{ ...mine, wallet: LOCK }]), /both/);
  assert.throws(() => parseLocks([mine, { ...mine, lock: OTHER, wallet: LOCK }]), /another/);
  assert.throws(() => parseLocks([{ ...mine, amount: 900 }]), /raw units/);
  assert.throws(() => parseLocks([{ ...mine, wallet: "me" }]), /not an address/);
  assert.throws(() => parseLocks({}), /array/);
  assert.ok(Array.isArray(personalLocks())); // the file in the repo is valid
});

test("the watchdog reports a lock it doesn't know, a changed wallet or amount", () => {
  assert.deepEqual(unknownLocks(undefined, [mine]), []);
  assert.deepEqual(unknownLocks([mine], [mine]), []);
  assert.equal(unknownLocks([mine], []).length, 1);
  assert.equal(unknownLocks([{ ...mine, amount: "901" }], [mine]).length, 1);
  assert.equal(unknownLocks([{ ...mine, wallet: OTHER }], [mine]).length, 1);
  assert.equal(unknownLocks("x", [mine]).length, 1);
});
