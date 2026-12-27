// Records the live ORM/SOL price for the egg shop, every 5 minutes (the pipeline calls this every minute;
// most runs only look). The shop sells only with 6 records from the last hour. KEEPER key.
//   RPC_URL=... KEYPAIR=keeper.json node scripts/egg-price.ts
import { readFileSync } from "node:fs";
import { Program } from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import { connect } from "../src/chain.ts";
import { EGG_SHOP_ID, feedPda, priceAccounts, shopPda } from "../src/eggs.ts";

const { connection, signer, provider } = connect();
const E: any = new Program(JSON.parse(readFileSync(new URL("../../idls/egg_shop.json", import.meta.url), "utf8")), provider);
const [feedInfo, shop] = await Promise.all([connection.getAccountInfo(feedPda(), "confirmed"), E.account.shop.fetch(shopPda(), "confirmed")]);
if (feedInfo) {
  const f = E.coder.accounts.decode("priceFeed", feedInfo.data);
  const age = Date.now() / 1000 - Math.max(...f.records.map((r: any) => Number(r.ts)));
  if (age < 285) {
    console.log(`egg price: recorded ${Math.round(age)}s ago`);
    process.exit(0);
  }
}
try {
  const sig = await E.methods
    .recordPrice()
    .accountsPartial({
      keeper: signer.publicKey,
      config: new PublicKey("J7S1E5f5yMa7K2AXobTastTYZsoA3fVfH59hhaZZP81T"),
      shop: shopPda(),
      feed: feedPda(),
      ...priceAccounts(shop.mint, shop.tokenProgram),
    })
    .rpc();
  console.log("egg price recorded:", sig);
} catch (e) {
  const m = String((e as Error).message);
  // refused in the free simulation, before anything is sent
  if (/InstructionFallbackNotFound|Fallback functions are not supported|0x65\b/.test(m)) console.log(`egg price: ${EGG_SHOP_ID.toBase58()} still has the fixed price (upgrade not executed yet)`);
  else if (/TooSoon/.test(m)) console.log("egg price: already recorded");
  else throw e;
}
