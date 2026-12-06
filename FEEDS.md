# Game feeds: spec for the game team

Holder **SOL** is paid every hour from holdings alone (hourly TWAB × age bracket; no game data). The project **tokens** in the rewards vault are paid weekly from **game data only**, and the daily airdrop rewards website sign-ins. Both come from signed feeds the game produces off-chain:

| Feed (`source`) | Produced by | Cadence | Records | Used by |
|---|---|---|---|---|
| `game` | game backend | weekly | `{ "wallet": "<address>", "points": 120 }` | weekly token rewards (`weekly.ts --game-feed`) |
| `connects` | game website | daily | `{ "wallet": "<address>", "streakDays": 3 }` (exactly these fields — anything else is refused, because only these are signed) | daily airdrop (`daily.ts`, automatic: `CONNECTS_FEED_URL`) |

**Weekly tokens follow the points.** Each player's share of the week's tokens = their points ÷ all players' points. Holding the token is not required, but a wallet only appears in the feed after the player linked it by signature (below). Until the game feed is live, no weekly token rewards are published; the tokens simply accumulate in the rewards vault.

## 1. Wallet linking (do this first: it's the anti-farming layer)

A wallet may appear in a feed only after its owner **proved ownership by signing a message** with it. Without this, anyone can attach points to any wallet.

1. Backend issues a random single-use `nonce` (≥ 8 chars) for the logged-in game account.
2. Frontend builds this exact text and asks the wallet to sign it (`wallet.signMessage(new TextEncoder().encode(message))` in Phantom, Solflare or Backpack):
   ```
   ormythia.game wants you to link your Solana wallet:
   <wallet address>

   Link to account: <game account id>

   Nonce: <nonce>
   Issued At: <ISO-8601 UTC time>
   ```
3. Backend verifies the Ed25519 signature against the wallet address. The reference implementation is `verifyWalletLink()` in `keeper/src/feeds.ts`. The backend also checks:
   - the nonce was issued by it and is unused,
   - the message is less than 10 minutes old,
   - **one wallet per account and one account per wallet**.
4. Store the link. Unlinking/relinking should be rate-limited (e.g. once per 30 days) so points can't hop between wallets.

## 2. What counts as points (recommendations)

- **Game:** server-authoritative events only, never client-reported, e.g. matches completed, quests, Ormythians bred, time played with daily caps. Cap per player per day so bots can't grind.
- **Connects:** one record per wallet that signed in on the website that airdrop day (19:30 → 19:30 UTC); `streakDays` = consecutive days, which your backend tracks.
- Exclude staff, test and bot accounts. Points must be whole numbers ≥ 0.

## 3. The feed file (signed envelope)

```json
{
  "v": 1,
  "source": "game",
  "epochStart": 1830297600,
  "epochEnd": 1830902400,
  "generatedAt": "2028-01-08T00:05:00.000Z",
  "records": [{ "wallet": "…", "points": 120 }],
  "signer": "<base58 Ed25519 public key>",
  "sig": "<base58 Ed25519 signature>"
}
```

- **Epoch:** weekly feeds cover exactly 7 days (±6h) ending at `epochEnd` (unix seconds, UTC); each week must end after the last published one, and a feed (by its SHA-256) can never be published twice. A daily `connects` feed covers one airdrop day (19:30 → 19:30 UTC, ≤ 26h) and must be at most 2 days old.
- **Signature:** Ed25519 over the UTF-8 bytes of the canonical JSON:
  `JSON.stringify({v, source, epochStart, epochEnd, generatedAt, records})`, with **records sorted by `wallet`** (plain string order) and each record's keys in the order shown (`wallet`, then `points` or `streakDays`). No spaces. `signFeed()` / `canonical()` in `keeper/src/feeds.ts` are the reference; other languages must produce byte-identical JSON.
- **Rejected:** a wrong signer, a bad signature, an invalid wallet address, a duplicate wallet, non-integer or negative values, more than 78,000 records, the wrong epoch, stale or future feeds.

### Reference tool (Node 26, from `keeper/`)
```bash
node scripts/feed.ts keygen --out game-feed-key.json                 # once per source; prints the PUBLIC key
node scripts/feed.ts sign --source game --start <unix> --end <unix> --in raw.json --key game-feed-key.json --out game-feed.json
node scripts/feed.ts verify game-feed.json --signer <public key>     # what the publisher checks
```
`raw.json` is the plain record list. Each source has its **own** signing key, kept only on that source's server (game backend, website). It is never sent to the publisher; only its public key is.

