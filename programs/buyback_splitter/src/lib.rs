//! Tokenomics engine for a Pump.fun launch.
//!
//! ```text
//!   revenue_vault (PDA) ◄── creator fees / project SOL
//!     │ split_revenue (permissionless)
//!     ├─ 50% rewards ──┬─ 90% rewards_vault (hourly holder SOL + weekly game tokens, merkle)
//!     │                └─ 10% nft_reserve   (50 NFTs × 0.2% of rewards SOL)
//!     ├─ 40% buyback ──┬─ 2/3 buyback_vault ── execute_buyback (keeper, Jupiter)
//!     │                └─ 1/3 lp_vault (SOL)            │
//!     ├─  5% governance treasury (token_locks TimeLock, unlocks 2028-01-01)
//!     └─  5% dev_vault ── release_dev_sol on the 1st of each month
//!                                                       ▼
//!                                   bought tokens ── route_bought_tokens (permissionless)
//!                                   ├ LP share (value-matched to LP SOL) → lp_vault ── deposit_lp_and_burn → PumpSwap, LP burned
//!                                   ├ ½ of the rest → rewards_vault tokens (weekly game rewards, merkle)
//!                                   └ ½ of the rest → airdrop_vault tokens (daily airdrop, merkle)
//! ```
//!
//! The treasury TimeLock (unlocks 2028-01-01) lives in the separate `token_locks` program, which
//! stays upgradeable by the multisig so governance can be added later; dev SOL vests monthly here.

use anchor_lang::prelude::*;

pub mod constants;
pub mod error;
pub mod instructions;
pub mod math;
pub mod pumpswap;
pub mod state;

use instructions::*;
use state::Params;

declare_id!("3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT");

#[program]
pub mod buyback_splitter {
    use super::*;

    // ── setup & admin ──
    pub fn initialize(
        ctx: Context<Initialize>,
        params: Params,
        keeper: Pubkey,
        publisher: Pubkey,
        guardian: Pubkey,
    ) -> Result<()> {
        admin::initialize(ctx, params, keeper, publisher, guardian)
    }

    pub fn set_roles(
        ctx: Context<AdminOnly>,
        expected_keeper: Pubkey,
        keeper: Pubkey,
        expected_publisher: Pubkey,
        publisher: Pubkey,
    ) -> Result<()> {
        admin::set_roles(ctx, expected_keeper, keeper, expected_publisher, publisher)
    }

    pub fn set_guardian(ctx: Context<AdminOnly>, guardian: Pubkey) -> Result<()> {
        admin::set_guardian(ctx, guardian)
    }

    /// Guardian (or admin): switch off the keeper (0) or publisher (1) bot key immediately.
    pub fn disable_role(ctx: Context<GuardianOrAdmin>, role: u8) -> Result<()> {
        admin::disable_role(ctx, role)
    }

    pub fn propose_admin(ctx: Context<AdminOnly>, new_admin: Pubkey) -> Result<()> {
        admin::propose_admin(ctx, new_admin)
    }

    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        admin::accept_admin(ctx)
    }

    // ── 5% treasury / 5% dev sinks ──
    pub fn set_treasury(ctx: Context<SetTreasury>) -> Result<()> {
        sinks::set_treasury(ctx)
    }

    pub fn rotate_dev_beneficiary(
        ctx: Context<RotateDevBeneficiary>,
        new_beneficiary: Pubkey,
    ) -> Result<()> {
        sinks::rotate_dev_beneficiary(ctx, new_beneficiary)
    }

    pub fn release_dev_sol(ctx: Context<ReleaseDevSol>) -> Result<()> {
        sinks::release_dev_sol(ctx)
    }

    // ── graduation ──
    pub fn register_graduation(ctx: Context<RegisterGraduation>) -> Result<()> {
        admin::register_graduation(ctx)
    }

    // ── revenue / buyback / LP ──
    pub fn split_revenue(ctx: Context<SplitRevenue>) -> Result<()> {
        revenue::split_revenue(ctx)
    }

    pub fn execute_buyback<'info>(
        ctx: Context<'info, ExecuteBuyback<'info>>,
        amount_in: u64,
        min_tokens_out: u64,
        router_data: Vec<u8>,
    ) -> Result<()> {
        buyback::execute_buyback(ctx, amount_in, min_tokens_out, router_data)
    }

    pub fn rebalance_lp<'info>(
        ctx: Context<'info, RebalanceLp<'info>>,
        amount_in: u64,
        min_tokens_out: u64,
        router_data: Vec<u8>,
    ) -> Result<()> {
        buyback::rebalance_lp(ctx, amount_in, min_tokens_out, router_data)
    }

    pub fn record_price(ctx: Context<RecordPrice>) -> Result<()> {
        oracle::record_price(ctx)
    }

    pub fn route_bought_tokens(ctx: Context<RouteBoughtTokens>) -> Result<()> {
        buyback::route_bought_tokens(ctx)
    }

    pub fn deposit_lp_and_burn<'info>(
        ctx: Context<'info, DepositLpAndBurn<'info>>,
        lp_token_amount_out: u64,
        max_base_amount_in: u64,
        max_quote_amount_in: u64,
    ) -> Result<()> {
        lp::deposit_lp_and_burn(
            ctx,
            lp_token_amount_out,
            max_base_amount_in,
            max_quote_amount_in,
        )
    }

    // ── weekly rewards + daily airdrops ──
    #[allow(clippy::too_many_arguments)]
    pub fn publish_distribution(
        ctx: Context<PublishDistribution>,
        kind: u8,
        epoch: u64,
        num_leaves: u32,
        merkle_root: [u8; 32],
        total_sol: u64,
        total_tokens: u64,
        data_uri: String,
    ) -> Result<()> {
        distributor::publish_distribution(
            ctx,
            kind,
            epoch,
            num_leaves,
            merkle_root,
            total_sol,
            total_tokens,
            data_uri,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn claim(
        ctx: Context<Claim>,
        kind: u8,
        epoch: u64,
        index: u32,
        sol_amount: u64,
        token_amount: u64,
        proof: Vec<[u8; 32]>,
    ) -> Result<()> {
        distributor::claim(ctx, kind, epoch, index, sol_amount, token_amount, proof)
    }

    pub fn revoke_distribution(ctx: Context<RevokeDistribution>) -> Result<()> {
        distributor::revoke_distribution(ctx)
    }

    pub fn close_distribution(ctx: Context<CloseDistribution>) -> Result<()> {
        distributor::close_distribution(ctx)
    }

    // ── alpha NFT drip ──
    pub fn register_nfts(ctx: Context<ManageNfts>, start: u8, mints: Vec<Pubkey>) -> Result<()> {
        nft::register_nfts(ctx, start, mints)
    }

    pub fn finalize_nfts(ctx: Context<ManageNfts>) -> Result<()> {
        nft::finalize_nfts(ctx)
    }

    pub fn claim_nft_drip(ctx: Context<ClaimNftDrip>, index: u8) -> Result<()> {
        nft::claim_nft_drip(ctx, index)
    }
}
