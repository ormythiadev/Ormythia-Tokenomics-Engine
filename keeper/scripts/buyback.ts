// Buyback: swap buyback-vault SOL for the project token through Jupiter, executed
// by the program via CPI (the buyback PDA signs). On-chain checks bound any loss:
// per-call size cap, min-out, and post-graduation a pool-reserve price guard.
//
//   RPC_URL=... KEYPAIR=keeper.json TOKEN_MINT=... node scripts/buyback.ts [--lamports N] [--slippage-bps 100] [--via jupiter|pumpswap]
//
//   --via pumpswap (post-graduation): routes straight into the canonical PumpSwap pool.
//     PumpSwap and Jupiter are both on the program's hard-coded router whitelist.
//     min-out comes from simulating the exact tx (PumpSwap pricing isn't raw-reserve CP).
//
// ⚠ Send through a private / MEV-protected path (Jito bundle or a protected RPC)
//   so the swap can't be sandwiched. JUP_API endpoints change — check Jupiter docs.
import { parseArgs } from "node:util";
import {
  AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, Transaction, TransactionMessage, VersionedTransaction,
} from "@solana/web3.js";
import { buildBuybackViaPumpSwap } from "../src/pumpswap.ts";
import { priorityIx } from "../src/fees.ts";
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ata, canonicalPool, connect, env, pdas, spendableLamports, tokenProgramOf, toBN, wsolAta } from "../src/chain.ts";

const JUP = env("JUP_API", "https://lite-api.jup.ag/swap/v1");
const { values } = parseArgs({
  options: { lamports: { type: "string" }, "slippage-bps": { type: "string", default: "100" }, via: { type: "string", default: "jupiter" } },
});

const { connection, signer, provider, tokenomics } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);
const config: any = await (tokenomics.account as any).config.fetch(P.config);

if (!config.graduated && !config.params.allowPreGraduationBuyback) {
  console.log("not graduated yet - buybacks start at graduation (SOL keeps accumulating in the buyback vault)");
  process.exit(0);
}
const available = (await spendableLamports(connection, P.buyback)) + BigInt((await connection.getTokenAccountBalance(wsolAta(P.buyback)).catch(() => ({ value: { amount: "0" } }))).value.amount);
const cap = BigInt(config.params.maxSwapLamports.toString());
// keep 0.01 SOL of headroom in the vault, in case a route needs the vault to pay for an account
const HEADROOM = 10_000_000n;
let amount = values.lamports ? BigInt(values.lamports) : available > HEADROOM ? available - HEADROOM : 0n;
if (amount > cap) amount = cap;
if (amount > available) amount = available;
if (config.graduated) {
  // program cap: one swap ≤ 1% of the pool's effective SOL reserve (many small buybacks, not few big ones)
  const { maxSwapForPool } = await import("../src/pumpswap.ts");
  const poolCap = await maxSwapForPool(provider, mint, tokenProgram);
  if (amount > poolCap) amount = poolCap;
  // ...and no bigger than keeps the post-trade price within BUYBACK_MAX_DEVIATION_BPS above the
  // 30-min oracle median, so consecutive minutes keep buying (smaller) instead of pausing
  const { tokenPrice } = await import("../src/price.ts");
  const { headroomBuyLamports } = await import("../src/pumpswap.ts");
  const tp = await tokenPrice(provider, tokenomics, mint);
  const maxDev = Number(process.env.BUYBACK_MAX_DEVIATION_BPS ?? "450");
  const headroom = headroomBuyLamports(poolCap * 100n, tp.spotLamportsPerRaw ?? tp.lamportsPerRaw, tp.lamportsPerRaw, maxDev);
  if (amount > headroom) {
    console.log(`sizing to oracle headroom: ${headroom} lamports (spot ${tp.deviationBps} bps from median, limit ${maxDev})`);
    amount = headroom;
  }
}
// Unpredictable size: each swap uses a random 60–100% of what the caps allow, so front-runners
// can't pre-compute it from the public vault balance (BUYBACK_RANDOMIZE=off disables).
if (process.env.BUYBACK_RANDOMIZE !== "off") amount = (amount * BigInt(600 + Math.floor(Math.random() * 401))) / 1000n;
if (amount < 10_000_000n) {
  console.log(`nothing to buy this slot (${amount} lamports after caps; min 0.01 SOL) — skipping`);
  process.exit(0);
}

