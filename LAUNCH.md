# Mainnet launch runbook

Every step below was rehearsed end-to-end on a mainnet fork (both a 2-of-3 and your solo 1-of-1 setup) running the **real** Squads v4,
Pump, Pump Fees, PumpSwap, Mayhem and SPL Governance (Realms) programs — multisig → coin minted
by the multisig with fees locked to the revenue PDA in the same transaction → program init →
DAO → treasury lock → admin handover → public trading → creator fees collected and split
(5% treasury, 5% dev, rest per the model; 0 to the multisig) → programs frozen → watchdog
all-green. Commands run from `keeper/`.

## Roles

| Wallet | What it is | Powers |
|---|---|---|
| **Deploy wallet** `Evic8yyVQCDixxzezQ95UGrGmUYYPPxsxyJ5iNFRZb9D` (`~/.config/solana/id.json`) | Hot wallet. Deploys programs; Squads **proposer** (initiate + execute, **no vote**) | Program upgrade authority until `finalize`. The treasury-lock address is derived from it, so **it must be this exact key** — back it up before anything else. |
| **Squads voter: you** `DkUoDnGitvcLqDRSehUvFuo4Fw5Lxwq5NZsndM5RXAFy` (solo, threshold 1) | Approves proposals in app.squads.so | Sole approver. **Use a hardware wallet** — this one key approves every multisig action and also receives the dev SOL. |
| **Squads vault** (created in step 2) | The multisig's account | Coin creator; `buyback_splitter` admin (NFT registry, bot keys, reward-root veto); treasury-lock authority (can only nominate the pinned DAO); Realm authority until the DAO runs itself. Never an upgrade authority. |
| **Keeper** / **Publisher** | Separate hot wallets for the bots | Run swaps/cranks / publish reward roots — bounded on-chain, can't redirect funds. |
| **Dev wallet** `DkUoDnGitvcLqDRSehUvFuo4Fw5Lxwq5NZsndM5RXAFy` | Receives 5% SOL monthly | Can only change its own payout address. |

## Budget (mainnet SOL)

| Item | SOL |
|---|---|
| Program rent: `buyback_splitter` 2.97 + `token_locks` 0.98 (permanent once frozen) | 3.95 |
| Deploy buffers (temporary, refunded when each deploy completes) | ~4.0 |
| Squads vault funding (coin + fee-config rent) | 0.1 |
| Config / vault ATAs / Realm / lock / lookup table / multisig rent + fees | ~0.15 |
| Keeper and publisher wallets | 0.5 each |
| **Have in the deploy wallet** | **~9 SOL** (it holds 0 SOL on mainnet today) |

Squads charges no multisig creation fee (checked on mainnet).

## Step 0 — before launch day

1. **Back up the deploy keypair** (`~/.config/solana/id.json`) offline. Losing it before step 6 means a different treasury address.
2. Multisig = **solo**: voter `DkUoDn…RXAFy`, threshold 1 (already set in `keeper/launch.config.json`). Put that wallet on a hardware device and keep ~0.05 SOL in it for approval fees.
3. Create **keeper** and **publisher** hot wallets: `solana-keygen new -o keeper.json` (and `publisher.json`).
4. **Coin metadata**: upload the image, then a JSON `{ "name", "symbol", "description", "image", "twitter", "telegram", "website" }` to IPFS/Arweave; note its URL (`metadataUri`).
5. Run `node scripts/launch.ts preflight --config launch.config.json` — it refuses on placeholders, shared keys between roles, a wrong deploy wallet, too little SOL, unreachable metadata, or a non-mainnet RPC. Then fill the remaining placeholders in `keeper/launch.config.json` (coin name/symbol/metadataUri, DAO name, keeper/publisher wallets) and set:
   ```bash
   export RPC_URL=<paid mainnet RPC> KEYPAIR=~/.config/solana/id.json
   ```
6. Re-run the checks on the final build: `cargo test`, `npm test`, `scripts/dev/fork-test.ts`, `scripts/dev/fork-graduated-fees.ts`, and `scripts/verify-pumpswap.ts <any graduated mint>`. Get the audit done.

## Step 1 — deploy the programs (deploy wallet)

