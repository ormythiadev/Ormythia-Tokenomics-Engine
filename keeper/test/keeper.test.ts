import { test } from "node:test";
import assert from "node:assert/strict";
import { base58Decode, base58Encode } from "../src/base58.ts";
import { buildDistribution, buildTree, leafHash, verifyProof } from "../src/merkle.ts";
import {
  DEFAULT_HOURLY,
  ageWeight,
  cappedShares,
  computeHolderStates,
  gamePayouts,
  hourlyPayouts,
  type HourlyParams,
} from "../src/scoring.ts";
import { DEFAULT_DAILY, dailyPayouts } from "../src/daily.ts";

const DAY = 86_400;
const wallet = (n: number) => base58Encode(new Uint8Array(32).fill(n));

test("leaf hash matches the Rust on-chain vector", () => {
  const h = leafHash(0, 42n, 3, new Uint8Array(32).fill(7), 1_000_000_000n, 5_000_000n);
  // Same vector asserted in programs/buyback_splitter/src/math.rs
  assert.equal(h.toString("hex"), "1688af14d0deee910276de5a05fd93e5ad5793187c21f1da6c4324c2fd19f7ad");
});

test("base58 roundtrip", () => {
  const k = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
  assert.equal(base58Encode(base58Decode(k)), k);
  assert.equal(base58Encode(new Uint8Array(32)), "11111111111111111111111111111111");
});

test("every proof verifies for odd and even tree sizes", () => {
  for (const n of [1, 2, 3, 5, 8, 13, 100]) {
    const leaves = Array.from({ length: n }, (_, i) =>
      leafHash(1, 9n, i, new Uint8Array(32).fill(i % 256), 0n, BigInt(i + 1)),
    );
    const { root, proofs } = buildTree(leaves);
    leaves.forEach((l, i) => assert.ok(verifyProof(proofs[i], root, l), `n=${n} i=${i}`));
    if (n > 1) assert.ok(!verifyProof(proofs[0], root, leaves[1]));
  }
});

test("distribution file totals", () => {
  const d = buildDistribution(0, 1n, [
    { claimant: wallet(1), sol: 10n, tokens: 5n },
    { claimant: wallet(2), sol: 20n, tokens: 0n },
  ], {});
  assert.equal(d.totalSol, "30");
  assert.equal(d.totalTokens, "5");
  assert.equal(d.numLeaves, 2);
});

const E0 = 100 * DAY; // the hour being scored: [E0, E0 + 1h)
const base: HourlyParams = { ...DEFAULT_HOURLY, epochStart: E0, epochEnd: E0 + 3600, minTwab: 1_000n, excluded: [] };

test("TWAB counts only the time actually held", () => {
  const s = computeHolderStates(
    [
      { wallet: "a", ts: 50 * DAY, balance: 7_000n }, // held the whole hour
      { wallet: "b", ts: E0 + 3000, balance: 6_000n }, // bought 10 min before the end
    ],
    E0,
    E0 + 3600,
  );
  assert.equal(s.get("a")!.twab, 7_000n);
  assert.equal(s.get("b")!.twab, 1_000n);
});

test("age: buying blends in at age 0, selling cuts age proportionally", () => {
  const end = E0 + 3600;
  const s = computeHolderStates(
    [
      { wallet: "diamond", ts: end - 90 * DAY, balance: 1_000n }, // 90 days old at the end
      { wallet: "topup", ts: end - 90 * DAY, balance: 1_000n },
      { wallet: "topup", ts: end - 1, balance: 2_000n }, // doubles the bag at the end
      { wallet: "seller", ts: end - 90 * DAY, balance: 1_000n },
      { wallet: "seller", ts: end - 1, balance: 500n }, // sells half at the end
    ],
    E0,
    end,
  );
  assert.ok(Math.abs(s.get("diamond")!.ageDays - 90) < 0.01);
  assert.ok(Math.abs(s.get("topup")!.ageDays - 45) < 0.01);
  assert.ok(Math.abs(s.get("seller")!.ageDays - 45) < 0.01);
});

test("age brackets: x1, x2 from 30 days, x3 from 90, x5 from 180", () => {
  assert.deepEqual([0, 29.9, 30, 89.9, 90, 179.9, 180, 400].map(ageWeight), [1, 1, 2, 2, 3, 3, 5, 5]);
});

