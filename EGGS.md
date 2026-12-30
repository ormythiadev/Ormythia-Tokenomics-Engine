# Egg shop — selling eggs for ORM and putting them in the player's inventory

Program `egg_shop` — **`2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB`** (source: `programs/egg_shop`).

> **Status (2026-12-29):** the `$5` upgrade is live. ProgramData for `2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB` matches `releases/egg_shop.so` (sha256 `c0e5deb174d9d39ff4ef6a66d934b1d7c0854c5793c740864f7293bb02386cda`). The keeper created price-feed account `GUTwFCPvLF7wvhH4Aqy8hy8qHAwX9ANLzn6ohwjzSSHY` with `record_price`. Sales stay closed until that feed holds 6 prices from the last hour. The shop account still stores the old fixed amount of 100,000 ORM until the first `$5` sale; that stored amount is not the live price. See `docs/ADMIN_ACTIONS.md`.


## What the contract does

- **Price:** **$5 per egg, paid in ORM at the live price.** The program works out the ORM amount in each purchase: ORM/SOL from the Pump curve (after graduation: the coin's canonical PumpSwap pool), SOL/USD from Pyth's sponsored on-chain feed. $5 is a constant in the program; only an upgrade through the multisig (2-of-3, 48h time lock) can change it. The multisig can also pause the sale.
- **No cheap eggs by pushing the price:** the keeper records the ORM price every 5 minutes, and a live price counts for at most 10% above the last hour's median. A price that falls counts in full, so an egg is worth the full $5. What remains: someone who holds the price up for half an hour can still pay less.
- **No safe price, no sale:** with fewer than 6 records in the last hour, or a SOL price that is old, uncertain or not fully verified, purchases are refused (nothing is charged) until it's back.
- **Limit:** at most **4 eggs per wallet, ever** — enforced on-chain, it can't be raised.
- **Where the ORM goes:** straight into the tokenomics **buyback vault's** ORM account (`CDzo1Gfv…` → its token account). The program pins that address; a purchase can't send ORM anywhere else. From there the keeper routes it every minute like bought tokens (LP share, then 50/50 weekly rewards / daily airdrop).
- **Record:** every wallet that buys gets an on-chain `Buyer` account (seeds `["buyer", wallet]`) holding how many eggs it bought (0–4), and each purchase emits an `EggsPurchased` event (buyer, quantity, wallet total, price, paid, time).
- **Price protection for the buyer:** a purchase carries the most ORM per egg the buyer agreed to (the page allows 3% above what it shows). If the live price is above that when it lands, it fails and nothing is charged.

## Website: the "Buy egg" button (frontend)

With the player's wallet connected (Phantom / Solflare via Solana wallet-adapter):

```ts
import { Transaction } from "@solana/web3.js";
import { buyEggsInstruction, shopState, eggsOwned } from "./eggs";   // copy keeper/src/eggs.ts, egg-price.ts + idls/egg_shop.json

const shop = await shopState(connection);               // shop.pricePerEgg (ORM, live), shop.paused
const owned = await eggsOwned(connection, wallet.publicKey); // show "x / 4 eggs"
const ix = await buyEggsInstruction(connection, wallet.publicKey, quantity); // checks limit + balance first
const sig = await wallet.sendTransaction(new Transaction().add(ix), connection);
await connection.confirmTransaction(sig, "confirmed");
// then ask your backend to sync this player's eggs (below)
```

`buyEggsInstruction` throws a readable error before the wallet even opens if the sale is paused, the wallet would exceed 4 eggs, or it doesn't hold enough ORM.

## Website: putting eggs in the inventory (backend)

The on-chain `Buyer` account is the source of truth. Your backend never trusts the browser — it reads the chain:

1. **Link the wallet to the player's account** once (the player signs a message; reference: `linkMessage()` / `verifyWalletLink()` in `keeper/src/feeds.ts`). Store `player ↔ wallet`.
2. **Sync** (after a purchase, on login, or on a timer):
   ```ts
   const onChain = await eggsOwned(connection, wallet);      // 0…4
   const credited = db.eggsCredited(player, wallet);          // what you already gave
   if (onChain > credited) {
     db.addEggs(player, onChain - credited);                 // put the new eggs in the inventory
     db.setEggsCredited(player, wallet, onChain);
   }
   ```
   Because it credits only the difference, it's safe to run any number of times — a double click, a reload or a retried request can never give extra eggs.
3. **Optional — instant crediting:** create a Helius webhook on program `2vgpjRoF…aWnB` that calls your backend on each transaction; the handler just runs the sync above for the buyer.

Each egg-wallet pair is credited once to whichever game account linked that wallet first; if a wallet is re-linked to another account, keep the `credited` count with the wallet so eggs can't be credited twice.

## The `$5` upgrade

The program was first deployed with a fixed price of 100,000 ORM per egg. That upgrade has executed. The steps below are the record of how it was proposed. Sales open once the keeper has 6 price records in the last hour. The website quotes the `$5` price from the keeper's price-feed account and refuses a purchase while that quote is unavailable.

```bash
cd keeper
node scripts/vault.ts solana program write-buffer ../releases/egg_shop.so             # prints <buffer>; costs about 0.6 SOL, which comes back at the upgrade
node scripts/vault.ts solana program set-buffer-authority <buffer> --new-buffer-authority EVRLH3GUtxPfJttfgHJBMem8c4B4D9zPwDxPzEDdMwZ
node scripts/vault.ts launch eggs-upgrade-propose --buffer <buffer>                   # checks the buffer byte for byte, then proposes
# 2 of 3 approve in app.squads.so, wait the 48h time lock (the watchdog reports the upgrade), then:
node scripts/vault.ts launch eggs-execute
node scripts/eggs.ts shop                                                             # check
```

`releases/egg_shop.so` (sha256 `c0e5deb174d9d39ff4ef6a66d934b1d7c0854c5793c740864f7293bb02386cda`) is the tested build; make it yourself with Agave 3.1.x: `cd programs/egg_shop && cargo-build-sbf --tools-version v1.58 --arch v3`.

The keeper records a price about every 5 minutes. A purchase is refused while fewer than 6 records from the last hour are on the feed, or while the live price cannot be read safely.

Pausing goes the same way: `launch.ts eggs-pause-propose --paused true|false` → approve in Squads → `eggs-execute`. The watchdog checks that the shop's admin and upgrade authority are the multisig vault, that prices keep being recorded, and alerts on any upgrade.
