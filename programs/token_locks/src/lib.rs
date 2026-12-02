//! Governance treasury lock.
//!
//! `TimeLock` — the 5% treasury share of incoming SOL is sent here by
//! `buyback_splitter`. Rules (permanent once this program is made immutable):
//!   * The unlock time is fixed at creation (≥ 1 year) and can NEVER be changed.
//!   * The initial `authority` (your Squads multisig) has exactly ONE power:
//!     nominate an SPL Governance (Realms) DAO governance account as the new
//!     authority, which must accept by signing through a DAO proposal.
//!   * Withdrawals require the authority to be an SPL Governance account AND the
//!     lock to have expired. A multisig or any wallet can never withdraw.
//! No project tokens are allocated to it at launch.
//!
//! (The 5% developer share is paid in SOL monthly by `buyback_splitter`; there is
//! no token vesting.)
//!
//! Deploy this program, verify the build, then make it immutable
//! (`solana program set-upgrade-authority <ID> --final`) so nobody — including
//! you or the multisig — can ever change these rules.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

declare_id!("3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE");

pub const TIMELOCK_SEED: &[u8] = b"timelock";
/// Minimum lock length for any TimeLock.
pub const MIN_LOCK_SECS: i64 = 365 * 24 * 60 * 60;
/// SPL Governance (Realms) program. Only accounts it owns (Governance accounts, which
/// sign via executed DAO proposals) can become the authority or withdraw.
pub const SPL_GOVERNANCE_PROGRAM_ID: Pubkey = pubkey!("GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw");

#[program]
pub mod token_locks {
    use super::*;

    // ───────────────────────────── TimeLock ─────────────────────────────

    pub fn create_timelock(
        ctx: Context<CreateTimeLock>,
        seed: u64,
        unlock_ts: i64,
        authority: Pubkey,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(unlock_ts >= now.saturating_add(MIN_LOCK_SECS), LockError::InvalidSchedule);
        let l = &mut ctx.accounts.timelock;
        l.creator = ctx.accounts.creator.key();
        l.authority = authority;
        l.pending_authority = Pubkey::default();
        l.seed = seed;
        l.created_ts = now;
        l.unlock_ts = unlock_ts;
        l.bump = ctx.bumps.timelock;
        emit!(TimeLockCreated {
            timelock: l.key(),
            authority,
            unlock_ts
        });
        Ok(())
    }

    /// Step 1 of handing control to governance: the current authority nominates an
    /// SPL Governance account. This is the multisig's ONLY power over the lock.
    pub fn propose_timelock_authority(ctx: Context<TimeLockAuthority>, new_authority: Pubkey) -> Result<()> {
        ctx.accounts.timelock.pending_authority = new_authority;
        Ok(())
    }

    /// Step 2 — the nominated governance account accepts (signs via an executed DAO
    /// proposal). Rejected unless it is owned by the SPL Governance program.
    pub fn accept_timelock_authority(ctx: Context<AcceptTimeLockAuthority>) -> Result<()> {
        let l = &mut ctx.accounts.timelock;
        l.authority = ctx.accounts.new_authority.key();
        l.pending_authority = Pubkey::default();
        emit!(TimeLockAuthorityChanged {
            timelock: l.key(),
            authority: l.authority
        });
        Ok(())
    }

    pub fn withdraw_timelock_tokens(ctx: Context<WithdrawTimeLockTokens>, amount: u64) -> Result<()> {
        let l = &ctx.accounts.timelock;
        require!(Clock::get()?.unix_timestamp >= l.unlock_ts, LockError::StillLocked);
        let creator = l.creator;
        let seed = l.seed.to_le_bytes();
        let signer: &[&[&[u8]]] = &[&[TIMELOCK_SEED, creator.as_ref(), &seed, &[l.bump]]];
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.timelock.to_account_info(),
                },
                signer,
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        emit!(TimeLockWithdrawn {
            timelock: ctx.accounts.timelock.key(),
            mint: ctx.accounts.mint.key(),
            amount
        });
        Ok(())
    }

    /// SOL sent directly to the timelock account address is locked too.
    pub fn withdraw_timelock_sol(ctx: Context<WithdrawTimeLockSol>, amount: u64) -> Result<()> {
        let l = &ctx.accounts.timelock;
        require!(Clock::get()?.unix_timestamp >= l.unlock_ts, LockError::StillLocked);
        let info = l.to_account_info();
        let floor = Rent::get()?.minimum_balance(info.data_len());
        require!(info.lamports().saturating_sub(floor) >= amount, LockError::InsufficientFunds);
        info.sub_lamports(amount)?;
        ctx.accounts.destination.add_lamports(amount)?;
        emit!(TimeLockWithdrawn {
            timelock: l.key(),
            mint: Pubkey::default(),
            amount
        });
        Ok(())
    }
}

