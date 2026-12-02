// MAINNET-FORK test: can the revenue PDA be the SOLE, LOCKED recipient of Pump.fun
// creator fees via Pump's fee-sharing feature?
//
// Flow (exactly what launch day would do, with a keypair standing in for the Squads vault):
//   1. create_v2 a fresh coin; `creator` = Squads stand-in; launch wallet pays + signs
//   2. initialize buyback_splitter for that mint (revenue PDA exists, pre-funded)
//   3. create_fee_sharing_config  (signed by the creator)
//   4. update_fee_shares_v2([{ revenue PDA, 10000 bps }])  → admin_revoked = true
//   5. trade on the bonding curve → creator fees accrue
//   6. sweep_creator_fee + distribute_creator_fees_v2 (signed by an UNRELATED wallet)
//   7. assert: revenue PDA received the fees; shares can't be changed; split_revenue runs
//
//   RPC_URL=https://api.mainnet-beta.solana.com node scripts/dev/fork-fee-sharing.ts --print-clones
//   RPC_URL=http://127.0.0.1:18899 node scripts/dev/fork-fee-sharing.ts
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AnchorProvider, BN, Program, Wallet } from "@anchor-lang/core";
import {
  ComputeBudgetProgram, Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, type TransactionInstruction,
} from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction, getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { connect, pdas } from "../../src/chain.ts";