test("hourly SOL: weight = TWAB x age bracket, shares of the pool; exclusions & minimum apply", () => {
  const end = E0 + 3600;
  const events = [
    { wallet: wallet(1), ts: end - 200 * DAY, balance: 100_000n }, // 200 days → x5
    { wallet: wallet(2), ts: end - 40 * DAY, balance: 100_000n }, // 40 days → x2
    { wallet: wallet(3), ts: end - 1 * DAY, balance: 200_000n }, // new, twice the size → x1
    { wallet: wallet(4), ts: end - 1 * DAY, balance: 500n }, // below minTwab
    { wallet: wallet(9), ts: end - 300 * DAY, balance: 10_000_000n }, // excluded (e.g. the pool)
  ];
  const p = { ...base, excluded: [wallet(9)], minSolPayout: 1n };
  const { scored, payouts, carry } = hourlyPayouts(events, p, 900_000_000n);
  const by = new Map(payouts.map((x) => [x.claimant, x.sol]));
  assert.equal(payouts.length, 3);
  assert.ok(!by.has(wallet(4)) && !by.has(wallet(9)));
  assert.ok(payouts.every((x) => x.tokens === 0n), "hourly pays SOL only");
  // weights 500k : 200k : 200k → 5/9, 2/9, 2/9 of the hour's pool (a bracket scales weight, not pay)
  assert.ok(by.get(wallet(1))! >= 499_999_990n && by.get(wallet(1))! <= 500_000_000n);
  assert.ok(by.get(wallet(2))! >= 199_999_990n && by.get(wallet(2))! <= 200_000_000n);
  assert.equal(scored.find((s) => s.wallet === wallet(1))!.ageWeight, 5);
  assert.equal(carry.size, 0);
  const sum = payouts.reduce((a, b) => a + b.sol, 0n);
  assert.ok(sum <= 900_000_000n && sum > 899_999_990n);
});

test("hourly SOL: amounts below the minimum carry over and are paid once they add up", () => {
  const end = E0 + 3600;
  const events = [
    { wallet: wallet(1), ts: end - 10 * DAY, balance: 990_000n },
    { wallet: wallet(2), ts: end - 10 * DAY, balance: 10_000n }, // 1% of the weight
  ];
  const p = { ...base, minSolPayout: 1_000_000n };
  // hour 1: budget 50M → wallet 2 earns 0.5M (< 1M minimum) → carried
  const h1 = hourlyPayouts(events, p, 50_000_000n);
  assert.equal(h1.payouts.length, 1);
  assert.equal(h1.carry.get(wallet(2)), 500_000n);
  // hour 2: earlier earnings come out of the budget first, so it earns 1% of 49.5M → 995k owed (still carried)
  const h2 = hourlyPayouts(events, p, 50_000_000n, h1.carry);
  assert.ok(!h2.payouts.some((x) => x.claimant === wallet(2)));
  assert.ok(h2.carry.get(wallet(2))! >= 994_990n && h2.carry.get(wallet(2))! <= 995_000n);
  // hour 3: ~1.485M owed → paid in full
  const h3x = hourlyPayouts(events, p, 50_000_000n, h2.carry);
  const w2 = h3x.payouts.find((x) => x.claimant === wallet(2))!;
  assert.ok(w2.sol >= 1_485_000n && w2.sol <= 1_485_100n, `${w2.sol}`);
  assert.equal(h3x.carry.size, 0);
  for (const h of [h1, h2, h3x]) assert.ok(h.payouts.reduce((a, b) => a + b.sol, 0n) <= 50_000_000n, "never above the hour's budget");
  // a seller still receives what it had already earned
  const sold = [...events, { wallet: wallet(2), ts: E0 + 1, balance: 0n }];
  const h3 = hourlyPayouts(sold, { ...p, minSolPayout: 400_000n }, 50_000_000n, h1.carry);
  assert.equal(h3.payouts.find((x) => x.claimant === wallet(2))!.sol, 500_000n);
});

test("weekly game tokens: split by game points only; no holding needed; exclusions apply", () => {
  const payouts = gamePayouts(
    [
      { wallet: wallet(1), points: 300 },
      { wallet: wallet(2), points: 100 },
      { wallet: wallet(3), points: 0 },
      { wallet: wallet(9), points: 1000 }, // excluded (e.g. a staff account)
    ],
    1_000_000n,
    [wallet(9)],
  );
  const by = new Map(payouts.map((x) => [x.claimant, x.tokens]));
  assert.equal(payouts.length, 2);
  assert.ok(payouts.every((x) => x.sol === 0n), "weekly pays tokens only");
  assert.ok(by.get(wallet(1))! >= 749_999n && by.get(wallet(1))! <= 750_000n);
  assert.ok(by.get(wallet(2))! >= 249_999n && by.get(wallet(2))! <= 250_000n);
});

test("whale cap redistributes excess", () => {
  const s = cappedShares([90, 5, 5], 5_000);
  assert.ok(Math.abs(s[0] - 0.5) < 1e-9 && Math.abs(s[1] - 0.25) < 1e-9);
  assert.ok(Math.abs(s.reduce((a, b) => a + b, 0) - 1) < 1e-9);
});

