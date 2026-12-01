use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token_interface::{Mint, TokenInterface};

use crate::constants::*;
use crate::error::TokenomicsError;
use crate::pumpswap;
use crate::state::*;

// ─────────────────────────────────────────────────────────────────────────────
// initialize
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Box<Account<'info, Config>>,

    #[account(
        init,
        payer = admin,
        space = 8 + NftRegistry::INIT_SPACE,
        seeds = [NFT_REGISTRY_SEED],
        bump
    )]
    pub nft_registry: Box<Account<'info, NftRegistry>>,

    #[account(mut, seeds = [REVENUE_SEED], bump)]
    pub revenue_vault: SystemAccount<'info>,
    #[account(mut, seeds = [REWARDS_SEED], bump)]
    pub rewards_vault: SystemAccount<'info>,
    #[account(mut, seeds = [NFT_RESERVE_SEED], bump)]
    pub nft_reserve: SystemAccount<'info>,
    #[account(mut, seeds = [BUYBACK_SEED], bump)]
    pub buyback_vault: SystemAccount<'info>,
    #[account(mut, seeds = [LP_SEED], bump)]
    pub lp_vault: SystemAccount<'info>,
    #[account(mut, seeds = [DEV_SEED], bump)]
    pub dev_vault: SystemAccount<'info>,
    /// CHECK: PDA used only as a token authority; validated by seeds.
    #[account(seeds = [AIRDROP_SEED], bump)]
    pub airdrop_vault: UncheckedAccount<'info>,

    #[account(mint::token_program = token_program)]
    pub token_mint: Box<InterfaceAccount<'info, Mint>>,
    pub token_program: Interface<'info, TokenInterface>,

    /// Only the program's upgrade authority may initialize (prevents init front-running).
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ TokenomicsError::Unauthorized)]
    pub program: Program<'info, crate::program::BuybackSplitter>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ TokenomicsError::Unauthorized)]
    pub program_data: Account<'info, ProgramData>,

    pub system_program: Program<'info, System>,
}

pub fn initialize(
    ctx: Context<Initialize>,
    params: Params,
    keeper: Pubkey,
    publisher: Pubkey,
) -> Result<()> {
    require!(params.validate(), TokenomicsError::InvalidParam);

    let c = &mut ctx.accounts.config;
    c.admin = ctx.accounts.admin.key();
    c.pending_admin = Pubkey::default();
    c.keeper = keeper;
    c.publisher = publisher;
    c.token_mint = ctx.accounts.token_mint.key();
    c.token_program = ctx.accounts.token_program.key();
    c.router_program = JUPITER_V6_PROGRAM_ID;
    c.params = params;
    c.paused = false;
    c.graduated = false;
    c.bumps = Bumps {
        config: ctx.bumps.config,
        revenue: ctx.bumps.revenue_vault,
        rewards: ctx.bumps.rewards_vault,
        nft_reserve: ctx.bumps.nft_reserve,
        buyback: ctx.bumps.buyback_vault,
        lp: ctx.bumps.lp_vault,
        airdrop: ctx.bumps.airdrop_vault,
        nft_registry: ctx.bumps.nft_registry,
        dev: ctx.bumps.dev_vault,
    };
    c.treasury = Pubkey::default();
    c.dev_beneficiary = Pubkey::default();
    c.dev_month_idx = crate::math::month_index_of_ts(Clock::get()?.unix_timestamp);

    let r = &mut ctx.accounts.nft_registry;
    r.total_deposited = 0;
    r.mints = [Pubkey::default(); NFT_COUNT];
    r.claimed = [0; NFT_COUNT];
    r.finalized = false;
    r.bump = ctx.bumps.nft_registry;

    // Pre-fund every SOL-holding PDA to rent-exemption so later transfers of any
    // size (including dust) into them never fail.
    let rent_min = Rent::get()?.minimum_balance(0);
    for vault in [
        ctx.accounts.revenue_vault.to_account_info(),
        ctx.accounts.rewards_vault.to_account_info(),
        ctx.accounts.nft_reserve.to_account_info(),
        ctx.accounts.buyback_vault.to_account_info(),
        ctx.accounts.lp_vault.to_account_info(),
        ctx.accounts.dev_vault.to_account_info(),
    ] {
        let top_up = rent_min.saturating_sub(vault.lamports());
        if top_up > 0 {
            system_program::transfer(
                CpiContext::new(
                    system_program::ID,
                    system_program::Transfer {
                        from: ctx.accounts.admin.to_account_info(),
                        to: vault,
                    },
                ),
                top_up,
            )?;
        }
    }

    emit!(Initialized {
        admin: c.admin,
        token_mint: c.token_mint,
        token_program: c.token_program,
    });
    Ok(())
}

// ─────────────────────────────────────────────────────────────────────────────
// admin setters
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bumps.config, has_one = admin @ TokenomicsError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    pub admin: Signer<'info>,
}

