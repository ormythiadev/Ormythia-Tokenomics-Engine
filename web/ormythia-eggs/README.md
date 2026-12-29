# Ormythia Eggs — drop-in for the ormythia.fun Next.js site

> **Price:** the live shop charges `$5` per egg in ORM. The page quotes that amount from the price feed and sends the price accounts the upgraded program requires. While the feed has fewer than 6 records from the last hour, the quote is unavailable and the buy button stays off.

A ready-made egg shop page: connect wallet → see price and "x / 4 owned" → buy with $ORM → the eggs appear in "Your eggs". It talks directly to the live egg shop program on Solana mainnet (`2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB`). **No backend or database is needed:** each wallet's eggs are stored on-chain by the program, so the page reads them from the blockchain, and nothing can be double-credited or lost.

Tested: TypeScript-clean and `next build` passes with Next.js 15 / React 19; the purchase logic was run against the real program (buy, 4-egg limit, price-change protection).

## 1. Copy the files into the site

```
lib/eggShop.ts                 → <site>/lib/eggShop.ts
components/WalletProviders.tsx → <site>/components/WalletProviders.tsx
components/EggShop.tsx         → <site>/components/EggShop.tsx
app/eggs/page.tsx              → <site>/app/eggs/page.tsx        (App Router; see below for Pages Router)
public/egg.webp                → <site>/public/egg.webp
```

If the site uses a `src/` folder, put them under `src/` instead (and keep the relative imports).

## 2. Install the Solana packages (in the site's folder)

```bash
npm install @solana/web3.js@1 @solana/spl-token@0.4 @solana/wallet-adapter-react @solana/wallet-adapter-react-ui
```

## 3. Set the RPC URL

The public mainnet RPC works for a quick test but rate-limits real visitors. Create a separate Helius (or Alchemy) key for the website, restrict it to your domain (`ormythia.fun`) in that provider's dashboard, and add to `.env.local` / your hosting's environment variables:

```
NEXT_PUBLIC_SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=<website key>
```

(This key is visible in the browser — that's normal for a website key; the domain restriction stops others from using it. Don't reuse the bots' keys.)

## 4. Deploy the site

Visit `https://ormythia.fun/eggs`. That's it.

## Using it elsewhere on the site

- Put `<EggShop />` anywhere inside `<WalletProviders>`. If your site already has a Solana wallet provider, use that and drop `WalletProviders`.
- **Pages Router** instead of App Router: create `pages/eggs.tsx` that renders `<WalletProviders><EggShop /></WalletProviders>` (the components are already marked `"use client"`).
- Show a player's egg count anywhere: `await getEggsOwned(connection, walletPublicKey)` from `lib/eggShop.ts` (0…4).

## How a purchase works

1. The player picks 1–4 eggs (only up to what they can still own) and clicks **Buy**.
2. Their wallet asks them to approve one transaction: `quantity ×` the live `$5` ORM price goes **straight to the buyback vault** — the program won't send it anywhere else. The page allows 3% above the quote it showed.
3. When it confirms, the page re-reads the chain and the new eggs appear in "Your eggs".

The program refuses, with a clear message on the page, if the wallet would go over 4 eggs, the live price moved above the buyer's maximum, the price cannot be read safely, sales are paused, or the wallet lacks the ORM. The player also needs a little SOL (≈0.002) for the network fee and, on the first purchase, the small rent for their on-chain egg record.

## When the game gets a backend later

The same on-chain count is the source of truth: the game server reads `getEggsOwned(wallet)` for each player's linked wallet and gives them that many eggs (crediting only the difference from what it already gave — see `EGGS.md` in the main repo).
