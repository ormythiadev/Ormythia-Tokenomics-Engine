//! On-chain TWAP oracle for the project token, built from the canonical PumpSwap pool.
//!
//! Only the keeper can call `record_price` (at most once every 55 s; must be alone in its tx) —
//! so outsiders can't fill the window with prices they manipulated around their own call. It stores
//! the pool's EFFECTIVE price — quote vault + virtual_quote_reserves over base vault, exactly
//! what PumpSwap prices swaps from. Buybacks, LP rebalances and LP deposits then refuse to run
//! unless the live price is within 5% of the MEDIAN of the last 30 minutes (≥ 10 samples).
//! A manipulator would have to hold the price off for most of 30 minutes against arbitrage,
//! rather than for one transaction. With too little recent data the guard fails closed.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::TokenAccount;

use crate::constants::*;
use crate::error::TokenomicsError;
use crate::instructions::buyback::{pool_reserves, require_sole_instruction};
use crate::math;
use crate::state::*;

#[derive(Accounts)]
pub struct RecordPrice<'info> {
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bumps.config,
        has_one = pool @ TokenomicsError::InvalidPoolAccount,
        constraint = config.graduated @ TokenomicsError::NotGraduated,
        constraint = config.keeper == payer.key() @ TokenomicsError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(init_if_needed, payer = payer, space = 8 + PriceOracle::INIT_SPACE, seeds = [ORACLE_SEED], bump)]
    pub oracle: Box<Account<'info, PriceOracle>>,
    /// CHECK: pinned in config; owner checked when reading reserves.
    pub pool: UncheckedAccount<'info>,
    #[account(address = config.pool_base_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_base_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = config.pool_quote_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_quote_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: instructions sysvar (address-checked).
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub fn record_price(ctx: Context<RecordPrice>) -> Result<()> {
    require_sole_instruction(&ctx.accounts.instructions_sysvar.to_account_info())?;
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    let (base, _q, eff_quote) = pool_reserves(
        Some(a.pool.to_account_info()),
        Some(&a.pool_base_vault),
        Some(&a.pool_quote_vault),
    )?;
    let price = math::price_x64(base, eff_quote).ok_or(TokenomicsError::InvalidPoolAccount)?;
    let o = &mut ctx.accounts.oracle;
    o.bump = ctx.bumps.oracle;
    require!(
        now >= o.last_ts().saturating_add(ORACLE_MIN_INTERVAL_SECS),
        TokenomicsError::OracleTooSoon
    );
    o.push(now, price);
    emit!(PriceRecorded {
        ts: now,
        price_x64: price
    });
    Ok(())
}

/// Fails unless `spot` is within ORACLE_MAX_DEVIATION_BPS of the 30-minute median.
pub fn check_oracle(oracle: &PriceOracle, spot_price_x64: u128) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let median = oracle
        .median_in_window(now)
        .ok_or(TokenomicsError::OracleStale)?;
    require!(
        math::within_deviation(spot_price_x64, median, ORACLE_MAX_DEVIATION_BPS),
        TokenomicsError::OracleDeviation
    );
    Ok(())
}

#[event]
pub struct PriceRecorded {
    pub ts: i64,
    pub price_x64: u128,
}
