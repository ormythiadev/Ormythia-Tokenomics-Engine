# Tokenomics engine — design & runbook

> **Auditing?** See [AUDIT.md](AUDIT.md). **Launching?** Follow [LAUNCH.md](LAUNCH.md) — the step-by-step mainnet runbook (Squads multisig, coin minted by the multisig, fee lock, treasury, bots, freeze), rehearsed end-to-end on a mainnet fork.

Two on-chain programs plus an off-chain keeper:

| Component | Path | Purpose |
|---|---|---|
| `buyback_splitter` | `programs/buyback_splitter` | Revenue split, buybacks, LP add + burn, hourly holder SOL, weekly game tokens, daily airdrops, alpha-NFT drip |
| `token_locks` | `programs/token_locks` | Treasury lock that receives the 5% treasury SOL until 2028-01-01. Authority and upgrade authority = the Squads multisig, so governance can be added later. No token allocations. |
| keeper | `keeper/` | Holder scoring (hourly TWAB × age bracket), game-points scoring, merkle roots, cranks, buybacks, LP deposits |

## Money flow

```text
 creator fees / project SOL
            │
            ▼
   revenue_vault (PDA) ── split_revenue (anyone can crank)
            │
            ├─ 50% rewards ─┬─ 90% → rewards_vault ─── hourly SOL to holders (merkle)
            │               └─ 10% → nft_reserve ───── 50 alpha NFTs × 0.2% each
            │
            ├─ 40% buyback ─┬─ 2/3 → buyback_vault ── execute_buyback (keeper, Jupiter CPI)
            │               └─ 1/3 → lp_vault (SOL)                 │
            │                                                       ▼
            │                          bought tokens ── route_bought_tokens (anyone)
            │                          ├─ LP share → lp_vault (tokens matching LP SOL at pool price) ── deposit_lp_and_burn → PumpSwap, LP burned
            │                          ├─ ½ of remainder → rewards_vault ── weekly game token rewards (merkle)
            │                          └─ ½ of remainder → airdrop_vault ── daily website-connect airdrop (merkle)
            │
            ├─  5% → treasury = the token_locks TimeLock (SOL locked until 2028-01-01)
            └─  5% → dev_vault ── release_dev_sol: each month's SOL pays out 00:00 UTC on the 1st of the next month
```

Of every 10 SOL in: 4.5 hourly holder rewards · 0.5 NFT reserve · 2.67 buyback swap · 1.33 LP · 0.5 treasury · 0.5 dev.

**Project tokens never sit in the buyback vault.** The buyback vault only holds SOL waiting to be swapped. Every minute the keeper's pipeline runs `route_bought_tokens`, which moves the vault's **entire** token balance on: the LP share to the LP vault (which holds the SOL + tokens waiting for the next LP deposit), and the rest 50/50 to the airdrop vault and the rewards vault. This includes tokens sent straight to the buyback vault by the game's payment contracts. The rewards vault is the same PDA that pays the hourly holder SOL; its tokens are never touched by the hourly payouts and simply build up until the game's weekly payouts go live.

Fixed in code (holders can verify they can never change once `buyback_splitter` is frozen — until then only the multisig vault, behind its 48h time lock, could upgrade it): the 50/40/5/5 split, NFT reserve 10% of rewards SOL, 50 NFTs, LP SOL 1/3, LP tokens = the value matching the LP SOL at the live pool price (fixed 50% before graduation), airdrop/rewards 50/50 of the rest.
Operational parameters (swap size cap 5 SOL, 3% price guard, epoch cadence, challenge periods, claim windows) are set once at `initialize` and **can never be changed** — there is no setter.

Sinks (hard-coded in `constants.rs`, so anyone can verify them):

| Share | Address |
|---|---|
| 5% treasury (unlocks 2028-01-01; authority = Squads vault) | `Ed77UoZ7otqhLjCjfxXat49k7Efm5Xq5v3tyxpumRMBa` — the `token_locks` TimeLock PDA `["timelock", Evic8yyVQCDixxzezQ95UGrGmUYYPPxsxyJ5iNFRZb9D, 1]` |
| 5% dev SOL | `DkUoDnGitvcLqDRSehUvFuo4Fw5Lxwq5NZsndM5RXAFy` |

