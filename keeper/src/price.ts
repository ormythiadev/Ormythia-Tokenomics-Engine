// Price sources for the bots.
//   * Token/SOL — after graduation: the program's own on-chain oracle (median of the last 30 min
//     of PumpSwap effective prices). Before graduation: the bonding curve's virtual reserves.
//   * SOL/USD  — Pyth's on-chain sponsored feed (no API key). Rejected unless it is owned by the
//     Pyth receiver, fully verified, fresh, and has a tight confidence band.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Program } from "@anchor-lang/core";
import { Connection, PublicKey } from "@solana/web3.js";
import { getMint } from "@solana/spl-token";
import { canonicalPool, pdas, tokenAmount, tokenProgramOf } from "./chain.ts";

export const PYTH_RECEIVER = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
export const PYTH_SOL_USD_FEED_ID = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
export const PYTH_SOL_USD_ACCOUNT = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
const Q64 = 2n ** 64n;
const WINDOW = 30 * 60;
const MIN_OBS = 10;

export async function solUsd(connection: Connection, maxAgeSecs = 120, maxConfBps = 200): Promise<number> {
  const info = await connection.getAccountInfo(PYTH_SOL_USD_ACCOUNT, "confirmed");
  if (!info || !info.owner.equals(PYTH_RECEIVER)) throw new Error("Pyth SOL/USD account missing or not owned by the Pyth receiver");
  const d = info.data;
  let o = 8 + 32;
  const verification = d[o];
  if (verification !== 1) throw new Error("Pyth SOL/USD update is not fully verified");
  o += 1;
  if (d.subarray(o, o + 32).toString("hex") !== PYTH_SOL_USD_FEED_ID) throw new Error("Pyth feed id mismatch");
  o += 32;
  const price = d.readBigInt64LE(o);
  const conf = d.readBigUInt64LE(o + 8);
  const expo = d.readInt32LE(o + 16);
  const publishTime = Number(d.readBigInt64LE(o + 20));
  const age = Date.now() / 1000 - publishTime;
  if (age > maxAgeSecs) throw new Error(`Pyth SOL/USD is stale (${Math.round(age)}s old)`);
  if (price <= 0n || conf * 10_000n > price * BigInt(maxConfBps)) throw new Error("Pyth SOL/USD confidence too wide");
  return Number(price) * 10 ** expo;
}

export interface TokenPrice {
  source: "oracle-median" | "bonding-curve";
  lamportsPerRaw: number; // reference price
  spotLamportsPerRaw?: number; // live pool price (post-graduation)
  deviationBps?: number; // |spot − median| / median
  observations?: number;
}

/** Reference token price. Post-graduation it throws if the oracle has too few recent samples. */
export async function tokenPrice(provider: AnchorProvider, tokenomics: Program, mint: PublicKey): Promise<TokenPrice> {
  const P = pdas(tokenomics.programId);
  const config: any = await (tokenomics.account as any).config.fetch(P.config);
  if (!config.graduated) {
    const pump: any = new Program(JSON.parse(readFileSync(fileURLToPath(new URL("../../idls/pump.json", import.meta.url)), "utf8")), provider);
    const [bc] = PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), mint.toBuffer()], new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"));
    const curve = await pump.account.bondingCurve.fetch(bc);
    return { source: "bonding-curve", lamportsPerRaw: Number(curve.virtualQuoteReserves) / Number(curve.virtualTokenReserves) };
  }
  const [oraclePda] = PublicKey.findProgramAddressSync([Buffer.from("oracle")], tokenomics.programId);
  const oracle: any = await (tokenomics.account as any).priceOracle.fetchNullable(oraclePda);
  const now = Math.floor(Date.now() / 1000);
  const prices: bigint[] = (oracle?.obs ?? [])
    .slice(0, oracle?.count ?? 0)
    .filter((o: any) => Number(o.ts) > 0 && now - Number(o.ts) <= WINDOW)
    .map((o: any) => BigInt(o.priceX64.toString()))
    .sort((a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0));
  if (prices.length < MIN_OBS) throw new Error(`oracle has ${prices.length}/${MIN_OBS} samples in the last 30 min — run scripts/oracle.ts every minute`);
  const median = prices[Math.floor(prices.length / 2)];
  const tp = await tokenProgramOf(provider.connection, mint);
  const pool = canonicalPool(mint, tp);
  const amm = await import("./pumpswap.ts");
  const ps: any = await (amm.pumpAmm(provider).account as any).pool.fetch(pool.pool);
  const base = await tokenAmount(provider.connection, pool.baseVault);
  const quote = await tokenAmount(provider.connection, pool.quoteVault);
  const spot = ((quote + BigInt(ps.virtualQuoteReserves.toString())) * Q64) / base;
  const dev = Number(((spot > median ? spot - median : median - spot) * 10_000n) / median);
  return {
    source: "oracle-median",
    // full relative precision: pump coins trade around 1e-5…1e-8 lamports per raw unit, so a
    // fixed-decimal rounding here would distort (or zero) the price
    lamportsPerRaw: Number(median) / 2 ** 64,
    spotLamportsPerRaw: Number(spot) / 2 ** 64,
    deviationBps: dev,
    observations: prices.length,
  };
}

/** USD per whole token, and a converter from USD to raw token units (for holder thresholds). */
export async function tokenUsd(provider: AnchorProvider, tokenomics: Program, mint: PublicKey) {
  const [tp, sol] = await Promise.all([tokenPrice(provider, tokenomics, mint), solUsd(provider.connection)]);
  const tokenProgram = await tokenProgramOf(provider.connection, mint);
  const { decimals } = await getMint(provider.connection, mint, "confirmed", tokenProgram);
  const usdPerRaw = (tp.lamportsPerRaw / 1e9) * sol;
  if (!(usdPerRaw > 0) || !Number.isFinite(usdPerRaw)) throw new Error(`bad token price ${tp.lamportsPerRaw} lamports/raw`);
  return {
    ...tp,
    solUsd: sol,
    usdPerToken: usdPerRaw * 10 ** decimals,
    usdToRaw: (usd: number) => BigInt(Math.floor(usd / usdPerRaw)),
  };
}