const idl = (n: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../idls/${n}.json`, import.meta.url)), "utf8"));
const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const FEES = new PublicKey("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");
const AMM = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
const pda = (seeds: (Buffer | Uint8Array)[], prog: PublicKey) => PublicKey.findProgramAddressSync(seeds, prog)[0];
const REVENUE = pda([Buffer.from("revenue")], new PublicKey("3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT"));

function programs(provider: AnchorProvider) {
  return { pump: new Program(idl("pump"), provider) as any, fees: new Program(idl("pump_fees"), provider) as any };
}

async function buildIxs(provider: AnchorProvider, launch: PublicKey, creator: PublicKey, trader: PublicKey, mint: PublicKey) {
  const { pump, fees } = programs(provider);
  const global: any = await pump.account.global.fetch(pda([Buffer.from("global")], PUMP));
  const feeRecipient: PublicKey = global.feeRecipient;
  const bondingCurve = pda([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP);
  const sharingConfig = pda([Buffer.from("sharing-config"), mint.toBuffer()], FEES);
  const vaultOf = (owner: PublicKey) => pda([Buffer.from("creator-vault"), owner.toBuffer()], PUMP);
  const create: TransactionInstruction = await pump.methods
    .createV2("Fork Test", "FORK", "https://example.invalid/fork.json", creator, false, { 0: false }, { 0: new BN(0) }, { 0: false })
    .accountsPartial({ mint, user: launch, tokenProgram: TOKEN_2022_PROGRAM_ID, mayhemTokenVault: getAssociatedTokenAddressSync(mint, pda([Buffer.from("sol-vault")], new PublicKey("MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e")), true, TOKEN_2022_PROGRAM_ID) })
    .instruction();
  // buyback-fee recipient: one of the Pump Fees program's 208-byte accounts listed in pump's global
  const globalData = (await provider.connection.getAccountInfo(pda([Buffer.from("global")], PUMP)))!.data;
  const recips = (await provider.connection.getProgramAccounts(FEES, { filters: [{ dataSize: 208 }], dataSlice: { offset: 0, length: 0 } }))
    .map((r) => r.pubkey)
    .filter((k) => globalData.indexOf(k.toBuffer()) >= 0);
  const buybackFeeRecipient = recips[0] ?? PublicKey.default;
  const buy = async (creatorNow: PublicKey, lamports: number): Promise<TransactionInstruction> =>
    pump.methods
      .buyExactQuoteInV2(new BN(lamports), new BN(1), { 0: false })
      .accountsPartial({
        baseMint: mint, quoteMint: NATIVE_MINT, baseTokenProgram: TOKEN_2022_PROGRAM_ID, quoteTokenProgram: TOKEN_PROGRAM_ID,
        feeRecipient, buybackFeeRecipient, bondingCurve, user: trader,
        associatedBaseUser: getAssociatedTokenAddressSync(mint, trader, false, TOKEN_2022_PROGRAM_ID),
        associatedQuoteUser: getAssociatedTokenAddressSync(NATIVE_MINT, trader, false, TOKEN_PROGRAM_ID),
        sharingConfig,
        creatorVault: vaultOf(creatorNow),
        associatedCreatorVault: getAssociatedTokenAddressSync(NATIVE_MINT, vaultOf(creatorNow), true, TOKEN_PROGRAM_ID),
      })
      .instruction();
  const createSharing: TransactionInstruction = await fees.methods
    .createFeeSharingConfig()
    .accountsPartial({ payer: creator, mint, sharingConfig, bondingCurve, pool: null, pumpAmmProgram: null, pumpAmmEventAuthority: null })
    .instruction();
  // remaining accounts = the CURRENT shareholders (they are paid out before shares change)
  const updateShares = async (shareholders: { address: PublicKey; shareBps: number }[], current: PublicKey[]): Promise<TransactionInstruction> =>
    fees.methods
      .updateFeeSharesV2(shareholders)
      .accountsPartial({
        authority: creator, mint, sharingConfig, bondingCurve,
        pumpCreatorVault: vaultOf(sharingConfig), quoteMint: NATIVE_MINT, tokenProgram: TOKEN_PROGRAM_ID,
      })
      .remainingAccounts(current.map((k) => ({ pubkey: k, isSigner: false, isWritable: true })))
      .instruction();
  const sweep = async (payer: PublicKey): Promise<TransactionInstruction> =>
    pump.methods
      .sweepCreatorFee()
      .accountsPartial({ payer, baseMint: mint, quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID, bondingCurve, recipient: vaultOf(sharingConfig) })
      .instruction();
  const distribute = async (payer: PublicKey): Promise<TransactionInstruction> =>
    pump.methods
      .distributeCreatorFeesV2(false)
      .accountsPartial({ payer, mint, bondingCurve, sharingConfig, creatorVault: vaultOf(sharingConfig), quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID })
      .remainingAccounts([{ pubkey: REVENUE, isSigner: false, isWritable: true }])
      .instruction();
  return { create, buy, createSharing, updateShares, sweep, distribute, sharingConfig, bondingCurve, vaultOf, recips };
}

// ── mode 1: print accounts to clone from mainnet ───────────────────────────────
if (process.argv.includes("--print-clones")) {
  const connection = new Connection(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com");
  const provider = new AnchorProvider(connection, new Wallet(Keypair.generate()), {});
  const [a, b, c, m] = [Keypair.generate(), Keypair.generate(), Keypair.generate(), Keypair.generate()].map((k) => k.publicKey);
  const x = await buildIxs(provider, a, b, c, m);
  const ixs = [x.create, await x.buy(b, 1), x.createSharing, await x.updateShares([{ address: REVENUE, shareBps: 10000 }], [b]), await x.sweep(a), await x.distribute(a)];
  const keys = [...new Set(ixs.flatMap((i) => [i.programId, ...i.keys.map((k) => k.pubkey)]).map((k) => k.toBase58()))];
  const accts: string[] = [];
  const progs: string[] = [];
  for (const k of keys) {
    const info = await connection.getAccountInfo(new PublicKey(k));
    if (!info) continue;
    if (info.executable) {
      if (info.owner.toBase58().startsWith("BPFLoaderUpgradeab")) progs.push(k);
    } else accts.push(k);
  }
  for (const r of x.recips) accts.push(r.toBase58(), getAssociatedTokenAddressSync(NATIVE_MINT, r, true, TOKEN_PROGRAM_ID).toBase58());
  console.log(JSON.stringify({ accounts: [...new Set(accts)], programs: progs }));
  process.exit(0);
}

// ── mode 2: run on the fork ────────────────────────────────────────────────────
const { connection, signer: launch, provider, tokenomics } = connect();
if (!/127\.0\.0\.1|localhost/.test(connection.rpcEndpoint)) throw new Error("fork (localhost) only");
let failures = 0;
const check = (name: string, ok: boolean, detail: string) => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(42)} ${detail}`);
};
const send = async (ixs: TransactionInstruction[], signers: Keypair[]) => {
  try {
    await provider.sendAndConfirm(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...ixs), signers);
    return "";
  } catch (e: any) {
    return ((e.logs ?? []) as string[]).filter((l) => /Error|failed|Program log: AnchorError/.test(l)).slice(-3).join(" | ") || e.message;
  }
};
const lamports = (k: PublicKey) => connection.getBalance(k, "confirmed").then(BigInt);

const squads = Keypair.generate(); // stand-in for the Squads vault (creator)
const trader = Keypair.generate();
const outsider = Keypair.generate(); // unrelated wallet that cranks distribution
const mintKp = Keypair.generate();
for (const k of [squads, trader, outsider]) {
  await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: launch.publicKey, toPubkey: k.publicKey, lamports: 20 * LAMPORTS_PER_SOL })));
}
const x = await buildIxs(provider, launch.publicKey, squads.publicKey, trader.publicKey, mintKp.publicKey);
const { pump, fees } = programs(provider);

// 1. create the coin
let err = await send([x.create], [mintKp]);
const bc: any = err ? null : await pump.account.bondingCurve.fetch(x.bondingCurve, "confirmed");
check("create_v2 with creator = Squads vault", !err && bc.creator.equals(squads.publicKey), err || `mint ${mintKp.publicKey.toBase58()}`);
if (err) process.exit(1);

// 2. our program for this mint (revenue PDA pre-funded)
const env = { ...process.env, TOKEN_MINT: mintKp.publicKey.toBase58(), KEEPER: launch.publicKey.toBase58(), PUBLISHER: launch.publicKey.toBase58() };
execFileSync("node", ["scripts/setup.ts", "init"], { env, stdio: "ignore" });
execFileSync("node", ["scripts/setup.ts", "treasury"], { env, stdio: "ignore" });
check("revenue PDA initialized", (await lamports(REVENUE)) > 0n, REVENUE.toBase58());

