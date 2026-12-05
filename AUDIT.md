# Audit guide

This is what to hand an auditor, and how to run your own checks first.

## Scope

| Component | Path | Size | Notes |
|---|---|---|---|
| `buyback_splitter` program | `programs/buyback_splitter/src` | ~2,200 lines of Rust (incl. unit tests in `math.rs`) | Revenue split, buyback/LP CPIs into PumpSwap/Jupiter, merkle distributor, NFT drip, dev SOL, treasury pinning. **Primary focus.** |
| `token_locks` program | `programs/token_locks/src/lib.rs` | ~230 lines | Treasury time lock (2028-01-01); authority = multisig; 7-day authority hand-over. Stays upgradeable by the multisig. |
| Keeper (off-chain) | `keeper/src`, `keeper/scripts` | ~2,000 lines of TypeScript | Scoring, merkle trees, launch orchestration, watchdog. Lower priority: it can only trigger actions the programs allow. Do review `merkle.ts`, `verify-root.ts` and `pumpswap.ts`. |

Toolchain: Anchor 1.2.2, Rust 1.89 (`rust-toolchain.toml`), platform-tools v1.58. Program IDs: `3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT`, `3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE`.

Read first: `TOKENOMICS.md` (design, permissions, trust model) and `LAUNCH.md` (deployment and roles).

## Invariants the auditor should try to break

**Funds and routing**
1. `split_revenue` conserves every lamport: 50 / 40 / 5 / 5, with 10% of the 50% going to the NFT reserve and the 40% split 2/3 swap, 1/3 LP. No destination can be changed after init. The treasury is the pinned lock, and the dev wallet can only be rotated by the dev.
2. No instruction moves funds out of any vault PDA except to:
   - fixed vaults
   - merkle claimants
   - the NFT holder (`claim_nft_drip`)
   - the dev beneficiary
   - PumpSwap pools (deposit) and whitelisted routers (swaps)
3. **Swaps** (`execute_buyback`, `rebalance_lp`) — also ≤ 1% of the pool's effective SOL reserve per swap:
   - router ∈ {Jupiter v6, PumpSwap}
   - no more than `max_swap_lamports` per call, and at least 295 s between swaps — **shared** by `execute_buyback` and `rebalance_lp` (one swap of either kind per 5 minutes)
   - `min_tokens_out` is enforced
   - the router can't re-point authorities or delegates, or spend more than 0.01 SOL of vault lamports
   - after graduation, output is within `max_slippage_bps` of a constant-product quote on (base vault, quote vault + `virtual_quote_reserves`)
   - the instruction must be top-level and the only non-compute-budget instruction in its transaction
4. `rebalance_lp` can only swap up to the on-chain-computed SOL surplus of the LP vault.
5. `deposit_lp_and_burn` burns 100% of LP tokens received.
5a. **Oracle:** after graduation, `execute_buyback`, `rebalance_lp` and `deposit_lp_and_burn` refuse unless the live effective pool price is within 5% of the median of ≥ 10 `record_price` samples from the last 30 minutes (fail-closed when stale). `record_price` is keeper-only, rate-limited to once a minute, sole-instruction and top-level.

**Distributions**

6. Every published root is fully funded and capped at 75% (hourly SOL) / 100% (weekly tokens) / 100% (daily tokens) of free (uncommitted) balance; hourly roots pay SOL only, weekly and daily roots tokens only.
7. Each leaf pays exactly once, only to the claimant inside the leaf, and never beyond the root's totals.
8. Claims can't open before the veto window (≥ 1h hourly / ≥ 24h weekly / ≥ 4h daily) or after the deadline.
9. Committed counters never underflow or desync from vault balances, including across revoke and close.

**Treasury lock and admin powers**

10. `set_treasury` accepts only the canonical lock address with an unlock time of exactly 2028-01-01 00:00 UTC, once; the 5% can never be redirected.
11. Under the current `token_locks` code nothing leaves the lock before the unlock time, not even for the authority; afterwards only the authority can withdraw, and never below rent. A new authority needs a nomination by the current one *and* its own signature at least 7 days later.
12. The admin can't change params, routers, pools or destinations, and can't pause.
13. `initialize` is callable only by the upgrade authority, and only once.

## Known issues and accepted risks (tell the auditor up front)

