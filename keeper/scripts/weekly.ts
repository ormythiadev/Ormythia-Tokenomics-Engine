// Weekly game rewards: project TOKENS from the rewards vault, split by game points only.
// Points come from the signed game feed (FEEDS.md): linked wallets only, verified against the
// pinned GAME_FEED_SIGNER. Holding the token is not required. (Holder SOL is paid hourly by
// hourly.ts.) Run by hand once the game's weekly payouts are live; until then the tokens just
// accumulate in the rewards vault. Each root may distribute up to 100% of the free tokens.
//
//   node scripts/weekly.ts --game-feed <file|https url> [--token-bps 10000] [--exclude data/exclude.json]
//        → writes data/weekly/weekly-<epoch>.draft.json for review (nothing is published)
//   node scripts/weekly.ts --game-feed … --publish --auto-upload     (PINATA_JWT)  or  --publish --uri ipfs://<cid>
//   after the 24h veto:  node scripts/push-claims.ts --file data/weekly/weekly-<epoch>.json
// A feed is used once: its week must be exactly 7 days, start where the last published week
// ended (±6h) and must never have been published before.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { buildDistribution } from "../src/merkle.ts";
import { loadFeed, verifyFeed, type PointsRecord } from "../src/feeds.ts";
import { gamePayouts } from "../src/scoring.ts";
import { uploadJson } from "../src/upload.ts";
import { acquireLock, settlePending } from "../src/files.ts";
import { ata, connect, env, hexToBytes, KIND_WEEKLY, pdas, rewardExclusions, requireSquadsVault, tokenAmount, tokenProgramOf, toBN } from "../src/chain.ts";

const { values } = parseArgs({
  options: {
    "game-feed": { type: "string" }, // signed game-points feed: file path or https:// URL
    exclude: { type: "string" },
    // share of the rewards vault's free tokens paid this week: all of them (on-chain cap 100%)
    "token-bps": { type: "string", default: "10000" },
    "max-share-bps": { type: "string", default: "10000" }, // optional per-player cap
    publish: { type: "boolean", default: false },
    uri: { type: "string" },
    "auto-upload": { type: "boolean", default: false },
    dir: { type: "string", default: process.env.DATA_DIR ?? "data" },
  },
});
if (!values["game-feed"]) throw new Error("--game-feed <file|https url> required: weekly token rewards are scored on game data only");
if (values.publish && !values["auto-upload"] && !/^(ipfs:\/\/[A-Za-z0-9]{46,}|https:\/\/\S+)$/.test(values.uri ?? ""))
  throw new Error("--uri must be ipfs://<cid> or https://… (or use --auto-upload): the data file must be public so anyone can audit the root");
const outDir = `${values.dir}/weekly`;
mkdirSync(outDir, { recursive: true });
if (!(await acquireLock(values.dir!, "publisher.lock", 10 * 60))) throw new Error("another publisher job is running — try again in a few minutes");

const { connection, signer, tokenomics } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);
requireSquadsVault(connection);
const P = pdas(tokenomics.programId);
await settlePending(outDir, async (e) => {
  const a: any = await (tokenomics.account as any).distribution.fetchNullable(P.distribution(KIND_WEEKLY, e), "confirmed");
  return a ? Buffer.from(a.merkleRoot).toString("hex") : null;
});
const config: any = await (tokenomics.account as any).config.fetch(P.config, "confirmed");
const epoch = BigInt(config.lastEpoch[KIND_WEEKLY].toString()) + 1n;

// ── The signed game feed for the week it covers ──
const envelope: any = await loadFeed(values["game-feed"], process.env.FEED_HTTP_TOKEN);
const signerKey = env("GAME_FEED_SIGNER");
const feed = verifyFeed(envelope, { source: "game", expectedSigner: signerKey });
const { epochStart, epochEnd } = feed.payload;
const WEEK = 7 * 86_400;
const TOL = 6 * 3600;
if (Math.abs(epochEnd - epochStart - WEEK) > TOL) throw new Error(`a game feed covers one week; this one covers ${((epochEnd - epochStart) / 86_400).toFixed(2)} days`);
// replay guard: never the same feed or week twice; weeks follow on from the last published one
const prev = readdirSync(outDir)
  .filter((f) => /^weekly-\d+\.json$/.test(f))
  .map((f) => JSON.parse(readFileSync(`${outDir}/${f}`, "utf8")).params?.feeds?.game ?? {});
