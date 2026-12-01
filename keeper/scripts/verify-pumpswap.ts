// Pre-launch sanity check of the PumpSwap derivations hard-coded in the program.
// Point it at MAINNET and any Pump.fun coin that has ALREADY graduated:
//
//   RPC_URL=https://api.mainnet-beta.solana.com node scripts/verify-pumpswap.ts <graduated_mint>
//
// Every line must say OK before you launch. If the pool line fails, Pump changed
// its canonical-pool seeds: use `admin_set_pool` after graduation, and update
// pumpswap.rs. Also re-check the `deposit` account order with:
//   anchor idl fetch pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA --provider.cluster mainnet
import { Connection, PublicKey } from "@solana/web3.js";
import { canonicalPool, PUMPSWAP_PROGRAM_ID } from "../src/chain.ts";

const mint = new PublicKey(process.argv[2] ?? "");
const connection = new Connection(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com");
const mintInfo = await connection.getAccountInfo(mint);
if (!mintInfo) throw new Error("mint not found");
const p = canonicalPool(mint, mintInfo.owner);

const check = async (label: string, key: PublicKey, owner?: PublicKey) => {
  const info = await connection.getAccountInfo(key);
  const ok = !!info && (!owner || info.owner.equals(owner));
  console.log(`${ok ? "OK  " : "FAIL"} ${label.padEnd(14)} ${key.toBase58()} ${info ? `(owner ${info.owner.toBase58()})` : "(missing)"}`);
  return { ok, info };
};

const pool = await check("pool", p.pool, PUMPSWAP_PROGRAM_ID);
await check("lp_mint", p.lpMint);
await check("base_vault", p.baseVault);
await check("quote_vault", p.quoteVault);
await check("global_config", p.globalConfig, PUMPSWAP_PROGRAM_ID);
if (pool.info) {
  // Pool layout (IDL): disc 8 | bump 1 | index 2 | creator 32 | base_mint 32 | quote_mint 32 | lp_mint 32 | base_ta 32 | quote_ta 32
  const d = pool.info.data;
  const at = (o: number) => new PublicKey(d.subarray(o, o + 32));
  const fields: [string, PublicKey, PublicKey][] = [
    ["base_mint", at(43), mint],
    ["lp_mint", at(107), p.lpMint],
    ["base_vault", at(139), p.baseVault],
    ["quote_vault", at(171), p.quoteVault],
  ];
  for (const [n, got, want] of fields) console.log(`${got.equals(want) ? "OK  " : "FAIL"} pool.${n} = ${got.toBase58()}`);
}
