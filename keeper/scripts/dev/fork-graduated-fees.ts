// MAINNET-FORK test of the POST-GRADUATION creator-fee path:
//   PumpSwap trades → pool creator fees → sweep_creator_fee (AMM) →
//   transfer_creator_fees_to_pump_v2 (AMM) → distribute_creator_fees_v2 (pump) → revenue PDA
//
// A real graduated coin is staged: its bonding curve and PumpSwap pool are copied from
// mainnet with the creator fields rewritten to a keypair we hold (standing in for the
// Squads vault), so we can perform the creator's one-time fee-sharing setup.
//
//   RPC_URL=https://api.mainnet-beta.solana.com node scripts/dev/fork-graduated-fees.ts --prepare <dir> <graduated mint>
//   (start the fork with <dir>/validator-args.txt)
//   RPC_URL=http://127.0.0.1:18899 node scripts/dev/fork-graduated-fees.ts --run <dir>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AnchorProvider, BN, Program, Wallet } from "@anchor-lang/core";
import {
  ComputeBudgetProgram, Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, type TransactionInstruction,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction, getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { canonicalPool, connect, pdas } from "../../src/chain.ts";
import { buildPumpSwapBuy } from "../../src/pumpswap.ts";

const idl = (n: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../idls/${n}.json`, import.meta.url)), "utf8"));
const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const FEES = new PublicKey("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");
const AMM = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
const pda = (seeds: Buffer[], prog: PublicKey) => PublicKey.findProgramAddressSync(seeds, prog)[0];
const REVENUE = pda([Buffer.from("revenue")], new PublicKey("3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT"));
const BC_CREATOR_OFFSET = 8 + 5 * 8 + 1; // BondingCurve.creator
const POOL_COIN_CREATOR_OFFSET = 8 + 1 + 2 + 6 * 32 + 8; // Pool.coin_creator

function progs(provider: AnchorProvider) {
  return {
    pump: new Program(idl("pump"), provider) as any,
    fees: new Program(idl("pump_fees"), provider) as any,
    amm: new Program(idl("pump_amm"), provider) as any,
  };
}

async function ixs(provider: AnchorProvider, mint: PublicKey, creator: PublicKey, payer: PublicKey) {
  const { pump, fees, amm } = progs(provider);
  const tp = (await provider.connection.getAccountInfo(mint))!.owner;
  const pool = canonicalPool(mint, tp);
  const bondingCurve = pda([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP);
  const sharingConfig = pda([Buffer.from("sharing-config"), mint.toBuffer()], FEES);
  const pumpVault = (owner: PublicKey) => pda([Buffer.from("creator-vault"), owner.toBuffer()], PUMP);
  const ammVaultAuth = (owner: PublicKey) => pda([Buffer.from("creator_vault"), owner.toBuffer()], AMM);
  const wsol = (owner: PublicKey) => getAssociatedTokenAddressSync(NATIVE_MINT, owner, true, TOKEN_PROGRAM_ID);
  const ammSweep = (coinCreator: PublicKey): Promise<TransactionInstruction> =>
    amm.methods.sweepCreatorFee().accountsPartial({
      payer, globalConfig: pool.globalConfig, pool: pool.pool, quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID,
      poolQuoteTokenAccount: pool.quoteVault, recipient: ammVaultAuth(coinCreator), recipientTokenAccount: wsol(ammVaultAuth(coinCreator)),
    }).instruction();
  const pumpSweep = (curveCreator: PublicKey): Promise<TransactionInstruction> =>
    pump.methods.sweepCreatorFee().accountsPartial({
      payer, baseMint: mint, quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID, bondingCurve, recipient: pumpVault(curveCreator),
    }).instruction();
  const createSharing = (): Promise<TransactionInstruction> =>
    fees.methods.createFeeSharingConfig().accountsPartial({ payer: creator, mint, sharingConfig, bondingCurve, pool: pool.pool }).instruction();
  const updateShares = (sh: { address: PublicKey; shareBps: number }[], current: PublicKey[], authority = creator): Promise<TransactionInstruction> =>
    fees.methods.updateFeeSharesV2(sh).accountsPartial({
      authority, mint, sharingConfig, bondingCurve, pumpCreatorVault: pumpVault(sharingConfig), quoteMint: NATIVE_MINT, tokenProgram: TOKEN_PROGRAM_ID,
    // graduated coins: remaining accounts = [...current shareholders, pool] (undocumented; found on the fork)
    }).remainingAccounts([...current, pool.pool].map((k) => ({ pubkey: k, isSigner: false, isWritable: true }))).instruction();
  const transferToPump = (): Promise<TransactionInstruction> =>
    amm.methods.transferCreatorFeesToPumpV2().accountsPartial({
      payer, quoteMint: NATIVE_MINT, tokenProgram: TOKEN_PROGRAM_ID, coinCreator: sharingConfig,
    }).instruction();
  const distribute = (): Promise<TransactionInstruction> =>
    pump.methods.distributeCreatorFeesV2(false).accountsPartial({
      payer, mint, bondingCurve, sharingConfig, creatorVault: pumpVault(sharingConfig), quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID,
    }).remainingAccounts([{ pubkey: REVENUE, isSigner: false, isWritable: true }]).instruction();
  return { tp, pool, bondingCurve, sharingConfig, pumpVault, ammVaultAuth, wsol, ammSweep, pumpSweep, createSharing, updateShares, transferToPump, distribute };
}

const mode = process.argv[2];

// ── prepare (reads MAINNET): stage accounts + clone list ───────────────────────
if (mode === "--prepare") {
  const dir = process.argv[3];
  const mint = new PublicKey(process.argv[4]);
  mkdirSync(dir, { recursive: true });
  const connection = new Connection(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com", "confirmed");
  const provider = new AnchorProvider(connection, new Wallet(Keypair.generate()), {});
  const creator = Keypair.generate();
  writeFileSync(`${dir}/creator.json`, JSON.stringify(Array.from(creator.secretKey)));
  const x = await ixs(provider, mint, creator.publicKey, Keypair.generate().publicKey);
  if (await connection.getAccountInfo(x.sharingConfig)) throw new Error("coin already has a fee-sharing config; pick another graduated mint");

  const stage = async (key: PublicKey, offset: number, name: string) => {
    const info = (await connection.getAccountInfo(key))!;
    const data = Buffer.from(info.data);
    const before = new PublicKey(data.subarray(offset, offset + 32)).toBase58();
    creator.publicKey.toBuffer().copy(data, offset);
    writeFileSync(`${dir}/${name}.json`, JSON.stringify({
      pubkey: key.toBase58(),
      account: { lamports: info.lamports, data: [data.toString("base64"), "base64"], owner: info.owner.toBase58(), executable: false, rentEpoch: 0, space: data.length },
    }));
    console.log(`staged ${name} ${key.toBase58()}: creator ${before} → ${creator.publicKey.toBase58()}`);
  };
  await stage(x.bondingCurve, BC_CREATOR_OFFSET, "bonding_curve");
  await stage(x.pool.pool, POOL_COIN_CREATOR_OFFSET, "pool");

  // everything else the flow touches, cloned as-is
  const sample = [
    await x.ammSweep(creator.publicKey), await x.pumpSweep(creator.publicKey), await x.createSharing(),
    await x.updateShares([{ address: REVENUE, shareBps: 10000 }], [creator.publicKey]),
    await buildPumpSwapBuy(provider, mint, x.tp, Keypair.generate().publicKey, 1n, 1n),
  ];
  const staged = new Set([x.bondingCurve.toBase58(), x.pool.pool.toBase58()]);
  const keys = new Set(sample.flatMap((i) => i.keys.map((k) => k.pubkey.toBase58())));
  for (const k of [mint, x.pool.lpMint, x.pool.baseVault, x.pool.quoteVault]) keys.add(k.toBase58());
  // all buyback-fee recipients + wSOL ATAs
  for (const r of await connection.getProgramAccounts(FEES, { filters: [{ dataSize: 208 }], dataSlice: { offset: 0, length: 0 } })) {
    keys.add(r.pubkey.toBase58());
    keys.add(x.wsol(r.pubkey).toBase58());
  }
  const clones: string[] = [];
  for (const k of keys) {
    if (staged.has(k) || k === NATIVE_MINT.toBase58()) continue;
    const info = await connection.getAccountInfo(new PublicKey(k));
    if (info && !info.executable) clones.push(k);
  }
  const args = [
    ...clones.flatMap((k) => ["--maybe-clone", k]),
    "--account", x.bondingCurve.toBase58(), `${dir}/bonding_curve.json`,
    "--account", x.pool.pool.toBase58(), `${dir}/pool.json`,
  ];
  writeFileSync(`${dir}/validator-args.txt`, args.join(" "));
  writeFileSync(`${dir}/mint.txt`, mint.toBase58());
  console.log(`${clones.length} accounts to clone; args → ${dir}/validator-args.txt`);
  process.exit(0);
}

// ── run (on the FORK) ──────────────────────────────────────────────────────────
if (mode !== "--run") throw new Error("use --prepare or --run");
const dir = process.argv[3];
const { connection, signer: launch, provider, tokenomics } = connect();
if (!/127\.0\.0\.1|localhost/.test(connection.rpcEndpoint)) throw new Error("fork (localhost) only");
const mint = new PublicKey(readFileSync(`${dir}/mint.txt`, "utf8").trim());
const creator = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(`${dir}/creator.json`, "utf8"))));
const outsider = Keypair.generate();
let failures = 0;
const check = (name: string, ok: boolean, detail: string) => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(46)} ${detail}`);
};
const send = async (list: TransactionInstruction[], signers: Keypair[] = []) => {
  try {
    await provider.sendAndConfirm(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }), ...list), signers);
    return "";
  } catch (e: any) {
    return ((e.logs ?? []) as string[]).filter((l) => /Error|failed/.test(l)).slice(-2).join(" | ") || String(e.message).slice(0, 200);
  }
};
const lamports = (k: PublicKey) => connection.getBalance(k, "confirmed").then(BigInt);
for (const k of [creator, outsider]) {
  await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: launch.publicKey, toPubkey: k.publicKey, lamports: 5 * LAMPORTS_PER_SOL })));
}
const x = await ixs(provider, mint, creator.publicKey, outsider.publicKey);
const { amm, pump, fees } = progs(provider);
const poolState = async () => amm.account.pool.fetch(x.pool.pool, "confirmed");

