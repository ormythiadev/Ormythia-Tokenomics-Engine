use anchor_lang::prelude::*;

// ─────────────────────────────────────────────────────────────────────────────
// PDA seeds
// ─────────────────────────────────────────────────────────────────────────────

#[constant]
pub const CONFIG_SEED: &[u8] = b"config";
/// SOL intake. Point creator-fee forwarding / any project revenue here.
#[constant]
pub const REVENUE_SEED: &[u8] = b"revenue";
/// Weekly-rewards SOL vault; also token authority of the weekly-rewards token ATA.
#[constant]
pub const REWARDS_SEED: &[u8] = b"rewards";
/// 10% of rewards SOL, reserved for the 50 commemorative alpha NFTs.
#[constant]
pub const NFT_RESERVE_SEED: &[u8] = b"nft_reserve";
/// Buyback SOL vault (2/3 of buyback SOL); owner of the swap wSOL + bought-token ATAs.
#[constant]
pub const BUYBACK_SEED: &[u8] = b"buyback";
/// LP vault (1/3 of buyback SOL + 50% of bought tokens); PumpSwap depositor and LP burner.
#[constant]
pub const LP_SEED: &[u8] = b"lp";
/// Token authority of the daily-airdrop token ATA.
#[constant]
pub const AIRDROP_SEED: &[u8] = b"airdrop";
/// Developer SOL share; accrues per calendar month, releasable on the 1st of the next month.
#[constant]
pub const DEV_SEED: &[u8] = b"dev";
#[constant]
pub const NFT_REGISTRY_SEED: &[u8] = b"nft_registry";
#[constant]
pub const DISTRIBUTION_SEED: &[u8] = b"dist";

// ─────────────────────────────────────────────────────────────────────────────
// Tokenomics ratios — hard-coded on purpose so holders can verify they can
// never be changed by the admin.
// ─────────────────────────────────────────────────────────────────────────────

pub const BPS_DENOMINATOR: u64 = 10_000;
/// Top-level split of incoming SOL: 50% rewards / 40% buyback / 5% treasury / 5% dev.
pub const REWARDS_BPS: u64 = 5_000;
pub const BUYBACK_BPS: u64 = 4_000;
pub const TREASURY_BPS: u64 = 500;
pub const DEV_BPS: u64 = 500;
const _: () = assert!(REWARDS_BPS + BUYBACK_BPS + TREASURY_BPS + DEV_BPS == BPS_DENOMINATOR);
/// Share of rewards SOL diverted to the NFT reserve (10%).
pub const NFT_RESERVE_BPS: u64 = 1_000;
/// Number of commemorative alpha NFTs. Each earns 1/50 of the reserve = 0.2% of rewards SOL.
pub const NFT_COUNT: usize = 50;
/// Buyback SOL → LP: 1 part in 3. The other 2/3 is swapped for the project token.
pub const LP_SOL_NUMERATOR: u64 = 1;
pub const LP_SOL_DENOMINATOR: u64 = 3;
/// Bought tokens → LP: 50% (tokens bought with 2/3 SOL, half of them ≈ value of the 1/3 LP SOL).
pub const LP_TOKEN_BPS: u64 = 5_000;
/// Remaining bought tokens → daily airdrop share (the rest goes to weekly rewards).
pub const AIRDROP_TOKEN_BPS: u64 = 5_000;

// ─────────────────────────────────────────────────────────────────────────────
// Distribution kinds
// ─────────────────────────────────────────────────────────────────────────────

/// Weekly game rewards: project TOKENS from the rewards vault (scored on game data only).
pub const KIND_WEEKLY: u8 = 0;
/// Daily website-connect airdrop: TOKENS from the airdrop vault.
pub const KIND_DAILY: u8 = 1;
/// Hourly holder rewards: SOL from the rewards vault (scored on holdings × holding age).
pub const KIND_HOURLY: u8 = 2;
pub const NUM_KINDS: usize = 3;

