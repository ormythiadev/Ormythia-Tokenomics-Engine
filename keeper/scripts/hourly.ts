// Hourly holder rewards (SOL from the rewards vault). Runs every hour on the publisher server
// (tokenomics-hourly.timer), a few minutes after the hour:
//   1. publish — score the hour that just ended (TWAB × age bracket, see src/scoring.ts), build the
//                merkle tree, upload the data file (PINATA_JWT or DATA_PUBLISH_DIR/DATA_PUBLIC_URL),
//                and publish the root. Claims open 1h later.
//   2. push    — pay every hourly root whose 1h veto window has passed (still unclaimed leaves).
// Amounts below HOURLY_MIN_SOL carry over to later hours (data/hourly-carry.json). The carry is
// crash-safe: it moves on only once the hour's root is confirmed on-chain, it is saved even for an
// hour that pays nobody, and each hour is applied exactly once.
// Gas self-balancing: each root also tops the keeper and publisher wallets back up toward
// KEEPER_TARGET_SOL (2) / PUBLISHER_TARGET_SOL (0.5), at most BOT_TOPUP_MAX_SOL (0.05) each per
// hour, from the same SOL — listed in the data file, capped by the watchdog. BOT_TOPUP=off disables.
// (The keeper also sweeps anything above KEEPER_SWEEP_ABOVE_SOL back into revenue.)
//
//   node scripts/hourly.ts [--dir data] [--no-publish] [--no-push]
// Env: TOKEN_MINT, HOURLY_SOL_BPS (share of the vault's free SOL paid per hour; default 7500, the
//      on-chain cap), HOURLY_MIN_SOL (default 0.001), MIN_TWAB_USD or MIN_TWAB, EXCLUDE_FILE.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { buildDistribution, type DistributionFile } from "../src/merkle.ts";
import { pushClaims } from "../src/claims.ts";
import { uploadJson } from "../src/upload.ts";
import { tokenUsd } from "../src/price.ts";
import { DEFAULT_HOURLY, hourlyPayouts } from "../src/scoring.ts";
import { acquireLock, atomicWrite, readEvents, settlePending } from "../src/files.ts";
import {
  ata, connect, env, hexToBytes, KIND_HOURLY, pdas, rewardExclusions, requireSquadsVault, spendableLamports, tokenProgramOf, toBN,
} from "../src/chain.ts";
import { creditLocks, personalLocks } from "../src/locks.ts";

const { values } = parseArgs({
  options: {
    dir: { type: "string", default: process.env.DATA_DIR ?? "data" },
    "no-publish": { type: "boolean", default: false },
    "no-push": { type: "boolean", default: false },
  },
});
const dir = values.dir!;
const outDir = `${dir}/hourly`;
mkdirSync(outDir, { recursive: true });
const carryPath = `${dir}/hourly-carry.json`;
const carryPending = `${carryPath}.pending`;
if (!(await acquireLock(dir, "publisher.lock", 25 * 60))) {
  console.error("hourly: another publisher job held the lock for 25 min — this hour is NOT published (check for a stuck job)");
  process.exit(1); // non-zero → OnFailure alert
}

const ctx = connect();
const { connection, signer, tokenomics, provider } = ctx;
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);
requireSquadsVault(connection);
const P = pdas(tokenomics.programId);
const now = Math.floor(Date.now() / 1000);
let failures = 0;
const rootOnChain = async (epoch: bigint) => {
  const a: any = await (tokenomics.account as any).distribution.fetchNullable(P.distribution(KIND_HOURLY, epoch), "confirmed");
  return a ? Buffer.from(a.merkleRoot).toString("hex") : null;
};

