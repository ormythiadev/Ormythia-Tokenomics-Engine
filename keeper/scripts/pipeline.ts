// Every-minute keeper pipeline. Run it once a minute (cron `* * * * *` or a systemd timer):
//   1. oracle   — record the PumpSwap price (after graduation); egg-price records the price the
//                 $5 eggs are sold at, every 5 minutes
//   2. buyback  — every 5th minute (SWAP_EVERY_MIN): swap ≤ 1% of the pool's effective SOL reserve
//                 for the token (after graduation; sized to stay inside the oracle band)
//   3. crank    — collect Pump creator fees → revenue PDA, split 50/40/5/5, ROUTE bought tokens
//                 (LP vault / weekly rewards / daily airdrop), release dev SOL on the 1st, etc.
//   4. lp       — every 5th minute: deposit LP SOL + tokens into PumpSwap and burn the LP; then, if
//                 the swap slot is still free (no buyback ran), rebalance surplus LP SOL (≤ 1% of pool).
//                 On-chain: ONE swap (buyback or rebalance) per 5 minutes, ≤ 1% of the pool's SOL.
//   5. balance  — log the keeper's SOL change (Helius backrun rebates − fees); sweep anything above
//                 KEEPER_SWEEP_ABOVE_SOL into the revenue PDA
// Each step is its own transaction (the program requires swaps/LP/routing to be alone in a tx),
// failures are isolated, and a lock file stops two runs from overlapping.
//
//   tk-run keeper pipeline.ts        (on the server; see HOSTING.md)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const dataDir = process.env.DATA_DIR ?? "data";
mkdirSync(dataDir, { recursive: true });
const lock = `${dataDir}/pipeline.lock`;

if (existsSync(lock)) {
  const startedAt = Number(readFileSync(lock, "utf8"));
  if (Date.now() - startedAt < 5 * 60_000) {
    console.log(`${new Date().toISOString()} previous run still active — skipping this minute`);
    process.exit(0);
  }
}
writeFileSync(lock, String(Date.now()));

// Buyback and LP (deposit + burn, or rebalance) run every SWAP_EVERY_MIN minutes (default 5; the
// program allows one swap per 295 s). The oracle samples and the fee crank still run every minute:
// the price guard needs one sample a minute.
const swapEvery = Number(process.env.SWAP_EVERY_MIN ?? "5");
const slotFile = `${dataDir}/swap-slot.json`;
const lastSlot = existsSync(slotFile) ? Number(JSON.parse(readFileSync(slotFile, "utf8")).at) : 0;
// Unpredictable timing: once the base interval has passed, each minute has a 1-in-3 chance to be the
// swap minute (forced after SWAP_EVERY_MIN + 4), so swaps can't be front-run on a fixed schedule.
const sinceSwap = Date.now() - lastSlot;
const swapDue =
  sinceSwap >= swapEvery * 60_000 - 20_000 &&
  (process.env.SWAP_RANDOMIZE === "off" || Math.random() < 1 / 3 || sinceSwap >= (swapEvery + 4) * 60_000 - 20_000);
if (swapDue) writeFileSync(slotFile, JSON.stringify({ at: Date.now() }));

const steps: [string, string[], Record<string, string>][] = [
  ["oracle", [here("./oracle.ts")], {}],
  ["egg-price", [here("./egg-price.ts")], {}],
  ...(swapDue ? ([["buyback", [here("./buyback.ts"), "--via", "pumpswap"], { BUYBACK_MAX_DEVIATION_BPS: process.env.BUYBACK_MAX_DEVIATION_BPS ?? "250" }]] as [string, string[], Record<string, string>][]) : []),
  ["crank", [here("./crank.ts")], {}],
  ...(swapDue ? ([["lp", [here("./lp.ts"), "--slippage-bps", "50"], { BUYBACK_MAX_DEVIATION_BPS: process.env.BUYBACK_MAX_DEVIATION_BPS ?? "250" }]] as [string, string[], Record<string, string>][]) : []),
  ["balance", [here("./keeper-balance.ts")], {}],
];
if (!swapDue) console.log(`${new Date().toISOString()} · buyback / lp wait for the next ${swapEvery}-minute slot`);

try {
  for (const [name, args, extraEnv] of steps) {
    const t0 = Date.now();
    try {
      const out = execFileSync("node", args, { env: { ...process.env, ...extraEnv }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 50_000 });
      const last = out.trim().split("\n").filter((l) => l && !/bindings/.test(l)).slice(-2).join(" | ");
      console.log(`${new Date().toISOString()} ✔ ${name} (${Date.now() - t0} ms) ${last}`);
    } catch (e: any) {
      const lines = `${e.stdout ?? ""}${e.stderr ?? ""}`
        .split("\n")
        .map((l: string) => l.trim())
        .filter((l: string) => l && !/bindings|^at |^\^|^\d+ \|/.test(l));
      // prefer the real error text ("Error: …" / "Error Message: …") over echoed source lines
      const best =
        lines.find((l: string) => /^(\w*Error)( Message)?:/.test(l)) ??
        lines.find((l: string) => /Error Message:|skipping|not graduated/i.test(l)) ??
        String(e.message);
      console.log(`${new Date().toISOString()} · ${name} skipped: ${best.replace(/^.*Error Message: /, "").slice(0, 160)}`);
    }
  }
} finally {
  rmSync(lock, { force: true });
}