/// Account creation via CPI is capped at 10 KiB; the claim bitmap must fit beneath that.
pub const MAX_LEAVES: u32 = 78_000;
pub const DATA_URI_LEN: usize = 96;

// ─────────────────────────────────────────────────────────────────────────────
// Safety bounds for admin-settable parameters
// ─────────────────────────────────────────────────────────────────────────────

/// Upper bound for the post-graduation price guard. The guard quotes from PumpSwap's own
/// effective reserves (vault + virtual_quote_reserves), so ~300 bps covers its ~1.25% fees.
/// Permanent price-guard bounds, chosen at `initialize`: at least 1.5% (PumpSwap's own ~1.25% fee
/// plus impact must fit, or honest swaps would be stuck forever) and at most 5% (what a stolen
/// keeper could lose per swap on top of the oracle band). The launch uses 3%.
pub const MAX_SLIPPAGE_BPS_CAP: u16 = 500;
pub const MIN_SLIPPAGE_BPS: u16 = 150;
pub const MIN_WEEKLY_INTERVAL: i64 = 24 * 60 * 60;
pub const MIN_DAILY_INTERVAL: i64 = 60 * 60;
/// A few minutes of slack so an hourly timer that fires slightly early isn't refused.
pub const MIN_HOURLY_INTERVAL: i64 = 55 * 60;
pub const MAX_CHALLENGE_PERIOD: i64 = 3 * 24 * 60 * 60;
/// Minimum veto window before a published root becomes claimable [weekly, daily, hourly].
pub const MIN_CHALLENGE_PERIOD: [i64; NUM_KINDS] = [24 * 60 * 60, 4 * 60 * 60, 60 * 60];
/// Max share of a vault's FREE (uncommitted) balance one root may pay out [weekly, daily, hourly].
/// Weekly game tokens: up to 100% of the rewards vault's free tokens per root (they build up there
/// until the game's weekly payouts go live, then each week can distribute all of them). Daily
/// airdrop: 100% — everything routed to the airdrop vault goes out each day. Hourly holder SOL: up
/// to 75% of the free SOL per root.
/// The guard against a bad root is the veto window (24h / 4h / 1h) in which the multisig can
/// revoke it, plus the watchdog re-verifying every root.
pub const MAX_PAYOUT_BPS: [u64; NUM_KINDS] = [10_000, 10_000, 7_500];
/// Minimum time claims stay open [weekly, daily, hourly]. Hourly SOL is pushed to holders right
/// after its veto window, so a shorter window keeps fewer hourly accounts (and their rent) open.
pub const MIN_CLAIM_WINDOW: [i64; NUM_KINDS] =
    [7 * 24 * 60 * 60, 7 * 24 * 60 * 60, 2 * 24 * 60 * 60];
pub const MAX_CLAIM_WINDOW: i64 = 365 * 24 * 60 * 60;
/// Max size of one buyback / LP-rebalance swap as a share of the pool's EFFECTIVE quote
/// reserve (1% ≈ 2% price impact). Keeps our own swaps inside the oracle band and caps
/// what a compromised keeper could extract by sandwiching a large swap.
pub const MAX_SWAP_POOL_BPS: u64 = 100;
/// Minimum seconds between two swaps (buyback or LP rebalance, shared): one every 5 minutes
/// (295 s so a 5-minute scheduler with a few seconds of jitter never skips a run).
/// Combined with the 1%-of-pool size cap and the oracle band, this paces buybacks as small
/// swaps; the oracle pauses them if buys push the price >5% from its 30-minute median.
pub const SWAP_COOLDOWN_SECS: i64 = 295;
#[constant]
pub const OPS_SEED: &[u8] = b"ops";
#[constant]
pub const ORACLE_SEED: &[u8] = b"oracle";
/// On-chain TWAP oracle built from the canonical PumpSwap pool's effective price.
pub const ORACLE_SLOTS: usize = 32;
pub const ORACLE_MIN_INTERVAL_SECS: i64 = 55;
pub const ORACLE_WINDOW_SECS: i64 = 30 * 60;
pub const ORACLE_MIN_OBSERVATIONS: usize = 10;
/// Swaps / LP deposits refuse when the live price is further than this from the 30-min median.
pub const ORACLE_MAX_DEVIATION_BPS: u64 = 500;
pub const COMPUTE_BUDGET_PROGRAM_ID: Pubkey =
    pubkey!("ComputeBudget111111111111111111111111111111");