// 3+4. fee sharing → 100% revenue PDA, locked
err = await send([x.createSharing], [squads]);
check("create_fee_sharing_config (by creator)", !err, err || x.sharingConfig.toBase58());
const bc2: any = await pump.account.bondingCurve.fetch(x.bondingCurve, "confirmed");
check("bonding_curve.creator → sharing config", bc2.creator.equals(x.sharingConfig), bc2.creator.toBase58());
err = await send([await x.updateShares([{ address: REVENUE, shareBps: 10000 }], [squads.publicKey])], [squads]);
const sc: any = await fees.account.sharingConfig.fetch(x.sharingConfig, "confirmed");
check("update_fee_shares_v2 → revenue PDA 100%", !err && sc.shareholders.length === 1 && sc.shareholders[0].address.equals(REVENUE) && sc.shareholders[0].shareBps === 10000, err || `shareholders ${sc.shareholders.map((s: any) => `${s.address.toBase58()}:${s.shareBps}`).join(",")}`);
check("sharing admin revoked (locked)", sc.adminRevoked === true, `admin_revoked = ${sc.adminRevoked}, status ${JSON.stringify(sc.status)}`);

// 5. trading generates creator fees
const rev0 = await lamports(REVENUE);
const traderWsol = getAssociatedTokenAddressSync(NATIVE_MINT, trader.publicKey, false, TOKEN_PROGRAM_ID);
await provider.sendAndConfirm(
  new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(trader.publicKey, getAssociatedTokenAddressSync(mintKp.publicKey, trader.publicKey, false, TOKEN_2022_PROGRAM_ID), trader.publicKey, mintKp.publicKey, TOKEN_2022_PROGRAM_ID),
    createAssociatedTokenAccountIdempotentInstruction(trader.publicKey, traderWsol, trader.publicKey, NATIVE_MINT, TOKEN_PROGRAM_ID),
    SystemProgram.transfer({ fromPubkey: trader.publicKey, toPubkey: traderWsol, lamports: 7 * LAMPORTS_PER_SOL }),
    createSyncNativeInstruction(traderWsol),
  ),
  [trader],
);
for (let i = 0; i < 3; i++) {
  err = await send([await x.buy(x.sharingConfig, 2 * LAMPORTS_PER_SOL)], [trader]);
  if (err) break;
}
check("bonding-curve buys (6 SOL volume)", !err, err || "ok");

// 6. permissionless sweep + distribute by an unrelated wallet
err = await send([await x.sweep(outsider.publicKey), await x.distribute(outsider.publicKey)], [outsider]);
const rev1 = await lamports(REVENUE);
check("sweep + distribute by unrelated wallet", !err, err || "ok");
check("revenue PDA received creator fees", rev1 > rev0, `+${rev1 - rev0} lamports (${(Number(rev1 - rev0) / 6e9 * 100).toFixed(3)}% of volume)`);

// 7. nobody can redirect: creator, outsider
const steal = Keypair.generate().publicKey;
for (const [who, kp] of [["creator (Squads)", squads], ["outsider", outsider]] as const) {
  const ix = await x.updateShares([{ address: steal, shareBps: 10000 }], [REVENUE]); // correct current shareholders
  ix.keys = ix.keys.map((k) => (k.pubkey.equals(squads.publicKey) ? { ...k, pubkey: kp.publicKey } : k));
  err = await send([ix], [kp]);
  check(`${who} cannot change shares`, !!err && !/ShareholderAccountMismatch/.test(err), err.replace(/^.*Error Code: /, "Error Code: ").slice(0, 120));
}
let revokeErr = "";
try {
  await fees.methods.revokeFeeSharingAuthority().accountsPartial({ authority: squads.publicKey, mint: mintKp.publicKey, sharingConfig: x.sharingConfig }).signers([squads]).rpc();
} catch (e: any) {
  revokeErr = (e.logs ?? [e.message]).filter((l: string) => /Error/.test(l)).slice(-1).join("");
}
console.log(`INFO  revoke_fee_sharing_authority after lock: ${revokeErr ? `refused (${revokeErr.slice(0, 90)})` : "succeeded (already-locked config)"}`);

// 8. the fees flow on through split_revenue
const T: any = tokenomics;
const c: any = await T.account.config.fetch(pdas(tokenomics.programId).config, "confirmed");
const t0 = await lamports(c.treasury);
err = "";
try {
  await T.methods.splitRevenue().accountsPartial({ treasury: c.treasury }).rpc();
} catch (e: any) {
  err = e.message;
}
const t1 = await lamports(c.treasury);
check("split_revenue routes the fees onward", !err && t1 > t0, err || `treasury +${t1 - t0} lamports (5%)`);

console.log(`\n${failures === 0 ? "ALL FEE-SHARING CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