test("daily airdrop: holders only, streak bonus, pays out the whole free balance", () => {
  const p = { ...DEFAULT_DAILY, minHolding: 100n, maxPerWallet: 2n ** 63n, excluded: [] };
  const payouts = dailyPayouts(
    [
      { wallet: wallet(1), streakDays: 7, holding: 1_000n },
      { wallet: wallet(2), streakDays: 1, holding: 1_000n },
      { wallet: wallet(3), streakDays: 30, holding: 0n }, // not a holder
      { wallet: wallet(1), streakDays: 7, holding: 1_000n }, // duplicate
    ],
    3_000_000n,
    p,
  );
  assert.equal(payouts.length, 2);
  const total = payouts.reduce((a, b) => a + b.tokens, 0n);
  assert.ok(total <= 3_000_000n && total >= 3_000_000n - 2n, `100% of the free balance (dust only): ${total}`);
  assert.ok(payouts[0].tokens > payouts[1].tokens); // 1.7x vs 1.1x
});

test("daily airdrop: per-wallet cap re-spreads the excess", () => {
  const p = { ...DEFAULT_DAILY, minHolding: 1n, maxPerWallet: 400_000n, excluded: [] };
  const conn = [
    { wallet: wallet(1), streakDays: 7, holding: 1n },
    { wallet: wallet(2), streakDays: 0, holding: 1n },
    { wallet: wallet(3), streakDays: 0, holding: 1n },
  ];
  const a = dailyPayouts(conn, 1_000_000n, p);
  const total = a.reduce((x, y) => x + y.tokens, 0n);
  assert.equal(a.find((x) => x.claimant === wallet(1))!.tokens, 400_000n);
  assert.ok(total >= 999_998n, `excess re-spread: ${total}`);
  // every wallet capped → the remainder stays in the vault for the next day
  const b = dailyPayouts(conn, 10_000_000n, p);
  assert.equal(b.reduce((x, y) => x + y.tokens, 0n), 1_200_000n);
});

import { verifyDistribution } from "../src/verify-root.ts";

test("root verifier: accepts an honest root, catches tampering", () => {
  const payouts = Array.from({ length: 12 }, (_, i) => ({ claimant: wallet(i + 1), sol: BigInt(1_000 + i), tokens: BigInt(50 + i) }));
  const d = buildDistribution(0, 5n, payouts, {});
  const chain = { kind: 0, epoch: 5n, root: d.root, numLeaves: d.numLeaves, totalSol: BigInt(d.totalSol), totalTokens: BigInt(d.totalTokens) };
  const opts = { maxLeafShareBps: 2_000 };
  assert.deepEqual(verifyDistribution(chain, d, opts), []);
  // publisher posted a different root than the public file
  const evil = buildDistribution(0, 5n, [...payouts.slice(1), { claimant: wallet(99), sol: 50_000n, tokens: 0n }], {});
  assert.ok(verifyDistribution({ ...chain, root: evil.root }, d, opts).some((i) => i.startsWith("ROOT MISMATCH")));
  // file edited after publishing (amount changed, stale hashes left in place)
  const edited = structuredClone(d);
  edited.leaves[0].sol = "999999";
  assert.ok(verifyDistribution(chain, edited, opts).some((i) => i.startsWith("ROOT MISMATCH")));
  // a single wallet taking most of the epoch is flagged even if the root is consistent
  const greedy = buildDistribution(0, 6n, [{ claimant: wallet(1), sol: 9_000n, tokens: 0n }, { claimant: wallet(2), sol: 1_000n, tokens: 0n }], {});
  const gc = { kind: 0, epoch: 6n, root: greedy.root, numLeaves: 2, totalSol: 10_000n, totalTokens: 0n };
  assert.ok(verifyDistribution(gc, greedy, opts).some((i) => i.includes("90% of the SOL")));
});

test("headroomBuyLamports keeps the post-trade price inside the band, at pump-coin price scales", async () => {
  const { headroomBuyLamports } = await import("../src/pumpswap.ts");
  const Q = 25_000_000_000n; // 25 SOL effective
  for (const median of [2e-5, 3.7e-8, 1.2e-3]) {
    // at the median: room for ~+2.5% → x ≈ Q·(√1.025 − 1) ≈ 1.24% of Q
    const x = headroomBuyLamports(Q, median, median, 250);
    assert.ok(x > 300_000_000n && x < 320_000_000n, `${median}: ${x}`);
    // post-trade price (1 + x/Q)² stays ≤ +2.5%
    const r = (1 + Number(x) / Number(Q)) ** 2;
    assert.ok(r <= 1.025 + 1e-9, String(r));
    // already 2% above: only ~0.25% of Q left; 2.6% above: nothing
    const y = headroomBuyLamports(Q, median * 1.02, median, 250);
    assert.ok(y > 55_000_000n && y < 65_000_000n, `${median}: ${y}`);
    assert.equal(headroomBuyLamports(Q, median * 1.026, median, 250), 0n);
  }
});