// ───────────────────────────── State ─────────────────────────────

#[account]
#[derive(InitSpace)]
pub struct TimeLock {
    pub creator: Pubkey,
    pub authority: Pubkey,
    pub pending_authority: Pubkey,
    pub seed: u64,
    pub created_ts: i64,
    pub unlock_ts: i64,
    pub bump: u8,
}

// ───────────────────────────── Accounts ─────────────────────────────

#[derive(Accounts)]
#[instruction(seed: u64)]
pub struct CreateTimeLock<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(
        init,
        payer = creator,
        space = 8 + TimeLock::INIT_SPACE,
        seeds = [TIMELOCK_SEED, creator.key().as_ref(), &seed.to_le_bytes()],
        bump
    )]
    pub timelock: Account<'info, TimeLock>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct TimeLockAuthority<'info> {
    #[account(
        mut,
        seeds = [TIMELOCK_SEED, timelock.creator.as_ref(), &timelock.seed.to_le_bytes()],
        bump = timelock.bump,
        has_one = authority @ LockError::Unauthorized
    )]
    pub timelock: Account<'info, TimeLock>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct AcceptTimeLockAuthority<'info> {
    #[account(
        mut,
        seeds = [TIMELOCK_SEED, timelock.creator.as_ref(), &timelock.seed.to_le_bytes()],
        bump = timelock.bump,
        constraint = timelock.pending_authority == new_authority.key() @ LockError::Unauthorized
    )]
    pub timelock: Account<'info, TimeLock>,
    #[account(constraint = *new_authority.to_account_info().owner == SPL_GOVERNANCE_PROGRAM_ID @ LockError::NotGovernance)]
    pub new_authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct WithdrawTimeLockTokens<'info> {
    #[account(
        seeds = [TIMELOCK_SEED, timelock.creator.as_ref(), &timelock.seed.to_le_bytes()],
        bump = timelock.bump,
        has_one = authority @ LockError::Unauthorized
    )]
    pub timelock: Account<'info, TimeLock>,
    #[account(constraint = *authority.to_account_info().owner == SPL_GOVERNANCE_PROGRAM_ID @ LockError::NotGovernance)]
    pub authority: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    /// Treasury deposits go to this ATA (owner = timelock PDA). Anyone can top it up.
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = timelock,
        associated_token::token_program = token_program,
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint, token::token_program = token_program)]
    pub destination: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct WithdrawTimeLockSol<'info> {
    #[account(
        mut,
        seeds = [TIMELOCK_SEED, timelock.creator.as_ref(), &timelock.seed.to_le_bytes()],
        bump = timelock.bump,
        has_one = authority @ LockError::Unauthorized
    )]
    pub timelock: Account<'info, TimeLock>,
    #[account(constraint = *authority.to_account_info().owner == SPL_GOVERNANCE_PROGRAM_ID @ LockError::NotGovernance)]
    pub authority: Signer<'info>,
    /// CHECK: any SOL recipient chosen by the governance proposal.
    #[account(mut)]
    pub destination: UncheckedAccount<'info>,
}

// ───────────────────────────── Events / errors ─────────────────────────────

#[event]
pub struct TimeLockCreated {
    pub timelock: Pubkey,
    pub authority: Pubkey,
    pub unlock_ts: i64,
}
#[event]
pub struct TimeLockAuthorityChanged {
    pub timelock: Pubkey,
    pub authority: Pubkey,
}
#[event]
pub struct TimeLockWithdrawn {
    pub timelock: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
}

#[error_code]
pub enum LockError {
    #[msg("Unauthorized")]
    Unauthorized,
    #[msg("Invalid schedule")]
    InvalidSchedule,
    #[msg("Still locked")]
    StillLocked,
    #[msg("Insufficient funds")]
    InsufficientFunds,
    #[msg("Authority must be an SPL Governance (Realms) governance account")]
    NotGovernance,
}
