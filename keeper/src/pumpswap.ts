// Builds PumpSwap instructions from PumpSwap's own published IDL (idls/pump_amm.json),
// letting Anchor resolve its fee / volume-accumulator / creator-vault PDAs.
// Used post-graduation as the buyback router (set_router → PumpSwap) instead of Jupiter.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AnchorProvider, BN, Program } from "@anchor-lang/core";
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ata, canonicalPool, PUMPSWAP_PROGRAM_ID, wsolAta } from "./chain.ts";

export const PUMP_FEE_PROGRAM_ID = new PublicKey("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");

export function pumpAmm(provider: AnchorProvider): Program {
  const idl = JSON.parse(readFileSync(fileURLToPath(new URL("../../idls/pump_amm.json", import.meta.url)), "utf8"));
  idl.address = PUMPSWAP_PROGRAM_ID.toBase58();
  return new Program(idl, provider);
}

/** `buy_exact_quote_in` for `user` (e.g. the buyback PDA): spend `quoteIn` lamports of wSOL, require ≥ `minOut` tokens. */
export async function buildPumpSwapBuy(
  provider: AnchorProvider,
  mint: PublicKey,
  baseTokenProgram: PublicKey,
  user: PublicKey,
  quoteIn: bigint,
  minOut: bigint,
): Promise<TransactionInstruction> {
  const amm: any = pumpAmm(provider);
  const pool = canonicalPool(mint, baseTokenProgram);
  const gc: any = await amm.account.globalConfig.fetch(pool.globalConfig);
  const feeRecipient: PublicKey = gc.protocolFeeRecipients.find((k: PublicKey) => !k.equals(PublicKey.default));
  const ix: TransactionInstruction = await amm.methods
    .buyExactQuoteIn(new BN(quoteIn.toString()), new BN(minOut.toString()), { 0: false })
    .accountsPartial({
      pool: pool.pool,
      user,
      globalConfig: pool.globalConfig,
      baseMint: mint,
      quoteMint: NATIVE_MINT,
      userBaseTokenAccount: ata(user, mint, baseTokenProgram),
      userQuoteTokenAccount: wsolAta(user),
      poolBaseTokenAccount: pool.baseVault,
      poolQuoteTokenAccount: pool.quoteVault,
      protocolFeeRecipient: feeRecipient,
      baseTokenProgram,
      quoteTokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  // Live PumpSwap (newer than its published IDL) requires three trailing accounts on buys:
  //   pool_v2 (R), a buyback-fee recipient listed in global_config (R), and its wSOL ATA (W).
  const recipient = await buybackFeeRecipient(provider, pool.globalConfig);
  ix.keys.push(
    { pubkey: poolV2(mint), isSigner: false, isWritable: false },
    { pubkey: recipient, isSigner: false, isWritable: false },
    { pubkey: getAssociatedTokenAddressSync(NATIVE_MINT, recipient, true, TOKEN_PROGRAM_ID), isSigner: false, isWritable: true },
  );
  return ix;
}

/**
 * Pump lists its buyback-fee recipients inside global_config (beyond the published IDL's
 * layout); they are the fee program's 208-byte accounts. Pick one that global_config lists.
 */
export async function buybackFeeRecipient(provider: AnchorProvider, globalConfig: PublicKey): Promise<PublicKey> {
  const gc = (await provider.connection.getAccountInfo(globalConfig))!.data;
  const candidates = await provider.connection.getProgramAccounts(PUMP_FEE_PROGRAM_ID, {
    filters: [{ dataSize: 208 }],
    dataSlice: { offset: 0, length: 0 },
  });
  const listed = candidates.map((c) => c.pubkey).filter((k) => gc.indexOf(k.toBuffer()) >= 0);
  if (listed.length === 0) throw new Error("no buyback fee recipient found in PumpSwap global_config");
  return listed[Math.floor(Math.random() * listed.length)];
}

/** PDA(["pool-v2", base_mint], PumpSwap) — required trailing account on current PumpSwap swaps. */
export function poolV2(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("pool-v2"), mint.toBuffer()], PUMPSWAP_PROGRAM_ID)[0];
}

/**
 * Builds `execute_buyback` routed straight into PumpSwap with an ACCURATE min-out:
 * simulates the exact transaction with min_out=1, reads PumpSwap's BuyEvent, then
 * rebuilds with min_out = simulated × (1 − slippageBps). Live PumpSwap pricing is not
 * a plain constant-product on vault balances, so never derive min-out from reserves.
 */
export async function buildBuybackViaPumpSwap(
  provider: AnchorProvider,
  tokenomics: Program,
  keeper: PublicKey,
  mint: PublicKey,
  baseTokenProgram: PublicKey,
  amountIn: bigint,
  slippageBps: number,
): Promise<{ ix: TransactionInstruction; expectedOut: bigint; minOut: bigint }> {
  const { pdas, ata: ataOf } = await import("./chain.ts");
  const { ComputeBudgetProgram, Transaction } = await import("@solana/web3.js");
  const P = pdas(tokenomics.programId);
  const pool = canonicalPool(mint, baseTokenProgram);
  const build = async (minOut: bigint) => {
    const buy = await buildPumpSwapBuy(provider, mint, baseTokenProgram, P.buyback, amountIn, minOut);
    return (tokenomics.methods as any)
      .executeBuyback(new BN(amountIn.toString()), new BN(minOut.toString()), buy.data)
      .accountsPartial({
        keeper,
        buybackWsol: wsolAta(P.buyback),
        buybackToken: ataOf(P.buyback, mint, baseTokenProgram),
        tokenMint: mint,
        wsolMint: NATIVE_MINT,
        poolBaseVault: pool.baseVault,
        poolQuoteVault: pool.quoteVault,
        routerProgram: PUMPSWAP_PROGRAM_ID,
        tokenProgram: baseTokenProgram,
        splTokenProgram: TOKEN_PROGRAM_ID,
      })
      .remainingAccounts(buy.keys.map((k) => ({ ...k, isSigner: false })))
      .instruction() as Promise<TransactionInstruction>;
  };
  const probe = await build(1n);
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), probe);
  tx.feePayer = keeper;
  tx.recentBlockhash = (await provider.connection.getLatestBlockhash()).blockhash;
  const sim = await provider.connection.simulateTransaction(tx);
  if (sim.value.err) throw new Error(`buyback simulation failed: ${JSON.stringify(sim.value.err)}\n${(sim.value.logs ?? []).slice(-6).join("\n")}`);
  const amm: any = pumpAmm(provider);
  let expectedOut = 0n;
  for (const l of sim.value.logs ?? []) {
    if (!l.startsWith("Program data: ")) continue;
    const e = amm.coder.events.decode(l.slice(14));
    if (e?.name === "buyEvent") expectedOut = BigInt(e.data.baseAmountOut.toString());
  }
  if (expectedOut === 0n) throw new Error("could not read PumpSwap BuyEvent from simulation");
  const minOut = (expectedOut * BigInt(10_000 - slippageBps)) / 10_000n;
  return { ix: await build(minOut), expectedOut, minOut };
}
