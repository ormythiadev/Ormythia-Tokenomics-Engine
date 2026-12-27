// Egg shop: read-only checks (no key needed).
//
//   RPC_URL=… node scripts/eggs.ts shop              price, paused, total sold
//   RPC_URL=… node scripts/eggs.ts owned <wallet>    eggs that wallet bought (0…4)
//
// Admin actions go through the multisig: launch.ts eggs-pause-propose, eggs-upgrade-propose.
import { Connection, PublicKey } from "@solana/web3.js";
import { eggsOwned, shopState } from "../src/eggs.ts";

const [cmd, arg] = process.argv.slice(2);
const connection = new Connection(process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com", "confirmed");
if (cmd === "shop") {
  const s = await shopState(connection);
  console.log(`price ${s.price ? `${s.pricePerEgg.toLocaleString()} ORM` : "not available right now"} per egg${s.inDollars ? " ($5 at the live price)" : " (fixed)"}, ${s.paused ? "PAUSED" : "on sale"}, ${s.totalSold} sold, admin ${s.admin.toBase58()}`);
} else if (cmd === "owned" && arg) {
  console.log(`${arg}: ${await eggsOwned(connection, new PublicKey(arg))} egg(s)`);
} else {
  console.log("usage: eggs.ts shop | eggs.ts owned <wallet>");
}