- **Pump dependency.**
  - Pump, PumpSwap and Pump Fees are upgradeable by one Pump key (`7gZufw…`) and have admin overrides (`admin_cto*`, `set_creator`).
  - Their published IDLs lagged the deployed code. We found 3 undocumented account requirements on forks.
  - Raw layout offsets are hard-coded: Pool `virtual_quote_reserves` @245, BondingCurve `creator` @49, the canonical-pool PDA seeds, and TimeLock offsets read by `set_treasury`. All were verified against mainnet accounts.
  - If Pump adds accounts to `deposit`, the keeper can pass them through `remaining_accounts` (never as signers), so LP deposits keep working. If Pump changes the pool's **data layout** (reserves at offset 245), every guarded path (oracle, buybacks, routing, LP) stops after the programs are frozen and buyback/LP funds would stay in their vaults — the reason to keep a bake-in period under the multisig before `finalize`.
- **On-chain TWAP oracle.** Swaps and LP deposits are checked against a 30-minute median of the pool's own price, so a manipulator must hold the price >5% off for most of 30 minutes against arbitrage. Residual: a sustained manipulation (or genuine fast move) beyond that window, and the 5% band itself. Samples come from the same pool (no external token price exists for a new Pump coin).
- **Buyback price guard** additionally bounds each swap to 3% of a constant-product quote on effective reserves; plus 5 SOL / 1%-of-pool caps and a shared one-swap-per-5-minutes cooldown; the keeper randomizes swap timing and size.
- **Compromised keeper:** the keeper records the oracle samples and runs the swaps, so a stolen keeper key can bias both. Loss is bounded per swap (oracle band + price guard, ≈ 8% worst case of the SOL actually swapped) and accrues with each 5-minute swap — especially right after graduation, when pre-graduation buyback SOL is spent. A route with a non-zero Jupiter platform fee to a keeper-controlled account is one concrete way to reach that bound. The watchdog compares realized buyback prices since its last run with the oracle median and alerts above `MAX_BUYBACK_OVERPAY_BPS` (6%); the **guardian** (no time lock) switches the keeper off at once with `disable_role`, and the main multisig sets a new key (48h). Consider an on-chain daily spend cap if this exposure is unacceptable.
- **Pre-graduation buybacks are impossible**: `initialize` rejects them (no pool to price-check against). Buyback and LP SOL accumulate until graduation; if the coin never graduates, they stay in the vaults.
- **Publisher trust.** Reward scoring is off-chain. Mitigations: fully-funded roots, payout caps, veto windows, and a **guardian** multisig (2-of-3, no time lock) that can revoke a root inside its window and switch the publisher off. The watchdog re-derives every root, recomputes daily/weekly payouts from the game's signed feeds, chains hourly carry-overs and spot-checks top hourly claimants. A compromised publisher can still misallocate hourly SOL up to 75% per root if the guardian doesn't act within the 1h window.
- **Admin powers kept:** bot-key rotation, guardian rotation, root veto, and one-time NFT registration — behind a 2-of-3 multisig plus a 48h Squads time lock. **Guardian powers:** revoke a root during its veto window and switch a bot key off (strictly negative; it can't move funds or set keys).
- **`token_locks` is upgradeable by the multisig on purpose** (to add governance later). The treasury's 2028 lock is therefore only as strong as the 2-of-3 multisig (any two member keys) plus the 48h Squads time lock; the watchdog alerts on any upgrade and on authority changes. Any future upgrade must keep the `TimeLock` layout (append-only) and be audited.
- **Squads** is a third-party upgradeable program.
- **Limits:** up to 78,000 leaves per distribution (bitmap ≤ 10 KiB), and `data_uri` ≤ 96 bytes.

## Test assets for the auditor

```bash
anchor build
cargo test -p buyback_splitter -p token_locks      # 13 unit + 11 LiteSVM integration tests (real SBF binaries)
cd keeper && npm install && npm test && npx tsc --noEmit
```
Mainnet-fork suites, which clone the real Pump, PumpSwap, Pump Fees and Squads programs (see the script headers for the clone lists):
- `scripts/dev/fork-test.ts` — graduation, buyback CPI, cooldown, routing, LP rebalance, deposit and burn.
- `scripts/dev/fork-graduated-fees.ts` — post-graduation creator fees through locked fee sharing, plus buyback and LP on that pool.
- `scripts/dev/fork-fee-sharing.ts` — bonding-curve fees to the revenue PDA; lock enforcement.
- `scripts/launch.ts` steps — the whole launch with Squads, including a `token_locks` upgrade through the multisig.
- `scripts/dev/fork-treasury.ts` — an approved multisig withdrawal before 2028 is refused by `token_locks`.
- `scripts/dev/verify-devnet.ts` — live devnet run (30 checks).

## Before you send it out (self-audit, about a day)

1. `cargo clippy -p buyback_splitter -p token_locks` (currently clean apart from a doc-format nit).
2. `cargo install cargo-audit && cargo audit` — dependency advisories.
3. Fuzz the pure math with property tests:
   - `split_revenue` / `split_tokens_with_lp` conserve every lamport
   - `matched_lp_tokens` ≤ total
   - `lp_rebalance_max_sol` makes the vault pair exactly
   - merkle verify rejects any modified leaf

   Ackee's **Trident** fuzzer works with Anchor programs.
4. Freeze the commit, tag it (e.g. `v1.0.0-audit`), and give the auditor that exact hash.

## Self-audit results (2026-12-02)

| Check | Result | Action |
|---|---|---|
| `cargo clippy` (both programs + all tests) | **clean** (0 warnings) | fixed a doc nit in `token_locks` and test-style nits |
| Property-based fuzzing (`tests/props.rs`, proptest): 11 properties — revenue split, token routing, LP value-matching, LP rebalance, merkle proofs, price/deviation guards, oracle median, pool-layout parsing, claim bitmap, calendar, payout caps | 4,000 cases each in normal runs; **deep run 50,000 cases each (550k total): all pass** | **found 1 real bug:** `lp_rebalance_max_sol` overflowed u128 for large pools (e.g. 1,000 SOL LP vs a 10,000 SOL pool), which would have disabled LP rebalancing at scale. Fixed by computing in lamports. |
| Oracle threat review | `record_price` was permissionless → an outsider could bundle *pump → record → dump* each minute to poison the median | **fixed:** keeper-only recording (LiteSVM test: outsider refused) |
| Mainnet-fork oracle run | our own 2 SOL buyback moved a ~25 SOL-effective pool **~22%**, so the oracle then (correctly) blocked LP deposits and further swaps until the median caught up — large buybacks would repeatedly stall the bot in small pools, and large-impact swaps are what a compromised keeper would sandwich | **fixed:** on-chain cap — one buyback / LP-rebalance swap ≤ **1% of the pool's effective SOL reserve** (≈2% impact); keeper sizes to it (LiteSVM test: oversized swap refused) |
| `cargo audit` (433 crates) | 3 advisories, **none reach the on-chain programs**: `crypto-bigint` (RUSTSEC-2026-0387) and `ctutils` (RUSTSEC-2026-0385) only via `litesvm` (test simulator); `curve25519-dalek` 4.1.3 (RUSTSEC-2026-0620, AVX-512 backend) is a dependency of `solana-address` **only when target_os ≠ solana** — on-chain uses syscalls. 6 "unmaintained" warnings, all transitive via the Solana/Anchor SDK | triaged with reasons in `.cargo/audit.toml`; `cargo audit` → 0 vulnerabilities |
| `npm audit` (keeper) | 15 transitive advisories (6 high, 9 moderate) via `@solana/web3.js` v1 / spl-token / Anchor TS / Squads: `bigint-buffer`, `toml`, `uuid`/`jayson`/`stream-json` | low practical risk (bots talk only to a trusted RPC; no untrusted TOML/buffers). **Run bots only against a private paid RPC.** No non-breaking fix; revisit on `@solana/kit` migration |
| Unchecked accounts | every `UncheckedAccount` is address-, seed- or relation-pinned, or validated in its handler | — |
| `overflow-checks` (release) | on | — |
| Secrets (tracked files + full git history) | none; program keypairs in `target/deploy` are git-ignored | back them up offline |
| Mainnet-fork **every-minute pipeline** run (15 cycles) | buyback and LP rebalance had separate cooldowns → two 1% swaps per minute (~4% impact); the rebalance pushed the price out of the oracle band right before its own deposit (deposit refused); after one buyback the keeper's 2.5% pre-check paused buybacks for the rest of the run | **fixed:** (1) on-chain **shared** cooldown — one swap (buyback *or* rebalance) per minute (unit test added); (2) `lp.ts` deposits first, then rebalances only if the swap slot is free and within band; (3) buybacks are sized to the oracle headroom (post-trade price ≤ median + 2.5%) instead of pausing; (4) fork check corrected: routing pairs LP SOL with tokens first, so early post-graduation buybacks legitimately all go to LP |
| Second 30-cycle fork pipeline run | **found a keeper bug:** `tokenPrice()` rounded lamports-per-raw-token to 6 decimals; pump coins trade near 1e-5 lamports/raw, so prices were off by up to ±5% (and a cheaper coin would round to **0**, breaking the holder USD thresholds in `tokenUsd()`). Headroom sizing bought a full 1% when only ~0.25% was safe | **fixed:** full-precision prices plus a zero/NaN guard in `tokenUsd`; keeper test added for headroom sizing at 1e-3…4e-8 price scales |
| Treasury redesign (no DAO at launch; `token_locks` upgradeable by the multisig) | `set_treasury` keeps the exact-2028 + canonical-address checks; `token_locks`: authority withdraws only after unlock, 7-day hand-over, no governance dependency; layout unchanged. Devnet upgraded + `verify-devnet.ts` all PASS; mainnet-fork launch rehearsal incl. `token_locks` upgrade through Squads (direct upgrade by the deploy wallet refused) and an approved multisig withdrawal before 2028 refused (`StillLocked`); watchdog all OK | **accepted risk, documented:** the multisig can upgrade the treasury rules (48h time lock + watchdog alert); removed `@solana/spl-governance` (npm advisories 15 → 14) |
| External tool review of `buyback.rs` (2026-12-02) | **[Medium, refuted]** pre-funding the `ops` / `oracle` PDAs to brick `init_if_needed`: Anchor 1.2 handles pre-funded PDAs; LiteSVM test `prefunded_ops_and_oracle_pdas_cannot_brick_swaps` passes. **[Medium, confirmed]** `route_bought_tokens` used live pool reserves without the oracle, so a cross-transaction price push could skew the LP / rewards / airdrop split (no theft, misallocation only). **[Low, confirmed]** `allow_pre_graduation_buyback` could be set `true` at init, which would skip the oracle and 1% cap. **[Low, informational]** `paused` is never set true (dead flag, kept for account layout; its checks were removed in the 2026-12-03 cleanup); wSOL top-ups only add to the per-call `sol_spent ≤ amount_in` budget; Token-2022 transfer fees are already measured net | **fixed:** routing after graduation requires the oracle (5% / 30-min band) and the pinned pool; `Params::validate` rejects pre-graduation buybacks. Tests added for both |
| Test suite (final build) | 15 unit + 12 LiteSVM integration + 11 property tests; 11 keeper tests; mainnet-fork suites incl. oracle and 30-cycle pipeline | — |

## Decision: self-audit only (2026-12-02)

No paid third-party audit is planned; the code went through the self-audit above plus external auditing tools. Because `buyback_splitter` becomes immutable, these mitigations are recommended:
- **Delay `finalize`.** Keep `buyback_splitter` upgradeable, only by the multisig behind the 48h time lock with watchdog alerts, for the first months of live operation, so a bug found in production can be patched. Freeze once it has run cleanly through graduation, buybacks, LP and several reward epochs.
- **Start small.** Exposure grows with fees, so problems show up while the vaults are small.
- **Invite review.** Publish the verified build and `SECURITY.md`, and offer a bug bounty (even "case by case").
- **Watch.** The watchdog alerts on every on-chain invariant it can check.

## Choosing an auditor

Pick a firm with deep **Solana/Anchor and CPI** experience, ideally prior DeFi/AMM-integration audits. Well-known Solana auditors include OtterSec, Neodyme, Zellic, Sec3, Halborn, Ackee Blockchain, Accretion and Offside Labs. Ask each for:
- a quote and timeline for ~2.5k lines of Rust, with heavy external CPIs (PumpSwap/Jupiter) and a merkle distributor
- a fix-review round included
- a public report

Get at least two quotes. Prices and availability vary widely, so don't rely on any number here.

**What to tell them:** the invariants above, the known issues, and the threat model:
- the keeper, publisher and admin keys may be compromised
- users are adversarial
- Pump may change underneath you

## After the audit

1. Fix the findings and get the fix review.
2. Fill in `security.json` (security contact, policy URL, source repo and commit). It still has Anchor's template placeholders; it's published with the program for whitehats.
3. Make a **verifiable build** and publish verification:
   - `solana-verify build`, deploy, then `solana-verify verify-from-repo --program-id <id> <public repo URL>`
   - this lets anyone confirm the on-chain bytecode matches the audited source; do it *before* `finalize` (and for every later `token_locks` upgrade)
4. Optional: run a **bug bounty** (e.g. Immunefi) with the vault exposure as the reward basis.
5. Then run `launch.ts preflight`, follow `LAUNCH.md`, and `finalize` once you're confident.

## Independent AI review (2026-12-04) and fixes

Three independent reviews (on-chain program, off-chain bots/ops, adversarial economics/launch) were run on commit `88ad27b`. Every finding was checked against the code; all confirmed ones are fixed:

| Finding | Severity | Fix |
|---|---|---|
| The veto can't land in time: revokes needed the admin vault, which has a 48h time lock, longer than every veto window (1h/4h/24h) | Critical | New `guardian` (second Squads multisig, same voters, 2-of-3, **no time lock**): `revoke_distribution` accepts guardian or admin; `disable_role` switches the keeper/publisher off immediately. `set_guardian` is admin-only. Test: `guardian_revokes_roots_and_disables_bot_keys` |
| `buyback_splitter` upgradeable by the hot deploy wallet alone until `finalize` | High | `launch.ts program-authority` hands it to the multisig vault right after `init`; freezing goes through `finalize-propose`/`-execute` |
| Watchdog only checked file ↔ root, not that payouts are legitimate | High | Daily/weekly payouts recomputed exactly from the embedded signed feeds (`src/recompute.ts`); hourly carry-overs must chain from the previous root (bounded accrual in empty hours); ≥3 of the top-10 hourly claimants holding <1% of their paid-for balance alerts |
| Daily airdrop sybil farming (equal share per wallet) | High | Weighted by holding (min of the day's TWAB and the current balance) × streak; 1,000-token minimum |
| Hourly carry lost on empty hours / duplicated after a crash between publish and save | Medium | Carry saved every hour, applied once per hour, and moved on only when the root is confirmed on-chain (`.pending` recovery) |
| A failed upload/publish made the next daily run skip that day | Medium | Data files stay `.pending` until their root is on-chain; recovery promotes or discards them |
| Concurrent publisher jobs could race | Medium | One shared publisher lock (hourly, daily, weekly, push-claims) with waiting; snapshot has its own |
| Snapshot not crash-safe; a bad RPC answer would record mass sells | Medium | Atomic `state.json`; one write per snapshot; refuses a >20% holder-count drop; torn event lines are skipped |
| Missing `EXCLUDE_FILE` silently ignored | Medium | Now an error; `install.sh` creates `[]`; treasury lock and `SQUADS_VAULT` always excluded |
| Weekly feed could be replayed; window check was tautological | Medium | Feed must be exactly one week, newer than the last published one, never reused (sha256) |
| `install.sh` ran the unpinned branch tip on key-holding servers | Medium | `REF=<full commit hash>` pins a reviewed commit |
| `route_bought_tokens` could omit `lp_wsol` to skew the split | Low | Always required (created if missing) |
| PumpSwap `deposit` couldn't take new accounts after freeze | Medium | `remaining_accounts` passed through (never as signers) |
| Unsigned fields in feed records (`streakDays` beside `points`) | Low | Record shape is bound to the feed's source; extra fields are refused |
| Snapshot / buyback timing predictable | Low | Snapshot at a random moment in each 10-min window; swap minute and size randomized |
| Pipeline/ops: webhook failures swallowed, unrouted tokens not watched, `tokenAmount` read RPC errors as 0 | Low | Webhook failure logged; watchdog alerts on tokens sitting in the buyback vault; RPC errors now throw |
| Secrets: webhook URL in `ps`, key files briefly world-readable, ssh host as an option | Low | URL via curl stdin; `umask 077` writes with owners set; host validated and passed after `--` |
| systemd / `tk-run` sandboxing gaps | Low | `SystemCallFilter=@system-service`, `ProtectProc=invisible`, `ProcSubset=pid`, `ProtectKernelLogs`, `RemoveIPC`; `tk-run` runs with the same sandbox |
| Treasury lock authority not checked | Info | `setup.ts treasury` refuses an existing lock with another authority and verifies it after creation; `status` shows it |
| Token-2022 hooks/permanent delegate on the mint | Info | `launch.ts init` refuses a mint with TransferHook, PermanentDelegate, TransferFee, NonTransferable or DefaultAccountState |
| `claim_nft_drip` with index ≥ 50 panicked | Info | Bounds-checked lookup |

Accepted (documented, not changed): a stolen keeper can extract value within the price-guard slack until the guardian switches it off; anyone can donate SOL to the LP vault (griefing only — it becomes burned liquidity); pool data-layout changes by Pump (keep the bake-in before freezing); the dev wallet alone controls the dev payout address (by design).

## Second independent AI review (2026-12-05) and fixes

Three new reviews ran on the public commit `c85a220` (fresh clone of GitHub `main`): on-chain (no Critical/High/Medium), bots/ops, and adversarial/launch (verdict "no-go as it stands, all blockers off-chain"). Plus a free dependency scan of all 563 locked versions against OSV.dev. Every finding was checked against the code; the confirmed ones are fixed:

| Finding | Severity | Fix |
|---|---|---|
| Watchdog blind to a stolen-publisher root: single-leaf roots, any weekly root before the game is live, hourly scores taken from the file | High | Weekly/daily roots alert when their feed signer isn't configured; payees (hourly and daily) are checked against their **on-chain** balance — one payee taking ≥10% while holding <10% of its paid-for balance, or ≥3 thin among the top 10, alerts; most of an hour's SOL going to wallets not scored the previous hour alerts |
| Daily recompute trusted the publisher's own parameters | High | The watchdog pins the minimum holding (`DAILY_MIN_HOLDING_TOKENS`) and the required exclusions (program vaults, pool, bonding curve, treasury lock, multisig vault) itself |
| Hourly carry chain bypassable (null/odd `carriedFromEpoch`, limits read from the file) | High | Must chain from exactly epoch − 1; a missing previous root with carry-over alerts; the minimum payout comes from the watchdog's env and empty hours are bounded by the time between roots |
| Emergency runbook revoked first; a stolen publisher could republish at once (revoke reset the timer) | High | `guardian-revoke` disables the publisher and revokes in ONE proposal; on-chain, a revoke resets the publish timer only for the latest root and only while the publisher is enabled. Test: `revoke_after_disabling_publisher_keeps_the_cadence` |
| A queued `set_roles` could re-enable a key the guardian disabled | Low (on-chain) | `set_roles` takes the expected current keys and fails with `RoleChanged` if they changed; `launch.ts set-roles-propose/-execute` |
| `deposit_lp_and_burn` had no post-CPI checks | Low (on-chain) | Same guarantees as the swap path: vault token accounts keep owner, no delegate / close authority; lamport spend ≤ `MAX_ROUTER_LAMPORT_SPEND`; spent ≤ the maxima |
| Watchdog false alarms on older daily/weekly roots ("feed is stale") | Medium | Feeds are judged as of their own day |
| Hourly could silently skip an hour (cadence vs late root) | Medium | Waits out the cadence (≤30 min) or exits non-zero (alert); lock timeouts exit non-zero too |
| Lock races (empty pid read, EPERM, pid reuse after reboot) | Medium | pid + boot id written before the lock exists (hard link); EPERM = alive; previous-boot locks are stale |
| Watchdog: unbounded data-file download; one-shot alerts if the webhook failed | Medium | Only ipfs/ar/https URIs, 64 MB cap, streamed; the baseline advances only once alerts were delivered; long alerts are chunked for Discord |
| `install.sh`: failed `git fetch` deployed stale code; generated keys briefly world-readable | Medium | Fetch failure aborts; keys written under `umask 077`. HOSTING installs are pinned with `REF=<commit>` |
| Launch order windows (deploy key admin / `token_locks` authority while SOL flows); stale state file could hand authority to a rehearsal address | Medium | Enforced order init → program-authority → locks-authority → treasury; every authority step checks the multisig and vault exist on this cluster with the configured voters; runbook: one sitting, fresh state file |
| `HOURLY_SOL_BPS` presented as a security control | High (docs) | Corrected: it only binds the honest bot |
| Emergency commands could fail from the laptop (keeper key IP-locked) | Medium | Runbook: set `HELIUS_LAUNCH_API_KEY` and rehearse a guardian proposal before funding |
| SOL-only pushes to wallets without a token account / 0-SOL wallets | Medium/Low | The push bot skips leaves below the rent they'd need or cost (holders can still self-claim) |
| Small items | Low | blank `DAILY_MIN_HOLDING_TOKENS` refused; snapshot staleness 30 min; torn event line can't swallow the next event; fsync'd atomic writes; pending files get a 10-min grace before being discarded; freeze authority / Pausable / ConfidentialTransfer mints refused; RPC URL passed to the solana CLI via a private config file; webhook only on the watchdog; `SystemCallErrorNumber=EPERM`; `init` shows and guards the permanent params; `coin-execute` fails unless fee sharing is 100% → revenue PDA and locked; stale docs (TOKENOMICS, lib.rs, sinks.rs, buyback.ts) |
| OSV.dev advisories | Info | None reach the deployed program: `curve25519-dalek` is only built off-chain (x86 AVX-512 bug); `crypto-bigint` / `ctutils` are test-side. npm: `bigint-buffer`, `stream-json`, `toml`, `uuid` inside the Solana client libraries (hostile-input parsing; fixes are major-version jumps) — monitored |

Accepted (unchanged): `MAX_ROUTER_LAMPORT_SPEND` stays 0.01 SOL per swap (no route is known to need less; a stolen keeper is switched off by the guardian); `claim` still creates the claimant's token account for SOL-only leaves (the push bot now skips uneconomic ones); the $200/wallet daily cap gives very large holders a reason to split wallets (your choice); hourly rewards to program-owned wallets (smart-contract wallets) are paid like any holder.

## Third independent AI review (2026-12-05) and fixes

Three reviews of the public commit `4029b62` plus all fork tests (Fork A incl. the new LP post-checks against real PumpSwap on a Token-2022 coin, 2-of-3 multisig, Fork B fee path — all PASS). On-chain verdict: "ready to deploy as written, no Critical/High/Medium". Bots: "no fund-loss bugs; fix likely false alarms". Launch readiness: "no-go until H1–H3, then go". A real Pump coin on the fork was inspected: Token-2022, no mint/freeze authority, only MetadataPointer + TokenMetadata — the launch checks pass on it.

| Finding | Severity | Fix |
|---|---|---|
| Hourly payouts not recomputed — a stolen publisher could list wallets with `twab: 0` or seeded wallets | High | `recomputeHourly`: holder payouts must follow exactly from the file's scores (weight = TWAB × age bracket, capped shares, carry first, the watchdog's own minimum payout), bot top-ups capped; then top payees' real on-chain balances are checked against their scored TWAB |
| Share-cap false alarms on honest early roots (few holders, ×5 age) | High | Every kind is now recomputed exactly, so the generic share cap defaults off (`MAX_LEAF_SHARE_BPS=10000`) |
| Bot keys: docs said the installer generates them; the vault actually does | High (docs) | LAUNCH/HOSTING corrected; preflight (run through the vault) compares `launch.config.json` bots with the vault's keys |
| Watchdog could be silent (optional webhook, same server as the publisher) | High | Webhook mandatory for the watchdog role (its timer stays off without one); daily 💚 heartbeat; a separate watchdog server documented as recommended |
| `SQUADS_VAULT` unset on the publisher → permanent false alarm | Medium | Hourly/daily/weekly refuse to run on a real cluster without `SQUADS_VAULT` |
| Hourly could exceed its 3000 s systemd timeout | Medium | `TimeoutStartSec=5400` (pipeline 330, watchdog 290) |
| First hourly root false alarm (empty hours before the first payout) | Medium | Only hours where something accrued count; the first root's bound is no longer 24 h |
| Balance checks read RPC errors / non-ATA holdings as zero | Medium | All of an owner's token accounts are summed; errors retry and are skipped, never counted as "holds nothing" |
| Sudden-recipient-switch alarm too sensitive | Medium | Only with ≥ 30 previously scored wallets |
| Watchdog re-fetched every live root every 5 minutes | Medium | Roots verified once are cached outside their veto window |
| Lock: pid reuse after reboot | Medium | pid + boot id + process start time |
| Snapshot guard weak with few holders | Medium | Any drop of >10% (or any drop below 50 holders) is re-read; the two reads must agree; a >50% drop is refused |
| Pyth staleness lost the hour | Medium | Price lookups retried |
| Daily per-wallet cap read from the file | Medium | Watchdog pins `DAILY_MAX_PER_WALLET_USD` |
| Handover / time-lock order not enforced; time-lock config change could strand a pending handover | Medium | `handover-propose` needs `treasury`; `timelock-propose` needs the vault to be admin and nothing pending; `init` needs a verified `coin-execute` |
| No way to rehearse the emergency path | Medium | `launch.ts guardian-test` (memo-only guardian proposal) — run it right after `multisig`, approve from a hardware wallet |
| `HELIUS_LAUNCH_API_KEY` missing silently fell back to the keeper key | Medium | Preflight fails without it |
| On-chain slippage bound too loose (10–3000 bps, permanent) | Low (on-chain) | Bounds now 150–500 bps (launch uses 300) |
| A router/deposit could leave a vault below rent-exemption | Low (on-chain) | Post-CPI check: vault ≥ rent minimum |
| `set_roles` checked both keys even when only one changes | Info (on-chain) | Only a changing key must match its expected value. Test: `set_roles_checks_only_the_changing_key` |
| Small items | Low | `AlreadyClaimed` races aren't failures; lost carry file still chains from epoch − 1; mint authority, MintCloseAuthority and InterestBearing mints refused; burn address excluded; localhost http only on a local RPC; error text truncated; NFT-reserve power disclosed; revoke → next-root carry note documented; stale doc lines fixed |

## Fourth independent AI review (2026-12-05) and fixes

Reviews of the public commit `f6038fe`: on-chain verdict **"Go — no fund-moving or bricking bugs"**; launch go/no-go "no-go today, go once three items are done (each under an hour)". (The bots/watchdog review was cut short by a usage limit and is re-run separately.) All fork tests passed on `f6038fe` (Fork A with the rent-floor check, the 2-of-3 multisig, Fork B's real fee path and exact split).

| Finding | Severity | Fix |
|---|---|---|
| Hourly check could still be fooled: arbitrary wallets listed as "bot top-ups"; inflated TWAB on real wallets; honest holders silently left out | High | Top-ups only to the on-chain keeper / publisher; top payees' scored end balance and TWAB must match what they hold on-chain (≥ 2 mismatches alert); a scored set that halves from one hour to the next alerts |
| Watchdog next to the publisher key; a missing heartbeat noticed only after a day | High | External dead-man's switch (`HEARTBEAT_URL`, e.g. a free healthchecks.io check pinged every run, `/fail` on alerts); runbook installs the watchdog on its own host (row C) |
| `coin-execute` not re-runnable after a failed check; `coin-propose` could create a second coin | Medium | `coin-execute` verifies an already-executed proposal; `coin-propose` refuses when one exists |
| Watchdog template re-enabled the 25 % share cap | Medium | Template sets `MAX_LEAF_SHARE_BPS=10000` |
| `init` accepted leftover in-range `MAX_SWAP_LAMPORTS` / `MAX_SLIPPAGE_BPS` | Medium | Any of the permanent-param variables set in the environment is refused (unless `ALLOW_CUSTOM_PARAMS=1`) |
| A router path could assign/allocate the vault while keeping its lamports | Low (on-chain) | Post-CPI: the vault must still be a system-owned, zero-data account (swap and LP paths) |
| Keeper swapped the vault down to exactly rent | Low | 0.01 SOL headroom |
| Runbook: preflight not via the vault; `-u mainnet-beta` bypassing the Helius key; `security.json` upload claim; rehearsal ordering; installs without `REF`; "alerts optional" | Low (docs) | Corrected |

Accepted: `max_slippage_bps` is permanent — the launch uses 300 bps (PumpSwap's fee is ~1.25 %); if Pump ever raised its fee above that margin, buybacks would pause and the SOL would stay safely in the vaults.

## Fifth review — watchdog (2026-12-05) and fixes

A dedicated bots/watchdog review of the public commit `3c4226b` (all fork tests had passed on it) found ways a stolen publisher key could still fool the hourly check, plus false alarms and robustness gaps. No on-chain code changed in this round. All findings are fixed and each attack is a unit test:

| Finding | Severity | Fix |
|---|---|---|
| One wallet listed many times in `scores` multiplied its weight | Critical | Duplicate scores rejected |
| `carriedOut` never checked — a fake carry-over could be paid the next hour without any balance check | Critical | `carriedOut` must equal exactly what the hour leaves unpaid (recomputed); carry-only payees must still hold tokens (≥3 empty → alert) |
| Hour window / empty hours taken from the file | High | Window must be exactly one hour ending ≤2 h before the chain publish time; empty hours bounded by the chain time between the two roots |
| Only the top 10 checked; holding ages unverified (×5) | High | Ages can't exceed the coin's age (`LAUNCH_TS`); Σ TWAB and Σ end balances ≤ supply; every payee taking ≥1% (up to 30) checked against all its on-chain token accounts; one inflated payee taking ≥20% alerts on its own |
| `maxShareBps` taken from the file | High | Pinned (`HOURLY_MAX_SHARE_BPS`) |
| Hourly roots not checked against the required exclusions; excluded wallets could be scored | High | Exclusions pinned for hourly too (plus `REQUIRED_EXCLUDED`); an excluded wallet in the scores alerts |
| O(leaves × scores) lookups could time the watchdog out | High | Map lookups; per-run balance cache |
| False alarms: a whale selling during the veto window; balance checks run late on old roots; organic growth / price-floor jumps | Medium | Single thin payee only alerts at ≥25% of the root; balance checks only inside the veto window; switch rule needs ≤5 newcomers; halving rule ignores a jump in the USD floor |
| Transient fetch/RPC errors became alerts or crashed the run | Medium | Data files retried (no redirects); each section isolated; every RPC request has a timeout |
| Daily/weekly feed could be replayed | Low | Each root's feed must be newer than the previous root's |
| Webhook only Discord-shaped; `EXCLUDE_FILE` not pinned; sort comparator | Low | `{content, text}` (Discord + Slack); `REQUIRED_EXCLUDED`; comparator fixed |
