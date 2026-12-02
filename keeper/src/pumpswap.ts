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

/**
 * PumpSwap `buy_exact_quote_in_v2` for `user` (e.g. the buyback PDA): spend `quoteIn` lamports of
 * wSOL, require ≥ `minOut` tokens. v2 is the current fee model (creator fees accrue in the pool and
 * are swept later) and is required once the coin's creator is a Pump fee-sharing config.
 */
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
  const recipient = await buybackFeeRecipient(provider, pool.globalConfig);
  return amm.methods
    .buyExactQuoteInV2(new BN(quoteIn.toString()), new BN(minOut.toString()))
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
      baseTokenProgram,
      quoteTokenProgram: TOKEN_PROGRAM_ID,
      // v2 takes the recipient's wSOL token account here (matches live mainnet v2 swaps)
      buybackFeeRecipient: getAssociatedTokenAddressSync(NATIVE_MINT, recipient, true, TOKEN_PROGRAM_ID),
    })
    .instruction();
}

/**
 * Pump lists its buyback-fee recipients inside global_config (beyond the published IDL's
 * layout); they are the fee program's 208-byte accounts. Pick one that global_config lists.
 */
export async function buybackFeeRecipient(provider: AnchorProvider, globalConfig: PublicKey): Promise<PublicKey> {
  const gc = (await provider.connection.getAccountInfo(globalConfig))!.data;
  // getProgramAccounts costs 10 RPC credits; the candidate set changes rarely, so cache it 6h.
  // Whatever comes from the cache is still re-checked against the live global_config below.
  const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
  const dir = process.env.DATA_DIR ?? "data";
  const cacheFile = `${dir}/fee-recipients.json`;
  let keys: PublicKey[] | undefined;
  try {
    if (existsSync(cacheFile)) {
      const c = JSON.parse(readFileSync(cacheFile, "utf8"));
      if (Date.now() - c.at < 6 * 3600_000) keys = c.keys.map((k: string) => new PublicKey(k));
    }
  } catch { /* refetch */ }
  if (!keys || !keys.some((k) => gc.indexOf(k.toBuffer()) >= 0)) {
    const candidates = await provider.connection.getProgramAccounts(PUMP_FEE_PROGRAM_ID, {
      filters: [{ dataSize: 208 }],
      dataSlice: { offset: 0, length: 0 },
    });
    keys = candidates.map((c) => c.pubkey);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(cacheFile, JSON.stringify({ at: Date.now(), keys: keys.map((k) => k.toBase58()) }));
    } catch { /* read-only fs: fine */ }
  }
  const listed = keys.filter((k) => gc.indexOf(k.toBuffer()) >= 0);
  if (listed.length === 0) throw new Error("no buyback fee recipient found in PumpSwap global_config");
  return listed[Math.floor(Math.random() * listed.length)];
}

/** PDA(["pool-v2", base_mint], PumpSwap) — required trailing account on current PumpSwap swaps. */
export function poolV2(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("pool-v2"), mint.toBuffer()], PUMPSWAP_PROGRAM_ID)[0];
}

/**
 * Builds a program-guarded PumpSwap buy with an ACCURATE min-out:
 *   kind "buyback" → execute_buyback (buyback vault spends SOL)
 *   kind "lp"      → rebalance_lp   (LP vault swaps only its SOL surplus)
 * Simulates the exact transaction with min_out=1, reads PumpSwap's BuyEvent, then
 * rebuilds with min_out = simulated × (1 − slippageBps).
 */
export async function buildGuardedPumpSwapBuy(
  provider: AnchorProvider,
  tokenomics: Program,
  keeper: PublicKey,
  mint: PublicKey,
  baseTokenProgram: PublicKey,
  amountIn: bigint,
  slippageBps: number,
  kind: "buyback" | "lp" = "buyback",
): Promise<{ ix: TransactionInstruction; expectedOut: bigint; minOut: bigint }> {
  const { pdas, ata: ataOf } = await import("./chain.ts");
  const { ComputeBudgetProgram, Transaction } = await import("@solana/web3.js");
  const P = pdas(tokenomics.programId);
  const pool = canonicalPool(mint, baseTokenProgram);
  const vault = kind === "lp" ? P.lp : P.buyback;
  const build = async (minOut: bigint) => {
    const buy = await buildPumpSwapBuy(provider, mint, baseTokenProgram, vault, amountIn, minOut);
    const common = {
      keeper,
      tokenMint: mint,
      wsolMint: NATIVE_MINT,
      oracle: PublicKey.findProgramAddressSync([Buffer.from("oracle")], tokenomics.programId)[0],
      pool: pool.pool,
      poolBaseVault: pool.baseVault,
      poolQuoteVault: pool.quoteVault,
      routerProgram: PUMPSWAP_PROGRAM_ID,
      tokenProgram: baseTokenProgram,
      splTokenProgram: TOKEN_PROGRAM_ID,
    };
    const m = (tokenomics.methods as any)[kind === "lp" ? "rebalanceLp" : "executeBuyback"](
      new BN(amountIn.toString()),
      new BN(minOut.toString()),
      buy.data,
    );
    const accounts =
      kind === "lp"
        ? { ...common, lpWsol: wsolAta(vault), lpToken: ataOf(vault, mint, baseTokenProgram) }
        : { ...common, buybackWsol: wsolAta(vault), buybackToken: ataOf(vault, mint, baseTokenProgram) };
    return m
      .accountsPartial(accounts)
      .remainingAccounts(buy.keys.map((k) => ({ ...k, isSigner: false })))
      .instruction() as Promise<TransactionInstruction>;
  };
  // Skip early (instead of a failing tx) if the on-chain oracle would refuse.
  const { tokenPrice } = await import("./price.ts");
  const tp = await tokenPrice(provider, tokenomics, mint);
  // On-chain limit is 5%; by default stay under 4.5%. The every-minute pipeline uses 2.5% so
  // consecutive buybacks pause early instead of running into the on-chain band.
  const maxDev = Number(process.env.BUYBACK_MAX_DEVIATION_BPS ?? "450");
  // buying moves the price UP: refuse when spot is already > maxDev above the median, or so far
  // below it that the program's 5% band would refuse anyway
  const above = (tp.spotLamportsPerRaw ?? tp.lamportsPerRaw) >= tp.lamportsPerRaw;
  if ((tp.deviationBps ?? 0) > (above ? maxDev : 480)) throw new Error(`pool price is ${(tp.deviationBps! / 100).toFixed(2)}% from the 30-min oracle median (limit ${maxDev / 100}%) - skipping this round`);
  const probe = await build(1n);
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), probe);
  tx.feePayer = keeper;
  tx.recentBlockhash = (await provider.connection.getLatestBlockhash()).blockhash;
  const sim = await provider.connection.simulateTransaction(tx);
  if (sim.value.err) throw new Error(`${kind} simulation failed: ${JSON.stringify(sim.value.err)}\n${(sim.value.logs ?? []).slice(-6).join("\n")}`);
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