```bash
anchor build --verifiable
solana program deploy -u mainnet-beta --program-id target/deploy/token_locks-keypair.json target/deploy/token_locks.so
solana program deploy -u mainnet-beta --program-id target/deploy/buyback_splitter-keypair.json target/deploy/buyback_splitter.so
```
Program IDs stay `3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE` and `3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT`; the revenue PDA is `7MNSsXvw7ptJJUVcfHKupjhoKxkFuE6sGvoJfyCkN1cs`.

## Step 2 — create the multisig

```bash
node scripts/launch.ts multisig --config launch.config.json
```
Creates the Squads v4 multisig — deploy wallet `Evic8y…` = proposer (initiate + execute, no vote), `DkUoDn…` = the only voter, threshold 1, time lock 0 for launch, no outside config authority — and funds its vault. Open app.squads.so with `DkUoDn…` connected and import the printed multisig address.

## Step 3 — mint the coin FROM the multisig (this is the launch moment)

```bash
node scripts/launch.ts coin-propose --config launch.config.json
```
One Squads proposal, executed atomically by the vault:
1. `create_v2` — mints the coin; **the vault is the creator, signer and payer**.
2. `create_fee_sharing_config`.
3. `update_fee_shares_v2` → **revenue PDA 100%**, which permanently revokes the share admin.

Fees are therefore pinned to the revenue PDA from the very first trade. **Approve it in app.squads.so** (connected as `DkUoDn…`), then:
```bash
node scripts/launch.ts coin-execute --config launch.config.json
```
It prints the mint and `admin_revoked=true`. Trading is live from this transaction. Any dev buy happens after this, from a normal wallet. The mint address is a Squads-derived address, so it won't have the `…pump` vanity suffix.

## Step 4 — set up the programs (right after the coin exists)

```bash
node scripts/launch.ts init --config launch.config.json        # program config, vault token accounts, dev wallet, fixed params
node scripts/launch.ts realm --config launch.config.json       # token holders' DAO (Token-2022 community token); authority = vault
node scripts/launch.ts treasury --config launch.config.json    # lock: unlocks 2028-01-01, pinned to that DAO, authority = vault; registered as the 5% treasury
node scripts/launch.ts handover-propose --config launch.config.json   # → approve in Squads
node scripts/launch.ts handover-execute --config launch.config.json   # vault is now the program admin
node scripts/launch.ts status --config launch.config.json
```
Until `treasury` finishes, creator fees just accumulate safely in the revenue PDA; the split starts after that.

**Then turn on the 48-hour time lock** (protects a solo multisig — every future action, including changes to the multisig itself, must wait 48h after approval, while the watchdog alerts):
```bash
node scripts/launch.ts timelock-propose --config launch.config.json   # → approve in Squads
node scripts/launch.ts timelock-execute --config launch.config.json
```
Rehearsed: with it on, an approved transfer out of the vault was refused (`TimeLockNotReleased`) and the watchdog alerted on the pending proposal.

## Step 5 — start the bots (cron / a small server)

| Every | Command | Wallet |
|---|---|---|
| 10 min | `TOKEN_MINT=<mint> node scripts/crank.ts` — collects Pump creator fees → revenue PDA (bonding curve or PumpSwap, automatically), splits 50/40/5/5, routes bought tokens, releases dev SOL from the 1st, detects graduation | keeper |
| every 15 min, after graduation | `node scripts/buyback.ts --via pumpswap` — pre-graduation buybacks are **disabled** (no pool to price-check against); buyback SOL waits for graduation. Swaps and LP actions must be alone in their transaction (Jito tips in a separate bundle transaction) and are rate-limited to one per 15 min | keeper |
| after graduation | `node scripts/lp.ts` (rebalance surplus SOL, deposit, burn LP) | keeper |
| hourly | `node scripts/snapshot.ts` (holder balances for scoring) | any |
| weekly / daily | `weekly.ts` / `daily.ts` → upload JSON → `--publish --uri` → `push-claims.ts` | publisher |
| 5 min | `EXPECTED_MULTISIG=<vault> MULTISIG=<multisig> EXPECTED_VOTERS=DkUoDnGitvcLqDRSehUvFuo4Fw5Lxwq5NZsndM5RXAFy EXPECTED_MIN_TIMELOCK=172800 ALERT_WEBHOOK_URL=<discord> node scripts/watchdog.ts` | anyone |

