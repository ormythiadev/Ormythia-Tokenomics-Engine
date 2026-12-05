//! Merkle distributor for
//!   (a) hourly holder rewards — SOL from the rewards vault (holding size × holding age),
//!   (b) weekly game rewards — tokens from the rewards vault (game data only),
//!   (c) daily website-connect airdrops — tokens from the airdrop vault.
//!
//! Off-chain, the publisher scores every eligible wallet (keeper/src/scoring.ts), builds a
//! merkle tree of payouts, uploads the full leaf set to `data_uri`, and publishes the root.
//! On-chain we guarantee:
//!   * every published root is fully funded (committed ≤ vault balance),
//!   * a cadence floor (no rapid-fire epochs) and a challenge period in which the
//!     admin multisig can revoke a bad root before any claim is possible,
//!   * each leaf pays exactly once, and only to the wallet inside the leaf —
//!     so anyone (including our keeper, paying fees) can push claims.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

use crate::constants::*;
use crate::error::TokenomicsError;
use crate::instructions::revenue::{pda_transfer, spendable};
use crate::math;
use crate::state::*;

fn check_vault(config: &Config, kind: u8, vault: &Pubkey, program_id: &Pubkey) -> Result<()> {
    require!((kind as usize) < NUM_KINDS, TokenomicsError::InvalidKind);
    let (seed, bump) = config.vault_seed_and_bump(kind);
    let expected = Pubkey::create_program_address(&[seed, &[bump]], program_id)
        .map_err(|_| TokenomicsError::InvalidParam)?;
    require_keys_eq!(*vault, expected, TokenomicsError::InvalidParam);
    Ok(())
}

// ─────────────────────────────────────────────────────────────────────────────
// publish
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
#[instruction(kind: u8, epoch: u64, num_leaves: u32)]
pub struct PublishDistribution<'info> {
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bumps.config,
        has_one = publisher @ TokenomicsError::Unauthorized,
        has_one = token_mint,
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub publisher: Signer<'info>,

    #[account(
        init,
        payer = publisher,
        space = Distribution::space(num_leaves),
        seeds = [DISTRIBUTION_SEED, &[kind], &epoch.to_le_bytes()],
        bump
    )]
    pub distribution: Box<Account<'info, Distribution>>,

    /// CHECK: rewards (hourly / weekly) or airdrop (daily) PDA — verified in handler.
    pub vault: UncheckedAccount<'info>,
    #[account(
        associated_token::mint = token_mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program,
    )]
    pub vault_token: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = config.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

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
    let now = Clock::get()?.unix_timestamp;
    let c = &mut ctx.accounts.config;
    check_vault(c, kind, &ctx.accounts.vault.key(), ctx.program_id)?;
    let k = kind as usize;

    require!(
        num_leaves > 0 && num_leaves <= MAX_LEAVES,
        TokenomicsError::TooManyLeaves
    );
    require!(data_uri.len() <= DATA_URI_LEN, TokenomicsError::UriTooLong);
    require!(epoch == c.last_epoch[k] + 1, TokenomicsError::InvalidEpoch);
    require!(
        now >= c.last_published_at[k].saturating_add(c.params.min_epoch_interval[k]),
        TokenomicsError::EpochTooSoon
    );

    // ── Solvency: every root must be fully backed by uncommitted vault funds ──
    let token_bal = ctx.accounts.vault_token.amount;
    let cap = MAX_PAYOUT_BPS[k];
    if kind == KIND_HOURLY {
        // Hourly holder rewards pay SOL only.
        require!(total_tokens == 0, TokenomicsError::WrongPayoutAsset);
        let sol_free = spendable(&ctx.accounts.vault.to_account_info())?
            .checked_sub(c.rewards_sol_committed)
            .ok_or(TokenomicsError::Underfunded)?;
        require!(
            total_sol <= math::mul_div(sol_free, cap, BPS_DENOMINATOR).unwrap_or(0),
            TokenomicsError::PayoutCapExceeded
        );
        c.rewards_sol_committed += total_sol;
    } else if kind == KIND_WEEKLY {
        // Weekly game rewards pay tokens only.
        require!(total_sol == 0, TokenomicsError::WrongPayoutAsset);
        let tok_free = token_bal
            .checked_sub(c.rewards_token_committed)
            .ok_or(TokenomicsError::Underfunded)?;
        require!(
            total_tokens <= math::mul_div(tok_free, cap, BPS_DENOMINATOR).unwrap_or(0),
            TokenomicsError::PayoutCapExceeded
        );
        c.rewards_token_committed += total_tokens;
    } else {
        require!(total_sol == 0, TokenomicsError::WrongPayoutAsset);
        let tok_free = token_bal
            .checked_sub(c.airdrop_token_committed)
            .ok_or(TokenomicsError::Underfunded)?;
        require!(
            total_tokens <= math::mul_div(tok_free, cap, BPS_DENOMINATOR).unwrap_or(0),
            TokenomicsError::PayoutCapExceeded
        );
        c.airdrop_token_committed += total_tokens;
    }
    c.last_epoch[k] = epoch;
    c.last_published_at[k] = now;

    let claims_open_at = now + c.params.challenge_period[k];
    let d = &mut ctx.accounts.distribution;
    d.kind = kind;
    d.epoch = epoch;
    d.merkle_root = merkle_root;
    d.num_leaves = num_leaves;
    d.total_sol = total_sol;
    d.total_tokens = total_tokens;
    d.claimed_sol = 0;
    d.claimed_tokens = 0;
    d.num_claimed = 0;
    d.published_at = now;
    d.claims_open_at = claims_open_at;
    d.claim_deadline = claims_open_at + c.params.claim_window[k];
    d.rent_payer = ctx.accounts.publisher.key();
    d.data_uri = [0u8; DATA_URI_LEN];
    d.data_uri[..data_uri.len()].copy_from_slice(data_uri.as_bytes());
    d.bump = ctx.bumps.distribution;

    emit!(DistributionPublished {
        kind,
        epoch,
        merkle_root,
        num_leaves,
        total_sol,
        total_tokens,
        claims_open_at,
        data_uri,
    });
    Ok(())
}

