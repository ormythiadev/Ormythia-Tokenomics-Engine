// FORK/DEVNET ONLY: simulate public trading on a bonding-curve coin (fresh trader, N buys).
//   RPC_URL=http://127.0.0.1:18899 TOKEN_MINT=... node scripts/dev/trade.ts [buys=3] [solEach=2]
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BN, Program } from "@anchor-lang/core";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { connect, env } from "../../src/chain.ts";
import { PUMP_FEES_PROGRAM, PUMP_PROGRAM, sharingConfigOf } from "../../src/pumpfees.ts";

const { connection, signer, provider } = connect();
if (/mainnet/.test(connection.rpcEndpoint)) throw new Error("not on mainnet");
const mint = new PublicKey(env("TOKEN_MINT"));
const [buys, solEach] = [Number(process.argv[2] ?? 3), Number(process.argv[3] ?? 2)];
const pump: any = new Program(JSON.parse(readFileSync(fileURLToPath(new URL("../../../idls/pump.json", import.meta.url)), "utf8")), provider);
const pda = (s: Buffer[], p: PublicKey) => PublicKey.findProgramAddressSync(s, p)[0];
const global: any = await pump.account.global.fetch(pda([Buffer.from("global")], PUMP_PROGRAM));
const gdata = (await connection.getAccountInfo(pda([Buffer.from("global")], PUMP_PROGRAM)))!.data;
const recips = (await connection.getProgramAccounts(PUMP_FEES_PROGRAM, { filters: [{ dataSize: 208 }], dataSlice: { offset: 0, length: 0 } }))
  .map((r) => r.pubkey).filter((k) => gdata.indexOf(k.toBuffer()) >= 0);
const bondingCurve = pda([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP_PROGRAM);
const bc: any = await pump.account.bondingCurve.fetch(bondingCurve);
const creatorVault = pda([Buffer.from("creator-vault"), bc.creator.toBuffer()], PUMP_PROGRAM);
const trader = Keypair.generate();
const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, trader.publicKey, false, TOKEN_PROGRAM_ID);
await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: trader.publicKey, lamports: (2 * buys * solEach + 1) * LAMPORTS_PER_SOL })));
await provider.sendAndConfirm(new Transaction().add(
  createAssociatedTokenAccountIdempotentInstruction(trader.publicKey, getAssociatedTokenAddressSync(mint, trader.publicKey, false, TOKEN_2022_PROGRAM_ID), trader.publicKey, mint, TOKEN_2022_PROGRAM_ID),
  createAssociatedTokenAccountIdempotentInstruction(trader.publicKey, wsol, trader.publicKey, NATIVE_MINT, TOKEN_PROGRAM_ID),
  // bonding-curve buys spend native SOL; the wSOL account just needs to exist
), [trader]);
for (let i = 0; i < buys; i++) {
  const ix = await pump.methods.buyExactQuoteInV2(new BN(solEach * LAMPORTS_PER_SOL), new BN(1), { 0: false }).accountsPartial({
    baseMint: mint, quoteMint: NATIVE_MINT, baseTokenProgram: TOKEN_2022_PROGRAM_ID, quoteTokenProgram: TOKEN_PROGRAM_ID,
    feeRecipient: global.feeRecipient, buybackFeeRecipient: recips[0], bondingCurve, user: trader.publicKey,
    associatedBaseUser: getAssociatedTokenAddressSync(mint, trader.publicKey, false, TOKEN_2022_PROGRAM_ID), associatedQuoteUser: wsol,
    sharingConfig: sharingConfigOf(mint), creatorVault,
    associatedCreatorVault: getAssociatedTokenAddressSync(NATIVE_MINT, creatorVault, true, TOKEN_PROGRAM_ID),
  }).instruction();
  await provider.sendAndConfirm(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ix), [trader]);
}
console.log(`traded ${buys} × ${solEach} SOL on ${mint.toBase58()}`);
