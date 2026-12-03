// Post-graduation: deposit LP-vault SOL + tokens into the canonical PumpSwap pool
// and burn 100% of the LP tokens received (permanently locked liquidity).
//
//   node scripts/lp.ts [--slippage-bps 100]
//
// Whichever side (SOL or tokens) is short at the current pool price limits the
// deposit; the excess of the other side stays in the LP vault for next time.
import { parseArgs } from "node:util";
import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { buildGuardedPumpSwapBuy, headroomBuyLamports, lpRebalanceExactSol, maxSwapForPool, pumpAmm } from "../src/pumpswap.ts";
import { tokenPrice } from "../src/price.ts";
import {
  ata, chainNow as chainNowOf, canonicalPool, connect, env, pdas, spendableLamports, tokenAmount, tokenProgramOf, toBN, wsolAta,
} from "../src/chain.ts";

const { values } = parseArgs({ options: { "slippage-bps": { type: "string", default: "100" } } });
const { connection, signer, provider, tokenomics } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);
const config: any = await (tokenomics.account as any).config.fetch(P.config);
if (!config.graduated) throw new Error("not graduated yet — LP accrues until the PumpSwap pool exists");

const pool = canonicalPool(mint, tokenProgram);
// Oracle pre-check: the program refuses deposits when the price is >5% from the 30-min median.
{
  const p = await tokenPrice(provider, tokenomics, mint);
  if ((p.deviationBps ?? 0) > 450) {
    console.log(`pool price ${(p.deviationBps! / 100).toFixed(2)}% from oracle median - skipping LP this round`);
    process.exit(0);
  }
}
const lpTokenProgram = await tokenProgramOf(connection, config.lpMint);
// PumpSwap prices deposits off the pool's internal lp_supply (Pump burns the migration LP,
// so the mint's circulating supply is near zero and must not be used).

// 1. Deposit everything that pairs (first, while the price is in band — a rebalance swap moves
//    the price, so it runs after the deposit and its tokens are deposited in the next 5-minute slot).
const baseReserveNow = await tokenAmount(connection, config.poolBaseVault);
const quoteReserveNow = await tokenAmount(connection, config.poolQuoteVault);
const poolNow: any = await (pumpAmm(provider).account as any).pool.fetch(config.pool);
const lpSupplyNow = BigInt(poolNow.lpSupply.toString());
const baseAvail = await tokenAmount(connection, ata(P.lp, mint, tokenProgram));
const quoteAvail = (await spendableLamports(connection, P.lp)) + (await tokenAmount(connection, wsolAta(P.lp)));
const lpFromBase = (baseAvail * lpSupplyNow) / baseReserveNow;
const lpFromQuote = (quoteAvail * lpSupplyNow) / quoteReserveNow;
let lpOut = lpFromBase < lpFromQuote ? lpFromBase : lpFromQuote;
lpOut = (lpOut * (10_000n - BigInt(values["slippage-bps"]!))) / 10_000n;
if (lpOut === 0n) {
  console.log("nothing pairs this slot - no deposit");
} else {
console.log(`pool ${pool.pool.toBase58()}: depositing up to ${baseAvail} tokens + ${quoteAvail} lamports for ≥${lpOut} LP`);

const sig = await tokenomics.methods
  .depositLpAndBurn(toBN(lpOut), toBN(baseAvail), toBN(quoteAvail))
  .accountsPartial({
    keeper: signer.publicKey,
    lpToken: ata(P.lp, mint, tokenProgram),
    lpWsol: wsolAta(P.lp),
    lpPoolTokens: ata(P.lp, config.lpMint, lpTokenProgram),
    pool: config.pool,
    globalConfig: pool.globalConfig,
    tokenMint: mint,
    wsolMint: NATIVE_MINT,
    lpMint: config.lpMint,
    poolBaseVault: config.poolBaseVault,
    poolQuoteVault: config.poolQuoteVault,
    eventAuthority: pool.eventAuthority,
    tokenProgram,
    splTokenProgram: TOKEN_PROGRAM_ID,
    lpTokenProgram,
  })
  .preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 })])
  .rpc();
console.log("LP added and burned:", sig);
}

// 2. If the LP vault is SOL-heavy (PumpSwap swaps price off vault + virtual reserves but
//    deposits pair at the real-vault ratio), swap the surplus SOL into tokens; they pair in the next slot.
{
  // one swap (buyback OR rebalance) per 5 minutes on-chain; the buyback has priority
  const ops: any = await (tokenomics.account as any).opsState.fetchNullable(P.ops);
  const lastSwap = ops ? Math.max(Number(ops.lastBuybackTs), Number(ops.lastRebalanceTs)) : 0;
  const chainNow = (await chainNowOf(connection)).time;
  const tpNow = await tokenPrice(provider, tokenomics, mint);
  const lpSol = (await spendableLamports(connection, P.lp)) + (await tokenAmount(connection, wsolAta(P.lp)));
  const lpTok = await tokenAmount(connection, ata(P.lp, mint, tokenProgram));
  const bNow = await tokenAmount(connection, config.poolBaseVault); // fresh: the deposit above changed them
  const qNow = await tokenAmount(connection, config.poolQuoteVault);
  const psNow: any = await (pumpAmm(provider).account as any).pool.fetch(config.pool);
  const exact = lpRebalanceExactSol(lpSol, lpTok, bNow, qNow, BigInt(psNow.virtualQuoteReserves.toString()));
  const poolCap = await maxSwapForPool(provider, mint, tokenProgram); // program cap: 1% of effective SOL
  const headroom = headroomBuyLamports(poolCap * 100n, tpNow.spotLamportsPerRaw ?? tpNow.lamportsPerRaw, tpNow.lamportsPerRaw, Number(process.env.BUYBACK_MAX_DEVIATION_BPS ?? "450"));
  let swapAmt = exact < poolCap ? exact : poolCap; // large surpluses rebalance over several rounds
  if (swapAmt > headroom) swapAmt = headroom; // keep the price inside the oracle band
  if (chainNow < lastSwap + 55) {
    console.log("swap slot already used (buyback) - rebalance in the next 5-minute slot");
  } else if (swapAmt * 200n > lpSol && swapAmt >= 10_000_000n) {
    // > 0.5% surplus
    const r = await buildGuardedPumpSwapBuy(provider, tokenomics, signer.publicKey, mint, tokenProgram, swapAmt, 100, "lp");
    const sig = await provider.sendAndConfirm(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), r.ix));
    console.log(`rebalanced: swapped ${swapAmt} surplus lamports → ≥${r.minOut} tokens (${sig})`);
  }
}