console.log(`graduated coin ${mint.toBase58()}, pool ${x.pool.pool.toBase58()}`);
check("staged: pool.coin_creator = our creator", (await poolState()).coinCreator.equals(creator.publicKey), creator.publicKey.toBase58());

// our program for this mint → revenue PDA exists
const env = { ...process.env, TOKEN_MINT: mint.toBase58(), KEEPER: launch.publicKey.toBase58(), PUBLISHER: launch.publicKey.toBase58() };
execFileSync("node", ["scripts/setup.ts", "init"], { env, stdio: "ignore" });
{
  execFileSync("node", ["scripts/setup.ts", "treasury"], { env, stdio: "ignore" });
}

// 1. one-time creator setup: sweep, create sharing config (with pool), pin 100% → revenue PDA
let err = await send([await x.ammSweep(creator.publicKey), await x.pumpSweep(creator.publicKey)], [outsider]);
check("pre-setup sweeps (AMM + curve)", !err, err || "ok");
err = await send([await x.createSharing()], [creator]);
const ps = await poolState();
check("create_fee_sharing_config with pool", !err && ps.coinCreator.equals(x.sharingConfig), err || `pool.coin_creator → ${ps.coinCreator.toBase58()}`);
err = await send([await x.updateShares([{ address: REVENUE, shareBps: 10000 }], [creator.publicKey])], [creator]);
const sc = await fees.account.sharingConfig.fetch(x.sharingConfig, "confirmed");
check("shares → revenue PDA 100%, locked", !err && sc.adminRevoked && sc.shareholders[0].address.equals(REVENUE), err || `admin_revoked=${sc.adminRevoked}`);