`set_treasury` accepts only that exact address, only if it is a real TimeLock that unlocks at exactly 2028-01-01 00:00 UTC, and only once. The dev wallet is set automatically at `initialize`; afterwards only the dev can change it (`rotate_dev_beneficiary`). `split_revenue` refuses to run until the treasury is registered. Because the treasury address is derived from the creator wallet, **mainnet setup must be run from `Evic8y…Zb9D`**.

## Devnet deployment (rehearsal)

| | Address |
|---|---|
| `buyback_splitter` | `3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT` |
| `token_locks` | `3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE` |
| Test token (stand-in for the real mint) | `8LWiyyxA83eBBfcUaazSKDa4Qee9L8jefrn3ZAbZfW8M` |
| Revenue vault (send SOL here) | `7MNSsXvw7ptJJUVcfHKupjhoKxkFuE6sGvoJfyCkN1cs` |
| Treasury lock — devnet only: legacy test lock (unlocks 2027-12-02); mainnet lock is created fresh with the 2028 date | `Ed77UoZ7otqhLjCjfxXat49k7Efm5Xq5v3tyxpumRMBa` |

Upgrade authority and admin: `Evic8yyVQCDixxzezQ95UGrGmUYYPPxsxyJ5iNFRZb9D`. A 0.2 SOL test split sent 0.01 SOL to each of the treasury and dev shares.

## Decisions I made that you should confirm

1. **Incoming SOL split 50 / 40 / 5 / 5** (rewards / buyback / treasury / dev) — hard-coded per your spec. Rounding dust goes to the buyback side.
2. **LP ratio** — per your spec, 1/3 of buyback SOL goes to LP with its *matching token value*; the remaining tokens split 50/50 airdrop/rewards. After graduation the program reads the pool reserves and sends the LP vault exactly the tokens that pair with its SOL. Before graduation (no pool price) it sends 50%. At current PumpSwap pricing that is ~60% of bought tokens to LP and ~20% each to airdrop/rewards.
3. **Hourly holder SOL** (`keeper/scripts/hourly.ts`, every hour). Before holders, each hour's budget first tops the keeper and publisher bot wallets back up toward 2 / 0.5 SOL for gas (at most 0.05 SOL each per hour, listed in the data file and capped by the watchdog). Each holder's weight = time-weighted balance over the hour × age bracket (×1, ×2 from 30 days, ×3 from 90, ×5 from 180). The bracket scales a holder's weight in the pool, not a fixed payout: shares always add up to the hour's budget. Each hour pays up to 75% of the rewards vault's free SOL (`HOURLY_SOL_BPS`, on-chain cap 75%). Amounts under 0.001 SOL carry over to later hours instead of being lost. No game data is involved.
4. **Weekly game tokens** (`keeper/scripts/weekly.ts`): the rewards vault's tokens (the 25% token share from buybacks), split by game points only from the signed game feed. Only wallets the player linked by signature appear; holding the token is not required. Each weekly root distributes all (100%) of the rewards vault's free tokens. Until the game's weekly payouts are live, these tokens simply build up in the rewards vault (the same PDA that pays hourly SOL; the hourly payouts never touch its tokens).
5. **Daily airdrop** (`keeper/scripts/daily.ts`, automatic) = 100% of the airdrop vault's free tokens each day, split across wallets that signed in to the game site that day. Each share = holding × streak bonus (+10%/streak day, max 7), where holding = the smaller of the wallet's average balance over that day and its balance now; you need at least **1,000 tokens** (`DAILY_MIN_HOLDING_TOKENS`). Weighting by holding makes sybil farms pointless: 100 wallets with 10k tokens each earn exactly what one wallet with 1M earns. No cap on the day's total; one wallet gets at most `DAILY_MAX_PER_WALLET_USD` ($200 by default) per day, and its excess is re-spread over the other wallets (if every wallet is capped, the rest goes out with the next day's airdrop). 4h veto, then pushed to wallets automatically.
6. **Treasury SOL goes into a TimeLock** (unlocks 2028-01-01, authority = the multisig vault), so it is locked and later governed together. No project tokens are locked there.
7. **Dev SOL vests monthly**: SOL received during a calendar month (UTC) is released on the 1st of the next month; anyone can crank the release.
8. **Treasury and dev shares are SOL only.** No project tokens go to the treasury or to dev vesting at launch. Neither schedule can ever be changed (see "Permissions after launch").

