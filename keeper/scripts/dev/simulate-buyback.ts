// LOCALNET ONLY: pretend a buyback happened by moving tokens into the buyback PDA's ATA.
//   RPC_URL=http://127.0.0.1:8899 TOKEN_MINT=... node scripts/dev/simulate-buyback.ts <raw_amount>
import { PublicKey } from "@solana/web3.js";
import { getOrCreateAssociatedTokenAccount, transfer } from "@solana/spl-token";
import { connect, pdas } from "../../src/chain.ts";

const { connection, signer, tokenomics } = connect();
if (!/127\.0\.0\.1|localhost/.test(connection.rpcEndpoint)) throw new Error("localnet only");
const mint = new PublicKey(process.env.TOKEN_MINT!);
const P = pdas(tokenomics.programId);
const from = await getOrCreateAssociatedTokenAccount(connection, signer, mint, signer.publicKey);
const to = await getOrCreateAssociatedTokenAccount(connection, signer, mint, P.buyback, true);
await transfer(connection, signer, from.address, to.address, signer, BigInt(process.argv[2] ?? "1000000000"));
console.log("simulated buyback deposited into", to.address.toBase58());