// 2. PumpSwap trading (post-graduation volume)
const trader = launch.publicKey;
const traderWsol = x.wsol(trader);
await provider.sendAndConfirm(new Transaction().add(
  createAssociatedTokenAccountIdempotentInstruction(trader, getAssociatedTokenAddressSync(mint, trader, false, x.tp), trader, mint, x.tp),
  createAssociatedTokenAccountIdempotentInstruction(trader, traderWsol, trader, NATIVE_MINT, TOKEN_PROGRAM_ID),
  SystemProgram.transfer({ fromPubkey: trader, toPubkey: traderWsol, lamports: 6 * LAMPORTS_PER_SOL }),
  createSyncNativeInstruction(traderWsol),
));
const creatorFees0 = BigInt((await poolState()).creatorFees.toString());
for (let i = 0; i < 3 && !err; i++) err = await send([await buildPumpSwapBuy(provider, mint, x.tp, trader, 2n * BigInt(LAMPORTS_PER_SOL), 1n)]);
const accrued = BigInt((await poolState()).creatorFees.toString()) - creatorFees0;
check("PumpSwap buys accrue creator fees in pool", !err && accrued > 0n, err || `pool.creator_fees +${accrued} lamports (${(Number(accrued) / 6e9 * 100).toFixed(2)}% of 6 SOL)`);