// ── crash recovery: data files and carry written for a publish that may or may not have landed ──
const inFlight = await settlePending(outDir, rootOnChain);
// carry: what each wallet is owed; accrued / emptyHours: what built up in hours that paid nobody since
// the last root (the next root lists them so the watchdog can bound them)
type CarryState = { hourEnd: number; epoch?: string; root?: string; carry: Record<string, string>; accrued?: Record<string, string>; emptyHours?: number };
if (existsSync(carryPending) && !inFlight) {
  const p: CarryState = JSON.parse(readFileSync(carryPending, "utf8"));
  if (p.epoch && p.root && (await rootOnChain(BigInt(p.epoch))) === p.root) {
    renameSync(carryPending, carryPath);
    console.log(`hourly: recovered the carry-over for #${p.epoch} (its root landed before the last run stopped)`);
  } else rmSync(carryPending, { force: true });
}
const loadCarry = (): CarryState => {
  if (!existsSync(carryPath)) return { hourEnd: 0, carry: {} };
  const j = JSON.parse(readFileSync(carryPath, "utf8"));
  return typeof j.hourEnd === "number" ? j : { hourEnd: 0, carry: j }; // legacy: a plain wallet → amount map
};

// ── 1. publish the hour that just ended ──
if (!values["no-publish"] && inFlight) {
  console.log("hourly: a publish from a previous run may still be landing — not publishing this run");
} else if (!values["no-publish"]) {
  const end = Math.floor(now / 3600) * 3600;
  let config: any = await (tokenomics.account as any).config.fetch(P.config, "confirmed");
  // A late root last hour (e.g. after waiting for the lock) can make the on-chain 55-min cadence
  // block this hour's publish. Wait it out (≤ 30 min) instead of silently skipping the hour.
  {
    const ready = Number(config.lastPublishedAt[KIND_HOURLY]) + Number(config.params.minEpochInterval[KIND_HOURLY]) + 5;
    const wait = ready - Math.floor(Date.now() / 1000);
    if (wait > 0 && loadCarry().hourEnd < end) {
      if (wait > 30 * 60) throw new Error(`hourly: the on-chain cadence blocks publishing for another ${Math.round(wait / 60)} min — this hour can't be published`);
      console.log(`hourly: waiting ${wait}s for the on-chain cadence (last root was late)`);
      await new Promise((r) => setTimeout(r, wait * 1000));
      config = await (tokenomics.account as any).config.fetch(P.config, "confirmed");
    }
  }
  const nowP = Math.floor(Date.now() / 1000);
  const epoch = BigInt(config.lastEpoch[KIND_HOURLY].toString()) + 1n;
  const last = Number(config.lastPublishedAt[KIND_HOURLY]);
  const minGap = Number(config.params.minEpochInterval[KIND_HOURLY]);
  const statePath = `${dir}/state.json`;
  const carryState = loadCarry();
  if (carryState.hourEnd >= end) {
    console.log(`hourly: this hour was already processed (last root #${epoch - 1n})`);
  } else if (nowP < last + minGap) {
    throw new Error(`hourly: on-chain cadence still blocks publishing (last root ${nowP - last}s ago) — this hour is NOT published`);
  } else if (!existsSync(statePath) || nowP - statSync(statePath).mtimeMs / 1000 > 30 * 60) {
    // TWAB needs fresh balances: snapshot.ts runs every 10 minutes
    throw new Error(`holder snapshot is missing or older than 30 min (${statePath}) — is tokenomics-snapshot.timer running?`);
  } else {
    const free = (await spendableLamports(connection, P.rewards)) - BigInt(config.rewardsSolCommitted.toString());
    const bps = BigInt(process.env.HOURLY_SOL_BPS ?? "7500");
    const budget = free > 0n ? (free * bps) / 10_000n : 0n;

    let minTwab = BigInt(process.env.MIN_TWAB ?? "0");
    let priceInfo: Record<string, unknown> = {};
    if (process.env.MIN_TWAB_USD) {
      // the Pyth SOL/USD feed must be fresh; retry a few times rather than lose the hour
      let u: Awaited<ReturnType<typeof tokenUsd>> | undefined;
      for (let i = 0; i < 4 && !u; i++) u = await tokenUsd(provider, tokenomics, mint).catch(async (e) => (i === 3 ? Promise.reject(e) : (await new Promise((r) => setTimeout(r, 20_000)), undefined)));
      if (!u) throw new Error("no token price");
      minTwab = u.usdToRaw(Number(process.env.MIN_TWAB_USD));
      priceInfo = { minTwabUsd: Number(process.env.MIN_TWAB_USD), usdPerToken: u.usdPerToken, solUsd: u.solUsd, priceSource: u.source };
    }
    // ── bot gas top-ups (taken from the hour's budget before holders) ──
    const sol = (v: string | undefined, d: string) => BigInt(Math.round(Number(v ?? d) * 1e9));
    const capTop = sol(process.env.BOT_TOPUP_MAX_SOL, "0.05");
    const bots: [string, PublicKey, bigint][] = [
      ["keeper", config.keeper, sol(process.env.KEEPER_TARGET_SOL, "2")],
      ["publisher", signer.publicKey, sol(process.env.PUBLISHER_TARGET_SOL, "0.5")],
    ].filter(([, k], i, all) => !(k as PublicKey).equals(PublicKey.default) && all.findIndex(([, o]) => (o as PublicKey).equals(k as PublicKey)) === i) as [string, PublicKey, bigint][]; // one leaf per wallet; a disabled role gets nothing
    // top-ups already published but not yet paid out (their roots are still in the veto window)
    const pendingTop = new Map<string, bigint>();
    for (const f of readdirSync(outDir).filter((f) => /^hourly-\d+\.json$/.test(f))) {
      const prev: any = JSON.parse(readFileSync(`${outDir}/${f}`, "utf8"));
      if (Number(prev.epoch) < Number(epoch) - 3 || !prev.params?.botTopUps) continue;
      const a: any = await (tokenomics.account as any).distribution.fetchNullable(P.distribution(KIND_HOURLY, BigInt(prev.epoch)), "confirmed");
      if (!a || Number(a.claimsOpenAt) <= nowP) continue; // revoked/closed, or claimable (pushed in step 2)
      for (const [w, v] of Object.entries(prev.params.botTopUps as Record<string, string>)) pendingTop.set(w, (pendingTop.get(w) ?? 0n) + BigInt(v));
    }
    const topUps: { claimant: string; sol: bigint; tokens: bigint }[] = [];
    let topBudget = budget;
    if (process.env.BOT_TOPUP !== "off") {
      for (const [, key, target] of bots) {
        const have = BigInt(await connection.getBalance(key, "confirmed")) + (pendingTop.get(key.toBase58()) ?? 0n);
        let amt = target > have ? target - have : 0n;
        if (amt > capTop) amt = capTop;
        if (amt > topBudget) amt = topBudget;
        if (amt >= 100_000n) {
          topUps.push({ claimant: key.toBase58(), sol: amt, tokens: 0n });
          topBudget -= amt;
        }
      }
    }
    const params = {
      ...DEFAULT_HOURLY,
      minSolPayout: BigInt(Math.round(Number(process.env.HOURLY_MIN_SOL ?? "0.001") * 1e9)),
      epochStart: end - 3600,
      epochEnd: end,
      minTwab,
      excluded: [...rewardExclusions(P, mint, tokenProgram, process.env.EXCLUDE_FILE), ...bots.map(([, k]) => k.toBase58())],
    };
    const locks = personalLocks(); // tokens in these locks count for the wallet that locked them
    const events = creditLocks(readEvents(`${dir}/events.jsonl`), locks);
    const carryIn = new Map<string, bigint>(Object.entries(carryState.carry).map(([k, v]) => [k, BigInt(v)]));
    const { scored, payouts: holderPayouts, carry } = hourlyPayouts(events, params, topBudget, carryIn);
    const carryOut = Object.fromEntries([...carry].map(([k, v]) => [k, v.toString()]));
    const payouts = [...topUps, ...holderPayouts];
    if (payouts.length === 0) {
      // nothing to publish, but the hour still counts: save what accrued so small holders build up
      const accrued = { ...(carryState.accrued ?? {}) };
      for (const [w, v] of carry) {
        const add = v - (carryIn.get(w) ?? 0n);
        if (add > 0n) accrued[w] = (BigInt(accrued[w] ?? "0") + add).toString();
      }
      const accruedThisHour = [...carry].some(([w, v]) => v > (carryIn.get(w) ?? 0n));
      atomicWrite(carryPath, JSON.stringify({ hourEnd: end, epoch: carryState.epoch, carry: carryOut, accrued, emptyHours: (carryState.emptyHours ?? 0) + (accruedThisHour ? 1 : 0) } satisfies CarryState));
      console.log(`hourly: nothing to pay this hour (budget ${budget} lamports, ${scored.length} eligible holders, ${carry.size} carrying over)`);
    } else {
      const dist = buildDistribution(KIND_HOURLY, epoch, payouts, {
        ...params,
        ...priceInfo,
        ...(locks.length ? { locks } : {}),
        hourlySolBps: Number(bps),
        budget: budget.toString(),
        // gas top-ups for the bots (capped at BOT_TOPUP_MAX_SOL each; the watchdog checks the cap)
        botTopUps: Object.fromEntries(topUps.map((t) => [t.claimant, t.sol.toString()])),
        botTopUpMax: capTop.toString(),
        minTwab: params.minTwab.toString(),
        minSolPayout: params.minSolPayout.toString(),
        // chained: carriedIn must equal the previous root's carriedOut (the watchdog checks this)
        // chains from the previous root; if the carry file was lost, the carry is empty and still
        // points at epoch − 1 (the watchdog checks the chain)
        carriedFromEpoch: carryState.epoch ?? (epoch > 1n ? (epoch - 1n).toString() : null),
        carriedIn: Object.fromEntries([...carryIn].map(([k, v]) => [k, v.toString()])),
        accruedSinceLastRoot: carryState.accrued ?? {},
        emptyHours: carryState.emptyHours ?? 0,
        carriedOut: carryOut,
        scores: scored.map((s) => ({ ...s, twab: s.twab.toString(), endBalance: s.endBalance.toString() })),
      });
      const name = `hourly-${epoch}.json`;
      // data file + carry stay "pending" until the root is confirmed on-chain
      writeFileSync(`${outDir}/${name}.pending`, JSON.stringify(dist));
      atomicWrite(carryPending, JSON.stringify({ hourEnd: end, epoch: epoch.toString(), root: dist.root, carry: carryOut } satisfies CarryState));
      const uri = await uploadJson(name, dist);
      await tokenomics.methods
        .publishDistribution(KIND_HOURLY, toBN(epoch), dist.numLeaves, hexToBytes(dist.root), toBN(BigInt(dist.totalSol)), toBN(0n), uri)
        .accountsPartial({
          publisher: signer.publicKey,
          distribution: P.distribution(KIND_HOURLY, epoch),
          vault: P.rewards,
          vaultToken: ata(P.rewards, mint, tokenProgram),
          tokenMint: mint,
          tokenProgram,
        })
        .rpc();
      renameSync(`${outDir}/${name}.pending`, `${outDir}/${name}`);
      renameSync(carryPending, carryPath);
      const topSol = topUps.reduce((a, t) => a + t.sol, 0n);
      console.log(`hourly #${epoch}: ${holderPayouts.length} holders, ${Number(BigInt(dist.totalSol) - topSol) / 1e9} SOL${topSol ? ` + ${Number(topSol) / 1e9} SOL bot gas top-up` : ""} (budget ${Number(budget) / 1e9}), ${carry.size} carrying over → ${uri}`);
    }
  }
}

