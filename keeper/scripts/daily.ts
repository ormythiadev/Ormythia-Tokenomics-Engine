// Daily website-connect airdrop: eligible connects → merkle → (optionally) publish.
//
//   node scripts/daily.ts --connects <signed connects feed: file | https url> [--state data/state.json]
//   node scripts/daily.ts ... --publish --uri ipfs://<cid>
//
// The game website publishes a signed connects feed (FEEDS.md): records [{ wallet, streakDays }] of
// wallets that proved ownership that day; verified against CONNECTS_FEED_SIGNER.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { buildDistribution } from "../src/merkle.ts";
import { loadFeed, verifyFeed, type ConnectRecord } from "../src/feeds.ts";
import { DEFAULT_DAILY, dailyPayouts } from "../src/daily.ts";
import { tokenUsd } from "../src/price.ts";
import { ata, connect, env, hexToBytes, KIND_DAILY, pdas, tokenAmount, tokenProgramOf, toBN } from "../src/chain.ts";

const { values } = parseArgs({
  options: {
    connects: { type: "string" },
    state: { type: "string", default: "data/state.json" },
    exclude: { type: "string" },
    publish: { type: "boolean", default: false },
    uri: { type: "string" },
  },
});

const { connection, signer, provider, tokenomics } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);
const config: any = await (tokenomics.account as any).config.fetch(P.config);
const epoch = BigInt(config.lastEpoch[KIND_DAILY].toString()) + 1n;

const free = (await tokenAmount(connection, ata(P.airdrop, mint, tokenProgram))) - BigInt(config.airdropTokenCommitted.toString());
const holdings: Record<string, string> = JSON.parse(readFileSync(values.state!, "utf8"));
// The connects feed is a signed envelope (FEEDS.md) from the game website, pinned by CONNECTS_FEED_SIGNER.
if (!values.connects) throw new Error("--connects <signed feed file | https url> required");
const rawConnects: any = await loadFeed(values.connects, process.env.FEED_HTTP_TOKEN);
let connectRecords: ConnectRecord[];
let connectsMeta: Record<string, unknown> = {};
if (Array.isArray(rawConnects)) {
  if (process.env.ALLOW_UNSIGNED_ACTIVITY !== "1") throw new Error("connects file is unsigned: use a signed feed (or ALLOW_UNSIGNED_ACTIVITY=1 for testing)");
  connectRecords = rawConnects;
} else {
  const signer = env("CONNECTS_FEED_SIGNER");
  const v = verifyFeed(rawConnects, { source: "connects", expectedSigner: signer, maxAgeSecs: 2 * 86_400 });
  if (v.payload.epochEnd - v.payload.epochStart > 26 * 3600) throw new Error("a connects feed covers one day");
  connectRecords = v.payload.records as ConnectRecord[];
  connectsMeta = { connectsFeed: { signer, sha256: v.digest, epochStart: v.payload.epochStart, epochEnd: v.payload.epochEnd, envelope: rawConnects } };
  console.log(`connects feed OK: ${connectRecords.length} wallets, sha256 ${v.digest.slice(0, 16)}…`);
}
const connects = connectRecords.map((c) => ({ ...c, holding: BigInt(holdings[c.wallet] ?? "0") }));
// USD-denominated thresholds (DAILY_MIN_HOLDING_USD / DAILY_MAX_PER_WALLET_USD) track the token price.
const usd = process.env.DAILY_MIN_HOLDING_USD || process.env.DAILY_MAX_PER_WALLET_USD ? await tokenUsd(provider, tokenomics, mint) : null;
const params = {
  ...DEFAULT_DAILY,
  minHolding: usd && process.env.DAILY_MIN_HOLDING_USD ? usd.usdToRaw(Number(process.env.DAILY_MIN_HOLDING_USD)) : BigInt(env("DAILY_MIN_HOLDING", "1")),
  maxPerWallet: usd && process.env.DAILY_MAX_PER_WALLET_USD ? usd.usdToRaw(Number(process.env.DAILY_MAX_PER_WALLET_USD)) : BigInt(env("DAILY_MAX_PER_WALLET", (2n ** 63n).toString())),
  ...(usd ? { usdPerToken: usd.usdPerToken, solUsd: usd.solUsd, priceSource: usd.source } : {}),
  excluded: values.exclude ? JSON.parse(readFileSync(values.exclude, "utf8")) : [],
};
const payouts = dailyPayouts(connects, free, params);
if (payouts.length === 0) throw new Error("no eligible connects");

const dist = buildDistribution(KIND_DAILY, epoch, payouts, {
  ...params,
  minHolding: params.minHolding.toString(),
  maxPerWallet: params.maxPerWallet.toString(),
  freeBalance: free.toString(),
  ...connectsMeta,
});
mkdirSync("out", { recursive: true });
const outPath = `out/daily-${epoch}.json`;
writeFileSync(outPath, JSON.stringify(dist, null, 2));
console.log(`day-epoch ${epoch}: ${payouts.length} players, ${dist.totalTokens} tokens → ${outPath}`);

if (values.publish) {
  if (!values.uri) throw new Error("--uri required");
  const sig = await tokenomics.methods
    .publishDistribution(KIND_DAILY, toBN(epoch), dist.numLeaves, hexToBytes(dist.root), toBN(0n), toBN(BigInt(dist.totalTokens)), values.uri)
    .accountsPartial({
      publisher: signer.publicKey,
      distribution: P.distribution(KIND_DAILY, epoch),
      vault: P.airdrop,
      vaultToken: ata(P.airdrop, mint, tokenProgram),
      tokenMint: mint,
      tokenProgram,
    })
    .rpc();
  console.log("published:", sig);
}
