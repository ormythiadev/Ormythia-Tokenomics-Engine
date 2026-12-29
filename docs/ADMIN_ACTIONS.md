# Admin actions (do not run these from an agent)

These steps change mainnet state. They need the owner's explicit go-ahead and two of the three Squads signers. Nothing in this file has been executed.

Multisig: `8BAKivUqt8gS8saCFGCFq41sCJjC3oPnNkNncLJHfw6R`  
Vault: `EVRLH3GUtxPfJttfgHJBMem8c4B4D9zPwDxPzEDdMwZ`  
Time lock: 48 hours after approval.

## 1. Freeze `buyback_splitter` — deferred by the owner

The owner is not freezing any program yet. This is not a current to-do.

When the owner later decides to freeze:

1. Check out the reviewed commit and build with the documented toolchain.
2. Compare the build with chain (`solana-verify verify-from-repo`).
3. Follow `LAUNCH.md` step 6 only after that comparison and an explicit owner go-ahead.

`token_locks` and `egg_shop` also stay upgradeable. The owner has not asked to freeze `egg_shop`.

## 2. Egg shop `$5` upgrade — executed

Read-only check on 2026-12-29, after the owner executed the Squads upgrade:

- Program `2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB`
- ProgramData `EfQF1jZg58RYCAfJP239EesKNTorrmF1EwcuRNzWZBJ6`, last deployed in slot `487545030`
- Upgrade authority is still the vault `EVRLH3GUtxPfJttfgHJBMem8c4B4D9zPwDxPzEDdMwZ`
- Program bytes sha256 `c0e5deb174d9d39ff4ef6a66d934b1d7c0854c5793c740864f7293bb02386cda`, the same hash as the earlier buffer `Cgj7g2W2P1vqP8zNxCkNdSbP98HYU6r4EgRmXJFxqQnm` and `releases/egg_shop.so`
- That buffer account is closed
- Price feed `GUTwFCPvLF7wvhH4Aqy8hy8qHAwX9ANLzn6ohwjzSSHY` exists, owned by `egg_shop`. The keeper created it with `record_price`. There is no separate initialize instruction.
- At 2026-12-29 21:43 UTC the feed held 3 records (21:31, 21:36, and 21:41 UTC). The shop needs 6 records from the last hour, so `eggs.ts shop` reported the `$5` price as unavailable. The shop was not paused. 4 eggs were already sold. The shop account still stored `100000000000` raw units, the old fixed price; the upgraded program does not charge that amount.

### Still required

Nothing further needs a multisig signature for this upgrade. Do not send an initialize transaction.

1. Leave the keeper running. It calls `egg-price.ts` every minute and records about every 5 minutes. Sales stay refused until 6 records exist in the last hour.
2. When the sixth record lands:
   ```bash
   cd keeper
   node scripts/eggs.ts shop
   ```
   Expect a `$5` ORM amount, not `100,000 ORM` and not "not available".
3. Confirm the website quote matches that command. The drop-in in `web/ormythia-eggs` quotes `$5` from the feed and refuses the buy while the quote is unavailable.
4. A buy simulation should fail closed if the feed is stale or short of 6 records.

If the keeper stops, eggs cannot be sold. The watchdog alerts when the feed is missing, when the last record is older than 30 minutes, and when the last hour has fewer than 6 records.

## 3. Claim the unlocked 1,000 ORM test lock

Escrow `7psXB4rteCXSUWFGA8d9pXnaApKuNpY7y1WFLmtW2GWm` unlocked at 2026-12-29 17:46 UTC. Recipient `CQDLE11rXt4XGFrzT4SnUsW8K3fg9gDEfXmUbsE4VQfR` claims it on https://lock.jup.ag. After the claim, remove that entry from `keeper/locks.json` in a reviewed commit.

The 75,000,000 ORM escrow `FJe9nwEAHWHFFya5zvcaKiqL9fCM5sz24bJtPpB4mQsF` stays locked until 2027-03-30 00:22 UTC.

## 4. Close the NFT registry if the collection is ready

The registry is not finalized and no mints are registered. If the 50 mints exist, propose `register_nfts` and then `finalize_nfts` from the vault. If not, leave it open and say so.

## Vercel settings required before the airdrop deploy

Set these on the airdrop Vercel project before merging, or production check-in and RPC routes fail closed:

- `RPC_SESSION_SECRET` — at least 32 characters
- `RPC_BOT_SECRET` — at least 32 characters; the Discord bot must send `Authorization: Bearer <secret>`
- `ANTI_SYBIL_KEY` — at least 32 characters
- `SOLANA_RPC_URL` — server RPC used for the 1,000 ORM check
- existing `UPSTASH_*`, `CONNECTS_FEED_SECRET_KEY`, `FEED_HTTP_TOKEN`, `RPC_TRUSTED_IPS`