pub fn set_params(ctx: Context<AdminOnly>, params: Params) -> Result<()> {
    require!(params.validate(), TokenomicsError::InvalidParam);
    ctx.accounts.config.params = params;
    emit!(ParamsUpdated { params });
    Ok(())
}

pub fn set_roles(ctx: Context<AdminOnly>, keeper: Pubkey, publisher: Pubkey) -> Result<()> {
    let c = &mut ctx.accounts.config;
    c.keeper = keeper;
    c.publisher = publisher;
    emit!(RolesUpdated { keeper, publisher });
    Ok(())
}

pub fn set_router(ctx: Context<AdminOnly>, router_program: Pubkey) -> Result<()> {
    ctx.accounts.config.router_program = router_program;
    emit!(RouterUpdated { router_program });
    Ok(())
}

pub fn set_paused(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
    ctx.accounts.config.paused = paused;
    emit!(PausedSet { paused });
    Ok(())
}

pub fn propose_admin(ctx: Context<AdminOnly>, new_admin: Pubkey) -> Result<()> {
    ctx.accounts.config.pending_admin = new_admin;
    Ok(())
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bumps.config,
        constraint = config.pending_admin == new_admin.key() @ TokenomicsError::Unauthorized
    )]
    pub config: Box<Account<'info, Config>>,
    pub new_admin: Signer<'info>,
}

pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
    let c = &mut ctx.accounts.config;
    let old = c.admin;
    c.admin = ctx.accounts.new_admin.key();
    c.pending_admin = Pubkey::default();
    emit!(AdminChanged { old, new: c.admin });
    Ok(())
}

// ─────────────────────────────────────────────────────────────────────────────
// graduation
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct RegisterGraduation<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bumps.config)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: verified against the canonical PumpSwap pool derivation + owner.
    pub pool: UncheckedAccount<'info>,
}

/// Permissionless: anyone can flip the program into post-graduation mode once
/// the canonical PumpSwap pool for this mint exists. No trust in the admin needed.
pub fn register_graduation(ctx: Context<RegisterGraduation>) -> Result<()> {
    let c = &mut ctx.accounts.config;
    require!(!c.graduated, TokenomicsError::AlreadyGraduated);
    let derived = pumpswap::derive_canonical_pool(&c.token_mint, &c.token_program);
    let pool = &ctx.accounts.pool;
    require_keys_eq!(pool.key(), derived.pool, TokenomicsError::InvalidPoolAccount);
    require_keys_eq!(*pool.owner, PUMPSWAP_PROGRAM_ID, TokenomicsError::InvalidPoolAccount);
    require!(!pool.data_is_empty(), TokenomicsError::InvalidPoolAccount);
    apply_pool(c, derived);
    Ok(())
}

#[derive(Accounts)]
pub struct AdminSetPool<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bumps.config, has_one = admin @ TokenomicsError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    pub admin: Signer<'info>,
    /// CHECK: must be a PumpSwap-owned account; admin attests it is the right pool.
    pub pool: UncheckedAccount<'info>,
}

/// Fallback only if Pump changes its canonical-pool seeds. Still requires a
/// PumpSwap-owned pool, and the LP mint / vaults are derived from it.
pub fn admin_set_pool(ctx: Context<AdminSetPool>) -> Result<()> {
    let c = &mut ctx.accounts.config;
    require!(!c.graduated, TokenomicsError::AlreadyGraduated);
    let pool = &ctx.accounts.pool;
    require_keys_eq!(*pool.owner, PUMPSWAP_PROGRAM_ID, TokenomicsError::InvalidPoolAccount);
    require!(!pool.data_is_empty(), TokenomicsError::InvalidPoolAccount);
    let derived = pumpswap::derive_pool_accounts(&pool.key(), &c.token_mint, &c.token_program);
    apply_pool(c, derived);
    Ok(())
}

fn apply_pool(c: &mut Config, p: pumpswap::CanonicalPool) {
    c.graduated = true;
    c.pool = p.pool;
    c.lp_mint = p.lp_mint;
    c.pool_base_vault = p.base_vault;
    c.pool_quote_vault = p.quote_vault;
    emit!(Graduated {
        pool: p.pool,
        lp_mint: p.lp_mint,
    });
}

// ─────────────────────────────────────────────────────────────────────────────
// events
// ─────────────────────────────────────────────────────────────────────────────

#[event]
pub struct Initialized {
    pub admin: Pubkey,
    pub token_mint: Pubkey,
    pub token_program: Pubkey,
}
#[event]
pub struct ParamsUpdated {
    pub params: Params,
}
#[event]
pub struct RolesUpdated {
    pub keeper: Pubkey,
    pub publisher: Pubkey,
}
#[event]
pub struct RouterUpdated {
    pub router_program: Pubkey,
}
#[event]
pub struct PausedSet {
    pub paused: bool,
}
#[event]
pub struct AdminChanged {
    pub old: Pubkey,
    pub new: Pubkey,
}
#[event]
pub struct Graduated {
    pub pool: Pubkey,
    pub lp_mint: Pubkey,
}
