// Last step of the every-minute pipeline: track the keeper wallet's SOL (Helius backrun rebates
// in, fees out) and cap it. Anything above KEEPER_SWEEP_ABOVE_SOL is sent down to
// KEEPER_KEEP_SOL into the REVENUE PDA, where it is split by the tokenomics like any other
// revenue — so rebates first pay the bot's gas, and the surplus never piles up in a hot wallet.
//
//   KEEPER_SWEEP_ABOVE_SOL=5 KEEPER_KEEP_SOL=2 node scripts/keeper-balance.ts
// Unset KEEPER_SWEEP_ABOVE_SOL = report only.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { SystemProgram, Transaction } from "@solana/web3.js";
import { connect, pdas } from "../src/chain.ts";

const { connection, signer, provider, tokenomics } = connect();
const dir = process.env.DATA_DIR ?? "data";
mkdirSync(dir, { recursive: true });
const file = `${dir}/keeper-balance.json`;
const prev = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;

let lamports = BigInt(await connection.getBalance(signer.publicKey, "confirmed"));
const delta = prev ? lamports - BigInt(prev.lamports) : 0n; // prev is stored AFTER any sweep
let swept = 0n;

const above = process.env.KEEPER_SWEEP_ABOVE_SOL;
if (above) {
  const ceiling = BigInt(Math.round(Number(above) * 1e9));
  const keep = BigInt(Math.round(Number(process.env.KEEPER_KEEP_SOL ?? "2") * 1e9));
  if (keep >= ceiling) throw new Error("KEEPER_KEEP_SOL must be below KEEPER_SWEEP_ABOVE_SOL");
  if (lamports > ceiling) {
    swept = lamports - keep;
    const revenue = pdas(tokenomics.programId).revenue;
    const sig = await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: revenue, lamports: swept })));
    lamports -= swept;
    console.log(`swept ${Number(swept) / 1e9} SOL surplus → revenue PDA ${revenue.toBase58()} (${sig})`);
  }
}

writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), lamports: lamports.toString(), lifetimeSwept: (BigInt(prev?.lifetimeSwept ?? 0) + swept).toString() }));
console.log(`keeper ${Number(lamports) / 1e9} SOL (${delta >= 0n ? "+" : ""}${Number(delta) / 1e9} since last run: rebates − fees)`);