## What changed vs. your draft (bugs fixed)

| Issue in draft | Fix |
|---|---|
| Anyone could call `initialize` first and become authority | Only the program's upgrade authority can initialize |
| Weekly/daily vault token accounts unvalidated — a wrong account would be locked in config | All vaults are ATAs of program PDAs, enforced by constraints |
| LP burn used the classic Token program; PumpSwap LP mints are Token-2022 | Burn uses the LP mint's own token program |
| Nothing actually swapped SOL for the token | `execute_buyback`: Jupiter CPI with size cap, min-out, router-tampering checks, and a pool-reserve price guard after graduation |
| `mark_graduated` was admin-trusted | `register_graduation` is permissionless and verifies the canonical PumpSwap pool by PDA derivation + owner |
| `wsol_mint` not checked; Token-2022 project mints unsupported | Native mint pinned; both token programs supported |
| SOL PDAs could fail on first small transfer (below rent) | All SOL PDAs pre-funded to rent-exempt at init |

## How rewards stay trustworthy

Scoring happens off-chain (holder history and game data live off-chain), so the chain enforces limits on it:

- **Fully funded roots** — a root can't be published for more SOL/tokens than the vault holds uncommitted.
- **Cadence floor** — hourly ≥ 55 minutes apart, weekly ≥ 6 days, daily ≥ 20 hours.
- **One asset per kind** — hourly roots pay SOL only; weekly and daily roots pay tokens only.
- **Payout cap** — one root may pay at most 75% (hourly SOL) / 100% (weekly tokens) / 100% (daily tokens) of the vault's free balance (hard-coded).
- **Challenge period** — at least 1 h (hourly) / 24 h (weekly) / 4 h (daily) after publish, during which the **guardian** multisig (no time lock) can revoke a bad root before any claim (the admin multisig can too, but its 48h time lock is longer than every window). The watchdog re-derives every root from its public data file and alerts in time.
- **Audit trail** — every root carries a `data_uri` pointing to the full leaf set + scoring inputs. Anyone can recompute it.
- **Exactly-once, to the right wallet** — the bitmap stops double claims; payouts go only to the wallet inside the leaf, so the keeper can push payments (it pays the fees) and holders can also claim themselves.
- Unclaimed amounts return to the pool when a distribution expires (3 days hourly / 90 days weekly / 30 days daily); the keeper crank closes expired ones and refunds their rent.

## Keeper runbook

```bash
cd keeper && npm install
export RPC_URL=<paid mainnet RPC> TOKEN_MINT=<mint>
```

