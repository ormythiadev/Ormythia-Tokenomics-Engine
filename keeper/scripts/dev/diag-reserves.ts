// FORK/MAINNET diagnostic: compare real PumpSwap buy output with CP quotes built from
// different reserve definitions, to find what PumpSwap actually prices from.
import { PublicKey, Transaction, ComputeBudgetProgram, SystemProgram } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction, NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ata, canonicalPool, connect, env, tokenAmount, tokenProgramOf, wsolAta } from "../../src/chain.ts";
import { buildPumpSwapBuy, pumpAmm } from "../../src/pumpswap.ts";
const { connection, signer, provider } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tp = await tokenProgramOf(connection, mint);
const pool = canonicalPool(mint, tp);
const amm: any = pumpAmm(provider);
const p = await amm.account.pool.fetch(pool.pool, "confirmed");
const B = await tokenAmount(connection, pool.baseVault), Q = await tokenAmount(connection, pool.quoteVault);
const V = BigInt(p.virtualQuoteReserves.toString()), CF = BigInt(p.creatorFees.toString()), PF = BigInt(p.protocolFees.toString());
console.log({ base: B, quoteVault: Q, virtualQuote: V, creatorFees: CF, protocolFees: PF });
const amountIn = 100_000_000n;
const me = signer.publicKey;
await provider.sendAndConfirm(new Transaction().add(
  createAssociatedTokenAccountIdempotentInstruction(me, ata(me, mint, tp), me, mint, tp),
  createAssociatedTokenAccountIdempotentInstruction(me, wsolAta(me), me, NATIVE_MINT, TOKEN_PROGRAM_ID),
  SystemProgram.transfer({ fromPubkey: me, toPubkey: wsolAta(me), lamports: amountIn }), createSyncNativeInstruction(wsolAta(me))));
const before = await tokenAmount(connection, ata(me, mint, tp));
await provider.sendAndConfirm(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), await buildPumpSwapBuy(provider, mint, tp, me, amountIn, 1n)));
const out = (await tokenAmount(connection, ata(me, mint, tp))) - before;
const net = (amountIn * 9879n) / 10000n; // ~1.21% fees
const q = (qr: bigint) => (B * net) / (qr + net);
for (const [n, qr] of [["vault", Q], ["vault+virtual", Q + V], ["vault-fees", Q - CF - PF], ["vault+virtual-fees", Q + V - CF - PF]] as const)
  console.log(n.padEnd(20), "quote", qr, "→ actual/expected", (Number(out) / Number(q(qr)) * 100).toFixed(3) + "%");
