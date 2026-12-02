// MAINNET-FORK check of the treasury lock through the real Squads multisig: the vault (lock
// authority) proposes a withdrawal before 2028-01-01, it is approved, and token_locks refuses
// it at execution (StillLocked) — proving the vault's signature reaches token_locks (the path
// used after 2028) and that the date holds even for the multisig.
// Run BEFORE timelock-execute (afterwards Squads itself delays execution by 48h).
//
//   RPC_URL=http://127.0.0.1:18899 node scripts/dev/fork-treasury.ts <launch-state.json> <voter keypair>
import { readFileSync } from "node:fs";
import { BN } from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import { connect, loadKeypair } from "../../src/chain.ts";
import * as sq from "../../src/squads.ts";

const { connection, signer, locks } = connect();
if (!/127\.0\.0\.1|localhost/.test(connection.rpcEndpoint)) throw new Error("fork only");
const st = JSON.parse(readFileSync(process.argv[2], "utf8"));
const vault = new PublicKey(st.vault);
const ms = new PublicKey(st.multisig);
const lock = new PublicKey("Ed77UoZ7otqhLjCjfxXat49k7Efm5Xq5v3tyxpumRMBa");
const ix = await (locks.methods as any).withdrawTimelockSol(new BN(100_000_000))
  .accountsPartial({ timelock: lock, authority: vault, destination: vault }).instruction();
const idx = await sq.proposeVaultTx(connection, signer, ms, [ix], { memo: "early withdraw test" });
await sq.approve(connection, loadKeypair(process.argv[3]), ms, idx);
const before = await connection.getBalance(lock);
let msg = "";
try {
  await sq.execute(connection, signer, ms, idx);
} catch (e) {
  msg = `${(e as any).logs?.join("\n") ?? ""}\n${e}`;
}
const after = await connection.getBalance(lock);
const ok = /StillLocked|Still locked/.test(msg) && after === before;
console.log(`${ok ? "PASS" : "FAIL"}  multisig withdrawal before 2028-01-01 refused by token_locks  ${ok ? "(StillLocked; lock balance unchanged)" : msg.slice(-300)}`);
process.exit(ok ? 0 : 1);
