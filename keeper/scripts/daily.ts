// Daily website-connect airdrop (project TOKENS from the airdrop vault). Runs every hour on the
// publisher server (tokenomics-daily.timer, :20 past); each run:
//   1. publish — when the game website has a NEW signed connects feed (CONNECTS_FEED_URL) and the
//                on-chain cadence allows (one root per 20h): splits 100% of the airdrop vault's free
//                tokens across that day's connected holders, weighted by holding (min of the day's
//                time-weighted balance and the current balance) × streak bonus (+10%/day, max 7),
//                at least DAILY_MIN_HOLDING_TOKENS (1,000) held; uploads the data file
//                (PINATA_JWT or DATA_PUBLISH_DIR/DATA_PUBLIC_URL) and publishes the root.
//   2. push    — pays every daily root whose 4h veto window has passed (still unclaimed leaves).
// Wallets can also self-claim with their proof during the claim window; the bitmap prevents double pay.
//
//   node scripts/daily.ts [--dir data] [--connects <file|https url>] [--no-publish] [--no-push] [--dry-run]
// Env: TOKEN_MINT, CONNECTS_FEED_URL (+ FEED_HTTP_TOKEN), CONNECTS_FEED_SIGNER,
//      DAILY_MIN_HOLDING_TOKENS (default 1000 whole tokens; or DAILY_MIN_HOLDING_USD / DAILY_MIN_HOLDING raw),
//      DAILY_MAX_PER_WALLET_USD (per-wallet cap per day, $200 in publisher.env; no cap on the day's
//      total — a capped wallet's excess is re-spread over the others), EXCLUDE_FILE.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { buildDistribution, type DistributionFile } from "../src/merkle.ts";
import { pushClaims } from "../src/claims.ts";
import { uploadJson } from "../src/upload.ts";
import { loadFeed, verifyFeed, type ConnectRecord } from "../src/feeds.ts";
import { DEFAULT_DAILY, dailyPayouts } from "../src/daily.ts";
import { computeHolderStates } from "../src/scoring.ts";
import { acquireLock, readEvents, settlePending } from "../src/files.ts";
import { tokenUsd } from "../src/price.ts";
import { ata, connect, env, hexToBytes, KIND_DAILY, pdas, rewardExclusions, requireSquadsVault, tokenAmount, tokenProgramOf, toBN } from "../src/chain.ts";

const { values } = parseArgs({
  options: {
    dir: { type: "string", default: process.env.DATA_DIR ?? "data" },
    connects: { type: "string", default: process.env.CONNECTS_FEED_URL },
    "no-publish": { type: "boolean", default: false },
    "no-push": { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false }, // build the file, don't upload or publish
  },
});
const dir = values.dir!;
const outDir = `${dir}/daily`;
mkdirSync(outDir, { recursive: true });
if (!(await acquireLock(dir, "publisher.lock", 10 * 60))) {
  console.error("daily: another publisher job held the lock for 10 min — skipping this run (retried next hour)");
  process.exit(1);
}

const ctx = connect();
const { connection, signer, provider, tokenomics } = ctx;
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);
requireSquadsVault(connection);
const P = pdas(tokenomics.programId);
const now = Math.floor(Date.now() / 1000);
let failures = 0;
const rootOnChain = async (epoch: bigint) => {
  const a: any = await (tokenomics.account as any).distribution.fetchNullable(P.distribution(KIND_DAILY, epoch), "confirmed");
  return a ? Buffer.from(a.merkleRoot).toString("hex") : null;
};
const inFlight = await settlePending(outDir, rootOnChain);
const files = () =>
  readdirSync(outDir)
    .filter((f) => /^daily-\d+\.json$/.test(f))
    .sort((a, b) => Number(a.slice(6, -5)) - Number(b.slice(6, -5)));

