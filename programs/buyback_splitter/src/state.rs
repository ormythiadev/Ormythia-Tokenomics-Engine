use anchor_lang::prelude::*;

use crate::constants::*;

/// Admin-tunable operational parameters. Tokenomic ratios are NOT here — they are
/// compile-time constants (see constants.rs) so they can never be changed.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Debug, PartialEq)]
pub struct Params {
    /// Max lamports a single `execute_buyback` may swap (limits price impact / blast radius).
    pub max_swap_lamports: u64,
    /// Post-graduation price guard vs. constant-product quote from pool reserves.
    pub max_slippage_bps: u16,
    /// Allow buybacks on the Pump.fun bonding curve (no pool-reserve price guard there).
    pub allow_pre_graduation_buyback: bool,
    /// Minimum seconds between distributions, per kind [weekly, daily].
    pub min_epoch_interval: [i64; NUM_KINDS],
    /// Seconds after publish during which admin may revoke a bad root, per kind.
    pub challenge_period: [i64; NUM_KINDS],
    /// Seconds claims stay open once the challenge period ends, per kind.
    pub claim_window: [i64; NUM_KINDS],
}

impl Params {
    pub fn validate(&self) -> bool {
        // Pre-graduation buybacks can't be price-checked (no pool → no oracle, no 1%-of-pool cap),
        // so they can never be enabled: buyback and LP SOL wait for graduation.
        !self.allow_pre_graduation_buyback
            && self.max_slippage_bps >= MIN_SLIPPAGE_BPS
            && self.max_slippage_bps <= MAX_SLIPPAGE_BPS_CAP
            && self.max_swap_lamports > 0
            && self.min_epoch_interval[KIND_WEEKLY as usize] >= MIN_WEEKLY_INTERVAL
            && self.min_epoch_interval[KIND_DAILY as usize] >= MIN_DAILY_INTERVAL
            && self.min_epoch_interval[KIND_HOURLY as usize] >= MIN_HOURLY_INTERVAL
            && self
                .challenge_period
                .iter()
                .zip(MIN_CHALLENGE_PERIOD)
                .all(|(p, min)| *p >= min && *p <= MAX_CHALLENGE_PERIOD)
            && self
                .claim_window
                .iter()
                .zip(MIN_CLAIM_WINDOW)
                .all(|(w, min)| *w >= min && *w <= MAX_CLAIM_WINDOW)
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Default, Debug)]
pub struct Bumps {
    pub config: u8,
    pub revenue: u8,
    pub rewards: u8,
    pub nft_reserve: u8,
    pub buyback: u8,
    pub lp: u8,
    pub airdrop: u8,
    pub nft_registry: u8,
    pub dev: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    /// Should be a Squads multisig.
    pub admin: Pubkey,
    /// Two-step admin handover target (Pubkey::default() = none).
    pub pending_admin: Pubkey,
    /// Bot allowed to run swaps and LP deposits.
    pub keeper: Pubkey,
    /// Bot allowed to publish merkle roots (hourly SOL, weekly game tokens, daily airdrops).
    pub publisher: Pubkey,
    pub token_mint: Pubkey,
    /// SPL Token or Token-2022, whichever owns `token_mint`.
    pub token_program: Pubkey,
    /// Whitelisted swap router for buybacks (Jupiter v6 by default).
    pub router_program: Pubkey,
    pub params: Params,
    /// Emergency guardian (a second Squads multisig with NO time lock). It can only revoke a
    /// distribution during its veto window and switch off the keeper / publisher bot keys —
    /// it can never move funds, publish, or set new bot keys. Rotated by the admin.
    pub guardian: Pubkey,

    // ── 5% treasury + 5% dev sinks ──
    /// token_locks TimeLock account (1-year lock → governance). Set once.
    pub treasury: Pubkey,
    /// Receives the dev SOL share. Set once by admin, then only the dev can rotate it.
    pub dev_beneficiary: Pubkey,
    /// Dev SOL received during `dev_month_idx` (not yet releasable).
    pub dev_pending: u64,
    /// Dev SOL from completed months, releasable now.
    pub dev_unlocked: u64,
    /// Calendar month (year*12 + month-1, UTC) that `dev_pending` belongs to.
    pub dev_month_idx: i64,

    // ── PumpSwap graduation ──
    pub graduated: bool,
    pub pool: Pubkey,
    pub lp_mint: Pubkey,
    pub pool_base_vault: Pubkey,
    pub pool_quote_vault: Pubkey,

    pub bumps: Bumps,

    // ── Distribution accounting (keeps every published root fully funded) ──
    pub rewards_sol_committed: u64,
    pub rewards_token_committed: u64,
    pub airdrop_token_committed: u64,
    pub last_epoch: [u64; NUM_KINDS],
    pub last_published_at: [i64; NUM_KINDS],

