use anchor_lang::prelude::*;
use anchor_lang::system_program;

use crate::constants::*;
use crate::error::TokenomicsError;
use crate::math;
use crate::state::*;

/// Moves lamports out of a system-owned PDA, signing with its seeds.
pub fn pda_transfer<'info>(
    from: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    amount: u64,
    seed: &[u8],
    bump: u8,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let signer: &[&[&[u8]]] = &[&[seed, &[bump]]];
    system_program::transfer(
        CpiContext::new_with_signer(
            system_program::ID,
            system_program::Transfer {
                from: from.clone(),
                to: to.clone(),
            },
            signer,
        ),
        amount,
    )
}

/// Lamports in a system PDA above its rent-exempt floor.
pub fn spendable(acc: &AccountInfo) -> Result<u64> {
    Ok(acc
        .lamports()
        .saturating_sub(Rent::get()?.minimum_balance(0)))
}

#[derive(Accounts)]
pub struct SplitRevenue<'info> {
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bumps.config,
        constraint = config.treasury != Pubkey::default() @ TokenomicsError::SinksNotSet,
        constraint = config.dev_beneficiary != Pubkey::default() @ TokenomicsError::SinksNotSet,
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [NFT_REGISTRY_SEED], bump = nft_registry.bump)]
    pub nft_registry: Box<Account<'info, NftRegistry>>,
    #[account(mut, seeds = [REVENUE_SEED], bump = config.bumps.revenue)]
    pub revenue_vault: SystemAccount<'info>,
    #[account(mut, seeds = [REWARDS_SEED], bump = config.bumps.rewards)]
    pub rewards_vault: SystemAccount<'info>,
    #[account(mut, seeds = [NFT_RESERVE_SEED], bump = config.bumps.nft_reserve)]
    pub nft_reserve: SystemAccount<'info>,
    #[account(mut, seeds = [BUYBACK_SEED], bump = config.bumps.buyback)]
    pub buyback_vault: SystemAccount<'info>,
    #[account(mut, seeds = [LP_SEED], bump = config.bumps.lp)]
    pub lp_vault: SystemAccount<'info>,
    #[account(mut, seeds = [DEV_SEED], bump = config.bumps.dev)]
    pub dev_vault: SystemAccount<'info>,
    /// CHECK: the token_locks TimeLock pinned in config (SOL sent here is locked with it).
    #[account(mut, address = config.treasury @ TokenomicsError::InvalidParam)]
    pub treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Permissionless crank. Splits everything in the revenue vault:
///
/// ```text
///   revenue ──┬─ 50% rewards ──┬─ 90% → rewards_vault   (weekly SOL to holders)
///             │                └─ 10% → nft_reserve     (50 alpha NFTs × 0.2%)
///             ├─ 40% buyback ──┬─ 2/3 → buyback_vault   (swapped for token)
///             │                └─ 1/3 → lp_vault        (paired + burned as LP)
///             ├─  5% → governance treasury (1-year TimeLock)
///             └─  5% → dev_vault (released on the 1st of the following month)
/// ```
pub fn split_revenue(ctx: Context<SplitRevenue>) -> Result<()> {
    let revenue = ctx.accounts.revenue_vault.to_account_info();
    let amount = spendable(&revenue)?;
    require!(amount > 0, TokenomicsError::InsufficientFunds);

    let s = math::split_revenue(amount).ok_or(TokenomicsError::MathOverflow)?;
    let bump = ctx.accounts.config.bumps.revenue;
    let a = &ctx.accounts;
    for (to, amt) in [
        (a.rewards_vault.to_account_info(), s.to_rewards),
        (a.nft_reserve.to_account_info(), s.to_nft_reserve),
        (a.buyback_vault.to_account_info(), s.to_swap),
        (a.lp_vault.to_account_info(), s.to_lp_sol),
        (a.treasury.to_account_info(), s.to_treasury),
        (a.dev_vault.to_account_info(), s.to_dev),
    ] {
        pda_transfer(&revenue, &to, amt, REVENUE_SEED, bump)?;
    }

    ctx.accounts.nft_registry.total_deposited = ctx
        .accounts
        .nft_registry
        .total_deposited
        .checked_add(s.to_nft_reserve)
        .ok_or(TokenomicsError::MathOverflow)?;

    let c = &mut ctx.accounts.config;
    c.roll_dev_month(Clock::get()?.unix_timestamp);
    c.dev_pending = c
        .dev_pending
        .checked_add(s.to_dev)
        .ok_or(TokenomicsError::MathOverflow)?;
    c.total_revenue = c.total_revenue.saturating_add(amount);
    c.total_to_rewards = c.total_to_rewards.saturating_add(s.to_rewards);
    c.total_to_nft_reserve = c.total_to_nft_reserve.saturating_add(s.to_nft_reserve);
    c.total_to_swap = c.total_to_swap.saturating_add(s.to_swap);
    c.total_to_lp_sol = c.total_to_lp_sol.saturating_add(s.to_lp_sol);
    c.total_to_treasury = c.total_to_treasury.saturating_add(s.to_treasury);
    c.total_to_dev = c.total_to_dev.saturating_add(s.to_dev);

    emit!(RevenueSplit {
        amount,
        to_rewards: s.to_rewards,
        to_nft_reserve: s.to_nft_reserve,
        to_swap: s.to_swap,
        to_lp_sol: s.to_lp_sol,
        to_treasury: s.to_treasury,
        to_dev: s.to_dev,
    });
    Ok(())
}

#[event]
pub struct RevenueSplit {
    pub amount: u64,
    pub to_rewards: u64,
    pub to_nft_reserve: u64,
    pub to_swap: u64,
    pub to_lp_sol: u64,
    pub to_treasury: u64,
    pub to_dev: u64,
}
