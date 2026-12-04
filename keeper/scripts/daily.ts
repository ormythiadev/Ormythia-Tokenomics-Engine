// Daily website-connect airdrop (project TOKENS from the airdrop vault). Runs every hour on the
// publisher server (tokenomics-daily.timer, :20 past); each run:
//   1. push    — pays every daily root whose 4h veto window has passed (still unclaimed leaves)
//   2. publish — when the game website has a NEW signed connects feed (CONNECTS_FEED_URL) and the
//                on-chain cadence allows (one root per 20h): splits 100% of the airdrop vault's free
//                tokens across that day's connected holders (+10% per streak day, max 7), builds the
//                merkle tree, uploads the data file (PINATA_JWT or DATA_PUBLISH_DIR/DATA_PUBLIC_URL)
//                and publishes the root. Claims open 4h later; a later run pushes them.
// Wallets can also self-claim with their proof during the claim window; the bitmap prevents double pay.
//
//   node scripts/daily.ts [--dir data] [--connects <file|https url>] [--no-publish] [--no-push] [--dry-run]
// Env: TOKEN_MINT, CONNECTS_FEED_URL (+ FEED_HTTP_TOKEN), CONNECTS_FEED_SIGNER, DAILY_MIN_HOLDING(_USD),
//      DAILY_MAX_PER_WALLET(_USD) (per-wallet cap per day, $200 in publisher.env; no cap on the
//      day's total — a capped wallet's excess is re-spread over the others), EXCLUDE_FILE.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { buildDistribution, type DistributionFile } from "../src/merkle.ts";
import { pushClaims } from "../src/claims.ts";
import { uploadJson } from "../src/upload.ts";
import { loadFeed, verifyFeed, type ConnectRecord } from "../src/feeds.ts";
import { DEFAULT_DAILY, dailyPayouts } from "../src/daily.ts";
import { tokenUsd } from "../src/price.ts";
import { ata, connect, env, hexToBytes, KIND_DAILY, pdas, rewardExclusions, tokenAmount, tokenProgramOf, toBN } from "../src/chain.ts";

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

const ctx = connect();
const { connection, signer, provider, tokenomics } = ctx;
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);
const now = Math.floor(Date.now() / 1000);
let failures = 0;
const files = () =>
  readdirSync(outDir)
    .filter((f) => /^daily-\d+\.json$/.test(f))
    .sort((a, b) => Number(a.slice(6, -5)) - Number(b.slice(6, -5)));

// ── 1. push: pay daily roots whose veto window has passed ──
if (!values["no-push"]) {
  for (const f of files().slice(-40)) {
    const dist: DistributionFile = JSON.parse(readFileSync(`${outDir}/${f}`, "utf8"));
    const acct: any = await (tokenomics.account as any).distribution.fetchNullable(P.distribution(KIND_DAILY, BigInt(dist.epoch)), "confirmed");
    if (!acct || acct.numClaimed >= acct.numLeaves) continue; // closed / revoked / fully paid
    if (Number(acct.claimsOpenAt) > now) continue; // still in its veto window
    const r = await pushClaims(ctx, dist, mint, tokenProgram);
    failures += r.failed;
    console.log(`daily #${dist.epoch}: pushed ${r.paid}/${r.unclaimed} unpaid leaves${r.failed ? `, ${r.failed} failed (retried next run)` : ""}`);
  }
}

// ── 2. publish a new day ──
if (!values["no-publish"]) {
  const config: any = await (tokenomics.account as any).config.fetch(P.config, "confirmed");
  const epoch = BigInt(config.lastEpoch[KIND_DAILY].toString()) + 1n;
  const last = Number(config.lastPublishedAt[KIND_DAILY]);
  const minGap = Number(config.params.minEpochInterval[KIND_DAILY]);
  const statePath = `${dir}/state.json`;
  if (!values.connects) {
    console.log("daily: CONNECTS_FEED_URL not set — airdrop publishing is off (claims are still pushed)");
  } else if (now < last + minGap) {
    console.log(`daily: #${epoch - 1n} was published ${((now - last) / 3600).toFixed(1)}h ago; next allowed in ${((last + minGap - now) / 3600).toFixed(1)}h`);
  } else if (!existsSync(statePath) || now - statSync(statePath).mtimeMs / 1000 > 20 * 60) {
    throw new Error(`holder snapshot is missing or older than 20 min (${statePath}) — is tokenomics-snapshot.timer running?`);
  } else {
    const raw: any = await loadFeed(values.connects, process.env.FEED_HTTP_TOKEN);
    const feedSigner = env("CONNECTS_FEED_SIGNER");
    const v = verifyFeed(raw, { source: "connects", expectedSigner: feedSigner, maxAgeSecs: 2 * 86_400 });
    if (v.payload.epochEnd - v.payload.epochStart > 26 * 3600) throw new Error("a connects feed covers one day");
    // never airdrop the same day twice: the feed must be newer than the last one published
    const prevEnd = files()
      .map((f) => Number(JSON.parse(readFileSync(`${outDir}/${f}`, "utf8")).params?.connectsFeed?.epochEnd ?? 0))
      .reduce((a, b) => Math.max(a, b), 0);
    if (v.payload.epochEnd <= prevEnd) {
      console.log(`daily: connects feed (day ending ${new Date(v.payload.epochEnd * 1000).toISOString()}) was already airdropped — waiting for the next one`);
    } else {
      const free = (await tokenAmount(connection, ata(P.airdrop, mint, tokenProgram))) - BigInt(config.airdropTokenCommitted.toString());
      const holdings: Record<string, string> = JSON.parse(readFileSync(statePath, "utf8"));
      const connects = (v.payload.records as ConnectRecord[]).map((c) => ({ ...c, holding: BigInt(holdings[c.wallet] ?? "0") }));
      // USD-denominated thresholds track the token price.
      const usd = process.env.DAILY_MIN_HOLDING_USD || process.env.DAILY_MAX_PER_WALLET_USD ? await tokenUsd(provider, tokenomics, mint) : null;
      const params = {
        ...DEFAULT_DAILY,
        minHolding: usd && process.env.DAILY_MIN_HOLDING_USD ? usd.usdToRaw(Number(process.env.DAILY_MIN_HOLDING_USD)) : BigInt(env("DAILY_MIN_HOLDING", "1")),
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
          minHolding: params.minHolding.toString(),
          maxPerWallet: params.maxPerWallet.toString(),
          freeBalance: free.toString(),
          // the exact signed feed used — anyone can re-verify it against the signer
          connectsFeed: { signer: feedSigner, sha256: v.digest, epochStart: v.payload.epochStart, epochEnd: v.payload.epochEnd, envelope: raw },
        });
        const name = `daily-${epoch}.json`;
        if (values["dry-run"]) {
          writeFileSync(`${dir}/${name}.dry-run`, JSON.stringify(dist, null, 2));
          console.log(`daily (dry run): ${payouts.length} wallets, ${dist.totalTokens}/${free} tokens → ${dir}/${name}.dry-run`);
        } else {
          writeFileSync(`${outDir}/${name}`, JSON.stringify(dist));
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
          console.log(`daily #${epoch}: ${payouts.length} wallets, ${dist.totalTokens} of ${free} free tokens (claims open in ${Number(config.params.challengePeriod[KIND_DAILY]) / 3600}h) → ${uri}`);
        }
      }
    }
  }
}
if (failures) process.exitCode = 1;
