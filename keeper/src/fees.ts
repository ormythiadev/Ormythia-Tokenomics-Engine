// Priority fees for every keeper / publisher transaction.
//
// On a Helius RPC the price comes from Helius' getPriorityFeeEstimate for the accounts the
// transaction writes (PRIORITY_LEVEL, default "High"); on any other RPC it is the fixed
// PRIORITY_MICROLAMPORTS. Either way it is CAPPED per transaction:
//   PRIORITY_MAX_LAMPORTS_PER_TX (default 50,000 lamports = 0.00005 SOL)
// so a fee spike can't drain the bot wallet (4 txs/min at the cap ≈ 0.29 SOL/day worst case).
// PRIORITY_FEES=off disables it.
import {
  ComputeBudgetProgram, type Connection, type PublicKey, Transaction, type TransactionInstruction, VersionedTransaction,
} from "@solana/web3.js";
import type { AnchorProvider } from "@anchor-lang/core";

const CB = ComputeBudgetProgram.programId;
const DEFAULT_CU_PER_IX = 200_000;
const MAX_CU = 1_400_000;

export function isHelius(endpoint: string): boolean {
  return /helius-rpc\.com/.test(endpoint);
}

/** Helius backrun rebates: with `rebate-address=<pubkey>` on the RPC URL, every single
 * sendTransaction on MAINNET opts in to Helius' post-trade-only backrun auction and 50% of the
 * MEV our swap creates is paid to that address in SOL, in the same block. Helius: "only
 * post-trade backruns — no frontrunning". Enabled by HELIUS_REBATES=on (keeper.env); the
 * address defaults to the bot's own wallet (gas), or HELIUS_REBATE_ADDRESS. Devnet and batch
 * requests are skipped by Helius. Our swaps keep their on-chain min-out + oracle checks. */
export function withRebateAddress(endpoint: string, defaultAddress: string, e: NodeJS.ProcessEnv = process.env): string {
  if (e.HELIUS_REBATES !== "on" || !isHelius(endpoint) || /[?&]rebate-address=/.test(endpoint)) return endpoint;
  const u = new URL(endpoint);
  u.searchParams.set("rebate-address", e.HELIUS_REBATE_ADDRESS || defaultAddress);
  return u.toString();
}

/** Pure: final micro-lamports per CU, given an estimate (or null), the CU limit and env caps. */
export function cappedPrice(estimate: number | null, cuLimit: number, e: NodeJS.ProcessEnv = process.env): number {
  const fixed = Number(e.PRIORITY_MICROLAMPORTS ?? "50000");
  const maxLamports = Number(e.PRIORITY_MAX_LAMPORTS_PER_TX ?? "50000");
  const minMicro = Number(e.PRIORITY_MIN_MICROLAMPORTS ?? "1000");
  let price = estimate !== null && Number.isFinite(estimate) ? Math.ceil(estimate) : fixed;
  price = Math.max(price, minMicro);
  // fee (lamports) = price (µlamports/CU) × CU limit / 1e6  ≤  maxLamports
  const cap = Math.floor((maxLamports * 1_000_000) / Math.max(cuLimit, 1));
  return Math.max(0, Math.min(price, cap));
}

/** Helius estimate for these writable accounts, or null if unavailable (never throws). */
export async function heliusEstimate(connection: Connection, writable: PublicKey[]): Promise<number | null> {
  if (!isHelius(connection.rpcEndpoint)) return null;
  try {
    const res = await fetch(connection.rpcEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "pf",
        method: "getPriorityFeeEstimate",
        params: [{ accountKeys: writable.slice(0, 128).map((k) => k.toBase58()), options: { priorityLevel: process.env.PRIORITY_LEVEL ?? "High" } }],
      }),
      signal: AbortSignal.timeout(5_000),
    });
    const j: any = await res.json();
    const v = Number(j?.result?.priorityFeeEstimate);
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

function cuLimitOf(ixs: TransactionInstruction[]): number {
  for (const ix of ixs) if (ix.programId.equals(CB) && ix.data[0] === 2) return ix.data.readUInt32LE(1);
  const n = ixs.filter((ix) => !ix.programId.equals(CB)).length;
  return Math.min(MAX_CU, Math.max(1, n) * DEFAULT_CU_PER_IX);
}

/** Price (µlamports/CU) for a transaction with these instructions. */
export async function priorityPrice(connection: Connection, ixs: TransactionInstruction[]): Promise<number> {
  const writable = [...new Map(ixs.flatMap((ix) => ix.keys.filter((k) => k.isWritable).map((k) => [k.pubkey.toBase58(), k.pubkey]))).values()];
  return cappedPrice(await heliusEstimate(connection, writable), cuLimitOf(ixs));
}

export async function priorityIx(connection: Connection, ixs: TransactionInstruction[]): Promise<TransactionInstruction> {
  return ComputeBudgetProgram.setComputeUnitPrice({ microLamports: await priorityPrice(connection, ixs) });
}

/** Adds a priority fee to every legacy transaction sent through this provider (incl. Anchor `.rpc()`)
 * that doesn't already set one. The program's sole-instruction guard allows ComputeBudget ixs. */
export function installPriorityFees(provider: AnchorProvider): void {
  if (process.env.PRIORITY_FEES === "off") return;
  const send = provider.sendAndConfirm.bind(provider);
  provider.sendAndConfirm = async (tx: Transaction | VersionedTransaction, signers?: any, opts?: any) => {
    if (tx instanceof Transaction && tx.signatures.every((s) => !s.signature)) {
      const has = tx.instructions.some((ix) => ix.programId.equals(CB) && ix.data[0] === 3);
      if (!has) tx.instructions.unshift(await priorityIx(provider.connection, tx.instructions));
    }
    return send(tx, signers, opts);
  };
}