test("committed IDLs in idls/ match the current build (run `npm run sync-idl` after anchor build)", async () => {
  const { existsSync, readFileSync } = await import("node:fs");
  for (const n of ["buyback_splitter", "token_locks"]) {
    const built = new URL(`../../target/idl/${n}.json`, import.meta.url);
    if (!existsSync(built)) continue; // plain clone (server): nothing to compare
    assert.deepEqual(JSON.parse(readFileSync(new URL(`../../idls/${n}.json`, import.meta.url), "utf8")), JSON.parse(readFileSync(built, "utf8")), n);
  }
});

test("priority fee is capped per transaction", async () => {
  const { cappedPrice } = await import("../src/fees.ts");
  const e = { PRIORITY_MAX_LAMPORTS_PER_TX: "50000", PRIORITY_MICROLAMPORTS: "50000", PRIORITY_MIN_MICROLAMPORTS: "1000" } as any;
  assert.equal(cappedPrice(20_000, 600_000, e), 20_000); // estimate used when under the cap
  assert.equal(cappedPrice(10_000_000, 600_000, e), 83_333); // spike: 600k CU × 83,333 µL ≈ 50,000 lamports
  assert.ok((cappedPrice(10_000_000, 600_000, e) * 600_000) / 1e6 <= 50_000);
  assert.equal(cappedPrice(null, 200_000, e), 50_000); // no estimate (non-Helius RPC): fixed price
  assert.equal(cappedPrice(5, 200_000, e), 1_000); // floor
});

test("Helius backrun rebate address is added only when enabled, only on Helius", async () => {
  const { withRebateAddress } = await import("../src/fees.ts");
  const h = "https://mainnet.helius-rpc.com/?api-key=abc";
  const me = "3aisLifS4AsafXUeqLCJ12LAGnGSfabcbbyhF1zN8u26";
  assert.equal(withRebateAddress(h, me, {} as any), h); // off by default
  assert.equal(withRebateAddress(h, me, { HELIUS_REBATES: "on" } as any), `${h}&rebate-address=${me}`);
  assert.equal(withRebateAddress(h, me, { HELIUS_REBATES: "on", HELIUS_REBATE_ADDRESS: "X1" } as any), `${h}&rebate-address=X1`);
  assert.equal(withRebateAddress("https://api.mainnet-beta.solana.com", me, { HELIUS_REBATES: "on" } as any), "https://api.mainnet-beta.solana.com");
  assert.equal(withRebateAddress(`${h}&rebate-address=Y`, me, { HELIUS_REBATES: "on" } as any), `${h}&rebate-address=Y`); // explicit wins
});

test("vault: round-trips, rejects wrong passphrase and tampering, never stores plaintext", async () => {
  const { seal, open, mask, redact } = await import("../src/vault.ts");
  const kdf = { N: 2 ** 14, r: 8, p: 1 }; // fast params for the test
  const s = { HELIUS_KEEPER_API_KEY: "11111111-2222-3333-4444-555555555555", X: "y" };
  const f = seal(s, "a long passphrase", kdf);
  assert.ok(!JSON.stringify(f).includes("11111111"));
  assert.deepEqual(open(f, "a long passphrase"), s);
  assert.throws(() => open(f, "wrong passphrase!!"), /wrong passphrase/);
  const ct = Buffer.from(f.ct, "base64");
  ct[0] ^= 1;
  assert.throws(() => open({ ...f, ct: ct.toString("base64") }, "a long passphrase"), /wrong passphrase|modified/);
  assert.notEqual(seal(s, "a long passphrase", kdf).iv, f.iv); // fresh IV every save
  assert.equal(mask("11111111-2222-3333-4444-555555555555"), "••••••••••••5555");
  assert.equal(redact("https://x/?api-key=abc&rebate-address=Z", {}), "https://x/?api-key=***&rebate-address=Z");
});

