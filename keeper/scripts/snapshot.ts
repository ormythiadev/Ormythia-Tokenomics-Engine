// Hourly holder snapshot → append-only balance-event log used for TWAB + age scoring.
// Run every hour (cron). Only wallets whose balance changed are appended, so the
// log stays small. Holdings are aggregated per OWNER wallet across token accounts.
//
//   RPC_URL=... TOKEN_MINT=... node scripts/snapshot.ts [--dir data]
//
// Use a paid RPC (Helius/Triton) — getProgramAccounts on a popular mint is heavy.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { connect, env, tokenProgramOf } from "../src/chain.ts";

const { values } = parseArgs({ options: { dir: { type: "string", default: "data" } } });
const dir = values.dir!;
mkdirSync(dir, { recursive: true });
const statePath = `${dir}/state.json`;
const eventsPath = `${dir}/events.jsonl`;

const { connection } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);

// Token account layout: mint[0..32] owner[32..64] amount[64..72] (same base layout in Token-2022)
const accounts = await connection.getProgramAccounts(tokenProgram, {
  filters: [{ memcmp: { offset: 0, bytes: mint.toBase58() } }],
  dataSlice: { offset: 32, length: 40 },
});
const now: Record<string, string> = {};
for (const { account } of accounts) {
  const owner = new PublicKey(account.data.subarray(0, 32)).toBase58();
  const amount = account.data.readBigUInt64LE(32);
  if (amount === 0n) continue;
  now[owner] = (BigInt(now[owner] ?? "0") + amount).toString();
}

const prev: Record<string, string> = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
const ts = Math.floor(Date.now() / 1000);
let changed = 0;
for (const wallet of new Set([...Object.keys(prev), ...Object.keys(now)])) {
  const balance = now[wallet] ?? "0";
  if ((prev[wallet] ?? "0") !== balance) {
    appendFileSync(eventsPath, JSON.stringify({ wallet, ts, balance }) + "\n");
    changed++;
  }
}
writeFileSync(statePath, JSON.stringify(now));
console.log(`snapshot ${new Date(ts * 1000).toISOString()}: ${Object.keys(now).length} holders, ${changed} changed`);