// 3. permissionless: sweep → transfer to pump → distribute, all by an unrelated wallet
const rev0 = await lamports(REVENUE);
err = await send([await x.ammSweep(x.sharingConfig), await x.transferToPump(), await x.distribute()], [outsider]);
const got = (await lamports(REVENUE)) - rev0;
check("AMM sweep → transfer_to_pump_v2 → distribute", !err, err || "cranked by unrelated wallet");
const rentMin = BigInt(await connection.getMinimumBalanceForRentExemption(0));
check("revenue PDA received post-graduation fees", got > 0n && got + rentMin >= accrued, `+${got} lamports (accrued ${accrued}; first payout leaves ${rentMin} rent in Pump's new vault)`);

// 4. locked: creator and outsider cannot redirect
const steal = Keypair.generate().publicKey;
err = await send([await x.updateShares([{ address: steal, shareBps: 10000 }], [REVENUE])], [creator]);
check("creator cannot change shares", /AdminRevoked/.test(err), err.replace(/^.*Error Code: /, "").slice(0, 80));
err = await send([await x.updateShares([{ address: steal, shareBps: 10000 }], [REVENUE], outsider.publicKey)], [outsider]);
check("outsider cannot change shares", !!err, err.replace(/^.*Error Code: /, "").slice(0, 80));