// ── 2. push: pay hourly roots whose veto window has passed ──
if (!values["no-push"]) {
  const files = readdirSync(outDir).filter((f) => /^hourly-\d+\.json$/.test(f)).sort((a, b) => Number(a.slice(7, -5)) - Number(b.slice(7, -5)));
  for (const f of files.slice(-96)) {
    const dist: DistributionFile = JSON.parse(readFileSync(`${outDir}/${f}`, "utf8"));
    const acct: any = await (tokenomics.account as any).distribution.fetchNullable(P.distribution(KIND_HOURLY, BigInt(dist.epoch)), "confirmed");
    if (!acct || acct.numClaimed >= acct.numLeaves) continue; // closed / revoked / fully paid
    if (Number(acct.claimsOpenAt) > Math.floor(Date.now() / 1000)) continue; // still in its veto window
    if (Buffer.from(acct.merkleRoot).toString("hex") !== dist.root) {
      console.error(`hourly #${dist.epoch}: local file does not match the on-chain root — not pushing`);
      failures++;
      continue;
    }
    const r = await pushClaims(ctx, dist, mint, tokenProgram);
    failures += r.failed;
    console.log(`hourly #${dist.epoch}: pushed ${r.paid}/${r.unclaimed} unpaid leaves${r.failed ? `, ${r.failed} failed (retried next hour)` : ""}`);
  }
}
if (failures) process.exitCode = 1;
