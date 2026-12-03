// Weekly holder rewards: score → merkle → (optionally) publish.
//
//   node scripts/weekly.ts --events data/events.jsonl \
//        [--game-feed <file|https url>] [--community-feed <file|https url>] \
//        [--end <unix>] [--sol-bps 5000] [--token-bps 5000] [--exclude data/exclude.json]
//   Feeds are signed envelopes (FEEDS.md) checked against GAME_FEED_SIGNER / COMMUNITY_FEED_SIGNER.
//   Without feeds, scoring uses holding size × age only.
//   # upload out/weekly-<epoch>.json to IPFS/Arweave, then:
//   node scripts/weekly.ts ... --publish --uri ipfs://<cid>
//
// activity-week.json: [{ "wallet": "...", "gamePoints": 120, "communityPoints": 8 }, ...]
//   gamePoints      → exported from the game website for the epoch
//   communityPoints → exported from the community hub / Discord bot for the epoch
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { buildDistribution } from "../src/merkle.ts";
import { loadFeed, mergeActivity, verifyFeed, type FeedPayload } from "../src/feeds.ts";
import { tokenUsd } from "../src/price.ts";
import { DEFAULT_WEEKLY, weeklyPayouts, type BalanceEvent } from "../src/scoring.ts";
import {
  ata, canonicalPool, connect, env, hexToBytes, KIND_WEEKLY, pdas, PUMP_PROGRAM_ID,
  spendableLamports, tokenAmount, tokenProgramOf, toBN,
} from "../src/chain.ts";

const { values } = parseArgs({
  options: {
    events: { type: "string", default: "data/events.jsonl" },
    activity: { type: "string" }, // legacy unsigned file — only with ALLOW_UNSIGNED_ACTIVITY=1 (testing)
    "game-feed": { type: "string" }, // signed game-points feed: file path or https:// URL
    "community-feed": { type: "string" }, // signed community-points feed
    exclude: { type: "string" },
    end: { type: "string" },
    // on-chain cap: one weekly root may pay out at most 50% of the free balance
    "sol-bps": { type: "string", default: "5000" },
    "token-bps": { type: "string", default: "5000" },
    publish: { type: "boolean", default: false },
    uri: { type: "string" },
  },
});

const { connection, signer, provider, tokenomics } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);
const config: any = await (tokenomics.account as any).config.fetch(P.config);
const epoch = BigInt(config.lastEpoch[KIND_WEEKLY].toString()) + 1n;

// ── What's available (uncommitted) to distribute ──
const freeSol = (await spendableLamports(connection, P.rewards)) - BigInt(config.rewardsSolCommitted.toString());
const freeTok = (await tokenAmount(connection, ata(P.rewards, mint, tokenProgram))) - BigInt(config.rewardsTokenCommitted.toString());
const totalSol = (freeSol * BigInt(values["sol-bps"]!)) / 10_000n;
const totalTokens = (freeTok * BigInt(values["token-bps"]!)) / 10_000n;

// ── Wallets that must never earn rewards ──
const pool = canonicalPool(mint, tokenProgram);
const [bondingCurve] = PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP_PROGRAM_ID);
const excluded = [
  ...Object.values(P).filter((v): v is PublicKey => v instanceof PublicKey).map((k) => k.toBase58()),
  pool.pool.toBase58(),
  pool.poolAuthority.toBase58(),
  bondingCurve.toBase58(),
  ...(values.exclude && existsSync(values.exclude) ? JSON.parse(readFileSync(values.exclude, "utf8")) : []),
];