| When | Command | Signer |
|---|---|---|
| Once | `KEEPER=.. PUBLISHER=.. node scripts/setup.ts init` | upgrade authority |
| Once | `launch.ts treasury` (creates the canonical lock — unlocks 2028-01-01, authority = the multisig vault, verified — and pins it as the 5% SOL treasury) | `Evic8y…Zb9D` |
| Once | `launch.ts handover-propose` → approve → `handover-execute` (the vault accepts the admin role) | deploy wallet proposes, multisig approves |
| Once | `launch.ts program-authority` + `locks-authority` right after `init` (both upgrade authorities → Squads vault); later `finalize-propose` / `finalize-execute` freeze `buyback_splitter` through the multisig | deploy wallet proposes, multisig approves |
| Every 10 min | `node scripts/snapshot.ts` (holder balance log for TWAB/age) | any (read-only) |
| Hourly | `node scripts/hourly.ts` (pushes due hourly SOL claims, publishes the last hour; uploads its data file via `PINATA_JWT`) | publisher |
| every minute | `node scripts/pipeline.ts` → crank step (collects Pump creator fees, splits, routes ALL tokens out of the buyback vault, releases dev SOL from the 1st) | keeper |
| ~5 min | `node scripts/watchdog.ts` (alerts on any change to fee routing or Pump programs) | anyone |
| As SOL accrues | `node scripts/buyback.ts` (send via Jito / protected RPC) | keeper |
| After graduation | `node scripts/lp.ts` (rebalances surplus SOL, then deposits + burns) | keeper |
| Weekly | `weekly.ts --game-feed …` → `--publish --auto-upload` (or upload + `--uri`) → `push-claims.ts` | publisher |
| Daily (automatic, `tokenomics-daily.timer`) | `daily.ts`: push due roots; new connects feed → merkle → upload → publish | publisher |
| NFTs minted | `register_nfts` ×2 (25 mints each), then `finalize_nfts` | admin |

Inputs from your platforms:
- signed game feed (weekly) — `[{wallet, points}]` for linked wallets, from the game backend (FEEDS.md).
- `connects-<day>.json` (daily) — `[{wallet, streakDays}]`; include only wallets that proved ownership with Sign-In-With-Solana.


## Verification status (2026-12-01)

| Mechanism | Where verified | Result |
|---|---|---|
| Revenue PDA split 50/40/5/5 (+90/10 NFT, 2/3–1/3 buyback/LP) | **devnet**, live SOL | exact to the lamport |
| Bought-token routing (pre-grad 50%; post-grad LP value-matched, rest 50/50) | devnet + mainnet fork | exact; LP leftovers ≤ 0.54% |
| Creator fees → revenue PDA via locked Pump fee sharing (bonding curve) | mainnet fork, real Pump programs | pass |
| Creator fees → revenue PDA after graduation (PumpSwap → transfer → distribute) | mainnet fork, staged graduated coin | pass |
| Buyback + routing + LP burn on a fee-shared (launch-state) pool | mainnet fork | pass |
| Weekly rewards: score → merkle → publish → push claims (SOL + tokens), double-claim refused | devnet (before the hourly split) | pass |
| Hourly holder SOL (SOL only, ≤ 75%, 1h veto, cadence) and weekly game tokens (tokens only, ≤ 100%, 24h veto), daily airdrop (tokens only, ≤ 100%, 4h veto) | LiteSVM against the built program | pass |
| Daily airdrop: connects → merkle → claims (budget then 3.33%/day; now 100%/day) | devnet | pass |
| NFT reserve (10%) + drip (reserve/50 per NFT), re-claim refused | devnet | pass |
| 5% treasury into the 1-year lock; withdraw before unlock refused | devnet | pass |
| 5% dev SOL accrues, release refused before the 1st | devnet (+ LiteSVM clock test for the actual Jan 1 release) | pass |
| Permissionless graduation detection (canonical PumpSwap pool) | mainnet fork, real graduated coin | pass |
| Buyback swap CPI into real PumpSwap, price guard | mainnet fork | pass |
| LP deposit into real PumpSwap + 100% LP burn | mainnet fork | pass |

Re-run: `node keeper/scripts/dev/verify-devnet.ts` (devnet) and `keeper/scripts/dev/fork-test.ts` (fork).

**Live-PumpSwap findings the fork exposed (now handled):**
- PumpSwap's published IDL is stale: buys need 3 extra trailing accounts — `pool_v2` = PDA(["pool-v2", mint]) and a buyback-fee recipient listed in `global_config` + its wSOL ATA. `keeper/src/pumpswap.ts` adds them.
- LP deposits must use the pool's internal `lp_supply` (Pump burns migration LP, so the mint supply is ~0).
- PumpSwap swaps price off **vault + `virtual_quote_reserves`** (matches real output to 99.97%), but LP deposits pair at the **real-vault** ratio. The price guard now reads the pool's virtual reserves (default 300 bps works again). When virtual reserves are large, bought tokens can't cover the LP's SOL; `rebalance_lp` swaps exactly the SOL surplus (sized by the keeper with impact + fees, capped on-chain). Fork result in a pool with virtual ≈ 2.4× real: 0.45% SOL / 1.24% tokens carried to the next deposit (was 76% SOL stranded).

