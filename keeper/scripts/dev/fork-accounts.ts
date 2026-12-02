// Prints the mainnet accounts a fork needs to exercise PumpSwap deposit + buy for <mint>.
import { AnchorProvider, Wallet } from "@anchor-lang/core";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { canonicalPool } from "../../src/chain.ts";
import { buildPumpSwapBuy } from "../../src/pumpswap.ts";

const mint = new PublicKey(process.argv[2]);
const connection = new Connection(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com");
const provider = new AnchorProvider(connection, new Wallet(Keypair.generate()), {});
const tp = (await connection.getAccountInfo(mint))!.owner;
const ix = await buildPumpSwapBuy(provider, mint, tp, Keypair.generate().publicKey, 1n, 1n);
const p = canonicalPool(mint, tp);
const keys = new Set([mint, p.pool, p.lpMint, p.baseVault, p.quoteVault, p.globalConfig, ...ix.keys.map((k) => k.pubkey)].map((k) => k.toBase58()));
const out: string[] = [];
for (const k of keys) {
  const info = await connection.getAccountInfo(new PublicKey(k));
  if (info && !info.executable) out.push(k);
}
console.log(out.join(" "));
