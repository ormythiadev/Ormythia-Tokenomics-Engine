# Activity feeds: spec for the game and community teams

Holder rewards are scored as **holding size (TWAB) × holding age × activity**. Activity comes from three feeds the project produces off-chain:

| Feed (`source`) | Produced by | Cadence | Records | Used by |
|---|---|---|---|---|
| `game` | game backend | weekly | `{ "wallet": "<address>", "points": 120 }` | weekly rewards (`weekly.ts --game-feed`) |
| `community` | community bot (Discord / Telegram / X) | weekly | `{ "wallet": "<address>", "points": 8 }` | weekly rewards (`weekly.ts --community-feed`) |
| `connects` | game website | daily | `{ "wallet": "<address>", "streakDays": 3 }` | daily airdrop (`daily.ts --connects`) |

**Activity can't take over rewards.** Points are converted to a percentile among eligible holders and add **at most +25% each** (game, community) as a multiplier on holdings. A wallet with no points still earns from size and age. Until the feeds are live, the publisher simply runs without them.

## 1. Wallet linking (do this first: it's the anti-farming layer)

A wallet may appear in a feed only after its owner **proved ownership by signing a message** with it. Without this, anyone can attach points to any wallet.

1. Backend issues a random single-use `nonce` (≥ 8 chars) for the logged-in game/Discord account.
2. Frontend builds this exact text and asks the wallet to sign it (`wallet.signMessage(new TextEncoder().encode(message))` in Phantom, Solflare or Backpack):
   ```
   ormythia.game wants you to link your Solana wallet:
   <wallet address>

   Link to account: <game or Discord account id>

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
- **Community:** meaningful, rate-limited actions, e.g. verified Discord member for the week, event attendance, accepted contributions, moderated helpful posts. Don't count raw message volume, which bots inflate.
- **Connects:** one record per wallet that signed in on the website that UTC day; `streakDays` = consecutive days, which your backend tracks.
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

- **Epoch:** weekly feeds cover exactly the 7 days ending at `epochEnd` (unix seconds, UTC). The publisher runs the weekly rewards for that same window, within a 6h tolerance. A daily `connects` feed covers one UTC day (≤ 26h) and must be at most 2 days old.
- **Signature:** Ed25519 over the UTF-8 bytes of the canonical JSON:
  `JSON.stringify({v, source, epochStart, epochEnd, generatedAt, records})`, with **records sorted by `wallet`** (plain string order) and each record's keys in the order shown (`wallet`, then `points` or `streakDays`). No spaces. `signFeed()` / `canonical()` in `keeper/src/feeds.ts` are the reference; other languages must produce byte-identical JSON.
- **Rejected:** a wrong signer, a bad signature, an invalid wallet address, a duplicate wallet, non-integer or negative values, more than 78,000 records, the wrong epoch, stale or future feeds.

### Reference tool (Node 26, from `keeper/`)
```bash
node scripts/feed.ts keygen --out game-feed-key.json                 # once per source; prints the PUBLIC key
node scripts/feed.ts sign --source game --start <unix> --end <unix> --in raw.json --key game-feed-key.json --out game-feed.json
node scripts/feed.ts verify game-feed.json --signer <public key>     # what the publisher checks
```
`raw.json` is the plain record list. Each source has its **own** signing key, kept only on that source's server (game backend, community bot). It is never sent to the publisher; only its public key is.

## 4. Delivery to the publisher

Either:
- **HTTPS endpoint** (recommended): the game/bot backend serves the latest signed feed at a fixed URL, e.g. `https://api.ormythia.game/feeds/game/latest`, protected by a bearer token. The publisher passes the URL to `--game-feed` and the token via `FEED_HTTP_TOKEN`. Plain `http://` is refused.
- **File drop:** copy the signed file to the publisher server and pass its path.

The signature, not the transport, is what's trusted. A feed that arrives modified is rejected.

## 5. Publisher setup (when a feed goes live)

Add to `/etc/tokenomics/publisher.env` (via the vault: `vault.ts set ENV_GAME_FEED_SIGNER`, `ENV_COMMUNITY_FEED_SIGNER`, `ENV_CONNECTS_FEED_SIGNER`, plus `ENV_FEED_HTTP_TOKEN` if used; then `server-push publisher`):
```
GAME_FEED_SIGNER=<game feed public key>
COMMUNITY_FEED_SIGNER=<community feed public key>
CONNECTS_FEED_SIGNER=<connects feed public key>
FEED_HTTP_TOKEN=<bearer token, if the feeds are served over HTTPS>
```
Weekly run: `tk-run publisher weekly.ts --events data/events.jsonl --game-feed <url|file> --community-feed <url|file>`. Without `--end` it uses the feeds' `epochEnd`. The exact signed feeds and their SHA-256 are embedded in each published distribution file, so holders can re-verify every point that influenced a payout.

**Rotating a feed key:** generate a new key on the source server, update the pinned public key on the publisher, and retire the old key. A leaked feed key can only shift the capped activity bonus (≤ +25% per feed), never move funds, and the weekly veto window still applies.