// ─────────────────────────────────────────────────────────────────────────────
// claim (permissionless push or self-claim)
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
#[instruction(kind: u8, epoch: u64)]
pub struct Claim<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bumps.config, has_one = token_mint)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        mut,
        seeds = [DISTRIBUTION_SEED, &[kind], &epoch.to_le_bytes()],
        bump = distribution.bump
    )]
    pub distribution: Box<Account<'info, Distribution>>,

    /// CHECK: rewards (hourly / weekly) or airdrop (daily) PDA — verified in handler.
    #[account(mut)]
    pub vault: UncheckedAccount<'info>,
    #[account(
        mut,
        associated_token::mint = token_mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program,
    )]
    pub vault_token: Box<InterfaceAccount<'info, TokenAccount>>,

    /// CHECK: payout recipient; bound to the leaf by the merkle proof.
    #[account(mut)]
    pub claimant: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = token_mint,
        associated_token::authority = claimant,
        associated_token::token_program = token_program,
    )]
    pub claimant_token: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Whoever submits (the claimant or the keeper's push-bot) pays fees / ATA rent.
    #[account(mut)]
    pub payer: Signer<'info>,

    pub token_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = config.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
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
    let now = Clock::get()?.unix_timestamp;
    let a = &mut *ctx.accounts;
    check_vault(&a.config, kind, &a.vault.key(), ctx.program_id)?;

    let d = &mut a.distribution;
    require!(now >= d.claims_open_at, TokenomicsError::ClaimsNotOpen);
    require!(now <= d.claim_deadline, TokenomicsError::ClaimWindowClosed);
    require!(index < d.num_leaves, TokenomicsError::IndexOutOfRange);

    let leaf = math::leaf_hash(
        kind,
        epoch,
        index,
        &a.claimant.key(),
        sol_amount,
        token_amount,
    );
    require!(
        math::verify_proof(&proof, &d.merkle_root, leaf),
        TokenomicsError::InvalidProof
    );

    // ── Flip the claim bit (raw bytes after the header) ──
    {
        let info = d.to_account_info();
        let mut data = info.try_borrow_mut_data()?;
        let bitmap = &mut data[Distribution::BITMAP_OFFSET..];
        require!(
            !math::bit_is_set(bitmap, index),
            TokenomicsError::AlreadyClaimed
        );
        math::set_bit(bitmap, index);
    }

    d.claimed_sol = d
        .claimed_sol
        .checked_add(sol_amount)
        .ok_or(TokenomicsError::MathOverflow)?;
    d.claimed_tokens = d
        .claimed_tokens
        .checked_add(token_amount)
        .ok_or(TokenomicsError::MathOverflow)?;
    // Defense in depth: a bad tree can never pay out more than its published totals.
    require!(
        d.claimed_sol <= d.total_sol && d.claimed_tokens <= d.total_tokens,
        TokenomicsError::Underfunded
    );
    d.num_claimed += 1;

    let c = &mut a.config;
    if kind == KIND_WEEKLY || kind == KIND_HOURLY {
        c.rewards_sol_committed = c.rewards_sol_committed.saturating_sub(sol_amount);
        c.rewards_token_committed = c.rewards_token_committed.saturating_sub(token_amount);
    } else {
        c.airdrop_token_committed = c.airdrop_token_committed.saturating_sub(token_amount);
    }
    c.total_sol_claimed = c.total_sol_claimed.saturating_add(sol_amount);
    c.total_tokens_claimed = c.total_tokens_claimed.saturating_add(token_amount);

    let (seed, bump) = c.vault_seed_and_bump(kind);
    pda_transfer(
        &a.vault.to_account_info(),
        &a.claimant.to_account_info(),
        sol_amount,
        seed,
        bump,
    )?;
    if token_amount > 0 {
        let signer: &[&[&[u8]]] = &[&[seed, &[bump]]];
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                a.token_program.key(),
                TransferChecked {
                    from: a.vault_token.to_account_info(),
                    mint: a.token_mint.to_account_info(),
                    to: a.claimant_token.to_account_info(),
                    authority: a.vault.to_account_info(),
                },
                signer,
            ),
            token_amount,
            a.token_mint.decimals,
        )?;
    }

    emit!(Claimed {
        kind,
        epoch,
        index,
        claimant: a.claimant.key(),
        sol_amount,
        token_amount,
    });
    Ok(())
}

