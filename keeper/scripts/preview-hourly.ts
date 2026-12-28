// What would the last full hour pay with a pretend budget? Uses the publisher's own balance history
// and the same scoring as hourly.ts, and pays, publishes and writes nothing: no keypair, no RPC.
// For checking a personal lock (locks.json) while the vault is too empty for a real payout.
//   node scripts/preview-hourly.ts [--sol 1] [--min-tokens 0] [--wallet <address>] [--dir data]
// The real run also applies the USD minimum (MIN_TWAB_USD); pass it here as --min-tokens.
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { env, pdas, rewardExclusions } from "../src/chain.ts";
import { readEvents } from "../src/files.ts";
import { creditLocks, personalLocks } from "../src/locks.ts";
import { computeHolderStates, DEFAULT_HOURLY, hourlyPayouts } from "../src/scoring.ts";

const { values } = parseArgs({
  options: {
    sol: { type: "string", default: "1" },
    "min-tokens": { type: "string", default: "0" },
    wallet: { type: "string" },
    dir: { type: "string", default: process.env.DATA_DIR ?? "data" },
  },
});
const sol = Number(values.sol);
const minTokens = Number(values["min-tokens"]);
if (!(sol > 0) || !(minTokens >= 0)) throw new Error("--sol must be above 0 and --min-tokens 0 or more");
const path = `${values.dir}/events.jsonl`;
if (!existsSync(path)) throw new Error(`no balance history at ${path} (run this on the publisher server)`);
const raw = readEvents(path);
const locks = personalLocks();
const programId = new PublicKey(JSON.parse(readFileSync(new URL("../../idls/buyback_splitter.json", import.meta.url), "utf8")).address);
const excluded = rewardExclusions(pdas(programId), new PublicKey(env("TOKEN_MINT")), TOKEN_2022_PROGRAM_ID, process.env.EXCLUDE_FILE);
const end = Math.floor(Date.now() / 3_600_000) * 3600;
const params = { ...DEFAULT_HOURLY, minSolPayout: 1n, epochStart: end - 3600, epochEnd: end, minTwab: BigInt(Math.round(minTokens * 1e6)), excluded };
const events = creditLocks(raw, locks);
const { scored, payouts } = hourlyPayouts(events, params, BigInt(Math.round(sol * 1e9)));
const paid = new Map(payouts.map((p) => [p.claimant, Number(p.sol) / 1e9]));
const own = computeHolderStates(raw, end - 3600, end); // what sits in the wallet itself
const tokens = (v: bigint | undefined) => (Number(v ?? 0n) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 0 });

console.log(`PREVIEW of the hour ending ${new Date(end * 1000).toISOString()} with a pretend ${sol} SOL. Nothing is paid.`);
console.log(`${scored.length} wallets would earn; ${locks.length} personal lock(s) listed\n`);
const show = new Set([...(values.wallet ? [values.wallet] : []), ...locks.map((l) => l.wallet)]);
for (const w of show.size ? show : scored.slice(0, 5).map((s) => s.wallet)) {
  const s = scored.find((x) => x.wallet === w);
  console.log(w);
  console.log(`  in the wallet ${tokens(own.get(w)?.endBalance)}, counted ${tokens(s?.endBalance)} tokens`);
  console.log(s ? `  held ${s.ageDays.toFixed(1)} days (x${s.ageWeight}), share ${(s.share * 100).toFixed(2)} %, would get ${(paid.get(w) ?? 0).toFixed(6)} SOL` : "  earns nothing this hour");
}
let bad = 0;
for (const l of locks) {
  const none = !paid.has(l.lock);
  if (!none) bad++;
  console.log(`lock ${l.lock}: ${tokens(own.get(l.lock)?.endBalance)} tokens in it, ${none ? "gets no SOL itself (right)" : "WOULD BE PAID (wrong)"}`);
}
const leaked = excluded.filter((a) => paid.has(a));
console.log(leaked.length ? `WRONG: ${leaked.length} pool or vault address(es) would be paid` : "pools and project vaults: no SOL (right)");
if (bad || leaked.length) process.exit(1);
