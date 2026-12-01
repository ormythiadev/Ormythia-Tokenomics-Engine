//! The 5% governance-treasury and 5% developer SOL sinks.
//!
//! * Treasury: SOL goes straight into a `token_locks` TimeLock account, so it is
//!   locked for the same year as the treasury tokens and later governed the same way.
//! * Dev: SOL received during a calendar month (UTC) becomes releasable at
//!   00:00 UTC on the 1st of the next month. `release_dev_sol` is permissionless.

use anchor_lang::prelude::*;

use crate::constants::*;
use crate::error::TokenomicsError;
use crate::instructions::revenue::pda_transfer;
use crate::state::*;

#[derive(Accounts)]
pub struct SetTreasury<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bumps.config, has_one = admin @ TokenomicsError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    pub admin: Signer<'info>,
    /// CHECK: must be an account owned by token_locks (a TimeLock).
    pub treasury: UncheckedAccount<'info>,
}

/// One-time: pins the governance treasury. Cannot be redirected afterwards.
pub fn set_treasury(ctx: Context<SetTreasury>) -> Result<()> {
    let c = &mut ctx.accounts.config;
    require!(c.treasury == Pubkey::default(), TokenomicsError::AlreadySet);
    let t = &ctx.accounts.treasury;
    require_keys_eq!(*t.owner, TOKEN_LOCKS_PROGRAM_ID, TokenomicsError::InvalidTreasury);
    // Anchor discriminator of `TimeLock` = sha256("account:TimeLock")[..8]
    let data = t.try_borrow_data()?;
    require!(
        data.len() >= 8 && data[..8] == crate::constants::TIMELOCK_DISCRIMINATOR,
        TokenomicsError::InvalidTreasury
    );
    c.treasury = t.key();
    emit!(TreasurySet { treasury: c.treasury });
    Ok(())
}

#[derive(Accounts)]
pub struct SetDevBeneficiary<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bumps.config, has_one = admin @ TokenomicsError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    pub admin: Signer<'info>,
}

/// One-time by admin. After that only the dev can rotate it (`rotate_dev_beneficiary`).
pub fn set_dev_beneficiary(ctx: Context<SetDevBeneficiary>, beneficiary: Pubkey) -> Result<()> {
    let c = &mut ctx.accounts.config;
    require!(c.dev_beneficiary == Pubkey::default(), TokenomicsError::AlreadySet);
    require!(beneficiary != Pubkey::default(), TokenomicsError::InvalidParam);
    c.dev_beneficiary = beneficiary;
    emit!(DevBeneficiarySet { beneficiary });
    Ok(())
}

#[derive(Accounts)]
pub struct RotateDevBeneficiary<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bumps.config, has_one = dev_beneficiary @ TokenomicsError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    pub dev_beneficiary: Signer<'info>,
}

pub fn rotate_dev_beneficiary(ctx: Context<RotateDevBeneficiary>, new_beneficiary: Pubkey) -> Result<()> {
    require!(new_beneficiary != Pubkey::default(), TokenomicsError::InvalidParam);
    ctx.accounts.config.dev_beneficiary = new_beneficiary;
    emit!(DevBeneficiarySet { beneficiary: new_beneficiary });
    Ok(())
}

#[derive(Accounts)]
pub struct ReleaseDevSol<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bumps.config, has_one = dev_beneficiary @ TokenomicsError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [DEV_SEED], bump = config.bumps.dev)]
    pub dev_vault: SystemAccount<'info>,
    /// CHECK: address-checked against config.
    #[account(mut)]
    pub dev_beneficiary: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Permissionless: pays the dev every completed month's SOL. Run on/after the 1st.
pub fn release_dev_sol(ctx: Context<ReleaseDevSol>) -> Result<()> {
    let c = &mut ctx.accounts.config;
    c.roll_dev_month(Clock::get()?.unix_timestamp);
    let amount = c.dev_unlocked;
    require!(amount > 0, TokenomicsError::NothingToClaim);
    c.dev_unlocked = 0;
    c.total_dev_released = c.total_dev_released.saturating_add(amount);
    let bump = c.bumps.dev;
    pda_transfer(
        &ctx.accounts.dev_vault.to_account_info(),
        &ctx.accounts.dev_beneficiary.to_account_info(),
        amount,
        DEV_SEED,
        bump,
    )?;
    emit!(DevSolReleased {
        beneficiary: ctx.accounts.dev_beneficiary.key(),
        amount,
    });
    Ok(())
}

#[event]
pub struct TreasurySet {
    pub treasury: Pubkey,
}
#[event]
pub struct DevBeneficiarySet {
    pub beneficiary: Pubkey,
}
#[event]
pub struct DevSolReleased {
    pub beneficiary: Pubkey,
    pub amount: u64,
}