// Holder minimum: MIN_TWAB_USD (converted with the oracle token price x Pyth SOL/USD) or raw MIN_TWAB.
let priceInfo: Record<string, unknown> = {};
async function minTwabRaw(): Promise<bigint> {
  if (process.env.MIN_TWAB_USD) {
    const u = await tokenUsd(provider, tokenomics, mint);
    const raw = u.usdToRaw(Number(process.env.MIN_TWAB_USD));
    priceInfo = { minTwabUsd: Number(process.env.MIN_TWAB_USD), usdPerToken: u.usdPerToken, solUsd: u.solUsd, priceSource: u.source };
    console.log(`min holding $${process.env.MIN_TWAB_USD} = ${raw} raw units (token $${u.usdPerToken.toPrecision(4)}, SOL $${u.solUsd.toFixed(2)}, ${u.source})`);
    return raw;
  }
  return BigInt(env("MIN_TWAB", "0"));
}
// ── Signed activity feeds (FEEDS.md). Each must be signed by its pinned key and cover this epoch. ──
const rawFeeds: Record<"game" | "community", unknown> = {
  game: values["game-feed"] ? await loadFeed(values["game-feed"], process.env.FEED_HTTP_TOKEN) : undefined,
  community: values["community-feed"] ? await loadFeed(values["community-feed"], process.env.FEED_HTTP_TOKEN) : undefined,
};
// the epoch follows the feeds' window when --end isn't given
const feedEnd = (rawFeeds.game as any)?.epochEnd ?? (rawFeeds.community as any)?.epochEnd;
const end = values.end ? Number(values.end) : typeof feedEnd === "number" ? feedEnd : Math.floor(Date.now() / 1000);
const params = {
  ...DEFAULT_WEEKLY,
  epochStart: end - 7 * 86_400,
  epochEnd: end,
  minTwab: await minTwabRaw(),
  excluded,
};
const events: BalanceEvent[] = readFileSync(values.events!, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => {
    const e = JSON.parse(l);
    return { wallet: e.wallet, ts: e.ts, balance: BigInt(e.balance) };
  });
const feeds: Partial<Record<"game" | "community", { payload: FeedPayload; digest: string; signer: string }>> = {};
for (const src of ["game", "community"] as const) {
  if (!rawFeeds[src]) continue;
  const signerVar = src === "game" ? "GAME_FEED_SIGNER" : "COMMUNITY_FEED_SIGNER";
  const expectedSigner = env(signerVar); // pinned public key of that source
  const v = verifyFeed(rawFeeds[src], { source: src, expectedSigner, epochStart: params.epochStart, epochEnd: params.epochEnd });
  feeds[src] = { ...v, signer: expectedSigner };
  console.log(`${src} feed OK: ${v.payload.records.length} wallets, signer ${expectedSigner}, sha256 ${v.digest.slice(0, 16)}…`);
}
let activity = mergeActivity(feeds.game?.payload, feeds.community?.payload);
if (values.activity) {
  if (process.env.ALLOW_UNSIGNED_ACTIVITY !== "1") throw new Error("--activity is an unsigned file: use --game-feed / --community-feed (or ALLOW_UNSIGNED_ACTIVITY=1 for testing)");
  activity = JSON.parse(readFileSync(values.activity, "utf8"));
}
if (!activity.length) console.log("no activity feeds: scoring on holding size × age only (activity multiplier 1.0 for everyone)");

const { scored, payouts } = weeklyPayouts(events, activity, params, totalSol, totalTokens);
if (payouts.length === 0) throw new Error("no eligible holders");

const dist = buildDistribution(KIND_WEEKLY, epoch, payouts, {
  ...params,
  ...priceInfo,
  minTwab: params.minTwab.toString(),
  minSolPayout: params.minSolPayout.toString(),
  minTokenPayout: params.minTokenPayout.toString(),
  scores: scored.map((s) => ({ ...s, twab: s.twab.toString(), endBalance: s.endBalance.toString() })),
  // the exact signed feeds used — anyone can re-verify them against the signers
  feeds: Object.fromEntries(Object.entries(feeds).map(([k, f]) => [k, { signer: f!.signer, sha256: f!.digest, envelope: rawFeeds[k as "game" | "community"] }])),
});
mkdirSync("out", { recursive: true });
const outPath = `out/weekly-${epoch}.json`;
writeFileSync(outPath, JSON.stringify(dist, null, 2));
console.log(`epoch ${epoch}: ${payouts.length} holders, ${dist.totalSol} lamports + ${dist.totalTokens} tokens → ${outPath}`);

if (values.publish) {
  if (!values.uri) throw new Error("--uri required (upload the JSON first so anyone can audit the root)");
  const sig = await tokenomics.methods
    .publishDistribution(KIND_WEEKLY, toBN(epoch), dist.numLeaves, hexToBytes(dist.root), toBN(BigInt(dist.totalSol)), toBN(BigInt(dist.totalTokens)), values.uri)
    .accountsPartial({
      publisher: signer.publicKey,
      distribution: P.distribution(KIND_WEEKLY, epoch),
      vault: P.rewards,
      vaultToken: ata(P.rewards, mint, tokenProgram),
      tokenMint: mint,
      tokenProgram,
    })
    .rpc();
  console.log("published:", sig, "— claims open after the challenge period; then run push-claims.ts");
}
