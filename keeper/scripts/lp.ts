// Post-graduation: deposit LP-vault SOL + tokens into the canonical PumpSwap pool
// and burn 100% of the LP tokens received (permanently locked liquidity).
//
//   node scripts/lp.ts [--slippage-bps 100]
//
// Whichever side (SOL or tokens) is short at the current pool price limits the
// deposit; the excess of the other side stays in the LP vault for next time.
import { parseArgs } from "node:util";
import { ComputeBudgetProgram, PublicKey } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { pumpAmm } from "../src/pumpswap.ts";
import {
  ata, canonicalPool, connect, env, pdas, spendableLamports, tokenAmount, tokenProgramOf, toBN, wsolAta,
} from "../src/chain.ts";

const { values } = parseArgs({ options: { "slippage-bps": { type: "string", default: "100" } } });
const { connection, signer, provider, tokenomics } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);
const config: any = await (tokenomics.account as any).config.fetch(P.config);
if (!config.graduated) throw new Error("not graduated yet — LP accrues until the PumpSwap pool exists");

const pool = canonicalPool(mint, tokenProgram);
const lpTokenProgram = await tokenProgramOf(connection, config.lpMint);
const baseReserve = await tokenAmount(connection, config.poolBaseVault);
const quoteReserve = await tokenAmount(connection, config.poolQuoteVault);
// PumpSwap prices deposits off the pool's internal lp_supply (Pump burns the migration LP,
// so the mint's circulating supply is near zero and must not be used).
const poolState: any = await (pumpAmm(provider).account as any).pool.fetch(config.pool);
const lpSupply = BigInt(poolState.lpSupply.toString());

const baseAvail = await tokenAmount(connection, ata(P.lp, mint, tokenProgram));
const quoteAvail = (await spendableLamports(connection, P.lp)) + (await tokenAmount(connection, wsolAta(P.lp)));
const lpFromBase = (baseAvail * lpSupply) / baseReserve;
const lpFromQuote = (quoteAvail * lpSupply) / quoteReserve;
let lpOut = lpFromBase < lpFromQuote ? lpFromBase : lpFromQuote;
lpOut = (lpOut * (10_000n - BigInt(values["slippage-bps"]!))) / 10_000n;
if (lpOut === 0n) throw new Error("nothing to deposit");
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
