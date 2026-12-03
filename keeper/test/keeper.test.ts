import { test } from "node:test";
import assert from "node:assert/strict";
import { base58Decode, base58Encode } from "../src/base58.ts";
import { buildDistribution, buildTree, leafHash, verifyProof } from "../src/merkle.ts";
import {
  DEFAULT_WEEKLY,
  cappedShares,
  computeHolderStates,
  weeklyPayouts,
  type WeeklyParams,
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

const base: WeeklyParams = {
  ...DEFAULT_WEEKLY,
  epochStart: 100 * DAY,
  epochEnd: 107 * DAY,
  minTwab: 1_000n,
  excluded: [],
};

test("TWAB counts only the time actually held", () => {
  const s = computeHolderStates(
    [
      { wallet: "a", ts: 50 * DAY, balance: 7_000n }, // held all epoch
      { wallet: "b", ts: 106 * DAY, balance: 7_000n }, // bought 1 day before end
    ],
    base,
  );
  assert.equal(s.get("a")!.twab, 7_000n);
  assert.equal(s.get("b")!.twab, 1_000n);
});

test("age: buying blends in at age 0, selling cuts age proportionally", () => {
  const s = computeHolderStates(
    [
      { wallet: "diamond", ts: 17 * DAY, balance: 1_000n }, // 90 days old at epoch end
      { wallet: "topup", ts: 17 * DAY, balance: 1_000n },
      { wallet: "topup", ts: 107 * DAY - 1, balance: 2_000n }, // doubles bag at the end
      { wallet: "seller", ts: 17 * DAY, balance: 1_000n },
      { wallet: "seller", ts: 107 * DAY - 1, balance: 500n }, // sells half at the end
    ],
    base,
  );
  assert.ok(Math.abs(s.get("diamond")!.ageDays - 90) < 0.01);
  assert.ok(Math.abs(s.get("topup")!.ageDays - 45) < 0.01);
  assert.ok(Math.abs(s.get("seller")!.ageDays - 45) < 0.01);
});

test("weekly payouts: size, age and activity all matter; exclusions & minimums apply", () => {
  const events = [
    { wallet: wallet(1), ts: 10 * DAY, balance: 100_000n }, // old holder
    { wallet: wallet(2), ts: 99 * DAY, balance: 100_000n }, // new holder, same size
    { wallet: wallet(3), ts: 99 * DAY, balance: 100_000n }, // new holder, very active
    { wallet: wallet(4), ts: 10 * DAY, balance: 500n }, // below minTwab
    { wallet: wallet(9), ts: 10 * DAY, balance: 10_000_000n }, // excluded (e.g. the pool)
  ];
  const activity = [{ wallet: wallet(3), gamePoints: 500, communityPoints: 40 }];
  const p = { ...base, excluded: [wallet(9)] };
  const { scored, payouts } = weeklyPayouts(events, activity, p, 1_000_000_000n, 1_000_000n);
  const by = new Map(payouts.map((x) => [x.claimant, x]));
  assert.equal(payouts.length, 3);
  assert.ok(!by.has(wallet(4)) && !by.has(wallet(9)));
  assert.ok(by.get(wallet(1))!.sol > by.get(wallet(2))!.sol, "age bonus");
  assert.ok(by.get(wallet(3))!.sol > by.get(wallet(2))!.sol, "activity bonus");
  assert.equal(scored.find((s) => s.wallet === wallet(3))!.activityMult, 1.5);
  const sumSol = payouts.reduce((a, b) => a + b.sol, 0n);
  assert.ok(sumSol <= 1_000_000_000n && sumSol > 999_999_990n);
});

test("whale cap redistributes excess", () => {
  const s = cappedShares([90, 5, 5], 5_000);
  assert.ok(Math.abs(s[0] - 0.5) < 1e-9 && Math.abs(s[1] - 0.25) < 1e-9);
  assert.ok(Math.abs(s.reduce((a, b) => a + b, 0) - 1) < 1e-9);
});

test("daily airdrop: holders only, streak bonus, budget slice", () => {
  const p = { ...DEFAULT_DAILY, minHolding: 100n, maxPerWallet: 1_000_000n, excluded: [] };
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
  assert.ok(total <= 99_900n); // 3.33% of 3_000_000
  assert.ok(payouts[0].tokens > payouts[1].tokens);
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
  const { signFeed, verifyFeed, mergeActivity } = await import("../src/feeds.ts");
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
  assert.throws(() => verifyFeed(env, { ...o, source: "community" }), /expected "community"/);
  assert.throws(() => verifyFeed(env, { ...o, epochEnd: base.epochEnd + 86_400 }), /epoch ends/);
  assert.throws(() => verifyFeed(env, { ...o, now: now + 10 * 86_400 }), /stale/);
  const bad = (records: any[]) => signFeed({ ...base, records }, kp.secretKey);
  assert.throws(() => verifyFeed(bad([{ wallet: a, points: 1 }, { wallet: a, points: 2 }]), o), /duplicate/);
  assert.throws(() => verifyFeed(bad([{ wallet: "not-a-wallet", points: 1 }]), o), /invalid wallet/);
  assert.throws(() => verifyFeed(bad([{ wallet: a, points: -1 }]), o), /points must be/);
  assert.throws(() => verifyFeed(bad([{ wallet: a, points: 1.5 }]), o), /points must be/);
  assert.throws(() => verifyFeed([{ wallet: a, points: 1 }], o), /not a signed envelope/);
  // merge: missing feed = 0 points
  const m = mergeActivity(verifyFeed(env, o).payload, undefined);
  assert.deepEqual(m.find((r) => r.wallet === a), { wallet: a, gamePoints: 10, communityPoints: 0 });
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
