//! Treasury lock.
//!
//! `TimeLock` — the 5% treasury share of incoming SOL is sent here by
//! `buyback_splitter`. Rules of this version:
//!   * The unlock time is fixed at creation (the treasury: 2028-01-01 00:00 UTC) and no
//!     instruction can change it. Nothing can leave the lock before then.
//!   * `authority` (the Squads multisig vault) may withdraw only after the unlock time.
//!   * Handing the lock to another authority (e.g. a future DAO's governance account) is
//!     two-step: nominate, then the nominee signs to accept, at least 7 days later. The
//!     watchdog alerts on every nomination.
//!
//! This program is deliberately kept UPGRADEABLE, with the upgrade authority held by
//! the Squads multisig (48h time lock), so a governance framework can be added later.
//! That also means the multisig could ship an upgrade that changes these rules: the
//! 2028 date is enforced by code that the multisig controls (time-locked, visible
//! on-chain, and alerted by the watchdog), not by immutable code.
//!
//! No project tokens are allocated to it at launch.
//!
//! (The 5% developer share is paid in SOL monthly by `buyback_splitter`; there is
//! no token vesting.)

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

declare_id!("3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE");

pub const TIMELOCK_SEED: &[u8] = b"timelock";
/// Time a nomination must stand before the nominated governance can accept it.
pub const NOMINATION_DELAY_SECS: i64 = 7 * 24 * 60 * 60;

#[program]
pub mod token_locks {
    use super::*;

    // ───────────────────────────── TimeLock ─────────────────────────────

    /// Creates a lock. `realm` is reserved for a future governance version and starts empty.
    pub fn create_timelock(
        ctx: Context<CreateTimeLock>,
        seed: u64,
        unlock_ts: i64,
        authority: Pubkey,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(unlock_ts > now, LockError::InvalidSchedule);
        require!(authority != Pubkey::default(), LockError::Unauthorized);
        let l = &mut ctx.accounts.timelock;
        l.realm = Pubkey::default();
        l.pending_since = 0;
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

    /// Step 1 of handing the lock over: the current authority nominates a new one
    /// (e.g. a DAO governance account). Pass `Pubkey::default()` to cancel.
    pub fn propose_timelock_authority(
        ctx: Context<TimeLockAuthority>,
        new_authority: Pubkey,
    ) -> Result<()> {
        let l = &mut ctx.accounts.timelock;
        l.pending_authority = new_authority;
        l.pending_since = Clock::get()?.unix_timestamp;
        emit!(TimeLockAuthorityNominated {
            timelock: l.key(),
            nominee: new_authority,
            acceptable_from: l.pending_since + NOMINATION_DELAY_SECS,
        });
        Ok(())
    }

    /// Step 2 — the nominee accepts by signing, no sooner than 7 days after the nomination.
    pub fn accept_timelock_authority(ctx: Context<AcceptTimeLockAuthority>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &mut ctx.accounts.timelock;
        require!(
            now >= l.pending_since.saturating_add(NOMINATION_DELAY_SECS),
            LockError::NominationDelay
        );
        l.authority = ctx.accounts.new_authority.key();
        l.pending_authority = Pubkey::default();
        emit!(TimeLockAuthorityChanged {
            timelock: l.key(),
            authority: l.authority
        });
        Ok(())
    }

    pub fn withdraw_timelock_tokens(
        ctx: Context<WithdrawTimeLockTokens>,
        amount: u64,
    ) -> Result<()> {
        let l = &ctx.accounts.timelock;
        require!(
            Clock::get()?.unix_timestamp >= l.unlock_ts,
            LockError::StillLocked
        );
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
        require!(
            Clock::get()?.unix_timestamp >= l.unlock_ts,
            LockError::StillLocked
        );
        let info = l.to_account_info();
        let floor = Rent::get()?.minimum_balance(info.data_len());
        require!(
            info.lamports().saturating_sub(floor) >= amount,
            LockError::InsufficientFunds
        );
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
    /// Reserved for a future governance version (Pubkey::default() today).
    pub realm: Pubkey,
    /// When the current nomination was made (acceptable after NOMINATION_DELAY_SECS).
    pub pending_since: i64,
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
    pub authority: Signer<'info>,
    /// CHECK: any SOL recipient chosen by the authority.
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
pub struct TimeLockAuthorityNominated {
    pub timelock: Pubkey,
    pub nominee: Pubkey,
    pub acceptable_from: i64,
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
    #[msg("Nomination must stand for 7 days before it can be accepted")]
    NominationDelay,
}
