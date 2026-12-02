// FORK diagnostic: buy through execute_buyback with min_out=1 and print PumpSwap's BuyEvent.
import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ata, canonicalPool, connect, env, pdas, tokenAmount, tokenProgramOf, toBN, wsolAta, PUMPSWAP_PROGRAM_ID } from "../../src/chain.ts";
import { buildPumpSwapBuy, pumpAmm } from "../../src/pumpswap.ts";
const { connection, signer, provider, tokenomics } = connect();
const T: any = tokenomics;
const mint = new PublicKey(env("TOKEN_MINT"));
const tp = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);
const pool = canonicalPool(mint, tp);
const amountIn = BigInt(process.env.AMOUNT ?? "100000000");
const B = await tokenAmount(connection, pool.baseVault), Q = await tokenAmount(connection, pool.quoteVault);
const buy = await buildPumpSwapBuy(provider, mint, tp, P.buyback, amountIn, 1n);
const ix = await T.methods.executeBuyback(toBN(amountIn), toBN(1n), buy.data).accountsPartial({
  keeper: signer.publicKey, buybackWsol: wsolAta(P.buyback), buybackToken: ata(P.buyback, mint, tp), tokenMint: mint, wsolMint: NATIVE_MINT,
  poolBaseVault: pool.baseVault, poolQuoteVault: pool.quoteVault, routerProgram: PUMPSWAP_PROGRAM_ID, tokenProgram: tp, splTokenProgram: TOKEN_PROGRAM_ID,
}).remainingAccounts(buy.keys.map((k) => ({ ...k, isSigner: false }))).instruction();
try {
  const sig = await provider.sendAndConfirm(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ix), [], { commitment: "confirmed" });
  const tx = await connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  const amm: any = pumpAmm(provider);
  for (const l of tx?.meta?.logMessages ?? []) if (l.startsWith("Program data: ")) { const e = amm.coder.events.decode(l.slice(14)); if (e?.name === "buyEvent") {
    const out = BigInt(e.data.baseAmountOut.toString()); const cp = (B * amountIn) / (Q + amountIn);
    console.log("CPI buy OK: out", out, "=", ((Number(out) / Number(cp)) * 100).toFixed(2), "% of raw CP; quoteAmountIn", e.data.quoteAmountIn.toString(), "userQuoteAmountIn", e.data.userQuoteAmountIn.toString()); } }
} catch (e: any) { console.log((e.logs ?? [e.message]).slice(-8).join("\n")); }
