// Checks the RPC + wallet setup of a bot before turning it on (read-only, sends nothing).
//
//   tk-run keeper rpc-check.ts        (on the server)      or   node scripts/rpc-check.ts
//
// Verifies: the RPC answers on the expected cluster, is in sync, its latency; Helius priority-fee
// estimates work (when on Helius) and what the capped fee per transaction will be; the signer
// wallet loads and has SOL; the program config exists for TOKEN_MINT and lists this wallet's role.
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { chainNow, connect, pdas } from "../src/chain.ts";
import { cappedPrice, heliusEstimate, isHelius } from "../src/fees.ts";

const { connection, signer, tokenomics } = connect();
let bad = 0;
const ok = (m: string) => console.log(`OK    ${m}`);
const fail = (m: string) => (bad++, console.log(`FAIL  ${m}`));
const url = connection.rpcEndpoint.replace(/api-key=[^&]+/, "api-key=***");

const t0 = Date.now();
const genesis = await connection.getGenesisHash();
const ms = Date.now() - t0;
const cluster = { "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d": "mainnet-beta", EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: "devnet" }[genesis] ?? `unknown (${genesis})`;
ok(`RPC ${url} → ${cluster}, ${ms} ms`);
const now = await chainNow(connection);
const lag = now.slot ? Math.round(Date.now() / 1000 - now.time) : NaN;
(lag < 30 ? ok : fail)(`node in sync: slot ${now.slot} is ${lag}s old`);

if (isHelius(connection.rpcEndpoint)) {
  const est = await heliusEstimate(connection, [SystemProgram.programId, pdas(tokenomics.programId).revenue]);
  if (est === null) fail("Helius getPriorityFeeEstimate failed (check the API key / plan)");
  else {
    const p = cappedPrice(est, 600_000);
    ok(`Helius priority fee (${process.env.PRIORITY_LEVEL ?? "High"}): ${est} µlamports/CU → used ${p} (a 600k-CU swap pays ≤ ${(p * 600_000) / 1e9 / 1e6} SOL priority)`);
  }
  const reb = new URL(connection.rpcEndpoint).searchParams.get("rebate-address");
  ok(reb ? `Helius backrun rebates ON → ${reb} (50% of the MEV our swaps create, paid in SOL; mainnet only)` : "Helius backrun rebates off (HELIUS_REBATES=on in keeper.env to enable)");
} else ok(`not a Helius URL: fixed priority fee ${cappedPrice(null, 200_000)} µlamports/CU (PRIORITY_MICROLAMPORTS), capped per tx`);

const bal = (await connection.getBalance(signer.publicKey)) / 1e9;
const readOnly = /readonly/.test(process.env.KEYPAIR ?? ""); // the watchdog never signs
if (readOnly) ok(`read-only role (throwaway key ${signer.publicKey.toBase58()}, never signs — no SOL needed)`);
else (bal >= 0.1 ? ok : fail)(`wallet ${signer.publicKey.toBase58()} has ${bal} SOL`);

const mint = process.env.TOKEN_MINT;
if (!mint || mint.startsWith("<")) fail("TOKEN_MINT not set");
else {
  const c: any = await (tokenomics.account as any).config.fetchNullable(pdas(tokenomics.programId).config);
  if (!c) fail("program config not found on this cluster (not initialized yet?)");
  else {
    (c.tokenMint.equals(new PublicKey(mint)) ? ok : fail)(`config token mint ${c.tokenMint.toBase58()}`);
    const roles = [c.keeper.equals(signer.publicKey) && "keeper", c.publisher.equals(signer.publicKey) && "publisher"].filter(Boolean);
    ok(`this wallet's on-chain role(s): ${roles.length ? roles.join(", ") : "none (fine for the watchdog)"}; graduated=${c.graduated}`);
  }
}
console.log(bad ? `\n${bad} problem(s)` : "\nall good");
process.exit(bad ? 1 : 0);
