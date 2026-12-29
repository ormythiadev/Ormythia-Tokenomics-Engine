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

`token_locks` and `egg_shop` also stay upgradeable. `egg_shop` must stay upgradeable until the queued `$5` upgrade executes.

## 2. Egg shop `$5` upgrade — already queued

Read-only check on 2026-12-29:

- Squads vault transaction index 5: `H5MssGEH4GhWWjrL3GqZVM377LizAmvLWXmzTfbeo3bS`
- Status: Approved by `CQDLE11rXt4XGFrzT4SnUsW8K3fg9gDEfXmUbsE4VQfR` and `Evic8yyVQCDixxzezQ95UGrGmUYYPPxsxyJ5iNFRZb9D`
- Approved at 2026-12-27 20:48:13 UTC. The 48 hour lock ends at 2026-12-29 20:48:13 UTC.
- Instruction: BPF upgrade of `2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB` from buffer `Cgj7g2W2P1vqP8zNxCkNdSbP98HYU6r4EgRmXJFxqQnm`
- Buffer authority: the vault
- Buffer sha256: `c0e5deb174d9d39ff4ef6a66d934b1d7c0854c5793c740864f7293bb02386cda`
- That hash equals `releases/egg_shop.so` and the hash recorded in `EGGS.md`
- `programs/egg_shop` has not changed since commit `0a93295`, which added that release build

Until the upgrade executes, the live shop still charges 100,000 ORM per egg.

### Right after the upgrade executes

Do these only after the owner confirms the proposal was executed. Do not execute the upgrade from this runbook unless the owner asks.

1. Confirm the program slot changed and the upgrade authority is still the vault:
   ```bash
   solana program show 2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB
   ```
2. The price feed is created by the keeper's first successful `record_price`, not by a separate initialize instruction. PDA:
   `GUTwFCPvLF7wvhH4Aqy8hy8qHAwX9ANLzn6ohwjzSSHY`  
   seeds `["price_feed"]`.
3. Keeper pipeline already calls `egg-price.ts` every minute. After the upgrade it must land records. Sales stay refused until 6 records exist in the last hour (about 25 minutes at the 5 minute interval).
   ```bash
   cd keeper
   node scripts/eggs.ts shop
   ```
   Expect the shop to report the `$5` live price, not the old fixed 100,000 ORM.
4. Confirm the feed account exists and its last timestamp is recent.
5. Verify a quote: `$5` at the live ORM/SOL and SOL/USD, rounded up, and a buy simulation that fails closed if the feed is stale.
6. Confirm the website quote matches `node scripts/eggs.ts shop`. The drop-in in `web/ormythia-eggs` uses the live quote once the feed account exists, and keeps the fixed 100,000 ORM instruction until then.
7. Watchdog should stop treating a missing feed as normal once the new program is live, and alert if prices stop.

If the keeper is not running, eggs cannot be sold after the upgrade.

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
