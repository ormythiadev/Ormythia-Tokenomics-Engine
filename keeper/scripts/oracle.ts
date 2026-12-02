// Records the pool price into the on-chain oracle. Run EVERY MINUTE after graduation
// (swaps and LP deposits need >= 10 samples in the last 30 minutes). Must be the KEEPER key.
//   RPC_URL=... KEYPAIR=keeper.json TOKEN_MINT=... node scripts/oracle.ts
import { PublicKey } from "@solana/web3.js";
import { connect, env, pdas } from "../src/chain.ts";
import { tokenPrice } from "../src/price.ts";

const { signer, provider, tokenomics } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const P = pdas(tokenomics.programId);
const config: any = await (tokenomics.account as any).config.fetch(P.config);
if (!config.graduated) {
  console.log("not graduated yet - nothing to record");
  process.exit(0);
}
try {
  const sig = await (tokenomics.methods as any)
    .recordPrice()
    .accountsPartial({ payer: signer.publicKey, pool: config.pool, poolBaseVault: config.poolBaseVault, poolQuoteVault: config.poolQuoteVault })
    .rpc();
  console.log("price recorded:", sig);
} catch (e) {
  const m = String((e as Error).message);
  if (/OracleTooSoon/.test(m)) console.log("already recorded this minute");
  else throw e;
}
try {
  const p = await tokenPrice(provider, tokenomics, mint);
  console.log(`oracle: ${p.observations} samples, median ${p.lamportsPerRaw} lamports/raw, spot deviation ${(p.deviationBps! / 100).toFixed(2)}%`);
} catch (e) {
  console.log(String((e as Error).message));
}
