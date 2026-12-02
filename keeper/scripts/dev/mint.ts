// LOCALNET / DEVNET ONLY: create a test SPL mint, mint supply to the signer, optionally fund wallets.
//   RPC_URL=http://127.0.0.1:8899 node scripts/dev/mint.ts [walletToFund:amount ...]
import { Keypair, PublicKey } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, transfer } from "@solana/spl-token";
import { connect } from "../../src/chain.ts";

const { connection, signer } = connect();
if (!/127\.0\.0\.1|localhost|devnet/.test(connection.rpcEndpoint)) throw new Error("localnet/devnet only");
const mint = await createMint(connection, signer, signer.publicKey, null, 6, Keypair.generate());
const mine = await getOrCreateAssociatedTokenAccount(connection, signer, mint, signer.publicKey);
await mintTo(connection, signer, mint, mine.address, signer, 1_000_000_000_000_000n);
for (const arg of process.argv.slice(2)) {
  const [w, amt] = arg.split(":");
  const to = await getOrCreateAssociatedTokenAccount(connection, signer, mint, new PublicKey(w), true);
  await transfer(connection, signer, mine.address, to.address, signer, BigInt(amt));
}
console.log(mint.toBase58());
