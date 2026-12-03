// DEVNET/LOCALNET: end-to-end check that SOL hitting the revenue PDA is routed and paid
// out exactly per the tokenomics. Run as the admin/keeper/publisher wallet.
//
//   RPC_URL=https://api.devnet.solana.com TOKEN_MINT=<test mint> node scripts/dev/verify-devnet.ts [--sol 1]
//
// Checks (each prints PASS/FAIL with the numbers):
//   1. split_revenue        50% rewards (90/10 NFT) · 40% buyback (2/3 swap, 1/3 LP) · 5% treasury lock · 5% dev
//   2. route_bought_tokens  50% LP · 25% weekly rewards · 25% daily airdrop   (buyback simulated: no DEX on devnet)
//   3. weekly rewards       score → merkle → publish → push claims → holders paid SOL + tokens, no double pay
//   4. daily airdrop        connects → merkle → publish → push claims
//   5. NFT drip             register 50 mints, finalize, holder of NFT #0 claims exactly reserve/50
//   6. treasury lock        SOL arrived in the 1-year TimeLock, which is still locked
//   7. dev SOL              accrued as pending; release refused until the 1st of next month
// NOTE: weekly/daily epochs have cadence floors (6 days / 20 h) — re-runs inside that window skip 3/4.
import { parseArgs } from "node:util";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction, createMint, getOrCreateAssociatedTokenAccount, mintTo, transfer,
} from "@solana/spl-token";
import { buildDistribution, type DistributionFile } from "../../src/merkle.ts";
import { DEFAULT_WEEKLY, weeklyPayouts } from "../../src/scoring.ts";
import { DEFAULT_DAILY, dailyPayouts } from "../../src/daily.ts";
import {
  ata, connect, env, hexToBytes, KIND_DAILY, KIND_WEEKLY, pdas, spendableLamports, tokenAmount, tokenProgramOf, toBN,
} from "../../src/chain.ts";

