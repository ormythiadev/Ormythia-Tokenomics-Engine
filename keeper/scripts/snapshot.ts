// Holder snapshot → append-only balance-event log used for TWAB + age scoring.
// Runs every ~10 minutes at a randomized time (tokenomics-snapshot.timer), so buying just before a
// predictable snapshot and selling right after doesn't pay. Only wallets whose balance changed are
// appended. Holdings are aggregated per OWNER wallet across token accounts.
// Safety: a suspicious RPC answer (holder count collapsing) is refused rather than recorded as
// mass sells, and state.json is replaced atomically.
//
//   RPC_URL=... TOKEN_MINT=... node scripts/snapshot.ts [--dir data]
//
// Use a paid RPC (Helius/Triton) — getProgramAccounts on a popular mint is heavy.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { connect, env, tokenProgramOf } from "../src/chain.ts";
import { acquireLock, atomicWrite } from "../src/files.ts";

const { values } = parseArgs({ options: { dir: { type: "string", default: process.env.DATA_DIR ?? "data" }, force: { type: "boolean", default: false } } });
const dir = values.dir!;
mkdirSync(dir, { recursive: true });
// its own lock (not the publisher one): a long hourly push must never delay the snapshot
if (!(await acquireLock(dir, "snapshot.lock"))) {
  console.log("snapshot: previous snapshot still running — skipping");
  process.exit(0);
}
const statePath = `${dir}/state.json`;
const eventsPath = `${dir}/events.jsonl`;

const { connection } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);

// Token account layout: mint[0..32] owner[32..64] amount[64..72] (same base layout in Token-2022)
async function readHolders(): Promise<Record<string, string>> {
  const accounts = await connection.getProgramAccounts(tokenProgram, {
    filters: [{ memcmp: { offset: 0, bytes: mint.toBase58() } }],
    dataSlice: { offset: 32, length: 40 },
  });
  const out: Record<string, string> = {};
  for (const { account } of accounts) {
    const owner = new PublicKey(account.data.subarray(0, 32)).toBase58();
    const amount = account.data.readBigUInt64LE(32);
    if (amount === 0n) continue;
    out[owner] = (BigInt(out[owner] ?? "0") + amount).toString();
  }
  return out;
}
const now = await readHolders();

const prev: Record<string, string> = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
const [nPrev, nNow] = [Object.keys(prev).length, Object.keys(now).length];
// An RPC that returns an empty / partial list without erroring would otherwise record every
// missing holder as a sell to 0 (wiping TWAB and holding age). Any drop of more than 10% (or any
// drop at all with few holders) is re-read; the two answers must agree, otherwise refuse, alert
// (non-zero exit) and let the next run try again. --force overrides.
if (!values.force && nNow < nPrev && (nNow < nPrev * 0.9 || nPrev < 50)) {
  const again = await readHolders();
  const n2 = Object.keys(again).length;
  const agree = Math.abs(n2 - nNow) <= Math.max(1, Math.round(nNow * 0.02));
  if (!agree || (nPrev >= 20 && nNow < nPrev * 0.5)) {
    console.error(`snapshot REFUSED: holder count ${nPrev} → ${nNow} (re-read: ${n2}) — likely a bad RPC answer (re-run with --force if real)`);
    process.exit(1);
  }
}
const ts = Math.floor(Date.now() / 1000);
const lines: string[] = [];
for (const wallet of new Set([...Object.keys(prev), ...Object.keys(now)])) {
  const balance = now[wallet] ?? "0";
  if ((prev[wallet] ?? "0") !== balance) lines.push(JSON.stringify({ wallet, ts, balance }));
}
const changed = lines.length;
// one write per snapshot; if a crash left a torn last line, start on a fresh line so no event is lost
const needsNl = existsSync(eventsPath) && (() => {
  const b = readFileSync(eventsPath);
  return b.length > 0 && b[b.length - 1] !== 0x0a;
})();
if (changed) appendFileSync(eventsPath, (needsNl ? "\n" : "") + lines.join("\n") + "\n");
atomicWrite(statePath, JSON.stringify(now));
console.log(`snapshot ${new Date(ts * 1000).toISOString()}: ${Object.keys(now).length} holders, ${changed} changed`);
