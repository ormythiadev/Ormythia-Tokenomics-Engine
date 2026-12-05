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
    guardian: Pubkey,
) -> Result<()> {
    require!(params.validate(), TokenomicsError::InvalidParam);
    require!(guardian != Pubkey::default(), TokenomicsError::InvalidParam);

    let c = &mut ctx.accounts.config;
    c.admin = ctx.accounts.admin.key();
    c.pending_admin = Pubkey::default();
    c.keeper = keeper;
    c.publisher = publisher;
    c.token_mint = ctx.accounts.token_mint.key();
    c.token_program = ctx.accounts.token_program.key();
    c.router_program = JUPITER_V6_PROGRAM_ID; // informational; routers are a hard-coded whitelist
    c.params = params;
    c.guardian = guardian;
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
    c.dev_beneficiary = DEV_WALLET;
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
// admin (multisig) — deliberately minimal. It can NOT change params, ratios,
// schedules, routers, destinations or pause anything. Its only powers:
//   * set_roles: rotate the keeper / publisher bot keys (they can't move funds
//     anywhere but fixed destinations)
//   * revoke_distribution: veto a bad reward root during its challenge period
//   * set_guardian: rotate the emergency guardian (see below)
//   * register_nfts / finalize_nfts: register the 50 alpha NFTs once (then locked)
//   * set_treasury: one-time, canonical lock only
//   * propose_admin / accept_admin: hand these powers to a new multisig/DAO
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bumps.config, has_one = admin @ TokenomicsError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    pub admin: Signer<'info>,
}

/// Sets the bot keys. `expected_*` must equal the current keys: a proposal queued behind the 48h
/// time lock then fails instead of silently re-enabling a key the guardian switched off meanwhile.
pub fn set_roles(
    ctx: Context<AdminOnly>,
    expected_keeper: Pubkey,
    keeper: Pubkey,
    expected_publisher: Pubkey,
    publisher: Pubkey,
) -> Result<()> {
    let c = &mut ctx.accounts.config;
    // only a key that CHANGES must match its expected current value: a queued rotation of one
    // role isn't invalidated when the guardian disables the other
    if keeper != c.keeper {
        require_keys_eq!(c.keeper, expected_keeper, TokenomicsError::RoleChanged);
    }
    if publisher != c.publisher {
        require_keys_eq!(
            c.publisher,
            expected_publisher,
            TokenomicsError::RoleChanged
        );
    }
    c.keeper = keeper;
    c.publisher = publisher;
    emit!(RolesUpdated { keeper, publisher });
    Ok(())
}

pub fn set_guardian(ctx: Context<AdminOnly>, guardian: Pubkey) -> Result<()> {
    require!(guardian != Pubkey::default(), TokenomicsError::InvalidParam);
    ctx.accounts.config.guardian = guardian;
    emit!(GuardianUpdated { guardian });
    Ok(())
}

// ─────────────────────────────────────────────────────────────────────────────
// guardian — the fast emergency brake. The admin multisig sits behind a 48h time lock, which is
// longer than every veto window (1h / 4h / 24h), so the guardian (a second multisig with no time
// lock) is what can actually stop a bad root or a stolen bot key in time. Its powers are strictly
// negative: revoke a root during its veto window, or switch a bot key off (Pubkey::default can
// never sign). Only the admin can set new bot keys afterwards (set_roles).
// ─────────────────────────────────────────────────────────────────────────────

pub const ROLE_KEEPER: u8 = 0;
pub const ROLE_PUBLISHER: u8 = 1;

#[derive(Accounts)]
pub struct GuardianOrAdmin<'info> {
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bumps.config,
        constraint = authority.key() == config.guardian || authority.key() == config.admin @ TokenomicsError::Unauthorized
    )]
    pub config: Box<Account<'info, Config>>,
    pub authority: Signer<'info>,
}

pub fn disable_role(ctx: Context<GuardianOrAdmin>, role: u8) -> Result<()> {
    let c = &mut ctx.accounts.config;
    let old = match role {
        ROLE_KEEPER => std::mem::take(&mut c.keeper),
        ROLE_PUBLISHER => std::mem::take(&mut c.publisher),
        _ => return err!(TokenomicsError::InvalidParam),
    };
    emit!(RoleDisabled {
        role,
        old,
        by: ctx.accounts.authority.key()
    });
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
    require_keys_eq!(
        pool.key(),
        derived.pool,
        TokenomicsError::InvalidPoolAccount
    );
    require_keys_eq!(
        *pool.owner,
        PUMPSWAP_PROGRAM_ID,
        TokenomicsError::InvalidPoolAccount
    );
    require!(!pool.data_is_empty(), TokenomicsError::InvalidPoolAccount);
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
pub struct RolesUpdated {
    pub keeper: Pubkey,
    pub publisher: Pubkey,
}
#[event]
pub struct GuardianUpdated {
    pub guardian: Pubkey,
}
#[event]
pub struct RoleDisabled {
    pub role: u8,
    pub old: Pubkey,
    pub by: Pubkey,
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
