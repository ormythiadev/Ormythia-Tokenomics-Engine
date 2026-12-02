// FORK diagnostic: what does the pool really return for a buy, vs. the fee-less CP quote?
import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction, NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { SystemProgram } from "@solana/web3.js";
import { ata, canonicalPool, connect, env, tokenAmount, tokenProgramOf, wsolAta } from "../../src/chain.ts";
import { buildPumpSwapBuy, pumpAmm } from "../../src/pumpswap.ts";
const { connection, signer, provider } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tp = await tokenProgramOf(connection, mint);
const pool = canonicalPool(mint, tp);
const amm: any = pumpAmm(provider);
const p = await amm.account.pool.fetch(pool.pool);
console.log("pool fields:", Object.keys(p).join(","));
const base = await tokenAmount(connection, pool.baseVault), quote = await tokenAmount(connection, pool.quoteVault);
const amountIn = BigInt(process.env.AMOUNT ?? "2000000000");
console.log("reserves base", base, "quote", quote, "cp quote", (base * amountIn) / (quote + amountIn));
const me = signer.publicKey;
await provider.sendAndConfirm(new Transaction().add(
  createAssociatedTokenAccountIdempotentInstruction(me, ata(me, mint, tp), me, mint, tp),
  createAssociatedTokenAccountIdempotentInstruction(me, wsolAta(me), me, NATIVE_MINT, TOKEN_PROGRAM_ID),
  SystemProgram.transfer({ fromPubkey: me, toPubkey: wsolAta(me), lamports: amountIn }),
  createSyncNativeInstruction(wsolAta(me)),
));
const before = await tokenAmount(connection, ata(me, mint, tp));
const ix = await buildPumpSwapBuy(provider, mint, tp, me, amountIn, 1n);
const sig = await provider.sendAndConfirm(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ix), [], { commitment: "confirmed" });
const tx = await connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
for (const l of tx?.meta?.logMessages ?? []) {
  if (!l.startsWith("Program data: ")) continue;
  const ev = amm.coder.events.decode(l.slice(14));
  if (ev) console.log("event", ev.name, JSON.stringify(ev.data, (_k, v) => (typeof v === "object" && v?.toString && v.constructor?.name === "BN" ? v.toString() : v)));
}
const got = (await tokenAmount(connection, ata(me, mint, tp))) - before;
console.log("actual out", got, "=", (Number(got) / Number((base * amountIn) / (quote + amountIn)) * 100).toFixed(2), "% of cp quote");