// ── 1. publish a new day ──
if (!values["no-publish"]) {
  const config: any = await (tokenomics.account as any).config.fetch(P.config, "confirmed");
  const epoch = BigInt(config.lastEpoch[KIND_DAILY].toString()) + 1n;
  const last = Number(config.lastPublishedAt[KIND_DAILY]);
  const minGap = Number(config.params.minEpochInterval[KIND_DAILY]);
  const statePath = `${dir}/state.json`;
  if (inFlight) {
    console.log("daily: a publish from a previous run may still be landing — not publishing this run");
  } else if (!values.connects) {
    console.log("daily: CONNECTS_FEED_URL not set — airdrop publishing is off (claims are still pushed)");
  } else if (now < last + minGap) {
    console.log(`daily: #${epoch - 1n} was published ${((now - last) / 3600).toFixed(1)}h ago; next allowed in ${((last + minGap - now) / 3600).toFixed(1)}h`);
  } else if (!existsSync(statePath) || now - statSync(statePath).mtimeMs / 1000 > 30 * 60) {
    throw new Error(`holder snapshot is missing or older than 30 min (${statePath}) — is tokenomics-snapshot.timer running?`);
  } else {
    const raw: any = await loadFeed(values.connects, process.env.FEED_HTTP_TOKEN);
    const feedSigner = env("CONNECTS_FEED_SIGNER");
    const v = verifyFeed(raw, { source: "connects", expectedSigner: feedSigner, maxAgeSecs: 2 * 86_400 });
    if (v.payload.epochEnd - v.payload.epochStart > 26 * 3600) throw new Error("a connects feed covers one day");
    // never airdrop the same day twice: the feed must be newer than the last one published
    // (only files whose root is confirmed on-chain count — see settlePending)
    const prev = files().map((f) => JSON.parse(readFileSync(`${outDir}/${f}`, "utf8")).params?.connectsFeed ?? {});
    const prevEnd = prev.reduce((a: number, f: any) => Math.max(a, Number(f.epochEnd ?? 0)), 0);
    if (v.payload.epochEnd <= prevEnd || prev.some((f: any) => f.sha256 === v.digest)) {
      console.log(`daily: connects feed (day ending ${new Date(v.payload.epochEnd * 1000).toISOString()}) was already airdropped — waiting for the next one`);
    } else {
      const free = (await tokenAmount(connection, ata(P.airdrop, mint, tokenProgram))) - BigInt(config.airdropTokenCommitted.toString());
      const holdings: Record<string, string> = JSON.parse(readFileSync(statePath, "utf8"));
      // weight base: the wallet's time-weighted average balance over the feed's day (capped by its balance now)
      const day = computeHolderStates(readEvents(`${dir}/events.jsonl`), v.payload.epochStart, v.payload.epochEnd);
      const connects = (v.payload.records as ConnectRecord[]).map((c) => ({
        wallet: c.wallet,
        streakDays: c.streakDays,
        holding: BigInt(holdings[c.wallet] ?? "0"),
        dayTwab: day.get(c.wallet)?.twab ?? 0n,
      }));
      const decimals = (await connection.getTokenSupply(mint, "confirmed")).value.decimals;
      const minUsd = !process.env.DAILY_MIN_HOLDING_TOKENS && process.env.DAILY_MIN_HOLDING_USD;
      let usd: Awaited<ReturnType<typeof tokenUsd>> | null = null;
      if (process.env.DAILY_MAX_PER_WALLET_USD || minUsd)
        for (let i = 0; i < 4 && !usd; i++) usd = await tokenUsd(provider, tokenomics, mint).catch(async (e) => (i === 3 ? Promise.reject(e) : (await new Promise((r) => setTimeout(r, 20_000)), null)));
      const minHolding = minUsd && usd
        ? usd.usdToRaw(Number(process.env.DAILY_MIN_HOLDING_USD))
        : process.env.DAILY_MIN_HOLDING && !process.env.DAILY_MIN_HOLDING_TOKENS
          ? BigInt(process.env.DAILY_MIN_HOLDING)
          : BigInt(Math.round(Number(process.env.DAILY_MIN_HOLDING_TOKENS || "1000") * 10 ** decimals));
      if (minHolding <= 0n) throw new Error("the daily minimum holding must be > 0 (DAILY_MIN_HOLDING_TOKENS) — it is the airdrop's sybil floor");
      const params = {
        ...DEFAULT_DAILY,
        minHolding,
        maxPerWallet: usd && process.env.DAILY_MAX_PER_WALLET_USD ? usd.usdToRaw(Number(process.env.DAILY_MAX_PER_WALLET_USD)) : BigInt(env("DAILY_MAX_PER_WALLET", (2n ** 63n).toString())),
        excluded: rewardExclusions(P, mint, tokenProgram, process.env.EXCLUDE_FILE),
      };
      const payouts = free > 0n ? dailyPayouts(connects, free, params) : [];
      if (payouts.length === 0) {
        console.log(`daily: nothing to airdrop (free ${free} tokens, ${connects.length} connects, none eligible or vault empty)`);
      } else {
        const dist = buildDistribution(KIND_DAILY, epoch, payouts, {
          ...params,
          ...(usd ? { usdPerToken: usd.usdPerToken, solUsd: usd.solUsd, priceSource: usd.source } : {}),
          weighting: "min(day TWAB, current balance) x streak bonus",
          minHolding: params.minHolding.toString(),
          maxPerWallet: params.maxPerWallet.toString(),
          freeBalance: free.toString(),
          holdings: Object.fromEntries(connects.map((c) => [c.wallet, { holding: c.holding.toString(), dayTwab: c.dayTwab.toString() }])),
          // the exact signed feed used — anyone can re-verify it against the signer
          connectsFeed: { signer: feedSigner, sha256: v.digest, epochStart: v.payload.epochStart, epochEnd: v.payload.epochEnd, envelope: raw },
        });
        const name = `daily-${epoch}.json`;
        if (values["dry-run"]) {
          writeFileSync(`${dir}/${name}.dry-run`, JSON.stringify(dist, null, 2));
          console.log(`daily (dry run): ${payouts.length} wallets, ${dist.totalTokens}/${free} tokens → ${dir}/${name}.dry-run`);
        } else {
          // pending until the root is confirmed on-chain (a failed upload/publish must not count as done)
          const pending = `${outDir}/${name}.pending`;
          writeFileSync(pending, JSON.stringify(dist));
          const uri = await uploadJson(name, dist);
          await tokenomics.methods
            .publishDistribution(KIND_DAILY, toBN(epoch), dist.numLeaves, hexToBytes(dist.root), toBN(0n), toBN(BigInt(dist.totalTokens)), uri)
            .accountsPartial({
              publisher: signer.publicKey,
              distribution: P.distribution(KIND_DAILY, epoch),
              vault: P.airdrop,
              vaultToken: ata(P.airdrop, mint, tokenProgram),
              tokenMint: mint,
              tokenProgram,
            })
            .rpc();
          renameSync(pending, `${outDir}/${name}`);
          console.log(`daily #${epoch}: ${payouts.length} wallets, ${dist.totalTokens} of ${free} free tokens (claims open in ${Number(config.params.challengePeriod[KIND_DAILY]) / 3600}h) → ${uri}`);
        }
      }
    }
  }
}

// ── 2. push: pay daily roots whose veto window has passed ──
if (!values["no-push"]) {
  for (const f of files().slice(-40)) {
    const dist: DistributionFile = JSON.parse(readFileSync(`${outDir}/${f}`, "utf8"));
    const acct: any = await (tokenomics.account as any).distribution.fetchNullable(P.distribution(KIND_DAILY, BigInt(dist.epoch)), "confirmed");
    if (!acct || acct.numClaimed >= acct.numLeaves) continue; // closed / revoked / fully paid
    if (Number(acct.claimsOpenAt) > Math.floor(Date.now() / 1000)) continue; // still in its veto window
    if (Buffer.from(acct.merkleRoot).toString("hex") !== dist.root) {
      console.error(`daily #${dist.epoch}: local file does not match the on-chain root — not pushing`);
      failures++;
      continue;
    }
    const r = await pushClaims(ctx, dist, mint, tokenProgram);
    failures += r.failed;
    console.log(`daily #${dist.epoch}: pushed ${r.paid}/${r.unclaimed} unpaid leaves${r.failed ? `, ${r.failed} failed (retried next run)` : ""}`);
  }
}
if (failures) process.exitCode = 1;
