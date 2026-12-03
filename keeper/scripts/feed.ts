// Signed activity feeds (spec: FEEDS.md). For the game backend / community bot teams and the publisher.
//
//   node scripts/feed.ts keygen --out game-feed-key.json
//        new Ed25519 signing key for one source; prints the PUBLIC key to pin on the publisher
//        (GAME_FEED_SIGNER / COMMUNITY_FEED_SIGNER / CONNECTS_FEED_SIGNER). Keep the file secret.
//   node scripts/feed.ts sign --source game --start <unix> --end <unix> --in raw.json --key game-feed-key.json --out feed.json
//        raw.json: [{ "wallet": "...", "points": 120 }]  (connects: [{ "wallet": "...", "streakDays": 3 }])
//   node scripts/feed.ts verify feed.json --signer <pubkey> [--source game]
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { Keypair } from "@solana/web3.js";
import { signFeed, verifyFeed, type FeedSource } from "../src/feeds.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    source: { type: "string" },
    start: { type: "string" },
    end: { type: "string" },
    in: { type: "string" },
    key: { type: "string" },
    signer: { type: "string" },
  },
});
const SOURCES = ["game", "community", "connects"];

try {
  switch (positionals[0]) {
    case "keygen": {
      if (!values.out) throw new Error("--out <file> required");
      if (existsSync(values.out)) throw new Error(`${values.out} exists — not overwriting`);
      const kp = Keypair.generate();
      writeFileSync(values.out, JSON.stringify([...kp.secretKey]), { mode: 0o600 });
      console.log(`feed signing key → ${values.out} (0600, keep it on the feed server only)\npublic key to pin on the publisher: ${kp.publicKey.toBase58()}`);
      break;
    }
    case "sign": {
      const source = values.source as FeedSource;
      if (!SOURCES.includes(source)) throw new Error(`--source ${SOURCES.join("|")}`);
      if (!values.start || !values.end || !values.in || !values.key || !values.out) throw new Error("--start --end --in --key --out required");
      const secret = Uint8Array.from(JSON.parse(readFileSync(values.key, "utf8")));
      const env = signFeed(
        { v: 1, source, epochStart: Number(values.start), epochEnd: Number(values.end), generatedAt: new Date().toISOString(), records: JSON.parse(readFileSync(values.in, "utf8")) },
        secret,
      );
      verifyFeed(env, { source, expectedSigner: env.signer, maxAgeSecs: Number.MAX_SAFE_INTEGER }); // validate records before shipping
      writeFileSync(values.out, JSON.stringify(env, null, 1));
      console.log(`signed ${env.records.length} ${source} records → ${values.out} (signer ${env.signer})`);
      break;
    }
    case "verify": {
      const file = positionals[1];
      if (!file || !values.signer) throw new Error("usage: feed.ts verify <feed.json> --signer <pubkey> [--source game]");
      const env = JSON.parse(readFileSync(file, "utf8"));
      const { payload, digest } = verifyFeed(env, { source: (values.source as FeedSource) ?? env.source, expectedSigner: values.signer, maxAgeSecs: Number.MAX_SAFE_INTEGER });
      console.log(`OK  ${payload.source} feed, ${payload.records.length} records, ${new Date(payload.epochStart * 1000).toISOString()} → ${new Date(payload.epochEnd * 1000).toISOString()}, sha256 ${digest}`);
      break;
    }
    default:
      console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
  }
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
}
