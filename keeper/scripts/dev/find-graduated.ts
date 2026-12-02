// Finds a Pump.fun coin that graduated to PumpSwap (mainnet) by scanning recent PumpSwap txs
// for pools whose creator is Pump's pool-authority PDA for their base mint (= canonical pool).
//   RPC_URL=https://api.mainnet-beta.solana.com node scripts/dev/find-graduated.ts
import { Connection, PublicKey } from "@solana/web3.js";
import { canonicalPool, PUMPSWAP_PROGRAM_ID } from "../../src/chain.ts";

const connection = new Connection(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com", "confirmed");
const sigs = await connection.getSignaturesForAddress(PUMPSWAP_PROGRAM_ID, { limit: 25 });
const seen = new Set<string>();
for (const s of sigs) {
  const tx = await connection.getTransaction(s.signature, { maxSupportedTransactionVersion: 0 });
  if (!tx) continue;
  const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta?.loadedAddresses }).keySegments().flat();
  for (const k of keys) {
    const b = k.toBase58();
    if (!b.endsWith("pump") || seen.has(b)) continue;
    seen.add(b);
    const mintInfo = await connection.getAccountInfo(k);
    if (!mintInfo) continue;
    const p = canonicalPool(k, mintInfo.owner);
    const pool = await connection.getAccountInfo(p.pool);
    if (pool?.owner.equals(PUMPSWAP_PROGRAM_ID)) {
      console.log(b);
      process.exit(0);
    }
  }
}
console.log("none found in recent txs; rerun");