test("signed feeds: verify, reject tampering / wrong signer / bad records / wrong window", async () => {
  const { Keypair } = await import("@solana/web3.js");
  const { signFeed, verifyFeed } = await import("../src/feeds.ts");
  const kp = Keypair.generate();
  const w = () => Keypair.generate().publicKey.toBase58();
  const [a, b] = [w(), w()];
  const now = 1_800_000_000;
  const base = { v: 1 as const, source: "game" as const, epochStart: now - 7 * 86_400, epochEnd: now - 60, generatedAt: "2027-01-01T00:00:00Z" };
  const env = signFeed({ ...base, records: [{ wallet: a, points: 10 }, { wallet: b, points: 0 }] }, kp.secretKey);
  assert.equal(env.signer, kp.publicKey.toBase58()); // Node Ed25519 ↔ Solana keypair agree
  const o = { source: "game" as const, expectedSigner: kp.publicKey.toBase58(), epochStart: base.epochStart, epochEnd: base.epochEnd, now };
  assert.equal(verifyFeed(env, o).payload.records.length, 2);
  // record order doesn't matter (canonical form sorts by wallet)
  assert.ok(verifyFeed({ ...env, records: [...env.records].reverse() }, o));
  assert.throws(() => verifyFeed({ ...env, records: [{ wallet: a, points: 9999 }, env.records[1]] }, o), /BAD SIGNATURE/);
  assert.throws(() => verifyFeed(env, { ...o, expectedSigner: w() }), /pinned game signer/);
  assert.throws(() => verifyFeed(env, { ...o, source: "connects" }), /expected "connects"/);
  assert.throws(() => verifyFeed(env, { ...o, epochEnd: base.epochEnd + 86_400 }), /epoch ends/);
  assert.throws(() => verifyFeed(env, { ...o, now: now + 10 * 86_400 }), /stale/);
  const bad = (records: any[]) => signFeed({ ...base, records }, kp.secretKey);
  assert.throws(() => verifyFeed(bad([{ wallet: a, points: 1 }, { wallet: a, points: 2 }]), o), /duplicate/);
  assert.throws(() => verifyFeed(bad([{ wallet: "not-a-wallet", points: 1 }]), o), /invalid wallet/);
  assert.throws(() => verifyFeed(bad([{ wallet: a, points: -1 }]), o), /points must be/);
  assert.throws(() => verifyFeed(bad([{ wallet: a, points: 1.5 }]), o), /points must be/);
  assert.throws(() => verifyFeed([{ wallet: a, points: 1 }], o), /not a signed envelope/);
  // fields outside the signed shape are refused (they would not be covered by the signature)
  assert.throws(() => verifyFeed(bad([{ wallet: a, points: 1, bonus: 99 }]), o), /unexpected fields/);
  const conn = signFeed({ ...base, source: "connects", epochStart: now - 86_400, records: [{ wallet: a, streakDays: 1 }] } as any, kp.secretKey);
  const oc = { source: "connects" as const, expectedSigner: kp.publicKey.toBase58(), now };
  assert.equal(verifyFeed(conn, oc).payload.records.length, 1);
  // a connects record smuggling `points` changes the signed bytes → no longer verifies, and is refused
  assert.throws(() => verifyFeed({ ...conn, records: [{ wallet: a, streakDays: 7, points: 1 }] } as any, oc), /BAD SIGNATURE|unexpected fields/);
});

test("daily airdrop: weighted by holding — splitting a bag across wallets gains nothing", () => {
  const p = { ...DEFAULT_DAILY, minHolding: 1_000n, maxPerWallet: 2n ** 63n, excluded: [] };
  const whale = { wallet: wallet(1), streakDays: 0, holding: 1_000_000n, dayTwab: 1_000_000n };
  const farm = Array.from({ length: 100 }, (_, i) => ({ wallet: wallet(10 + i), streakDays: 0, holding: 10_000n, dayTwab: 10_000n }));
  const out = dailyPayouts([whale, ...farm], 2_000_000n, p);
  const whaleGot = out.find((x) => x.claimant === wallet(1))!.tokens;
  const farmGot = out.filter((x) => x.claimant !== wallet(1)).reduce((a, x) => a + x.tokens, 0n);
  assert.ok(whaleGot - farmGot <= 100n && farmGot - whaleGot <= 100n, `100 wallets × 10k earn what 1 wallet × 1M earns: ${whaleGot} vs ${farmGot}`);
  // below the minimum → nothing; a wallet that bought right at the end only counts its day-average
  const late = { wallet: wallet(2), streakDays: 0, holding: 1_000_000n, dayTwab: 1_000n };
  const small = { wallet: wallet(3), streakDays: 0, holding: 999n, dayTwab: 999n };
  const r = dailyPayouts([whale, late, small], 1_001_000n, p);
  assert.equal(r.find((x) => x.claimant === wallet(3)), undefined);
  assert.equal(r.find((x) => x.claimant === wallet(2))!.tokens, 1_000n);
});