// ─────────────────────────────────────────────────────────────────────────────
// revoke (guardian or admin, challenge period only) / close (anyone, after deadline)
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct RevokeDistribution<'info> {
    /// The guardian (no time lock — the one that can act inside a veto window) or the admin.
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bumps.config,
        constraint = authority.key() == config.guardian || authority.key() == config.admin @ TokenomicsError::Unauthorized
    )]
    pub config: Box<Account<'info, Config>>,
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [DISTRIBUTION_SEED, &[distribution.kind], &distribution.epoch.to_le_bytes()],
        bump = distribution.bump,
        has_one = rent_payer,
        close = rent_payer,
    )]
    pub distribution: Box<Account<'info, Distribution>>,
    /// CHECK: receives the closed account's rent.
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,
}

pub fn revoke_distribution(ctx: Context<RevokeDistribution>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let d = &ctx.accounts.distribution;
    require!(now < d.claims_open_at, TokenomicsError::CannotRevoke);
    release_commitment(&mut ctx.accounts.config, d);
    // Let the publisher post a corrected root without waiting a full interval — but only when
    // the revoked root is the latest one, and only if the publisher is still enabled (a guardian
    // emergency revoke normally switches the publisher off in the same proposal, so a stolen
    // publisher key gets no fast retry).
    let k = d.kind as usize;
    if d.epoch == ctx.accounts.config.last_epoch[k]
        && ctx.accounts.config.publisher != Pubkey::default()
    {
        ctx.accounts.config.last_published_at[k] = 0;
    }
    emit!(DistributionRevoked {
        kind: d.kind,
        epoch: d.epoch,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct CloseDistribution<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bumps.config)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        mut,
        seeds = [DISTRIBUTION_SEED, &[distribution.kind], &distribution.epoch.to_le_bytes()],
        bump = distribution.bump,
        has_one = rent_payer,
        close = rent_payer,
    )]
    pub distribution: Box<Account<'info, Distribution>>,
    /// CHECK: receives the closed account's rent.
    #[account(mut)]
    pub rent_payer: UncheckedAccount<'info>,
}

/// Unclaimed amounts simply become uncommitted again and roll into the next epoch.
pub fn close_distribution(ctx: Context<CloseDistribution>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let d = &ctx.accounts.distribution;
    require!(now > d.claim_deadline, TokenomicsError::ClaimWindowOpen);
    release_commitment(&mut ctx.accounts.config, d);
    emit!(DistributionClosed {
        kind: d.kind,
        epoch: d.epoch,
        unclaimed_sol: d.total_sol - d.claimed_sol,
        unclaimed_tokens: d.total_tokens - d.claimed_tokens,
    });
    Ok(())
}

fn release_commitment(c: &mut Config, d: &Distribution) {
    let sol = d.total_sol - d.claimed_sol;
    let tok = d.total_tokens - d.claimed_tokens;
    if d.kind == KIND_WEEKLY || d.kind == KIND_HOURLY {
        c.rewards_sol_committed = c.rewards_sol_committed.saturating_sub(sol);
        c.rewards_token_committed = c.rewards_token_committed.saturating_sub(tok);
    } else {
        c.airdrop_token_committed = c.airdrop_token_committed.saturating_sub(tok);
    }
}

#[event]
pub struct DistributionPublished {
    pub kind: u8,
    pub epoch: u64,
    pub merkle_root: [u8; 32],
    pub num_leaves: u32,
    pub total_sol: u64,
    pub total_tokens: u64,
    pub claims_open_at: i64,
    pub data_uri: String,
}
#[event]
pub struct Claimed {
    pub kind: u8,
    pub epoch: u64,
    pub index: u32,
    pub claimant: Pubkey,
    pub sol_amount: u64,
    pub token_amount: u64,
}
#[event]
pub struct DistributionRevoked {
    pub kind: u8,
    pub epoch: u64,
}
#[event]
pub struct DistributionClosed {
    pub kind: u8,
    pub epoch: u64,
    pub unclaimed_sol: u64,
    pub unclaimed_tokens: u64,
}
