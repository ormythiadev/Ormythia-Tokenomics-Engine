# Egg shop — selling eggs for ORM and putting them in the player's inventory

Program `egg_shop` — **`2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB`** (source: `programs/egg_shop`).

## What the contract does

- **Price:** 100,000 ORM per egg at launch. Only your multisig can change it (behind its 48h time lock) or pause the sale.
- **Limit:** at most **4 eggs per wallet, ever** — enforced on-chain, it can't be raised.
- **Where the ORM goes:** straight into the tokenomics **buyback vault's** ORM account (`CDzo1Gfv…` → its token account). The program pins that address; a purchase can't send ORM anywhere else. From there the keeper routes it every minute like bought tokens (LP share, then 50/50 weekly rewards / daily airdrop).
- **Record:** every wallet that buys gets an on-chain `Buyer` account (seeds `["buyer", wallet]`) holding how many eggs it bought (0–4), and each purchase emits an `EggsPurchased` event (buyer, quantity, wallet total, price, paid, time).
- **Price-change protection:** a purchase carries the price the website showed; if the multisig changed it in between, the purchase fails instead of charging a different amount.

## Website: the "Buy egg" button (frontend)

With the player's wallet connected (Phantom / Solflare via Solana wallet-adapter):

```ts
import { Transaction } from "@solana/web3.js";
import { buyEggsInstruction, shopState, eggsOwned } from "./eggs";   // copy keeper/src/eggs.ts + idls/egg_shop.json

const shop = await shopState(connection);               // shop.pricePerEgg, shop.paused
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

## Going live (from the launch laptop)

```bash
cd ~/buyback_splitter/keeper
node scripts/vault.ts solana program deploy --program-id ../target/deploy/egg_shop-keypair.json ../target/deploy/egg_shop.so
node scripts/vault.ts run --role launch --keypair DEPLOY -- node scripts/launch.ts eggs-init --config launch.config.json        # 100,000 ORM/egg, admin = multisig vault
node scripts/vault.ts run --role launch --keypair DEPLOY -- node scripts/launch.ts eggs-authority --config launch.config.json   # upgrade authority → multisig vault
node scripts/eggs.ts shop                                                                                                     # check
```

Later, through the multisig (2-of-3 + 48h time lock): `launch.ts eggs-price-propose --price <ORM>` or `eggs-pause-propose --paused true|false` → approve in Squads → `eggs-execute`. The watchdog checks the shop's admin and upgrade authority are the multisig vault and alerts on any upgrade.