/// Lamports the swap router may spend from the buyback PDA (e.g. temp-account rent).
pub const MAX_ROUTER_LAMPORT_SPEND: u64 = 10_000_000;

// ─────────────────────────────────────────────────────────────────────────────
// External programs
// ─────────────────────────────────────────────────────────────────────────────

/// Pump.fun bonding-curve program.
pub const PUMP_PROGRAM_ID: Pubkey = pubkey!("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
/// PumpSwap AMM program.
pub const PUMPSWAP_PROGRAM_ID: Pubkey = pubkey!("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
/// Jupiter v6 aggregator — default buyback router.
pub const JUPITER_V6_PROGRAM_ID: Pubkey = pubkey!("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
/// token_locks program — the governance treasury must be one of its TimeLock accounts.
pub const TOKEN_LOCKS_PROGRAM_ID: Pubkey = pubkey!("3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE");
/// Developer wallet that receives the 5% dev SOL share (monthly, on the 1st).
/// Set automatically at `initialize`; afterwards only this wallet can rotate it.
pub const DEV_WALLET: Pubkey = pubkey!("DkUoDnGitvcLqDRSehUvFuo4Fw5Lxwq5NZsndM5RXAFy");
/// The governance treasury is the token_locks TimeLock created by this wallet with seed 1:
///   PDA(["timelock", TREASURY_CREATOR, 1u64le], token_locks) = Ed77UoZ7otqhLjCjfxXat49k7Efm5Xq5v3tyxpumRMBa
pub const TREASURY_CREATOR: Pubkey = pubkey!("Evic8yyVQCDixxzezQ95UGrGmUYYPPxsxyJ5iNFRZb9D");
pub const TREASURY_LOCK_SEED: u64 = 1;
pub const TREASURY_LOCK_ADDRESS: Pubkey = pubkey!("Ed77UoZ7otqhLjCjfxXat49k7Efm5Xq5v3tyxpumRMBa");
/// The treasury lock must unlock at exactly 2028-01-01 00:00:00 UTC.
pub const TREASURY_UNLOCK_TS: i64 = 1_830_297_600;
/// Anchor discriminator of token_locks `TimeLock` = sha256("account:TimeLock")[..8].
pub const TIMELOCK_DISCRIMINATOR: [u8; 8] = [254, 6, 114, 1, 127, 220, 253, 110];
/// Swap routers the keeper may use for buybacks / LP rebalancing. Hard-coded: no admin can
/// add one. Every swap is still bounded by size cap, min-out, tamper checks and price guard.
pub const ALLOWED_ROUTERS: [Pubkey; 2] = [JUPITER_V6_PROGRAM_ID, PUMPSWAP_PROGRAM_ID];
pub const WSOL_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");

/// PumpSwap `deposit` Anchor discriminator = sha256("global:deposit")[..8].
pub const PUMPSWAP_DEPOSIT_DISCRIMINATOR: [u8; 8] = [242, 35, 198, 137, 82, 225, 242, 182];

// PumpSwap / Pump.fun PDA seeds used to derive the canonical graduation pool.
pub const PUMP_POOL_AUTHORITY_SEED: &[u8] = b"pool-authority";
pub const PUMPSWAP_POOL_SEED: &[u8] = b"pool";
pub const PUMPSWAP_LP_MINT_SEED: &[u8] = b"pool_lp_mint";
pub const PUMPSWAP_GLOBAL_CONFIG_SEED: &[u8] = b"global_config";
pub const EVENT_AUTHORITY_SEED: &[u8] = b"__event_authority";
/// Graduated Pump.fun coins migrate into pool index 0.
pub const CANONICAL_POOL_INDEX: u16 = 0;