if (values.via === "pumpswap") {
  const b = await buildBuybackViaPumpSwap(provider, tokenomics, signer.publicKey, mint, tokenProgram, amount, Number(values["slippage-bps"]));
  const sig = await provider.sendAndConfirm(
    new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }),
      b.ix, // priority fee added automatically (src/fees.ts)
    ),
  );
  console.log(`bought ≥${b.minOut} (simulated ${b.expectedOut}) tokens for ${amount} lamports via PumpSwap: ${sig}`);
  process.exit(0);
}

// 1. Quote
const quote = await (
  await fetch(`${JUP}/quote?inputMint=${NATIVE_MINT}&outputMint=${mint}&amount=${amount}&slippageBps=${values["slippage-bps"]}`)
).json();
if (!quote.outAmount) throw new Error(`quote failed: ${JSON.stringify(quote)}`);

// 2. Swap instruction for the PDA as the user. Our vault ATAs already exist, so we
//    skip Jupiter's setup/cleanup instructions (they would need the PDA to pay).
const ixs = await (
  await fetch(`${JUP}/swap-instructions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey: P.buyback.toBase58(),
      wrapAndUnwrapSol: false,
      destinationTokenAccount: ata(P.buyback, mint, tokenProgram).toBase58(),
    }),
  })
).json();
if (!ixs.swapInstruction) throw new Error(`swap-instructions failed: ${JSON.stringify(ixs)}`);

const remaining = ixs.swapInstruction.accounts.map((a: any) => ({
  pubkey: new PublicKey(a.pubkey),
  isSigner: false, // the PDA "signs" inside the CPI via invoke_signed
  isWritable: a.isWritable,
}));
const routerData = Buffer.from(ixs.swapInstruction.data, "base64");

const graduated = config.graduated as boolean;
const pool = canonicalPool(mint, tokenProgram);
const ix = await tokenomics.methods
  .executeBuyback(toBN(amount), toBN(BigInt(quote.otherAmountThreshold)), routerData)
  .accountsPartial({
    keeper: signer.publicKey,
    buybackWsol: wsolAta(P.buyback),
    buybackToken: ata(P.buyback, mint, tokenProgram),
    tokenMint: mint,
    wsolMint: NATIVE_MINT,
    oracle: graduated ? PublicKey.findProgramAddressSync([Buffer.from("oracle")], tokenomics.programId)[0] : null,
    pool: graduated ? config.pool : null,
    poolBaseVault: graduated ? config.poolBaseVault : null,
    poolQuoteVault: graduated ? config.poolQuoteVault : null,
    routerProgram: new PublicKey(ixs.swapInstruction.programId),
    tokenProgram,
    splTokenProgram: TOKEN_PROGRAM_ID,
  } as any)
  .remainingAccounts(remaining)
  .instruction();

const alts: AddressLookupTableAccount[] = [];
for (const k of ixs.addressLookupTableAddresses ?? []) {
  const r = await connection.getAddressLookupTable(new PublicKey(k));
  if (r.value) alts.push(r.value);
}
const { blockhash } = await connection.getLatestBlockhash();
const msg = new TransactionMessage({
  payerKey: signer.publicKey,
  recentBlockhash: blockhash,
  instructions: [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }),
    await priorityIx(connection, [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), ix]),
    ix,
  ],
}).compileToV0Message(alts);
const tx = new VersionedTransaction(msg);
tx.sign([signer]);
const sig = await connection.sendTransaction(tx, { skipPreflight: false });
await connection.confirmTransaction(sig, "confirmed");
console.log(`bought ~${quote.outAmount} tokens for ${amount} lamports: ${sig}`);
console.log("next: crank.ts routes them 50% LP / 25% weekly rewards / 25% daily airdrop");
