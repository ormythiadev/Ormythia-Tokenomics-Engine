# Mainnet launch runbook

> **Launch is complete** (coin minted 2026-12-05, all steps through the guardian, handover, treasury and 48h time lock done; see the README for live addresses). Kept as the record of how it was done and for the one remaining step: [Step 6 — freeze `buyback_splitter`](#step-6--freeze-buyback_splitter-irreversible) after the bake-in.

Every step below was rehearsed end-to-end on a mainnet fork (including the 2-of-3 multisig) running the
**real** Squads v4, Pump, Pump Fees, PumpSwap and Mayhem programs — multisig → coin minted by the
multisig with fees locked to the revenue PDA in the same transaction → program init → treasury
lock (2028-01-01) → admin handover → `token_locks` upgrade authority to the multisig (and a real
upgrade through Squads) → multisig early-withdrawal attempt refused → 48h time lock →
`buyback_splitter` frozen → watchdog all-green. Commands run from `keeper/`.

**Treasury design:** the 5% treasury SOL sits in the `token_locks` lock until **2028-01-01 00:00
UTC**. There is no DAO at launch. The multisig vault is the lock's authority and `token_locks`'
upgrade authority, so you can later deploy a governance framework (e.g. a Realms DAO plus a
`token_locks` upgrade, or a hand-over to a DAO governance account) — every change waits the
multisig's 48h time lock and triggers watchdog alerts. `buyback_splitter` (splits, swaps,
rewards) is still frozen permanently.

## Signing with the encrypted vault

The deploy key lives in your encrypted vault (`KEYPAIR_DEPLOY`), not in a plain file. Run every signing command below through the vault from `keeper/`. It asks for your passphrase, puts the key in a RAM-only temp file for that one command, deletes it afterwards, and uses your Helius **launch** key:

| Runbook says | Run instead |
|---|---|
| `node scripts/launch.ts <step> --config launch.config.json` | `node scripts/vault.ts launch <step>` |
| `solana <args>` (e.g. `solana program deploy …`) | `node scripts/vault.ts solana <args>` |
| `node scripts/setup.ts …` / other scripts | `node scripts/vault.ts run --keypair DEPLOY -- node scripts/setup.ts …` |

For example, step 1 becomes `node scripts/vault.ts solana program deploy --program-id ../target/deploy/token_locks-keypair.json ../target/deploy/token_locks.so`.

## Roles

| Wallet | What it is | Powers |
|---|---|---|
| **Deploy wallet** `Evic8yyVQCDixxzezQ95UGrGmUYYPPxsxyJ5iNFRZb9D` (`~/.config/solana/id.json`) | Hot wallet. Deploys programs; one of the 3 Squads **voters** (initiate + vote + execute) | Program upgrade authority only until `program-authority` (right after `init`), then the vault holds it. The treasury-lock address is derived from it, so **it must be this exact key** — back it up before anything else. |
| **Squads members (2-of-3)** deploy `Evic8y…`, dev `DkUoDn…RXAFy`, third `CQDLE1…VQfR` | Propose, approve and execute in app.squads.so | Any **2 of the 3** approve. Each member can propose, vote and execute, so the dev + third wallets can run the multisig without the deploy key. **Put `DkUoDn…` and the third wallet on hardware wallets, on different devices.** |
| **Squads vault** (created in step 2) | The multisig's account | Coin creator; `buyback_splitter` admin (NFT registry, bot keys, reward-root veto); treasury-lock authority (withdraws only from 2028-01-01; can hand the lock to a future DAO with 7 days' notice); **`token_locks` upgrade authority** (to add governance later); `buyback_splitter`'s upgrade authority during the bake-in, until it is frozen through the multisig. |
| **Guardian** (second Squads multisig, created in step 2) | Same 3 voters, 2-of-3, **no time lock — ever** | Emergency brake only: revoke a reward root during its veto window, or switch the keeper / publisher key off. It can't move funds, publish, set new bot keys or change anything else. It exists because the main multisig's 48h time lock is longer than every veto window. |
| **Keeper** / **Publisher** | Separate hot wallets for the bots | Run swaps/cranks / publish reward roots — bounded on-chain, can't redirect funds. |
| **Dev wallet** `DkUoDnGitvcLqDRSehUvFuo4Fw5Lxwq5NZsndM5RXAFy` | Receives 5% SOL monthly; also a multisig voter | Alone (no multisig) it can change the dev payout address — and only that. |