    // ── Lifetime stats (for dashboards) ──
    pub total_revenue: u64,
    pub total_to_rewards: u64,
    pub total_to_treasury: u64,
    pub total_to_dev: u64,
    pub total_dev_released: u64,
    pub total_to_nft_reserve: u64,
    pub total_to_swap: u64,
    pub total_to_lp_sol: u64,
    pub total_sol_swapped: u64,
    pub total_tokens_bought: u64,
    pub total_lp_burned: u64,
    pub total_sol_claimed: u64,
    pub total_tokens_claimed: u64,
}

impl Config {
    /// Moves last months' pending dev SOL into the releasable bucket once a new
    /// calendar month (UTC) has begun — i.e. at 00:00 UTC on the 1st.
    pub fn roll_dev_month(&mut self, now: i64) {
        let cur = crate::math::month_index_of_ts(now);
        if cur > self.dev_month_idx {
            self.dev_unlocked = self.dev_unlocked.saturating_add(self.dev_pending);
            self.dev_pending = 0;
            self.dev_month_idx = cur;
        }
    }

    pub fn vault_seed_and_bump(&self, kind: u8) -> (&'static [u8], u8) {
        if kind == KIND_WEEKLY || kind == KIND_HOURLY {
            (REWARDS_SEED, self.bumps.rewards)
        } else {
            (AIRDROP_SEED, self.bumps.airdrop)
        }
    }
}

/// Registry of the 50 commemorative alpha NFTs and their SOL drip accounting.
/// Each NFT is entitled to `total_deposited / 50` over its lifetime; the claim
/// follows the NFT, so whoever holds it when claiming receives the accrued SOL.
#[account]
#[derive(InitSpace)]
pub struct NftRegistry {
    /// Cumulative lamports ever sent to the NFT reserve.
    pub total_deposited: u64,
    pub mints: [Pubkey; NFT_COUNT],
    /// Lamports already claimed per NFT slot.
    pub claimed: [u64; NFT_COUNT],
    pub finalized: bool,
    pub bump: u8,
}

impl NftRegistry {
    pub fn entitlement_per_nft(&self) -> u64 {
        self.total_deposited / NFT_COUNT as u64
    }
}

/// One published merkle distribution (a weekly reward epoch or a daily airdrop day).
/// The claim bitmap (1 bit per leaf) is stored as raw bytes directly after this
/// header in the same account, at offset `8 + Distribution::INIT_SPACE`.
#[account]
#[derive(InitSpace)]
pub struct Distribution {
    pub kind: u8,
    pub epoch: u64,
    pub merkle_root: [u8; 32],
    pub num_leaves: u32,
    pub total_sol: u64,
    pub total_tokens: u64,
    pub claimed_sol: u64,
    pub claimed_tokens: u64,
    pub num_claimed: u32,
    pub published_at: i64,
    pub claims_open_at: i64,
    pub claim_deadline: i64,
    pub rent_payer: Pubkey,
    /// IPFS/Arweave URI of the full leaf set + scoring inputs, so anyone can audit the root.
    pub data_uri: [u8; DATA_URI_LEN],
    pub bump: u8,
}

impl Distribution {
    pub const BITMAP_OFFSET: usize = 8 + Distribution::INIT_SPACE;

    pub fn bitmap_len(num_leaves: u32) -> usize {
        (num_leaves as usize).div_ceil(8)
    }

    pub fn space(num_leaves: u32) -> usize {
        Self::BITMAP_OFFSET + Self::bitmap_len(num_leaves)
    }
}

/// Rate-limit bookkeeping for keeper actions (separate account so `Config` keeps its layout).
#[account]
#[derive(InitSpace)]
pub struct OpsState {
    pub last_buyback_ts: i64,
    pub last_rebalance_ts: i64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Default, Debug)]
pub struct Observation {
    pub ts: i64,
    /// Effective quote per base (lamports per raw token) as Q64.64.
    pub price_x64: u128,
}

/// Ring buffer of pool price observations (manipulation-resistant reference price).
#[account]
#[derive(InitSpace)]
pub struct PriceOracle {
    pub obs: [Observation; ORACLE_SLOTS],
    pub head: u8,
    pub count: u8,
    pub bump: u8,
}

impl PriceOracle {
    pub fn last_ts(&self) -> i64 {
        if self.count == 0 {
            return 0;
        }
        let i = (self.head as usize + ORACLE_SLOTS - 1) % ORACLE_SLOTS;
        self.obs[i].ts
    }

    pub fn push(&mut self, ts: i64, price_x64: u128) {
        self.obs[self.head as usize] = Observation { ts, price_x64 };
        self.head = ((self.head as usize + 1) % ORACLE_SLOTS) as u8;
        self.count = (self.count as usize + 1).min(ORACLE_SLOTS) as u8;
    }

    /// Median price of observations inside the window, if there are enough of them.
    pub fn median_in_window(&self, now: i64) -> Option<u128> {
        let mut v: Vec<u128> = self.obs[..self.count as usize]
            .iter()
            .filter(|o| o.ts > 0 && now - o.ts <= ORACLE_WINDOW_SECS && o.ts <= now)
            .map(|o| o.price_x64)
            .collect();
        crate::math::median(&mut v, ORACLE_MIN_OBSERVATIONS)
    }
}