## Launch: creator wallet & routing ALL creator fees to the revenue PDA

Pump's fee-sharing feature (Pump Fees program) gives a documented, permissionless, lockable route:

1. **Create a Squads multisig** (v4) — it becomes the `buyback_splitter` admin (minimal powers, see "Permissions after launch"), the treasury lock's authority (withdraws only from 2028-01-01), `token_locks`' upgrade authority, and the coin's creator (fees locked to the revenue PDA). It also holds `buyback_splitter`'s upgrade authority during the bake-in, until it freezes the program. A second **guardian** multisig (same members, no time lock) can only veto reward roots and switch bot keys off.
2. **Create the coin** with `create_v2` from the **Squads vault** itself (one multisig proposal that mints, sets fee sharing 100% → revenue PDA and locks it), so the vault is the creator from the first trade. No tokens are reserved for treasury or dev.
3. **From Squads, in one proposal:** `create_fee_sharing_config` (makes PDA ["sharing-config", mint] the coin's creator for both the bonding curve and, after graduation, `pool.coin_creator`) then `update_fee_shares_v2([{ address: 7MNSsXvw7ptJJUVcfHKupjhoKxkFuE6sGvoJfyCkN1cs, share_bps: 10000 }])`. That call **sets `admin_revoked = true`** — it can only be used once, so 100% of creator fees are pinned to the revenue PDA and nobody on the team can change it.
4. **Automate the payout** (all permissionless — add to `crank.ts`): `sweep_creator_fee` → (after graduation) `transfer_creator_fees_to_pump_v2` → `distribute_creator_fees_v2`, which pays SOL straight into the revenue PDA, then `split_revenue`.
5. **Hand over and freeze:** `launch.ts handover-propose/-execute` makes the vault the admin; `program-authority` and `locks-authority` (right after `init`) give both upgrade authorities to the vault; after the bake-in, `finalize-propose/-execute` freezes `buyback_splitter` through the multisig.

**Verified on a mainnet fork** (`keeper/scripts/dev/fork-fee-sharing.ts`, real Pump programs): a fresh `create_v2` coin, fee sharing set to the **revenue PDA as sole 100% shareholder** and locked (`admin_revoked = true`), 6 SOL of bonding-curve trading, then sweep + `distribute_creator_fees_v2` cranked by an unrelated wallet → **+0.0178 SOL (0.30% of volume) landed in the revenue PDA** and `split_revenue` routed it onward. The creator was refused (`SharingConfigAdminRevoked`) and so was an outsider (`NotAuthorized`). `crank.ts` now runs sweep + distribute automatically.

**Post-graduation path also verified** (`keeper/scripts/dev/fork-graduated-fees.ts`): a real graduated coin's bonding curve and PumpSwap pool are copied from mainnet with the creator rewritten to a test key; then `create_fee_sharing_config` (with pool) → shares 100% revenue PDA, locked → PumpSwap trading accrued 0.30% creator fees in the pool → AMM `sweep_creator_fee` → `transfer_creator_fees_to_pump_v2` → `distribute_creator_fees_v2`, cranked by an unrelated wallet → revenue PDA received them (the first payout leaves 0.00089 SOL rent in Pump's new vault). Our buyback, routing and LP burn also ran against that fee-shared pool. `crank.ts` runs the right path automatically before/after graduation.

Undocumented details the forks exposed (all handled in code):
- For graduated coins, `update_fee_shares_v2` needs remaining accounts **[current shareholders…, pool]**.
- Once the pool's creator is a sharing config, only PumpSwap's **v2** swaps work; in `buy_exact_quote_in_v2` the buyback-fee-recipient slot takes the recipient's **wSOL token account**.