## Step 6 — freeze (irreversible)

After verifying that the on-chain programs match this repo (`solana-verify verify-from-repo …`) and, if you want a bake-in, after a first week of normal operation:
```bash
node scripts/launch.ts finalize --config launch.config.json --i-understand-this-is-permanent
```
Both programs get upgrade authority **none**. From then on nobody — you, the multisig, anyone — can change any code, ratio, schedule, parameter or address. The watchdog should then be all `OK`.

## Later — hand the treasury to the DAO

1. In app.realms.today, the DAO creates a **governance** (voting rules) in the pinned Realm.
2. Squads proposal: `propose_timelock_authority(<that governance address>)`. Holders get 7 days' notice, and the watchdog alerts.
3. After 7 days, a DAO proposal executes `accept_timelock_authority`. The multisig then has no treasury power at all.
4. Squads proposal: set the Realm authority to that governance, so the DAO governs itself.
5. From 2028-01-01, only DAO proposals can withdraw treasury funds.

## Mainnet ops hardening

- Per-role env templates are in `keeper/ops/` (`keeper.env`, `publisher.env`, `watchdog.env`) with an example crontab. Each job loads **only its own key**. Keep the keeper, publisher, deploy and `DkUoDn…` keys on different machines or devices, and keep only fee SOL in the bot wallets.
- Use a private paid RPC for the bots. The watchdog can use any RPC, and you can publish it so holders run it too.

## Protecting the reward and airdrop vaults

The keeper bot can't drain anything: its swaps are bounded and every destination is fixed. The publisher bot posts reward roots, so if its key were stolen, these layers apply (all hard-coded in the frozen program, or in the watchdog):

1. **Per-root payout cap** — one weekly root may pay at most **50%**, and one daily root at most **5%**, of that vault's free balance. A stolen key can't empty a vault in one go, and it can publish at most one weekly root per 6 days and one daily root per 20 hours.
2. **Veto window** — every root waits at least **24 h** (weekly) / **6 h** (daily) before anything is claimable. The multisig can `revoke_distribution` during that window.
3. **Independent verification** — on every run the watchdog downloads each open root's public data file and recomputes the root from the raw recipients and amounts. It alerts on any mismatch, total difference, duplicate recipient, a wallet taking more than `MAX_LEAF_SHARE_BPS` (default 25%), or a top weekly recipient holding no tokens. Each alert includes the revoke deadline. Tested: a file edited after publishing was flagged `ROOT MISMATCH` immediately. (In the first weeks with few holders, raise `MAX_LEAF_SHARE_BPS` to avoid false alarms.)
4. **Rotation** — bot keys stay replaceable, but only through a multisig proposal that waits the 48-hour time lock with the watchdog alerting. A lost bot key never strands funds, and a stolen one can be removed.

Keep the publisher key on a different machine from the deploy key and from `DkUoDn…`, and keep only fee SOL in it.

## Solo multisig — what one key can and cannot do

If `DkUoDn…` were compromised, an attacker could (each only after the 48-hour time lock, with the watchdog alerting): rotate the keeper/publisher bot keys (a malicious publisher could then push bad reward roots — the reward and airdrop vaults are the exposure), change the dev payout wallet, or nominate a governance of the pinned DAO. They could **not**: touch the treasury before 2028-01-01, change any split/ratio/schedule, redirect creator fees, hand the treasury to another DAO, or upgrade the frozen programs. Adding a second voter later (a config proposal, also time-locked) removes the single point of failure.

## Findings from the rehearsal (already handled in code)

- The live Realms program supports Token-2022 voting tokens, but its JS SDK hard-codes the classic Token program when creating a Realm. `launch.ts realm` swaps in the mint's real token program.
- Pump bonding-curve buys spend native SOL; PumpSwap buys spend wSOL.
- The coin's mint is the Squads transaction's ephemeral signer, which is what lets the vault mint, configure and lock fees atomically.
