// Weekly game rewards: project TOKENS from the rewards vault, split by game points only.
// Points come from the signed game feed (FEEDS.md): linked wallets only, verified against the
// pinned GAME_FEED_SIGNER. Holding the token is not required. (Holder SOL is paid hourly by
// hourly.ts.)
//
//   node scripts/weekly.ts --game-feed <file|https url> [--token-bps 10000] [--exclude data/exclude.json]
//   # upload out/weekly-<epoch>.json to IPFS/Arweave (or set PINATA_JWT and pass --auto-upload), then:
//   node scripts/weekly.ts --game-feed … --publish --uri ipfs://<cid>
import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { buildDistribution } from "../src/merkle.ts";
import { loadFeed, verifyFeed, type PointsRecord } from "../src/feeds.ts";
import { gamePayouts } from "../src/scoring.ts";
import { uploadJson } from "../src/upload.ts";
import { ata, connect, env, hexToBytes, KIND_WEEKLY, pdas, rewardExclusions, tokenAmount, tokenProgramOf, toBN } from "../src/chain.ts";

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
  },
});
if (!values["game-feed"]) throw new Error("--game-feed <file|https url> required: weekly token rewards are scored on game data only");

const { connection, signer, tokenomics } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);
const config: any = await (tokenomics.account as any).config.fetch(P.config);
const epoch = BigInt(config.lastEpoch[KIND_WEEKLY].toString()) + 1n;

// ── The signed game feed for the week it covers ──
const envelope: any = await loadFeed(values["game-feed"], process.env.FEED_HTTP_TOKEN);
const signerKey = env("GAME_FEED_SIGNER");
const end = Number(envelope?.epochEnd);
const feed = verifyFeed(envelope, { source: "game", expectedSigner: signerKey, epochStart: end - 7 * 86_400, epochEnd: end });
console.log(`game feed OK: ${feed.payload.records.length} players, signer ${signerKey}, sha256 ${feed.digest.slice(0, 16)}…`);

// ── What's available (uncommitted) to distribute ──
const freeTok = (await tokenAmount(connection, ata(P.rewards, mint, tokenProgram))) - BigInt(config.rewardsTokenCommitted.toString());
const totalTokens = (freeTok * BigInt(values["token-bps"]!)) / 10_000n;
const excluded = rewardExclusions(P, mint, tokenProgram, values.exclude ?? process.env.EXCLUDE_FILE);
const payouts = gamePayouts(feed.payload.records as PointsRecord[], totalTokens, excluded, Number(values["max-share-bps"]));
if (payouts.length === 0) throw new Error("no players with points (or no free tokens in the rewards vault)");

const dist = buildDistribution(KIND_WEEKLY, epoch, payouts, {
  epochStart: feed.payload.epochStart,
  epochEnd: feed.payload.epochEnd,
  tokenBps: Number(values["token-bps"]),
  maxShareBps: Number(values["max-share-bps"]),
  excluded,
  // the exact signed feed used — anyone can re-verify it against the signer
  feeds: { game: { signer: signerKey, sha256: feed.digest, envelope } },
});
mkdirSync("out", { recursive: true });
const name = `weekly-${epoch}.json`;
writeFileSync(`out/${name}`, JSON.stringify(dist, null, 2));
console.log(`week ${epoch}: ${payouts.length} players, ${dist.totalTokens} tokens → out/${name}`);

if (values.publish) {
  const uri = values["auto-upload"] ? await uploadJson(name, dist) : values.uri;
  if (!uri) throw new Error("--uri (or --auto-upload) required: the data file must be public so anyone can audit the root");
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
  console.log(`published ${uri}: ${sig} — claims open after the 24h veto window; then push-claims.ts --file out/${name}`);
}
