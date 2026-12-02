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
| Program rent: `buyback_splitter` 3.41 + `token_locks` 0.98 (permanent once frozen) | 4.40 |
| Deploy buffers (temporary, refunded when each deploy completes) | ~4.4 |
| Squads vault funding (coin + fee-config rent) | 0.1 |
| Config / vault ATAs / Realm / lock / lookup table / multisig rent + fees | ~0.15 |
| Publisher wallet | 0.5 |
| Keeper wallet — the every-minute pipeline costs ~0.04 SOL/day in base fees, ~0.2–0.3 SOL/day with priority fees after graduation; top up monthly | 2 to start (~7–9 per month after graduation) |
| **Have in the deploy wallet** | **~12 SOL** (it holds 0 SOL on mainnet today) |

Squads charges no multisig creation fee (checked on mainnet).

## Step 0 — before launch day

1. **Back up the deploy keypair** (`~/.config/solana/id.json`) offline. Losing it before step 6 means a different treasury address.
2. Multisig = **solo**: voter `DkUoDn…RXAFy`, threshold 1 (already set in `keeper/launch.config.json`). Put that wallet on a hardware device and keep ~0.05 SOL in it for approval fees.
3. Create **keeper** and **publisher** hot wallets: `solana-keygen new -o keeper.json` (and `publisher.json`).
4. **Coin metadata**: upload the image, then a JSON `{ "name", "symbol", "description", "image", "twitter", "telegram", "website" }` to IPFS/Arweave; note its URL (`metadataUri`).
5. Fill in `security.json` (security contact — a dedicated address, project URL, source repo + commit, auditor) and `SECURITY.md` (bounty terms). Anchor uploads it on-chain with `anchor program deploy --security-metadata`.
6. Run `node scripts/launch.ts preflight --config launch.config.json` — it refuses on security.json placeholders, shared keys between roles, a wrong deploy wallet, too little SOL, unreachable metadata, or a non-mainnet RPC. Then fill the remaining placeholders in `keeper/launch.config.json` (coin name/symbol/metadataUri, DAO name, keeper/publisher wallets) and set:
   ```bash
   export RPC_URL=<paid mainnet RPC> KEYPAIR=~/.config/solana/id.json
   ```
7. Re-run the checks on the final build: `cargo test`, `npm test`, `scripts/dev/fork-test.ts`, `scripts/dev/fork-graduated-fees.ts`, and `scripts/verify-pumpswap.ts <any graduated mint>`. Get the audit done.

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
| **every minute** | `node scripts/pipeline.ts` — one run does: **oracle** price sample → **buyback** (after graduation; each swap ≤ 1% of the pool's effective SOL reserve ≈ 2% impact; sized so the post-trade price stays ≤ 2.5% above the 30-min median, so it keeps buying in smaller pieces while the median catches up) → **crank** (collect Pump creator fees → revenue PDA, split 50/40/5/5, route bought tokens to the LP vault / weekly rewards / daily airdrop, dev SOL on the 1st) → **LP** (deposit + burn first; then rebalance surplus SOL ≤ 1% of pool only if no buyback used this minute's swap slot). On-chain there is **one swap per minute in total** (buyback or LP rebalance) — buyback has priority. Routing pairs the LP vault's SOL with value-matched tokens first, so right after graduation early buybacks may all go to LP before rewards/airdrop receive tokens. Each step is its own transaction; a lock prevents overlapping runs. Before graduation only the split/routing parts do anything. Fees: ~4–5 small txs/min ≈ 0.2–0.3 SOL/day | keeper |
| hourly | `node scripts/snapshot.ts` (holder balances for scoring) | any |
| weekly / daily | `weekly.ts` / `daily.ts` → upload JSON → `--publish --uri` → `push-claims.ts` | publisher |
| 5 min | `EXPECTED_MULTISIG=<vault> MULTISIG=<multisig> EXPECTED_VOTERS=DkUoDnGitvcLqDRSehUvFuo4Fw5Lxwq5NZsndM5RXAFy EXPECTED_MIN_TIMELOCK=172800 ALERT_WEBHOOK_URL=<discord> node scripts/watchdog.ts` | anyone |