const prevEnd = prev.reduce((a: number, g: any) => Math.max(a, Number(g.envelope?.epochEnd ?? 0)), 0);
if (prev.some((g: any) => g.sha256 === feed.digest)) throw new Error(`this game feed (sha256 ${feed.digest.slice(0, 16)}…) was already published`);
if (prevEnd && epochEnd <= prevEnd) throw new Error(`this feed's week ends ${new Date(epochEnd * 1000).toISOString()}, not after the last published week (${new Date(prevEnd * 1000).toISOString()})`);
if (prevEnd && Math.abs(epochStart - prevEnd) > TOL) console.warn(`note: this week starts ${new Date(epochStart * 1000).toISOString()}; the last published week ended ${new Date(prevEnd * 1000).toISOString()} (gap or overlap)`);
console.log(`game feed OK: ${feed.payload.records.length} players, signer ${signerKey}, sha256 ${feed.digest.slice(0, 16)}…`);

// ── What's available (uncommitted) to distribute ──
const freeTok = (await tokenAmount(connection, ata(P.rewards, mint, tokenProgram))) - BigInt(config.rewardsTokenCommitted.toString());
const totalTokens = (freeTok * BigInt(values["token-bps"]!)) / 10_000n;
const excluded = rewardExclusions(P, mint, tokenProgram, values.exclude ?? process.env.EXCLUDE_FILE);
const payouts = gamePayouts(feed.payload.records as PointsRecord[], totalTokens, excluded, Number(values["max-share-bps"]));
if (payouts.length === 0) throw new Error("no players with points (or no free tokens in the rewards vault)");

const dist = buildDistribution(KIND_WEEKLY, epoch, payouts, {
  epochStart,
  epochEnd,
  totalTokensAvailable: freeTok.toString(),
  tokenBps: Number(values["token-bps"]),
  maxShareBps: Number(values["max-share-bps"]),
  excluded,
  // the exact signed feed used — anyone (and the watchdog) can re-verify it against the signer
  feeds: { game: { signer: signerKey, sha256: feed.digest, envelope } },
});
const name = `weekly-${epoch}.json`;
if (!values.publish) {
  writeFileSync(`${outDir}/weekly-${epoch}.draft.json`, JSON.stringify(dist, null, 2));
  console.log(`week ${epoch} (draft): ${payouts.length} players, ${dist.totalTokens} tokens → ${outDir}/weekly-${epoch}.draft.json`);
} else {
  const pending = `${outDir}/${name}.pending`;
  writeFileSync(pending, JSON.stringify(dist, null, 2));
  const uri = values["auto-upload"] ? await uploadJson(name, dist) : values.uri!;
  const sig = await tokenomics.methods
    .publishDistribution(KIND_WEEKLY, toBN(epoch), dist.numLeaves, hexToBytes(dist.root), toBN(0n), toBN(BigInt(dist.totalTokens)), uri)
    .accountsPartial({
      publisher: signer.publicKey,
      distribution: P.distribution(KIND_WEEKLY, epoch),
      vault: P.rewards,
      vaultToken: ata(P.rewards, mint, tokenProgram),
      tokenMint: mint,
      tokenProgram,
    })
    .rpc();
  renameSync(pending, `${outDir}/${name}`);
  if (existsSync(`${outDir}/weekly-${epoch}.draft.json`)) renameSync(`${outDir}/weekly-${epoch}.draft.json`, `${outDir}/weekly-${epoch}.draft.json.used`);
  console.log(`published week ${epoch} (${payouts.length} players, ${dist.totalTokens} tokens) ${uri}: ${sig}`);
  console.log(`claims open after the 24h veto window; then: push-claims.ts --file ${outDir}/${name}`);
}
