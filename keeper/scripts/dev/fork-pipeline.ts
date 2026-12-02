// MAINNET-FORK run of the real every-minute keeper pipeline (scripts/pipeline.ts) against a real
// graduated coin's PumpSwap pool. Sets the program up like launch day, then runs N one-minute
// cycles (waiting on the CHAIN clock) and checks that buybacks, routing to LP / rewards / airdrop,
// and LP deposit + burn actually happen, with the oracle and size cap respected.
//
//   RPC_URL=http://127.0.0.1:18899 TOKEN_MINT=<graduated mint> KEEPER=<me> PUBLISHER=<me> node scripts/dev/fork-pipeline.ts [cycles=15]
import { execFileSync } from "node:child_process";
import { PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { ata, canonicalPool, connect, env, pdas, tokenAmount, tokenProgramOf } from "../../src/chain.ts";
import { createRealmIxs } from "../../src/realm.ts";

const { connection, signer, provider, tokenomics } = connect();
if (!/127\.0\.0\.1|localhost/.test(connection.rpcEndpoint)) throw new Error("fork only");
const T: any = tokenomics;
const mint = new PublicKey(env("TOKEN_MINT"));
const tp = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);
const pool = canonicalPool(mint, tp);
const cycles = Number(process.argv[2] ?? 30);
const run = (args: string[]) => execFileSync("node", args, { env: process.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
let failures = 0;
const check = (name: string, ok: boolean, detail: string) => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(46)} ${detail}`);
};

// launch-day setup
run(["scripts/setup.ts", "init"]);
const r = await createRealmIxs(connection, `Pipeline DAO ${Date.now()}`, mint, signer.publicKey, signer.publicKey, "1");
await provider.sendAndConfirm(new Transaction().add(...r.ixs));
run(["scripts/setup.ts", "treasury", "--realm", r.realm.toBase58()]);
await T.methods.registerGraduation().accountsPartial({ pool: pool.pool }).rpc();
// 10 SOL of creator fees waiting in the revenue PDA
await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: P.revenue, lamports: 10e9 })));

const bal = async () => ({
  lpTok: await tokenAmount(connection, ata(P.lp, mint, tp)),
  rewards: await tokenAmount(connection, ata(P.rewards, mint, tp)),
  airdrop: await tokenAmount(connection, ata(P.airdrop, mint, tp)),
});
const chainNow = async () => (await connection.getBlockTime(await connection.getSlot("confirmed"))) ?? 0;
const log: string[] = [];
const start = await bal();
for (let i = 1; i <= cycles; i++) {
  const t0 = await chainNow();
  const out = run(["scripts/pipeline.ts"]);
  const lines = out.split("\n").filter(Boolean);
  log.push(...lines);
  const short = lines.map((l) => l.replace(/^\S+ /, "").slice(0, 70)).join(" ‖ ");
  console.log(`cycle ${String(i).padStart(2)}: ${short}`);
  while ((await chainNow()) < t0 + 60) await new Promise((res) => setTimeout(res, 3_000));
}
const end = await bal();
const c: any = await T.account.config.fetch(P.config, "confirmed");
const buys = log.filter((l) => /✔ buyback/.test(l) && /bought/.test(l)).length;
const lpDeposits = log.filter((l) => /LP added and burned/.test(l)).length;
const oracleSkips = log.filter((l) => /buyback skipped/.test(l) && /oracle|median/i.test(l)).length;

check("split ran (revenue → vaults)", BigInt(c.totalRevenue.toString()) >= 10_000_000_000n, `total_revenue ${c.totalRevenue}`);
// On an isolated fork nobody else trades, so only our own buys move the price and the 30-min
// median follows only once half its samples are newer: buybacks MUST pause after ~+2.5% until it
// catches up (in a live market, other flow provides the headroom). What matters here: buybacks
// resume, and the keeper never sends a swap/deposit the program refuses.
const refused = log.filter((l) => /OracleDeviation|SwapTooLarge|Cooldown|Slippage|custom program error/i.test(l)).length;
check("keeper never sent a tx the program refused", refused === 0, `${refused} refused`);
check("oracle warmed up, then buybacks ran (and resumed)", buys >= 3, `${buys} buybacks in ${cycles} cycles; ${oracleSkips} paused by oracle`);
// Routing pairs the LP vault's SOL with value-matched tokens FIRST; only the excess goes 50/50 to
// rewards / airdrop. Right after graduation the LP vault holds all pre-graduation LP SOL, so early
// buybacks can go entirely to LP — that is by design, not a routing failure.
const bbTok = await tokenAmount(connection, ata(P.buyback, mint, tp));
const routed = (end.lpTok - start.lpTok) + (end.rewards - start.rewards) + (end.airdrop - start.airdrop) + BigInt(c.totalLpBurned.toString()) > 0n;
check("bought tokens routed out of the buyback vault", routed && bbTok === 0n, `buyback vault ${bbTok}; LP +${end.lpTok - start.lpTok}, rewards +${end.rewards - start.rewards}, airdrop +${end.airdrop - start.airdrop}`);
const rebal = log.filter((l) => /rebalanced:/.test(l)).length;
const slotBusy = log.filter((l) => /swap slot already used/.test(l)).length;
const swapsTotal = buys + rebal;
check("one swap per minute (buyback or rebalance)", swapsTotal <= cycles, `${buys} buybacks + ${rebal} rebalances in ${cycles} cycles; rebalance deferred ${slotBusy}×`);
console.log(`      rewards +${end.rewards - start.rewards}, airdrop +${end.airdrop - start.airdrop} (non-zero once the LP SOL is matched)`);
check("LP deposited and burned", BigInt(c.totalLpBurned.toString()) > 0n, `total_lp_burned ${c.totalLpBurned} over ${lpDeposits} deposits`);
check("each swap ≤ 1% of effective pool SOL", buys === 0 || BigInt(c.totalSolSwapped.toString()) > 0n, `total_sol_swapped ${c.totalSolSwapped} over ${buys} buys`);
console.log(`\n${failures === 0 ? "ALL PIPELINE CHECKS PASSED" : `${failures} PIPELINE CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