## 4. Delivery to the publisher

Either:
- **HTTPS endpoint** (recommended): the game backend serves the latest signed feed at a fixed URL, e.g. `https://api.ormythia.game/feeds/game/latest`, protected by a bearer token. The publisher passes the URL to `--game-feed` and the token via `FEED_HTTP_TOKEN`. Plain `http://` is refused.
- **File drop:** copy the signed file to the publisher server and pass its path.

The signature, not the transport, is what's trusted. A feed that arrives modified is rejected.

## 5. Publisher setup (when a feed goes live)

Add to `/etc/tokenomics/publisher.env` (via the vault: `vault.ts set ENV_PUBLISHER_GAME_FEED_SIGNER`, `ENV_PUBLISHER_CONNECTS_FEED_SIGNER`, `ENV_PUBLISHER_CONNECTS_FEED_URL`, plus `ENV_PUBLISHER_FEED_HTTP_TOKEN` if used; then `server-push publisher`):
```
GAME_FEED_SIGNER=<game feed public key>
CONNECTS_FEED_SIGNER=<connects feed public key>
CONNECTS_FEED_URL=https://<game website>/feeds/connects/latest   # serves the newest finished day
FEED_HTTP_TOKEN=<bearer token, if the feeds are served over HTTPS>
```
Weekly run: `tk-run publisher weekly.ts --game-feed <url|file> --publish --auto-upload`. The week is the feed's own `epochStart`–`epochEnd`. The exact signed feed and its SHA-256 are embedded in each published distribution file, so players can re-verify every point that influenced a payout.
Daily airdrop: automatic once `CONNECTS_FEED_URL` is set. `tokenomics-daily.timer` publishes at 19:35 UTC, pays at 00:00 UTC, and checks hourly at :20 as a fallback; each day is airdropped once (a feed whose day was already paid is skipped).

**Rotating a feed key:** generate a new key on the source server, update the pinned public key on the publisher, and retire the old key. A leaked game-feed key could redirect that week's token rewards (up to 100% of the free tokens) to wallets of the attacker's choosing; the 24h veto window, the watchdog and the published feed let you catch and revoke it. Rotate immediately if a key may have leaked.

## What the game website has to provide for the daily airdrop

**Ready-made:** `web/ormythia-airdrop/` is a drop-in Next.js package that does all of this (check-in page, storage, signed feed); its README has the setup steps. The airdrop day runs **19:30 → 19:30 UTC**: the publisher publishes at 19:35, the 4h veto ends 23:35, and wallets are paid at **00:00 UTC**. Check-ins after 19:30 count for the next airdrop.

The publisher only needs **one URL** and **one public key**:

1. **Wallet sign-in** on the website: the player connects a wallet and signs a message (Sign-In With Solana; `linkMessage()` / `verifyWalletLink()` in `keeper/src/feeds.ts` are the reference). Your backend verifies the signature and records "this wallet signed in on day D", plus the player's consecutive-day streak.
2. **A signing key for the feed**, kept on the website's server: `node keeper/scripts/feed.ts keygen --out connects-feed-key.json` prints its public key → that is `CONNECTS_FEED_SIGNER` (publisher and watchdog).
3. **Once per airdrop day**, after it ends at 19:30 UTC, the backend writes the day's list `[{ "wallet": "...", "streakDays": n }]` and signs it: `node keeper/scripts/feed.ts sign --source connects --start <day start> --end <day end> --in day.json --key connects-feed-key.json --out feed.json` (or the same in your backend's language — the format is above).
4. **Serve the newest signed day at a fixed HTTPS URL**, e.g. `https://<your site>/feeds/connects/latest` (optionally behind a bearer token = `FEED_HTTP_TOKEN`). That URL is `CONNECTS_FEED_URL`.
5. Put the three values in the vault (`vault.ts set ENV_PUBLISHER_CONNECTS_FEED_URL …`, `ENV_PUBLISHER_CONNECTS_FEED_SIGNER …`, and `ENV_WATCHDOG_CONNECTS_FEED_SIGNER …`) and `server-push` both. The publisher publishes at 19:35 UTC (hourly :20 runs are the fallback for a late feed), and pays wallets at 00:00 UTC once the 4h veto has passed.

Holdings are **not** part of the feed: the publisher takes them from its own on-chain snapshots (every ~10 minutes), so the website only proves who signed in.