// 5. onward through split_revenue
const T: any = tokenomics;
const c = await T.account.config.fetch(pdas(tokenomics.programId).config, "confirmed");
const PD = pdas(tokenomics.programId);
// rewards 45% | NFT reserve 5% | buyback swap 26.67% | LP SOL 13.33% | treasury 5% | dev 5%
const sinks = [PD.rewards, PD.nftReserve, PD.buyback, PD.lp, c.treasury, PD.dev];
const before = await Promise.all(sinks.map(lamports));
const pool0 = (await lamports(REVENUE)) - rentMin;
err = "";
try { await T.methods.splitRevenue().accountsPartial({ treasury: c.treasury }).rpc(); } catch (e: any) { err = e.message; }
const d = (await Promise.all(sinks.map(lamports))).map((v, i) => v - before[i]);
const want = [4500n, 500n, 2667n, 1333n, 500n, 500n].map((bps) => (pool0 * bps) / 10000n);
const close = d.every((v, i) => v >= want[i] - pool0 / 5000n - 1n && v <= want[i] + pool0 / 5000n + 1n) && d.reduce((a, b) => a + b, 0n) === pool0;
check("split_revenue: revenue PDA → 50/40/5/5", !err && close, err || `${Number(pool0) / 1e9} SOL → rewards ${d[0]}, NFT ${d[1]}, buyback ${d[2]}, LP ${d[3]}, treasury ${d[4]}, dev ${d[5]}`);
// 6. full launch state: OUR buyback / routing / LP against this sharing-config pool
const P = pdas(tokenomics.programId);
await T.methods.registerGraduation().accountsPartial({ pool: x.pool.pool }).rpc();
// the program refuses swaps until the oracle has 10 one-minute samples (wait on the CHAIN clock)
const chainNow = async () => (await connection.getBlockTime(await connection.getSlot("confirmed"))) ?? 0;
for (let i = 0; i < 10; i++) {
  await T.methods.recordPrice().accountsPartial({ payer: launch.publicKey, pool: x.pool.pool, poolBaseVault: x.pool.baseVault, poolQuoteVault: x.pool.quoteVault }).rpc();
  if (i < 9) {
    const t0 = await chainNow();
    while ((await chainNow()) < t0 + 61) await new Promise((r) => setTimeout(r, 5_000));
  }
}
await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: launch.publicKey, toPubkey: P.revenue, lamports: 6 * LAMPORTS_PER_SOL })));
await T.methods.splitRevenue().accountsPartial({ treasury: c.treasury }).rpc();
const { buildBuybackViaPumpSwap } = await import("../../src/pumpswap.ts");
const { ata, tokenAmount, wsolAta } = await import("../../src/chain.ts");
const tokB = await tokenAmount(connection, ata(P.buyback, mint, x.tp));
let buyLamports = 0n;
err = "";
try {
  // stay under the program's 1%-of-pool swap cap (the keeper sizes buys the same way)
  const poolSol = BigInt((await connection.getTokenAccountBalance(x.pool.quoteVault, "confirmed")).value.amount);
  buyLamports = poolSol / 200n; // 0.5% of the pool's SOL
  const b = await buildBuybackViaPumpSwap(provider, tokenomics, launch.publicKey, mint, x.tp, buyLamports, 100);
  await provider.sendAndConfirm(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), b.ix));
} catch (e: any) { err = ((e.logs ?? [e.message]) as string[]).filter((l) => /Error|failed/.test(l)).slice(-2).join(" | ") || e.message; }
const bought = (await tokenAmount(connection, ata(P.buyback, mint, x.tp))) - tokB;
check("execute_buyback (v2 buy) on sharing-config pool", !err && bought > 0n, err || `${bought} tokens for ${Number(buyLamports) / 1e9} SOL (0.5% of pool)`);
await T.methods.routeBoughtTokens().accountsPartial({ tokenMint: mint, payer: launch.publicKey, tokenProgram: x.tp, lpWsol: wsolAta(P.lp), poolBaseVault: x.pool.baseVault, poolQuoteVault: x.pool.quoteVault, oracle: PublicKey.findProgramAddressSync([Buffer.from("oracle")], T.programId)[0], pool: x.pool.pool }).rpc();
const lpOut = execFileSync("node", ["scripts/lp.ts", "--slippage-bps", "50"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const cEnd = await T.account.config.fetch(P.config, "confirmed");
check("LP deposit + burn on sharing-config pool", BigInt(cEnd.totalLpBurned.toString()) > 0n, lpOut.trim().split("\n").pop() ?? "");
void pump;
console.log(`\n${failures === 0 ? "ALL POST-GRADUATION FEE CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