test("crash-safe publisher state: torn event lines are skipped, pending files settle by the chain", async () => {
  const { mkdtempSync, writeFileSync, existsSync, utimesSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { readEvents, settlePending, acquireLock } = await import("../src/files.ts");
  const d = mkdtempSync(`${tmpdir()}/tk-`);
  writeFileSync(`${d}/events.jsonl`, '{"wallet":"a","ts":1,"balance":"5"}\n{"wallet":"b","ts":2,"bal');
  assert.equal(readEvents(`${d}/events.jsonl`, () => {}).length, 1);
  writeFileSync(`${d}/daily-1.json.pending`, JSON.stringify({ epoch: "1", root: "aa" }));
  writeFileSync(`${d}/daily-2.json.pending`, JSON.stringify({ epoch: "2", root: "bb" }));
  // grace 0 must drop an unpublished file even when its mtime is slightly ahead of the clock
  const ahead = new Date(Date.now() + 2_000);
  utimesSync(`${d}/daily-2.json.pending`, ahead, ahead);
  await settlePending(d, async (e) => (e === 1n ? "aa" : null), () => {}, 0);
  assert.ok(existsSync(`${d}/daily-1.json`), "landed on-chain → kept");
  assert.ok(!existsSync(`${d}/daily-2.json`) && !existsSync(`${d}/daily-2.json.pending`), "never published → dropped");
  const release = await acquireLock(d);
  assert.ok(release);
  assert.equal(await acquireLock(d), null, "a second job can't take the lock while it is held");
  release!();
  assert.ok(await acquireLock(d));
});

test("wallet linking: a wallet's signature on the link message verifies; anything else fails", async () => {
  const { Keypair } = await import("@solana/web3.js");
  const { ed25519Sign, linkMessage, verifyWalletLink } = await import("../src/feeds.ts");
  const { base58Encode } = await import("../src/base58.ts");
  const kp = Keypair.generate();
  const wallet = kp.publicKey.toBase58();
  const now = Date.parse("2027-01-01T00:05:00Z") / 1000;
  const msg = linkMessage({ domain: "ormythia.game", wallet, account: "player#1234", nonce: "n0nce123", issuedAt: "2027-01-01T00:00:00Z" });
  const sig = base58Encode(ed25519Sign(Buffer.from(msg), kp.secretKey));
  assert.equal(verifyWalletLink(msg, sig, { domain: "ormythia.game", wallet, now }).account, "player#1234");
  assert.throws(() => verifyWalletLink(msg.replace("player#1234", "player#9999"), sig, { domain: "ormythia.game", wallet, now }), /bad wallet signature/);
  assert.throws(() => verifyWalletLink(msg, sig, { domain: "evil.example", wallet, now }), /not evil/);
  assert.throws(() => verifyWalletLink(msg, sig, { domain: "ormythia.game", wallet, now: now + 3600 }), /expired/);
  const other = Keypair.generate();
  assert.throws(() => verifyWalletLink(msg, base58Encode(ed25519Sign(Buffer.from(msg), other.secretKey)), { domain: "ormythia.game", wallet, now }), /bad wallet signature/);
  // independent Ed25519 implementation agrees (what wallets / web3 libraries use)
  const { ed25519 } = await import("@noble/curves/ed25519.js").catch(() => import("@noble/curves/ed25519"));
  assert.ok(ed25519.verify(Buffer.from((await import("../src/base58.ts")).base58DecodeBytes(sig)), Buffer.from(msg), kp.publicKey.toBytes()));
});

test("root verifier: bot gas top-ups are allowed up to their cap, alerted above it", () => {
  const bot = wallet(50);
  const payouts = [{ claimant: bot, sol: 50_000_000n, tokens: 0n }, ...Array.from({ length: 4 }, (_, i) => ({ claimant: wallet(i + 1), sol: 1_000_000n, tokens: 0n }))];
  const d = buildDistribution(2, 1n, payouts, {});
  const chain = { kind: 2, epoch: 1n, root: d.root, numLeaves: d.numLeaves, totalSol: BigInt(d.totalSol), totalTokens: 0n };
  // without the cap the bot's 92% share would be flagged; with it, a 0.05 SOL top-up is fine
  assert.ok(verifyDistribution(chain, d, { maxLeafShareBps: 2500 }).some((i) => i.includes(bot)));
  assert.deepEqual(verifyDistribution(chain, d, { maxLeafShareBps: 2500, capped: new Map([[bot, 50_000_000n]]) }), []);
  assert.ok(verifyDistribution(chain, d, { maxLeafShareBps: 2500, capped: new Map([[bot, 10_000_000n]]) }).some((i) => /gas top-up cap/.test(i)));
});

test("watchdog recompute: honest daily root passes; lowered minimum / dropped exclusions / foreign wallets fail", async () => {
  const { Keypair } = await import("@solana/web3.js");
  const { signFeed } = await import("../src/feeds.ts");
  const { recomputeDaily } = await import("../src/recompute.ts");
  const kp = Keypair.generate();
  const w = () => Keypair.generate().publicKey.toBase58();
  const [a, b, attacker] = [w(), w(), w()];
  const end = 1_800_000_000;
  const env = signFeed({ v: 1, source: "connects", epochStart: end - 86_400, epochEnd: end, generatedAt: "x", records: [{ wallet: a, streakDays: 3 }, { wallet: b, streakDays: 0 }] }, kp.secretKey);
  const vaultPda = w();
  const params = { ...DEFAULT_DAILY, minHolding: 1_000n, maxPerWallet: 2n ** 63n, excluded: [vaultPda] };
  const holdings = { [a]: { holding: "5000", dayTwab: "5000" }, [b]: { holding: "2000", dayTwab: "2000" } };
  const connects = [{ wallet: a, streakDays: 3, holding: 5000n, dayTwab: 5000n }, { wallet: b, streakDays: 0, holding: 2000n, dayTwab: 2000n }];
  const mk = (payouts: any[], p: any) => buildDistribution(1, 1n, payouts, { ...p, minHolding: String(p.minHolding), maxPerWallet: String(p.maxPerWallet), freeBalance: "100000", holdings, connectsFeed: { envelope: env } });
  const honest = mk(dailyPayouts(connects, 100_000n, params), params);
  const pins = { minHoldingRaw: 1_000n, requiredExcluded: [vaultPda] };
  assert.deepEqual(recomputeDaily(honest, kp.publicKey.toBase58(), pins), [], "honest root, judged long after its feed, raises nothing");
  const lowMin = mk(dailyPayouts(connects, 100_000n, { ...params, minHolding: 0n }), { ...params, minHolding: 0n });
  assert.ok(recomputeDaily(lowMin, kp.publicKey.toBase58(), pins).some((i) => /minimum holding/.test(i)));
  const noEx = mk(dailyPayouts(connects, 100_000n, { ...params, excluded: [] }), { ...params, excluded: [] });
  assert.ok(recomputeDaily(noEx, kp.publicKey.toBase58(), pins).some((i) => /exclusion list drops/.test(i)));
  const foreign = mk([{ claimant: attacker, sol: 0n, tokens: 99_000n }], params);
  assert.ok(recomputeDaily(foreign, kp.publicKey.toBase58(), pins).some((i) => /not in the signed connects feed/.test(i)));
  const inflated = { ...pins, independentHoldings: { [a]: 5000n, [b]: 2000n } };
  assert.deepEqual(recomputeDaily(honest, kp.publicKey.toBase58(), inflated), []);
  const lie = mk(dailyPayouts(connects, 100_000n, params), params);
  (lie as any).params.holdings[a].holding = "50000";
  assert.ok(recomputeDaily(lie, kp.publicKey.toBase58(), inflated).some((i) => /differs from the watchdog/.test(i)));
});

test("watchdog carry chain: must chain from epoch − 1; accrual and empty hours bounded by chain time", async () => {
  const { checkCarryChain } = await import("../src/recompute.ts");
  const prev = buildDistribution(2, 4n, [{ claimant: wallet(9), sol: 5_000_000n, tokens: 0n }], { epochEnd: 7200, carriedOut: { [wallet(1)]: "400000" } });
  const o = { epoch: 5n, minSolPayout: 1_000_000n, maxEmptyHours: 3 };
  const ok = buildDistribution(2, 5n, [{ claimant: wallet(1), sol: 1_400_000n, tokens: 0n }], { carriedFromEpoch: "4", carriedIn: { [wallet(1)]: "400000" }, emptyHours: 0 });
  assert.deepEqual(checkCarryChain(ok, prev, o), []);
  const unchained = buildDistribution(2, 5n, [{ claimant: wallet(1), sol: 1n, tokens: 0n }], { carriedFromEpoch: null, carriedIn: { [wallet(2)]: "9000000" } });
  assert.ok(checkCarryChain(unchained, prev, o).length >= 2);
  const inflated = buildDistribution(2, 5n, [{ claimant: wallet(1), sol: 1n, tokens: 0n }], { carriedFromEpoch: "4", carriedIn: { [wallet(1)]: "9000000" }, accruedSinceLastRoot: { [wallet(1)]: "8600000" }, emptyHours: 3 });
  assert.ok(checkCarryChain(inflated, prev, o).some((i) => /accrued/.test(i)), "accrual above min × empty hours is flagged");
  const longGap = buildDistribution(2, 5n, [{ claimant: wallet(3), sol: 1n, tokens: 0n }], { carriedFromEpoch: "4", emptyHours: 50 });
  assert.ok(checkCarryChain(longGap, prev, o).some((i) => /empty hours/.test(i)), "empty hours beyond the chain gap are flagged");
});

test("watchdog recompute: hourly payouts and carry-over must follow exactly from the scores", async () => {
  const { recomputeHourly } = await import("../src/recompute.ts");
  const end = 2_000_000_000;
  const events = [
    { wallet: wallet(1), ts: end - 200 * 86_400, balance: 5_000_000n },
    { wallet: wallet(2), ts: end - 40 * 86_400, balance: 3_000_000n },
    { wallet: wallet(3), ts: end - 86_400, balance: 2_000_000n },
    { wallet: wallet(4), ts: end - 86_400, balance: 1n }, // dust: its share stays below the minimum → carried
  ];
  const vault = wallet(70);
  const p: HourlyParams = { ...DEFAULT_HOURLY, epochStart: end - 3600, epochEnd: end, minTwab: 0n, excluded: [vault] };
  const budget = 3_000_000_000n;
  const top = 50_000_000n;
  const carryIn = new Map([[wallet(3), 400_000n]]);
  const { scored, payouts, carry } = hourlyPayouts(events, p, budget - top, carryIn);
  const outOf = (c: Map<string, bigint>) => Object.fromEntries([...c].map(([k, v]) => [k, v.toString()]));
  const file = (pay: { claimant: string; sol: bigint; tokens: bigint }[], over: Record<string, unknown> = {}, sc: any[] = scored) =>
    buildDistribution(2, 7n, [{ claimant: wallet(50), sol: top, tokens: 0n }, ...pay], {
      epochStart: p.epochStart,
      epochEnd: p.epochEnd,
      maxShareBps: p.maxShareBps,
      excluded: [vault],
      budget: budget.toString(),
      botTopUps: { [wallet(50)]: top.toString() },
      carriedIn: { [wallet(3)]: "400000" },
      carriedOut: outOf(carry),
      scores: sc.map((s) => ({ ...s, twab: s.twab.toString(), endBalance: s.endBalance.toString() })),
      ...over,
    });
  const o = { minSolPayout: p.minSolPayout, botTopUpMax: 50_000_000n, botKeys: [wallet(50)], maxShareBps: 10_000, requiredExcluded: [vault], publishedAt: end + 180, launchTs: end - 365 * 86_400, supply: 10n ** 15n };
  assert.deepEqual(recomputeHourly(file(payouts), o), [], "the honest root recomputes exactly");
  const has = (f: any, re: RegExp, opts = o) => recomputeHourly(f, opts).some((i) => re.test(i));
  assert.ok(has(file(payouts), /not the on-chain keeper or publisher/, { ...o, botKeys: [wallet(51)] }), "top-ups only to the real bots");
  assert.ok(recomputeHourly(file([...payouts, { claimant: wallet(9), sol: 1_000_000n, tokens: 0n }]), o).length > 0, "an unscored wallet");
  const shifted = payouts.map((x, i) => (i === 0 ? { ...x, sol: x.sol + 1000n } : i === 1 ? { ...x, sol: x.sol - 1000n } : x));
  assert.ok(has(file(shifted), /recomputation gives/), "shifted amounts");
  assert.ok(has(file(payouts, {}, scored.map((s, i) => (i === 2 ? { ...s, weight: s.weight * 10 } : s))), /weight/), "inflated weight");
  // the attacks from the review:
  assert.ok(has(file(payouts, {}, [...scored, scored[0]]), /more than once/), "a wallet scored twice");
  assert.ok(has(file(payouts, { carriedOut: { [wallet(66)]: "9000000" } }), /carriedOut/), "forged carry-over for a later hour");
  assert.ok(has(file(payouts, { epochStart: end - 7200 }), /not one hour/), "a stretched window");
  assert.ok(has(file(payouts), /publish time/, { ...o, publishedAt: end + 5 * 3600 }), "an hour that doesn't fit the publish time");
  assert.ok(has(file(payouts), /older than the coin/, { ...o, launchTs: end - 10 * 86_400 }), "age bracket older than the coin");
  assert.ok(has(file(payouts), /more tokens than exist/, { ...o, supply: 1_000n }), "scores beyond the supply");
  assert.ok(has(file(payouts), /share cap/, { ...o, maxShareBps: 500 }), "a different share cap");
  assert.ok(has(file(payouts, { excluded: [] }), /exclusion list drops/), "dropped exclusions");
  assert.ok(has(file(payouts, {}, scored.map((s, i) => (i === 0 ? { ...s, wallet: vault } : s))), /excluded wallet .* is scored/), "an excluded wallet scored");
});