## Step 6 — freeze (irreversible)

After verifying that the on-chain programs match this repo (`solana-verify verify-from-repo …`) and, if you want a bake-in, after a first week of normal operation:
```bash
node scripts/launch.ts finalize --config launch.config.json --i-understand-this-is-permanent
```
Both programs get upgrade authority **none**. From then on nobody — you, the multisig, anyone — can change any code, ratio, schedule, parameter or address. The watchdog should then be all `OK`.

## Later — hand the treasury and the Realm to the DAO

All scripted in `launch.ts`. Each `*-propose` creates a Squads proposal → **approve it in app.squads.so as `DkUoDn…`** → wait out the 48h time lock → run `*-execute`. The watchdog alerts on every pending proposal and on the treasury nomination.

1. **Create the DAO's voting rules (governance).** Voting rules come from `dao.vote` in `launch.config.json`: `yesVotePercent` (share of the **full supply** voting yes; default 10), `votingDays` (3), `holdUpHours` (24 between passing and executing), `coolOffHours` (12), `minTokensToCreateProposal` (defaults to `dao.minCommunityTokensToCreateGovernance`). Community-only: no council and no veto, so no key can override holders.
   ```bash
   node scripts/launch.ts dao-governance-propose --config launch.config.json
   node scripts/launch.ts dao-governance-execute --config launch.config.json
   ```
2. **Nominate that governance as the treasury-lock authority.** This starts the 7-day public notice; the watchdog shows the acceptance date.
   ```bash
   node scripts/launch.ts dao-nominate-propose --config launch.config.json
   node scripts/launch.ts dao-nominate-execute --config launch.config.json
   ```
3. **After 7 days, the DAO accepts.** `node scripts/launch.ts dao-accept-ix --config launch.config.json` prints the instruction (base64, Realms format). In app.realms.today → the DAO → *New proposal* → *Execute custom instruction*, paste it; holders vote; once it passes and the hold-up ends, anyone executes it. From then the multisig has **no** treasury power.
4. **The DAO governs its own Realm** (last; until now the vault could still change Realm settings):
   ```bash
   node scripts/launch.ts dao-realm-authority-propose --config launch.config.json
   node scripts/launch.ts dao-realm-authority-execute --config launch.config.json
   ```
5. From **2028-01-01**, only passed DAO proposals can withdraw treasury SOL.

Rehearsed end to end on a mainnet fork (real Squads, Realms, Pump): steps 1, 2 and 4 executed, step 3's instruction was generated, and the watchdog flagged the nomination. The 7-day wait and the DAO signing the accept are covered by the LiteSVM tests, not by the fork run.

## Mainnet ops hardening

- Per-role env templates are in `keeper/ops/` (`keeper.env`, `publisher.env`, `watchdog.env`) with an example crontab. Each job loads **only its own key**. Keep the keeper, publisher, deploy and `DkUoDn…` keys on different machines or devices, and keep only fee SOL in the bot wallets.
- Use a private paid RPC for the bots. The watchdog can use any RPC, and you can publish it so holders run it too.

## Prices for the bots

- **Keeper**: uses the program's on-chain oracle (30-min median of the PumpSwap price) and skips a buyback/LP round instead of sending a doomed transaction when the pool is > 4.5% off the median.
- **Publisher**: holder thresholds can be set in USD (`MIN_TWAB_USD`, `DAILY_MIN_HOLDING_USD`, `DAILY_MAX_PER_WALLET_USD`) and are converted each run with the oracle token price × **Pyth SOL/USD** (on-chain sponsored feed `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`, rejected if not fully verified, older than 2 min, or confidence > 2%). The price used is written into each distribution file for auditability. Before graduation the bonding-curve price is used.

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