## Permissions after launch (what the multisig can and cannot do)

`buyback_splitter` is frozen with `--final`, so its code can never change. `token_locks` (the treasury lock) stays upgradeable **only by the multisig vault**, behind its 48h time lock, so a governance framework can be added later.

| Who | Can | Cannot |
|---|---|---|
| **Squads multisig** (`buyback_splitter` admin) | rotate the keeper / publisher bot keys; veto a bad reward root during its challenge window; register the 50 alpha NFTs once (`finalize_nfts` then locks them); hand these same powers to a new multisig/DAO | change any ratio, schedule, parameter, router, pool, destination or address; pause anything; move vault funds. **One indirect power:** the NFT reserve (10% of rewards SOL, accruing from launch) is paid to whichever 50 NFT mints the multisig registers — register and `finalize_nfts` early so this is settled in public. |
| **Squads multisig** (treasury-lock authority) | from 2028-01-01 00:00 UTC, withdraw treasury SOL; nominate a new authority such as a future DAO (accepted by it no sooner than 7 days later) | withdraw before 2028-01-01 under the current code |
| **Squads multisig** (`token_locks` upgrade authority) | upgrade `token_locks` (each upgrade waits the 48h time lock; the watchdog alerts) — e.g. to add governance; freeze it later; upgrade `buyback_splitter` only until it is frozen | upgrade `buyback_splitter` once frozen |
| **Dev wallet** `DkUoDn…RXAFy` | receive the 5% SOL monthly (paid by anyone's crank on/after the 1st); rotate its own payout wallet | change the 5%, the monthly schedule, or take more than has accrued |
| **Keeper / publisher bots** | trigger swaps (bounded: whitelisted routers only, 5 SOL cap, min-out, 3% price guard, LP surplus cap), publish reward roots (fully-funded, cadence-limited, vetoable) | send funds anywhere but the fixed vaults/holders |
| **Anyone** | crank fee collection, splits, routing, claims, dev release, graduation detection | — |

**Treasury lock rules:**
- Unlocks at exactly **2028-01-01 00:00:00 UTC** — a fixed date, not "1 year from launch", so it never needs updating. `set_treasury` (frozen) refuses any lock with a different date, and the 5% destination can never be redirected.
- **No DAO at launch.** The multisig vault is the lock's authority. A future DAO can take over through a nomination plus a 7-day wait, or through a `token_locks` upgrade.
- **Upgradeable on purpose.** `token_locks` is upgradeable only by the multisig vault, so the 2028 date is enforced by code the multisig controls — protected by the 48h time lock and watchdog alerts, not by immutability. Freeze `token_locks` once governance is in place if you want that guarantee.

## Alpha NFTs: minted later, format fixed now

The 50 alpha NFTs can be minted at any time later, e.g. when bred Ormythians unlock them in the game. The NFT reserve (10% of rewards SOL) accrues from launch, and each NFT can claim its full 1/50 share, including everything that built up before it existed. Registration (`register_nfts` ×2, then `finalize_nfts`) stays a multisig power after `buyback_splitter` is frozen.

**The format is fixed by the frozen program.** `claim_nft_drip` pays the holder of a **classic SPL / Token-2022 mint** with `supply == 1` and `decimals == 0`, held in a normal token account. Metaplex Token Metadata NFTs and pNFTs (programmable NFTs) qualify. **Metaplex Core assets and compressed NFTs (Bubblegum) do not**: they aren't SPL mints, and the frozen code can't be changed to support them. Mint the alpha NFTs as Token Metadata NFTs/pNFTs (or Token-2022 NFTs).

## Trust model — what is and isn't trustless

**Trustless (enforced by code nobody can change once frozen):**
- The 50/40/5/5 split, NFT 10% / 0.2% each, 1/3 LP, value-matched LP tokens, 50/50 airdrop/rewards — compile-time constants.
- Treasury address pinned to the lock (unlocks 2028-01-01); dev wallet pinned (only the dev can rotate it). The lock's own code (`token_locks`) is upgradeable by the multisig — see below.
- Every crank (fee collection, split, routing, distributions' claims, LP rebalance cap) is permissionless or bounded on-chain — the keeper can't take funds, only trigger moves to fixed destinations. Swaps are bounded by size cap, min-out, router-tampering checks and a price guard computed from PumpSwap's own effective reserves; `rebalance_lp` can only swap the LP vault's computed SOL surplus.
- Pump fee sharing locked at 100% → revenue PDA: **no one on your team** (creator/Squads included) can redirect creator fees — verified on forks (`SharingConfigAdminRevoked`).
- To get here you must finalize `buyback_splitter` (`--final`) after the mainnet checklist — then no one, including the multisig, can change any ratio, schedule or parameter.

**Trusted — the multisig (48h time lock + watchdog):** the treasury lock (`token_locks`) can be upgraded by the multisig, so the treasury depends on the 2-of-3 multisig's keys and the 48h window in which holders see an upgrade coming.

**Not removable — trust in Pump itself:**
- Pump, PumpSwap and Pump Fees are upgradeable by a single Pump-controlled key (`7gZufwwAo17y5kg8FMyJy2phgpvv9RSdzWtdXiWHjFr8` on mainnet) and were redeployed recently. Pump can change any of their logic, including fee routing.
- Pump keeps admin overrides: `admin_cto` / `set_creator` (reassign a coin's creator), `admin_cto_sharing_config` (new admin on a locked sharing config), `admin_cto_pool` (reassign PumpSwap coin creator).
- Your liquidity lives in PumpSwap, so burned LP is only as safe as PumpSwap's code.
No contract you deploy can constrain another program's upgrade authority. Using Pump's creator fees means trusting Pump.

**What we do instead: verify continuously.** `keeper/scripts/watchdog.ts` (read-only, anyone can run it) alerts within minutes if Pump upgrades any of its programs or changes their authority, if shareholders/lock/creator fields change, or if our own authorities drift. Publish it so holders can run it too. If Pump ever interferes, the damage is limited to future creator fees — every lamport already in your vaults is governed only by your frozen programs.

## Launch checklist — must do before mainnet

1. **Verify PumpSwap assumptions** (I could not test against a live pool):
   `RPC_URL=<mainnet> node scripts/verify-pumpswap.ts <any already-graduated pump mint>` — every line must say OK.
   Re-check the `deposit` account order: `anchor idl fetch pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA`.
2. **Fork test** buyback + LP on a mainnet fork (you have `surfpool`) with a real graduated coin.
3. **Revenue source**: creator fees reach the revenue PDA via Pump fee sharing locked at 100% (see above).
4. **No token allocations**: treasury and dev receive SOL only (5% each of revenue); nothing is reserved from supply.
5. **Key management**: Squads multisig = admin + treasury-lock authority + `token_locks` upgrade authority + coin creator; keeper and publisher are separate hot keys with small SOL balances.
6. **Finalize `buyback_splitter`** after verifying the deployed builds (`solana-verify` / `anchor verify`): `launch.ts finalize-propose` → approve → `finalize-execute` (after the time lock). Irreversible: do it only after the fork tests, an audit and, if you want a bake-in, a successful first week. `token_locks` goes to the multisig (`launch.ts locks-authority`), not frozen.
7. **Exclusion list** for scoring: CEX wallets, team wallets, and any market-maker wallets (`--exclude`). Program vaults, the pool and the bonding curve are excluded automatically.
8. **Independent audit** of both programs before significant funds flow through them.
9. **Legal** — paying holders SOL pro-rata to holdings can look like a security in some jurisdictions. Get counsel to review before launch.

## Tests

```bash
anchor build                                   # both programs
cargo test -p buyback_splitter -p token_locks  # 13 unit + 10 LiteSVM integration tests
cd keeper && npm test && npx tsc --noEmit      # 9 keeper tests + typecheck
```

The merkle leaf encoding is pinned by the same test vector in Rust (`math.rs`) and TypeScript (`keeper/test`), so on-chain and off-chain hashing can't drift apart.