/** Back-compat name used by scripts. */
export const buildBuybackViaPumpSwap = (
  provider: AnchorProvider,
  tokenomics: Program,
  keeper: PublicKey,
  mint: PublicKey,
  baseTokenProgram: PublicKey,
  amountIn: bigint,
  slippageBps: number,
) => buildGuardedPumpSwapBuy(provider, tokenomics, keeper, mint, baseTokenProgram, amountIn, slippageBps, "buyback");

/** Largest swap the program allows for one buyback/rebalance: 1% of the pool's effective
 * SOL reserve (vault + virtual_quote_reserves) — about 2% price impact. */
export async function maxSwapForPool(provider: AnchorProvider, mint: PublicKey, baseTokenProgram: PublicKey): Promise<bigint> {
  const pool = canonicalPool(mint, baseTokenProgram);
  const ps: any = await (pumpAmm(provider).account as any).pool.fetch(pool.pool);
  const q = await provider.connection.getTokenAccountBalance(pool.quoteVault);
  return ((BigInt(q.value.amount) + BigInt(ps.virtualQuoteReserves.toString())) * 100n) / 10_000n;
}

/** Largest buy (lamports) that keeps the post-trade pool price ≤ median × (1 + maxDevBps).
 * Constant product: buying x SOL multiplies the price by (1 + x/Q)², Q = effective SOL reserve
 * (fees make the real impact slightly smaller, so this is conservative). Lets the every-minute
 * pipeline keep buying in smaller pieces while the 30-min median catches up, instead of stalling. */
export function headroomBuyLamports(effQuote: bigint, spotPerRaw: number, medianPerRaw: number, maxDevBps: number): bigint {
  if (!(spotPerRaw > 0) || !(medianPerRaw > 0)) return 0n;
  const ratio = (medianPerRaw * (1 + maxDevBps / 10_000)) / spotPerRaw;
  if (ratio <= 1) return 0n;
  return BigInt(Math.floor(Number(effQuote) * (Math.sqrt(ratio) - 1)));
}

/** Mirrors math::lp_rebalance_max_sol in the program. */
export function lpRebalanceMaxSol(lpSol: bigint, lpTokens: bigint, base: bigint, quote: bigint, effQuote: bigint): bigint {
  if (base === 0n) return 0n;
  const solForTokens = (lpTokens * quote + base - 1n) / base;
  if (solForTokens >= lpSol) return 0n;
  const den = quote + effQuote;
  return den === 0n ? 0n : ((lpSol - solForTokens) * effQuote) / den;
}

/**
 * Exact rebalance size including price impact and fees: finds x so that after buying with x
 * lamports (priced off vault + virtual reserves) the remaining SOL and all tokens pair at the
 * NEW real-vault deposit ratio. Bisection on PumpSwap's constant-product model. Never exceeds
 * the on-chain cap (`lpRebalanceMaxSol`), which the program enforces anyway.
 */
export function lpRebalanceExactSol(
  lpSol: bigint,
  lpTokens: bigint,
  base: bigint,
  quote: bigint,
  virtualQuote: bigint,
  // From PumpSwap's BuyEvent: priced input = in − all fees (LP 20 + protocol 5 + creator 95 +
  // buyback ~0.25 bps ≈ 118.6 bps); the pool's real quote vault gains in − non-LP fees (≈ 98.8 bps).
  pricedFeeBps = 118.6,
  vaultFeeBps = 98.8,
): bigint {
  const cap = lpRebalanceMaxSol(lpSol, lpTokens, base, quote, quote + virtualQuote);
  if (cap === 0n) return 0n;
  const [S, T, B, Q, V] = [lpSol, lpTokens, base, quote, virtualQuote].map(Number);
  const f = (x: number) => {
    const net = x * (1 - pricedFeeBps / 10_000);
    const out = (B * net) / (Q + V + net);
    const B2 = B - out;
    const Q2 = Q + x * (1 - vaultFeeBps / 10_000);
    return (T + out) * Q2 - (S - x) * B2; // < 0: still SOL-heavy
  };
  let lo = 0;
  let hi = Number(cap);
  if (f(hi) <= 0) return cap;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) < 0) lo = mid;
    else hi = mid;
  }
  return BigInt(Math.floor(lo));
}
