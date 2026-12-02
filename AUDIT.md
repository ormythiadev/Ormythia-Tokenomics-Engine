# Audit guide

This is what to hand an auditor, and how to run your own checks first.

## Scope

| Component | Path | Size | Notes |
|---|---|---|---|
| `buyback_splitter` program | `programs/buyback_splitter/src` | ~2,200 lines of Rust (incl. unit tests in `math.rs`) | Revenue split, buyback/LP CPIs into PumpSwap/Jupiter, merkle distributor, NFT drip, dev SOL, treasury pinning. **Primary focus.** |
| `token_locks` program | `programs/token_locks/src/lib.rs` | ~250 lines | Treasury time lock with pinned Realm and governance-only withdrawals. |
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
3. **Swaps** (`execute_buyback`, `rebalance_lp`):
   - router ∈ {Jupiter v6, PumpSwap}
   - no more than `max_swap_lamports` per call, and at least 15 minutes between swaps
   - `min_tokens_out` is enforced
   - the router can't re-point authorities or delegates, or spend more than 0.01 SOL of vault lamports
   - after graduation, output is within `max_slippage_bps` of a constant-product quote on (base vault, quote vault + `virtual_quote_reserves`)
   - the instruction must be top-level and the only non-compute-budget instruction in its transaction
4. `rebalance_lp` can only swap up to the on-chain-computed SOL surplus of the LP vault.
5. `deposit_lp_and_burn` burns 100% of LP tokens received.

**Distributions**

6. Every published root is fully funded and capped at 50% (weekly) / 5% (daily) of free balance.
7. Each leaf pays exactly once, only to the claimant inside the leaf, and never beyond the root's totals.
8. Claims can't open before the veto window (≥ 24h weekly / ≥ 6h daily) or after the deadline.
9. Committed counters never underflow or desync from vault balances, including across revoke and close.

**Treasury lock and admin powers**

10. The treasury lock unlocks exactly at 2028-01-01 00:00 UTC, can't be changed, and is pinned to one Realm whose community mint is the project token.
11. Control passes only to a GovernanceV2 account of that Realm, at least 7 days after nomination. Withdrawals need governance authority *and* an expired lock.
12. The admin can't change params, routers, pools or destinations, and can't pause.
13. `initialize` is callable only by the upgrade authority, and only once.

## Known issues and accepted risks (tell the auditor up front)

- **Pump dependency.**
  - Pump, PumpSwap and Pump Fees are upgradeable by one Pump key (`7gZufw…`) and have admin overrides (`admin_cto*`, `set_creator`).
  - Their published IDLs lagged the deployed code. We found 3 undocumented account requirements on forks.
  - Raw layout offsets are hard-coded: Pool `virtual_quote_reserves` @245, BondingCurve `creator` @49, the canonical-pool PDA seeds, and TimeLock offsets read by `set_treasury`. All were verified against mainnet accounts.
  - If Pump changes the `deposit` layout after the programs are frozen, LP deposits stop permanently. Funds would stay in the LP vault.
- **LP deposit has no price oracle.** The keeper-only, sole-instruction guard prevents same-transaction sandwiches, but a cross-transaction sandwich (e.g. a malicious keeper's own Jito bundle) can skew the deposit ratio. Exposure is bounded by deposit size; the 15-minute swap cooldown doesn't cover deposits.
- **Buyback price guard** reads reserves at instruction start. Cross-transaction manipulation is limited by the 3% tolerance, the 5 SOL cap and the 15-minute cooldown, not eliminated.
- **Pre-graduation buybacks are disabled** at init (no pool to price-check against). Buyback and LP SOL accumulate until graduation; if the coin never graduates, they stay in the vaults.
- **Publisher trust.** Reward scoring is off-chain. Mitigations are funding plus caps, veto windows, and independent root verification in the watchdog. A compromised publisher can still misallocate up to the caps if no veto happens in time.
- **Admin powers kept:** bot-key rotation, root veto, and one-time NFT registration. With a solo multisig these sit behind one key plus a 48h Squads time lock.
- **SPL Governance and Squads** are third-party upgradeable programs.
- **Limits:** up to 78,000 leaves per distribution (bitmap ≤ 10 KiB), and `data_uri` ≤ 96 bytes.

## Test assets for the auditor

```bash
anchor build
cargo test -p buyback_splitter -p token_locks      # 13 unit + 11 LiteSVM integration tests (real SBF binaries)
cd keeper && npm install && npm test && npx tsc --noEmit
```
Mainnet-fork suites, which clone the real Pump, PumpSwap, Pump Fees, Squads and Realms programs (see the script headers for the clone lists):
- `scripts/dev/fork-test.ts` — graduation, buyback CPI, cooldown, routing, LP rebalance, deposit and burn.
- `scripts/dev/fork-graduated-fees.ts` — post-graduation creator fees through locked fee sharing, plus buyback and LP on that pool.
- `scripts/dev/fork-fee-sharing.ts` — bonding-curve fees to the revenue PDA; lock enforcement.
- `scripts/launch.ts` steps — the whole launch with Squads.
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
   - this lets anyone confirm the on-chain bytecode matches the audited source; do it *before* `finalize`
4. Optional: run a **bug bounty** (e.g. Immunefi) with the vault exposure as the reward basis.
5. Then run `launch.ts preflight`, follow `LAUNCH.md`, and `finalize` once you're confident.