const { values } = parseArgs({ options: { sol: { type: "string", default: "1" } } });
const { connection, signer, provider, tokenomics, locks } = connect();
if (/mainnet/.test(connection.rpcEndpoint)) throw new Error("never run this on mainnet");
const T: any = tokenomics;
const mint = new PublicKey(env("TOKEN_MINT"));
const tp = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);
const DAY = 86_400;
let failures = 0;
const check = (name: string, ok: boolean, detail: string) => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(34)} ${detail}`);
};
const lamports = (k: PublicKey) => connection.getBalance(k, "confirmed").then(BigInt);
const cfg = () => T.account.config.fetch(P.config, "confirmed");
const sendSol = (to: PublicKey, amount: bigint) =>
  provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: to, lamports: amount })));

// (The devnet config was initialized with 0 s challenge periods so checks finish in one run.)

// ── 1. Revenue split ─────────────────────────────────────────────────────────
console.log("\n── 1. SOL into the revenue PDA → split_revenue");
const c0 = await cfg();
const dests = {
  rewards: P.rewards, nftReserve: P.nftReserve, buyback: P.buyback, lp: P.lp, treasury: c0.treasury as PublicKey, dev: P.dev,
};
const before: Record<string, bigint> = {};
for (const [k, v] of Object.entries(dests)) before[k] = await lamports(v);
const leftover = await spendableLamports(connection, P.revenue);
const amount = BigInt(Math.round(Number(values.sol) * LAMPORTS_PER_SOL));
await sendSol(P.revenue, amount);
const total = amount + leftover;
await T.methods.splitRevenue().accountsPartial({ treasury: c0.treasury }).rpc();
const d: Record<string, bigint> = {};
for (const [k, v] of Object.entries(dests)) d[k] = (await lamports(v)) - before[k];
const rewardsSide = (total * 5000n) / 10000n;
const treasury = (total * 500n) / 10000n;
const dev = (total * 500n) / 10000n;
const nft = (rewardsSide * 1000n) / 10000n;
const buyback = total - rewardsSide - treasury - dev;
const lp = buyback / 3n;
const expect: Record<string, bigint> = { rewards: rewardsSide - nft, nftReserve: nft, buyback: buyback - lp, lp, treasury, dev };
for (const k of Object.keys(expect)) check(`split → ${k}`, d[k] === expect[k], `got ${d[k]} expected ${expect[k]} lamports`);
check("split conserves every lamport", Object.values(d).reduce((a, b) => a + b, 0n) === total, `${total} in`);

// ── 2. Buyback routing ───────────────────────────────────────────────────────
console.log("\n── 2. Bought tokens → route_bought_tokens (pre-graduation: fixed 50% LP; post-graduation value-matching is verified on the mainnet fork)");
const bought = 4_000_000_000n;
const tok = { lp: ata(P.lp, mint, tp), rewards: ata(P.rewards, mint, tp), airdrop: ata(P.airdrop, mint, tp) };
const tb: Record<string, bigint> = {};
for (const [k, v] of Object.entries(tok)) tb[k] = await tokenAmount(connection, v);
const mine = await getOrCreateAssociatedTokenAccount(connection, signer, mint, signer.publicKey, false, "confirmed", undefined, tp);
await transfer(connection, signer, mine.address, ata(P.buyback, mint, tp), signer, bought, [], undefined, tp);
await T.methods.routeBoughtTokens().accountsPartial({ tokenMint: mint, payer: signer.publicKey, tokenProgram: tp, lpWsol: null, poolBaseVault: null, poolQuoteVault: null, oracle: null, pool: null }).rpc();
const te = { lp: bought / 2n, rewards: bought / 4n, airdrop: bought / 4n };
for (const k of Object.keys(te) as (keyof typeof te)[]) {
  const got = (await tokenAmount(connection, tok[k])) - tb[k];
  check(`tokens → ${k}`, got === te[k], `got ${got} expected ${te[k]}`);
}

// ── helpers for distributions ────────────────────────────────────────────────
async function publishAndPush(dist: DistributionFile, vault: PublicKey) {
  const kind = dist.kind;
  const epoch = BigInt(dist.epoch);
  await T.methods
    .publishDistribution(kind, toBN(epoch), dist.numLeaves, hexToBytes(dist.root), toBN(BigInt(dist.totalSol)), toBN(BigInt(dist.totalTokens)), "devnet-verify")
    .accountsPartial({ publisher: signer.publicKey, distribution: P.distribution(kind, epoch), vault, vaultToken: ata(vault, mint, tp), tokenMint: mint, tokenProgram: tp })
    .rpc();
  const claim = (l: DistributionFile["leaves"][number]) =>
    T.methods
      .claim(kind, toBN(epoch), l.index, toBN(BigInt(l.sol)), toBN(BigInt(l.tokens)), l.proof.map(hexToBytes))
      .accountsPartial({
        distribution: P.distribution(kind, epoch), vault, vaultToken: ata(vault, mint, tp),
        claimant: new PublicKey(l.claimant), claimantToken: ata(new PublicKey(l.claimant), mint, tp),
        payer: signer.publicKey, tokenMint: mint, tokenProgram: tp,
      })
      .rpc();
  for (const l of dist.leaves) await claim(l);
  let doubleRejected = false;
  try {
    await claim(dist.leaves[0]);
  } catch {
    doubleRejected = true;
  }
  return doubleRejected;
}

// ── 3. Weekly rewards ────────────────────────────────────────────────────────
console.log("\n── 3. Weekly holder rewards (SOL + tokens)");
const c3 = await cfg();
const weeklyDue = Number(c3.lastPublishedAt[KIND_WEEKLY]) + Number(c3.params.minEpochInterval[KIND_WEEKLY]) <= Date.now() / 1000;
if (!weeklyDue) {
  console.log("SKIP  weekly epoch published < 6 days ago (cadence floor working as intended)");
} else {
  const holders = [Keypair.generate(), Keypair.generate(), Keypair.generate()].map((k) => k.publicKey.toBase58());
  const now = Math.floor(Date.now() / 1000);
  const events = [
    { wallet: holders[0], ts: now - 120 * DAY, balance: 5_000_000_000n }, // long-term holder
    { wallet: holders[1], ts: now - 10 * DAY, balance: 5_000_000_000n }, // new holder
    { wallet: holders[2], ts: now - 10 * DAY, balance: 5_000_000_000n }, // new + active
  ];
  const activity = [{ wallet: holders[2], gamePoints: 900, communityPoints: 50 }];
  const freeSol = (await spendableLamports(connection, P.rewards)) - BigInt(c3.rewardsSolCommitted.toString());
  const freeTok = (await tokenAmount(connection, tok.rewards)) - BigInt(c3.rewardsTokenCommitted.toString());
  const params = { ...DEFAULT_WEEKLY, epochStart: now - 7 * DAY, epochEnd: now, minTwab: 0n, excluded: [] };
  const { payouts } = weeklyPayouts(events, activity, params, freeSol, freeTok);
  const dist = buildDistribution(KIND_WEEKLY, BigInt(c3.lastEpoch[KIND_WEEKLY].toString()) + 1n, payouts, {});
  const doubleRejected = await publishAndPush(dist, P.rewards);
  for (const p of payouts) {
    const got = await lamports(new PublicKey(p.claimant));
    const gotTok = await tokenAmount(connection, ata(new PublicKey(p.claimant), mint, tp));
    check(`weekly paid ${p.claimant.slice(0, 6)}…`, got === p.sol && gotTok === p.tokens, `${Number(got) / 1e9} SOL + ${gotTok} tokens`);
  }
  const [old, plain, active] = holders.map((h) => payouts.find((p) => p.claimant === h)!.sol);
  check("age + activity weighting", old > active && active > plain, `120d ${old} > active ${active} > plain ${plain}`);
  check("double claim rejected", doubleRejected, "");
  check("commitments released", BigInt((await cfg()).rewardsSolCommitted.toString()) === 0n, "rewards_sol_committed = 0");
}

// ── 4. Daily airdrop ─────────────────────────────────────────────────────────
console.log("\n── 4. Daily website-connect airdrop (tokens)");
const c4 = await cfg();
const dailyDue = Number(c4.lastPublishedAt[KIND_DAILY]) + Number(c4.params.minEpochInterval[KIND_DAILY]) <= Date.now() / 1000;
if (!dailyDue) {
  console.log("SKIP  daily epoch published < 20 h ago (cadence floor working as intended)");
} else {
  const players = [Keypair.generate(), Keypair.generate()].map((k) => k.publicKey.toBase58());
  const free = (await tokenAmount(connection, tok.airdrop)) - BigInt(c4.airdropTokenCommitted.toString());
  const payouts = dailyPayouts(
    [{ wallet: players[0], streakDays: 7, holding: 1n }, { wallet: players[1], streakDays: 1, holding: 1n }],
    free,
    { ...DEFAULT_DAILY, minHolding: 1n, maxPerWallet: 2n ** 62n, excluded: [] },
  );
  const dist = buildDistribution(KIND_DAILY, BigInt(c4.lastEpoch[KIND_DAILY].toString()) + 1n, payouts, {});
  const doubleRejected = await publishAndPush(dist, P.airdrop);
  for (const p of payouts) {
    const got = await tokenAmount(connection, ata(new PublicKey(p.claimant), mint, tp));
    check(`daily paid ${p.claimant.slice(0, 6)}…`, got === p.tokens, `${got} tokens (streak bonus applied)`);
  }
  check("daily ≤ 3.33% of free vault", BigInt(dist.totalTokens) <= (free * 333n) / 10000n, `${dist.totalTokens} of ${free}`);
  check("double claim rejected", doubleRejected, "");
}

// ── 5. NFT reserve + drip ────────────────────────────────────────────────────
console.log("\n── 5. Alpha NFT reserve + drip");
let reg = await T.account.nftRegistry.fetch(P.nftRegistry, "confirmed");
const reserveBal = await spendableLamports(connection, P.nftReserve);
check("NFT reserve holds 10% of rewards SOL", reserveBal >= BigInt(reg.totalDeposited.toString()) - reg.claimed.reduce((a: bigint, x: any) => a + BigInt(x.toString()), 0n), `${reg.totalDeposited} deposited, ${reserveBal} held`);
let nftIndex = 0;
let nftMint: PublicKey;
if (!reg.finalized) {
  nftMint = await createMint(connection, signer, signer.publicKey, null, 0, Keypair.generate(), { commitment: "confirmed" }, tp);
  const holderAta = await getOrCreateAssociatedTokenAccount(connection, signer, nftMint, signer.publicKey, false, "confirmed", undefined, tp);
  await mintTo(connection, signer, nftMint, holderAta.address, signer, 1, [], { commitment: "confirmed" }, tp);
  const mints = [nftMint, ...Array.from({ length: 49 }, () => Keypair.generate().publicKey)];
  await T.methods.registerNfts(0, mints.slice(0, 25)).accountsPartial({ admin: signer.publicKey }).rpc();
  await T.methods.registerNfts(25, mints.slice(25)).accountsPartial({ admin: signer.publicKey }).rpc();
  await T.methods.finalizeNfts().accountsPartial({ admin: signer.publicKey }).rpc();
  reg = await T.account.nftRegistry.fetch(P.nftRegistry, "confirmed");
} else {
  nftMint = reg.mints[nftIndex];
}
const owed = BigInt(reg.totalDeposited.toString()) / 50n - BigInt(reg.claimed[nftIndex].toString());
const nb = await lamports(signer.publicKey);
const dripSig = await T.methods
  .claimNftDrip(nftIndex)
  .accountsPartial({ holder: signer.publicKey, nftMint, nftToken: ata(signer.publicKey, nftMint, tp) })
  .rpc();
// add back the ACTUAL fee paid (base + priority fee), read from the transaction itself
const dripTx = await connection.getTransaction(dripSig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
const fee = BigInt(dripTx?.meta?.fee ?? 0);
const gained = (await lamports(signer.publicKey)) - nb + fee;
const regAfter = await T.account.nftRegistry.fetch(P.nftRegistry, "confirmed");
const recorded = BigInt(regAfter.claimed[nftIndex].toString()) - BigInt(reg.claimed[nftIndex].toString());
check("NFT #0 drip = reserve / 50 (0.2%)", gained === owed && recorded === owed, `got ${gained} (on-chain record ${recorded}, fee ${fee}) expected ${owed} lamports`);
let dripTwice = false;
try {
  await T.methods.claimNftDrip(nftIndex).accountsPartial({ holder: signer.publicKey, nftMint, nftToken: ata(signer.publicKey, nftMint, tp) }).rpc();
} catch {
  dripTwice = true;
}
check("NFT re-claim with nothing new rejected", dripTwice, "");

// ── 6. Treasury lock ─────────────────────────────────────────────────────────
console.log("\n── 6. Governance treasury (1-year lock)");
const lockData = (await connection.getAccountInfo(c0.treasury, "confirmed"))!.data; // raw: tolerant of layout versions
const lock = { unlockTs: Number(lockData.readBigInt64LE(120)) };
check("treasury received 5%", d.treasury === treasury, `${d.treasury} lamports → ${c0.treasury.toBase58()}`);
check("treasury still locked", Number(lock.unlockTs) > Date.now() / 1000, `unlocks ${new Date(Number(lock.unlockTs) * 1000).toISOString()}`);
let lockedWithdraw = false;
try {
  await (locks.methods as any).withdrawTimelockSol(toBN(1)).accountsPartial({ timelock: c0.treasury, authority: signer.publicKey, destination: signer.publicKey }).rpc();
} catch {
  lockedWithdraw = true;
}
check("withdraw before unlock rejected", lockedWithdraw, "");

// ── 7. Dev SOL ───────────────────────────────────────────────────────────────
console.log("\n── 7. Dev SOL (monthly, on the 1st)");
const c7 = await cfg();
check("dev share accrued as pending", BigInt(c7.devPending.toString()) >= dev, `${c7.devPending} lamports pending → ${c7.devBeneficiary.toBase58()}`);
let devEarly = false;
try {
  await T.methods.releaseDevSol().accountsPartial({ devBeneficiary: c7.devBeneficiary }).rpc();
} catch {
  devEarly = BigInt(c7.devUnlocked.toString()) === 0n;
}
const nextFirst = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1));
check("release refused before the 1st", devEarly, `releasable from ${nextFirst.toISOString()}`);

console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