## Budget (mainnet SOL)

| Item | SOL |
|---|---|
| Program rent: `buyback_splitter` 3.41 + `token_locks` 0.98 (permanent once frozen) | 4.40 |
| Deploy buffers (temporary, refunded when each deploy completes) | ~4.4 |
| Squads vault funding (coin + fee-config rent) | 0.1 |
| Config / vault ATAs / lock / lookup table / multisig rent + fees | ~0.15 |
| Publisher wallet | 0.5 |
| Keeper wallet — the every-minute pipeline costs ~0.04 SOL/day in base fees, ~0.2–0.3 SOL/day with priority fees after graduation; top up monthly | 2 to start (~7–9 per month after graduation) |
| **Have in the deploy wallet** | **~12 SOL** (it holds 0 SOL on mainnet today) |

Squads charges no multisig creation fee (checked on mainnet).

## Step 0 — before launch day

1. **Back up the deploy keypair** offline (a USB copy of `~/.config/solana/id.json`). It is also in your encrypted vault. Once the backup is confirmed, the plain file can be deleted; sign with `vault.ts launch` / `vault.ts solana`. Losing the key before step 4 (`treasury`) means a different treasury address.
2. **Start from a fresh state file**: move any old `keeper/launch-state.mainnet-beta.json` (e.g. from a rehearsal) out of the way. The launch steps refuse a multisig or vault that doesn't exist on the cluster, but a clean start avoids confusion.
3. **Set your own Helius key for the launch laptop** (`vault.ts set HELIUS_LAUNCH_API_KEY`). Without it the launch role falls back to the keeper's key, which you IP-lock to the keeper server — then emergency guardian commands from the laptop would fail exactly when you need them. Then rehearse the emergency path: do Step 2 (`multisig`, which also creates the guardian) the day before launch and run `guardian-test` (see "Emergency" below).
4. Multisig = **2-of-3**: deploy `Evic8y…`, dev `DkUoDn…RXAFy` and the third wallet `CQDLE11rXt4XGFrzT4SnUsW8K3fg9gDEfXmUbsE4VQfR` (already set in `keeper/launch.config.json`). Keep ~0.05 SOL in each member wallet for fees.
5. Set up the **bot servers and Helius RPC** ([HOSTING.md](HOSTING.md) steps 1–4). The bot keys come from your **vault**: `vault.ts bootstrap` creates `KEYPAIR_KEEPER` / `KEYPAIR_PUBLISHER` once and prints their addresses, and `server-push` installs exactly those keys on the servers. Put the printed addresses in `launch.config.json` → `bots` (preflight, run through the vault, checks they match). (Any key the installer generated on a server before `server-push` is replaced.)
6. **Coin metadata**: upload the image, then a JSON `{ "name", "symbol", "description", "image", "twitter", "telegram", "website" }` to IPFS/Arweave; note its URL (`metadataUri`).
7. Fill in `security.json` (security contact — a dedicated address, project URL, source repo + commit, auditor) and `SECURITY.md` (bounty terms). It is not uploaded by the plain `solana program deploy` in Step 1; publish it with the repo (and, if you want it on-chain too, deploy with `anchor program deploy --security-metadata` instead).
8. Fill the placeholders in `keeper/launch.config.json` (coin name / symbol / metadataUri, bot addresses), then run preflight **through the vault** (it needs the vault's bot keys and your launch RPC key):
   ```bash
   node scripts/vault.ts run --role launch --keypair DEPLOY -- node scripts/launch.ts preflight --config launch.config.json
   ```
   It refuses on placeholders, a `security.json` with placeholders, bot addresses that differ from the vault's keys, a missing `HELIUS_LAUNCH_API_KEY`, shared keys between roles, a wrong deploy wallet, too little SOL, unreachable metadata, or a non-mainnet RPC. Every `launch.ts` step below runs the same way (`vault.ts run --role launch --keypair DEPLOY -- node scripts/launch.ts <step> …`).
9. Re-run the checks on the final build: `cargo test`, `npm test`, `scripts/dev/fork-test.ts`, `scripts/dev/fork-graduated-fees.ts`, and `scripts/verify-pumpswap.ts <any graduated mint>`. Get the audit done.

## Step 1 — deploy the programs (deploy wallet)

```bash
anchor build --verifiable
node scripts/vault.ts solana program deploy --program-id target/deploy/token_locks-keypair.json target/deploy/token_locks.so
node scripts/vault.ts solana program deploy --program-id target/deploy/buyback_splitter-keypair.json target/deploy/buyback_splitter.so
```
(`vault.ts solana` signs with the vault's deploy key and uses your launch Helius RPC — don't add `-u mainnet-beta`, which would switch to the slow public RPC.) Deploy on launch day and continue straight through Step 4: until `program-authority` the deploy key alone can upgrade the programs, and until `handover-execute` it is the program admin.
Program IDs stay `3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE` and `3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT`; the revenue PDA is `7MNSsXvw7ptJJUVcfHKupjhoKxkFuE6sGvoJfyCkN1cs`.

## Step 2 — create the multisig

```bash
node scripts/launch.ts multisig --config launch.config.json
```
Creates the Squads v4 multisig: 2-of-3 with the deploy wallet `Evic8y…`, `DkUoDn…` and your third wallet as members (each can initiate, vote and execute), time lock 0 for launch, no outside config authority, and funds its vault. It also creates the **guardian** multisig (same members, 2-of-3, **no time lock**) and prints both. Import the guardian into app.squads.so too: in an emergency you approve guardian proposals there, and they execute immediately. Open app.squads.so with `DkUoDn…` or the third wallet connected and import the printed multisig address. `launch.ts approve` casts the deploy wallet's vote automatically, so each launch proposal needs **one more approval** in the Squads app.

## Step 3 — mint the coin FROM the multisig (this is the launch moment)

```bash
node scripts/launch.ts coin-propose --config launch.config.json
```
One Squads proposal, executed atomically by the vault:
1. `create_v2` — mints the coin; **the vault is the creator, signer and payer**.
2. `create_fee_sharing_config`.
3. `update_fee_shares_v2` → **revenue PDA 100%**, which permanently revokes the share admin.

Fees are therefore pinned to the revenue PDA from the very first trade. **Approve it**: `launch.ts approve` (the deploy wallet's vote) plus one approval in app.squads.so (`DkUoDn…` or the third wallet), then:
```bash
node scripts/launch.ts coin-execute --config launch.config.json
```
It prints the mint and `admin_revoked=true`. Trading is live from this transaction. Any dev buy happens after this, from a normal wallet. The mint address is a Squads-derived address, so it won't have the `…pump` vanity suffix.

## Step 4 — set up the programs (right after the coin exists)

```bash
node scripts/launch.ts init --config launch.config.json        # program config, vault token accounts, dev wallet, fixed params, guardian
node scripts/launch.ts program-authority --config launch.config.json  # buyback_splitter upgrade authority → vault (no hot key can upgrade it)
node scripts/launch.ts locks-authority --config launch.config.json    # token_locks upgrade authority → vault (before any SOL reaches the lock)
node scripts/launch.ts treasury --config launch.config.json    # lock: unlocks 2028-01-01, authority = vault (verified); registered as the 5% treasury
node scripts/launch.ts handover-propose --config launch.config.json   # → approve in Squads
node scripts/launch.ts handover-execute --config launch.config.json   # vault is now the program admin
node scripts/launch.ts status --config launch.config.json
```
The steps enforce this order (`locks-authority` refuses before `program-authority`, `treasury` before both). `init` prints the permanent parameters and refuses unusual ones (slippage above 3%, swaps above 5 SOL, leftover `CHALLENGE_*` variables). Until `treasury` finishes, creator fees just accumulate safely in the revenue PDA; the split starts after that. Until `handover-execute`, the deploy wallet is still the program admin — do these steps in one sitting.

**Then, in the same sitting, turn on the 48-hour time lock** (every future action, including changes to the multisig itself, must wait 48h after approval, while the watchdog alerts):
```bash
node scripts/launch.ts timelock-propose --config launch.config.json   # → approve in Squads
node scripts/launch.ts timelock-execute --config launch.config.json
```
Rehearsed: with it on, an approved transfer out of the vault was refused (`TimeLockNotReleased`) and the watchdog alerted on the pending proposal.

## Step 5 — start the bots

**Watchdog:** its timer only starts with an alert webhook set (`ALERT_WEBHOOK_URL`), and it posts a 💚 heartbeat once a day — if the heartbeat stops, the watchdog itself is down. Prefer running it on a **separate, cheap server** with a different provider from the publisher (HOSTING.md), so losing the publisher server doesn't also silence the alarms.

On the servers from [HOSTING.md](HOSTING.md): fill in `TOKEN_MINT` (all), `SQUADS_VAULT` (publisher), and `MULTISIG`, `EXPECTED_MULTISIG`, `GUARDIAN_MULTISIG`, `EXPECTED_GUARDIAN` (watchdog) with `vault.ts server-push … --set`, then re-run the installer pinned to the reviewed commit, `sudo REF=<full commit hash> bash install.sh <roles>` (HOSTING.md step 5). The systemd timers then run:

| Every | Command | Wallet |
|---|---|---|
| **every minute** | `node scripts/pipeline.ts` — one run does: **oracle** price sample → about every 5–9 minutes, at an unpredictable minute and with a random 60–100% size, a **buyback** (after graduation; each swap ≤ 1% of the pool's effective SOL reserve ≈ 2% impact; sized so the post-trade price stays ≤ 2.5% above the 30-min median, so it keeps buying in smaller pieces while the median catches up) → **crank** (collect Pump creator fees → revenue PDA, split 50/40/5/5, route bought tokens to the LP vault / weekly game rewards / daily airdrop, dev SOL on the 1st) → every 5th minute **LP** (deposit + burn first; then rebalance surplus SOL ≤ 1% of pool only if no buyback used this slot). On-chain there is **one swap per 5 minutes in total** (buyback or LP rebalance) — buyback has priority. Routing pairs the LP vault's SOL with value-matched tokens first, so right after graduation early buybacks may all go to LP before rewards/airdrop receive tokens. Each step is its own transaction; a lock prevents overlapping runs. Before graduation only the split/routing parts do anything. Fees: ~2–3 small txs/min ≈ 0.1–0.2 SOL/day, offset by Helius backrun rebates; the hourly root tops the keeper back up to 2 SOL if it runs low | keeper |
| every ~10 min, random moment | `node scripts/snapshot.ts` (holder balances for scoring; refuses an RPC answer where the holder count collapses) | publisher |
| hourly (automatic) | `hourly.ts` on `tokenomics-hourly.timer`: publishes the last hour, then pushes due hourly SOL claims | publisher |
| hourly at :20 | `node scripts/daily.ts` — when the connects feed has a new day, airdrops 100% of the airdrop vault's free tokens (weighted by holding × streak, ≥ 1,000 tokens held); then pushes daily roots past their 4h veto | publisher |
| weekly (once the game is live) | `weekly.ts --game-feed … --publish --auto-upload` (100% of the rewards vault's free tokens) → `push-claims.ts` after 24h. Until then the tokens stay in the rewards vault | publisher |
| 5 min | `watchdog.ts` (`watchdog.env`: multisig + guardian addresses, voters, threshold, time locks, feed signers, webhook) | anyone |

## Step 6 — freeze `buyback_splitter` (irreversible)

After verifying that the on-chain programs match this repo (`solana-verify verify-from-repo …`) and, if you want a bake-in, after a first week of normal operation. During the bake-in only the multisig vault (2-of-3, 48h time lock, watchdog alerting) can upgrade it. Freezing also goes through the multisig:
```bash
node scripts/launch.ts finalize-propose --config launch.config.json --i-understand-this-is-permanent   # → approve in Squads
node scripts/launch.ts finalize-execute --config launch.config.json   # after the time lock
```
`buyback_splitter` gets upgrade authority **none**: nobody — you, the multisig, anyone — can change any split, ratio, schedule, parameter or address again. `token_locks` stays upgradeable **only by the multisig vault**. The watchdog should then be all `OK`.

## Later — add governance to the treasury

Nothing about the treasury needs to happen until you have a DAO. When you do, either:

- **Hand the lock to the DAO** (no code change): the vault nominates the DAO's governance account (`propose_timelock_authority`), and the DAO accepts at least 7 days later by signing through an executed proposal (`accept_timelock_authority`). The watchdog alerts on the nomination. Withdrawals still can't happen before 2028-01-01.
- **Upgrade `token_locks`** with new governance rules, through the multisig:
  ```bash
  anchor build --verifiable                                    # build the new token_locks
  solana program write-buffer target/deploy/token_locks.so      # prints <buffer>
  solana program set-buffer-authority <buffer> --new-buffer-authority <vault>
  node scripts/launch.ts locks-upgrade-propose --buffer <buffer> --config launch.config.json
  # 2 of 3 approve (launch.ts approve + one in app.squads.so), wait the 48h time lock (watchdog alerts), then:
  node scripts/launch.ts locks-upgrade-execute --config launch.config.json
  ```
  Keep the account layout of `TimeLock` compatible (fields may only be appended), get the change audited, and publish the verified build first. Once governance is in place you can freeze `token_locks` too (`solana program set-upgrade-authority 3nkDG… --final`, proposed from the vault).

From **2028-01-01**, the lock's authority (the vault today, the DAO later) can withdraw the treasury SOL. Rehearsed on the mainnet fork: an approved multisig withdrawal before 2028 was refused by `token_locks` (`StillLocked`), and a `token_locks` upgrade through Squads succeeded while a direct upgrade by the deploy wallet was refused.

## Mainnet ops hardening

- Per-role env templates and systemd timers are in `keeper/ops/server/` (see HOSTING.md). Each job loads **only its own key**. Keep the keeper, publisher, deploy and `DkUoDn…` keys on different machines or devices, and keep only fee SOL in the bot wallets.
- Use a private paid RPC for the bots. The watchdog can use any RPC, and you can publish it so holders run it too.

## Prices for the bots

- **Keeper**: uses the program's on-chain oracle (30-min median of the PumpSwap price) and skips a buyback/LP round instead of sending a doomed transaction when the pool is > 4.5% off the median.
- **Publisher**: holder thresholds can be set in USD (`MIN_TWAB_USD`, `DAILY_MIN_HOLDING_USD`, `DAILY_MAX_PER_WALLET_USD`) and are converted each run with the oracle token price × **Pyth SOL/USD** (on-chain sponsored feed `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`, rejected if not fully verified, older than 2 min, or confidence > 2%). The price used is written into each distribution file for auditability. Before graduation the bonding-curve price is used.

## Protecting the reward and airdrop vaults

The keeper bot can't drain anything: its swaps are bounded and every destination is fixed. The publisher bot posts reward roots, so if its key were stolen, these layers apply (all hard-coded in the frozen program, or in the watchdog). The guardian is what makes them work in time: the main multisig's 48h time lock is longer than every veto window, so it could never revoke a root before claims open.

1. **Per-root payout cap** — one hourly root may pay at most **75%** of the rewards vault's free SOL, one weekly root up to **100%** of its free tokens, and one daily root up to **100%** of the airdrop vault's free tokens (the project's choice: the weekly game rewards distribute every accumulated token, and everything routed to the airdrop vault goes out each day). A stolen publisher key could therefore aim a whole week's tokens or a whole day's airdrop at its own wallets, so the veto window and the watchdog are the guard; it can publish at most one weekly root per 6 days and one daily root per 20 hours.
2. **Veto window + guardian** — every root waits at least **1 h** (hourly) / **24 h** (weekly) / **4 h** (daily) before anything is claimable. The **guardian** multisig (no time lock) revokes it in that window and switches the publisher key off — see "Emergency: a bad root" below.
   - **Hourly SOL trade-off (your choice):** 75% per hour with a 1h veto means a stolen publisher key could commit up to 75% of the rewards vault's SOL, and two members must approve the guardian's revoke within the hour. The watchdog checks each hourly root every 5 minutes and alerts at once; keep the Discord alert webhook set up and your approving wallets at hand. Note: `HOURLY_SOL_BPS` only changes what the *honest* bot pays; a stolen key is bounded by the on-chain 75% cap regardless (and a lower setting lets more SOL build up in the vault), so it is not a security control.
3. **Independent verification** — on every run the watchdog downloads each open root's public data file and recomputes the root from the raw recipients and amounts. It alerts on any mismatch, total difference, duplicate recipient, or a wallet taking more than `MAX_LEAF_SHARE_BPS` (default 25%). It also checks that the payouts are *legitimate*: daily and weekly payouts are recomputed exactly from the game's signed feed embedded in the file (a stolen publisher key can't pay wallets that aren't in a feed signed by the game's own key); hourly carried-over amounts must chain from the previous root; and if several of the largest hourly claimants hold almost none of the balance they were paid for, it alerts. Each alert includes the revoke deadline. Tested: a file edited after publishing was flagged `ROOT MISMATCH` immediately. (In the first weeks with few holders, raise `MAX_LEAF_SHARE_BPS` to avoid false alarms.)
4. **Rotation** — the guardian switches a stolen bot key off at once; a *new* key is set only by the main multisig (48h time lock, watchdog alerting). A lost bot key never strands funds.

### Emergency: a bad root or a stolen bot key

The watchdog alert names the root (`daily epoch 12`, …) and its deadline. From the launch machine:
```bash
node scripts/launch.ts guardian-revoke --kind daily --epoch 12 --config launch.config.json
```
That ONE guardian proposal first switches the publisher key off, then revokes the root — so a stolen publisher key can't republish the moment its root is revoked (on-chain, a revoke never resets the publish timer while the publisher is off). It casts the deploy wallet's vote; **one more member** approves it in app.squads.so (guardian multisig), then:
```bash
node scripts/launch.ts guardian-execute --index <N> --config launch.config.json
```
No time lock applies. For a stolen keeper: `guardian-disable --role keeper`. For an honest mistake (bad data, key fine): add `--keep-publisher` to revoke only.

Afterwards fix the cause and set new bot keys through the main multisig (48h): `launch.ts set-roles-propose --publisher <new key>` → approve → `set-roles-execute`. Note: after an hourly root is revoked, the next hourly root's carry-over can't be chained to it (the account is gone), so the watchdog may flag that one root's carry-over — expected after a revoke; check the amounts by hand.

**Rehearse this before launch day's funding:** right after `launch.ts multisig`, run `launch.ts guardian-test` (a memo-only guardian proposal that changes nothing), approve it from a **hardware-wallet** member in app.squads.so, and `guardian-execute` it. That proves the laptop's RPC key, the guardian and the approval path all work before anything is at stake.

Keep the publisher key on a different machine from the deploy key and from `DkUoDn…`, and keep only fee SOL in it.

## 2-of-3 multisig — what a compromise can and cannot do

No single key controls the multisig. An attacker needs **two** of the three member keys. The deploy wallet is the hot one (it lives on the launch machine), so the realistic risk is deploy key + one other. With two keys an attacker could (each only after the 48-hour time lock, with the watchdog alerting): rotate the keeper/publisher bot keys (a malicious publisher could then push bad reward roots — the guardian can still veto them and switch the key off), upgrade `buyback_splitter` until it is frozen, nominate a new treasury-lock authority (7 more days before it could accept), or **upgrade `token_locks`** — which could change the treasury rules, including the 2028 date. Two guardian keys could only revoke roots and switch bot keys off (griefing, not theft). Changing the dev payout wallet needs only the dev wallet itself, by design. They could **not**: change any split/ratio/schedule, redirect creator fees, or upgrade `buyback_splitter` once it is frozen. If the deploy key is ever exposed, the other two members can remove it with a config proposal (also time-locked).

## Findings from the rehearsal (already handled in code)

- Pump bonding-curve buys spend native SOL; PumpSwap buys spend wSOL.
- The coin's mint is the Squads transaction's ephemeral signer, which is what lets the vault mint, configure and lock fees atomically.
