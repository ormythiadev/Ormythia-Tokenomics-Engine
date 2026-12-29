# Ormythia Daily Airdrop — check-in site (airdrop.ormythia.fun)

**Two ways to use it:** deploy this folder as its own small site (recommended when the main site is built elsewhere — ormythia.fun is a Grok-built Vite site, so this runs at `airdrop.ormythia.fun` on a free Vercel account and the main site links to it), or copy the files into an existing Next.js site (section 1).

### Deploy as its own site (Vercel, from this folder)

```bash
cd ~/buyback_splitter/web/ormythia-airdrop
npx vercel                      # log in in the browser, accept the defaults → a preview URL
npx vercel env add UPSTASH_REDIS_REST_URL production
npx vercel env add UPSTASH_REDIS_REST_TOKEN production
npx vercel env add CONNECTS_FEED_SECRET_KEY production < ~/connects-feed-key.json
npx vercel env add FEED_HTTP_TOKEN production < ~/feed-http-token.txt
npx vercel --prod
```

Then in Vercel → Project → Settings → Domains add `airdrop.ormythia.fun`, and in Cloudflare DNS add the CNAME it shows (`airdrop` → `cname.vercel-dns.com`, proxy off / grey cloud). The feed URL for the publisher is then `https://airdrop.ormythia.fun/feeds/connects/latest`.

A check-in page plus the small backend the airdrop needs: a player connects their wallet and signs a free message once a day (no transaction, no fee); the site keeps the list and serves it, signed, to the airdrop publisher. Tokens land in wallets at **00:00 UTC**.

Tested: TypeScript-clean, `next build` passes (Next.js 15 / React 19), and an end-to-end run (check-in → streaks → signed feed) is accepted by the publisher's own feed verifier.

## The daily schedule (UTC)

| Time | What happens |
|---|---|
| until **19:30** | Check-ins count for tonight's airdrop |
| 19:30 | The day closes; the site's feed now serves that day's signed list |
| 19:35 | The publisher reads it and publishes the airdrop on-chain |
| 19:35 → 23:35 | 4-hour veto window (fixed on-chain; the guardian can cancel a bad airdrop) |
| **00:00** | Tokens are sent to every eligible wallet |

A check-in between 19:30 and 00:00 isn't lost: it counts for the **next** airdrop (the page says so). Every day you check in is paid exactly once, and streaks count consecutive airdrop days, so checking in at the same time each evening keeps your streak.

**Who gets tokens:** wallets that checked in that day and hold at least 1,000 $ORM. Share = the wallet's average $ORM holding over the day (capped by its balance at payout) × streak bonus (+10% per consecutive day, up to +70%), at most $200 per wallet per day. Holdings come from the publisher's own on-chain snapshots, never from the website.

## 1. Copy the files into the site

```
lib/airdropDay.ts                       → <site>/lib/airdropDay.ts
lib/base58.ts                           → <site>/lib/base58.ts
lib/server/ed25519.ts                   → <site>/lib/server/ed25519.ts
lib/server/store.ts                     → <site>/lib/server/store.ts
components/DailyCheckIn.tsx             → <site>/components/DailyCheckIn.tsx
components/WalletProviders.tsx          → <site>/components/WalletProviders.tsx   (same file as the egg shop's; skip if already there)
app/airdrop/page.tsx                    → <site>/app/airdrop/page.tsx
app/api/airdrop/checkin/route.ts        → <site>/app/api/airdrop/checkin/route.ts
app/api/airdrop/status/route.ts         → <site>/app/api/airdrop/status/route.ts
app/feeds/connects/latest/route.ts      → <site>/app/feeds/connects/latest/route.ts
```

The site must run on a host with server functions (Vercel, Netlify, a Node server); a static export can't run the API routes.

## 2. Install

```bash
npm install @solana/web3.js@1 @solana/spl-token@0.4 @solana/wallet-adapter-react @solana/wallet-adapter-react-ui server-only
```

## 3. Free database (Upstash Redis)

Create a free Redis database at upstash.com (region near your host). From its **REST API** section copy `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.

## 4. Two secrets (made on your computer, never in git)

From `~/buyback_splitter/keeper`:

```bash
node scripts/feed.ts keygen --out ~/connects-feed-key.json
```

It prints a **public key**: that is `CONNECTS_FEED_SIGNER` for the publisher and watchdog. The file's contents (a list of 64 numbers) are the site's `CONNECTS_FEED_SECRET_KEY`.

```bash
(umask 077; openssl rand -hex 32 > ~/feed-http-token.txt)
```

That file holds `FEED_HTTP_TOKEN` (the password the publisher uses to fetch the feed).

## 5. Website environment variables (hosting dashboard → Environment Variables)

```
UPSTASH_REDIS_REST_URL=...
UPSTASH_REDIS_REST_TOKEN=...
CONNECTS_FEED_SECRET_KEY=[the 64 numbers from connects-feed-key.json]
FEED_HTTP_TOKEN=<the openssl value>
NEXT_PUBLIC_SOLANA_RPC_URL=<your website RPC key, as for the egg shop>
SOLANA_RPC_URL=<server-side RPC URL the /api/rpc relay forwards to>
RPC_TRUSTED_IPS=<public IPv4 of the Discord bot's server: the only caller besides this site's pages>
RPC_SESSION_SECRET=<openssl rand -hex 32: signs the HttpOnly RPC session cookie>
RPC_BOT_SECRET=<openssl rand -hex 32: the Discord bot sends this as Authorization Bearer>
ANTI_SYBIL_KEY=<openssl rand -hex 32: HMAC key for network and device hashes; required>
```

Set `RPC_SESSION_SECRET`, `RPC_BOT_SECRET`, and `ANTI_SYBIL_KEY` in Vercel **before** this change is deployed. Check-in also needs `SOLANA_RPC_URL` so the server can read every ORM token account.

Deploy, open `https://ormythia.fun/airdrop`, and check in once with your own wallet.

## 6. Point the publisher at it

From `~/buyback_splitter/keeper`, store four values in the vault. Each command asks for your vault passphrase and then the value, hidden.

```bash
node scripts/vault.ts set ENV_PUBLISHER_CONNECTS_FEED_URL
```
value: `https://ormythia.fun/feeds/connects/latest`

```bash
node scripts/vault.ts set ENV_PUBLISHER_CONNECTS_FEED_SIGNER
```
value: the public key from step 4

```bash
node scripts/vault.ts set ENV_PUBLISHER_FEED_HTTP_TOKEN
```
value: the openssl value

```bash
node scripts/vault.ts set ENV_WATCHDOG_CONNECTS_FEED_SIGNER
```
value: the public key from step 4

Then push them to both servers:

```bash
node scripts/vault.ts server-push publisher ormythia-publisher
```

```bash
node scripts/vault.ts server-push watchdog ormythia-watchdog
```

The first airdrop goes out at the next 00:00 UTC after a full day of check-ins, and pays out **everything** that has built up in the airdrop vault so far.

## Safety notes

- The check-in signature only proves wallet ownership; it can't move funds. Sign-ins are checked against the wallet's address, must be under 10 minutes old, and the server's clock decides the day.
- The feed signing key only decides **who checked in**, not amounts. A stolen key could add wallets to a day's list, but they still need ≥ 1,000 $ORM held over the day, payouts are capped at $200 per wallet, and the 4-hour veto plus the watchdog catch anything odd. Rotate it (new keygen + update both servers) if it may have leaked.
