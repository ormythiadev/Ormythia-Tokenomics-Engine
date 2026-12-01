//! Token locks for the launch:
//!   * `TimeLock` — treasury PDA locked for 1 year; after unlock it is controlled by
//!     `authority`, which you can hand to a Realms/SPL-Governance PDA later.
//!     Mint-agnostic: it can hold the project token, SOL, or anything else.
//!   * `Vesting`  — developer allocation, fully funded up front, non-revocable,
//!     releasing one equal tranche at 00:00 UTC on the 1st of each month.
//!     `release` is permissionless so a crank can pay out on the 1st automatically.
//!
//! Deploy this program, verify the build, then make it immutable
//! (`solana program set-upgrade-authority <ID> --final`) so nobody — including
//! you — can ever change the lock rules. That is what gives holders confidence.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

pub mod date;

declare_id!("3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE");

pub const TIMELOCK_SEED: &[u8] = b"timelock";
pub const VESTING_SEED: &[u8] = b"vesting";
pub const MAX_VESTING_MONTHS: u16 = 120;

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
        require!(unlock_ts > now, LockError::InvalidSchedule);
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

    /// Lock can only ever be lengthened.
    pub fn extend_timelock(ctx: Context<TimeLockAuthority>, new_unlock_ts: i64) -> Result<()> {
        let l = &mut ctx.accounts.timelock;
        require!(new_unlock_ts > l.unlock_ts, LockError::InvalidSchedule);
        l.unlock_ts = new_unlock_ts;
        emit!(TimeLockExtended {
            timelock: l.key(),
            unlock_ts: new_unlock_ts
        });
        Ok(())
    }

    /// Step 1 of handing control to governance (or a new multisig).
    pub fn propose_timelock_authority(ctx: Context<TimeLockAuthority>, new_authority: Pubkey) -> Result<()> {
        ctx.accounts.timelock.pending_authority = new_authority;
        Ok(())
    }

    /// Step 2 — the new authority must sign (a governance PDA signs via its proposal).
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

    // ───────────────────────────── Vesting ─────────────────────────────

    /// Funds the full allocation now. First tranche unlocks 00:00 UTC on the 1st of
    /// (`start_year`, `start_month`); one equal tranche per month for `num_months`.
    /// Use a later start for a cliff (e.g. start 6 months out).
    pub fn create_vesting(
        ctx: Context<CreateVesting>,
        seed: u64,
        beneficiary: Pubkey,
        total_amount: u64,
        start_year: u16,
        start_month: u8,
        num_months: u16,
    ) -> Result<()> {
        require!(total_amount > 0, LockError::InvalidSchedule);
        require!((1..=12).contains(&start_month), LockError::InvalidSchedule);
        require!(num_months > 0 && num_months <= MAX_VESTING_MONTHS, LockError::InvalidSchedule);
        let now = Clock::get()?.unix_timestamp;
        // No back-dating: the first tranche can't be in a month that already started.
        require!(
            date::month_index(start_year, start_month) > date::month_index_of_ts(now),
            LockError::InvalidSchedule
        );

        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.funder_token.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.creator.to_account_info(),
                },
            ),
            total_amount,
            ctx.accounts.mint.decimals,
        )?;

        let v = &mut ctx.accounts.vesting;
        v.creator = ctx.accounts.creator.key();
        v.beneficiary = beneficiary;
        v.mint = ctx.accounts.mint.key();
        v.seed = seed;
        v.total_amount = total_amount;
        v.released = 0;
        v.start_year = start_year;
        v.start_month = start_month;
        v.num_months = num_months;
        v.created_ts = now;
        v.bump = ctx.bumps.vesting;

        emit!(VestingCreated {
            vesting: v.key(),
            beneficiary,
            total_amount,
            first_release_ts: date::first_of_month_ts(date::month_index(start_year, start_month)),
            num_months,
        });
        Ok(())
    }

    /// Permissionless crank: pays out every tranche unlocked so far.
    pub fn release(ctx: Context<Release>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &ctx.accounts.vesting;
        let k = date::unlocked_tranches(now, date::month_index(v.start_year, v.start_month), v.num_months);
        let vested = date::vested_amount(v.total_amount, k, v.num_months);
        let amount = vested.checked_sub(v.released).ok_or(LockError::Math)?;
        require!(amount > 0, LockError::NothingToRelease);

        let creator = v.creator;
        let seed = v.seed.to_le_bytes();
        let signer: &[&[&[u8]]] = &[&[VESTING_SEED, creator.as_ref(), &seed, &[v.bump]]];
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.beneficiary_token.to_account_info(),
                    authority: ctx.accounts.vesting.to_account_info(),
                },
                signer,
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;

        let v = &mut ctx.accounts.vesting;
        v.released += amount;
        emit!(VestingReleased {
            vesting: v.key(),
            amount,
            tranches_unlocked: k,
            released_total: v.released,
        });
        Ok(())
    }

    /// Beneficiary may move future payouts to a new wallet (e.g. lost-key rotation).
    pub fn change_beneficiary(ctx: Context<ChangeBeneficiary>, new_beneficiary: Pubkey) -> Result<()> {
        ctx.accounts.vesting.beneficiary = new_beneficiary;
        emit!(BeneficiaryChanged {
            vesting: ctx.accounts.vesting.key(),
            beneficiary: new_beneficiary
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

#[account]
#[derive(InitSpace)]
pub struct Vesting {
    pub creator: Pubkey,
    pub beneficiary: Pubkey,
    pub mint: Pubkey,
    pub seed: u64,
    pub total_amount: u64,
    pub released: u64,
    pub start_year: u16,
    pub start_month: u8,
    pub num_months: u16,
    pub created_ts: i64,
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

#[derive(Accounts)]
#[instruction(seed: u64)]
pub struct CreateVesting<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(
        init,
        payer = creator,
        space = 8 + Vesting::INIT_SPACE,
        seeds = [VESTING_SEED, creator.key().as_ref(), &seed.to_le_bytes()],
        bump
    )]
    pub vesting: Account<'info, Vesting>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        init,
        payer = creator,
        associated_token::mint = mint,
        associated_token::authority = vesting,
        associated_token::token_program = token_program,
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint, token::authority = creator, token::token_program = token_program)]
    pub funder_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Release<'info> {
    #[account(
        mut,
        seeds = [VESTING_SEED, vesting.creator.as_ref(), &vesting.seed.to_le_bytes()],
        bump = vesting.bump,
        has_one = mint,
    )]
    pub vesting: Account<'info, Vesting>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vesting,
        associated_token::token_program = token_program,
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    /// CHECK: must equal vesting.beneficiary.
    #[account(address = vesting.beneficiary @ LockError::Unauthorized)]
    pub beneficiary: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = beneficiary,
        associated_token::token_program = token_program,
    )]
    pub beneficiary_token: InterfaceAccount<'info, TokenAccount>,
    /// Anyone (e.g. a cron bot) can crank the release and pay the fee.
    #[account(mut)]
    pub payer: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ChangeBeneficiary<'info> {
    #[account(
        mut,
        seeds = [VESTING_SEED, vesting.creator.as_ref(), &vesting.seed.to_le_bytes()],
        bump = vesting.bump,
        has_one = beneficiary @ LockError::Unauthorized,
    )]
    pub vesting: Account<'info, Vesting>,
    pub beneficiary: Signer<'info>,
}

// ───────────────────────────── Events / errors ─────────────────────────────

#[event]
pub struct TimeLockCreated {
    pub timelock: Pubkey,
    pub authority: Pubkey,
    pub unlock_ts: i64,
}
#[event]
pub struct TimeLockExtended {
    pub timelock: Pubkey,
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
#[event]
pub struct VestingCreated {
    pub vesting: Pubkey,
    pub beneficiary: Pubkey,
    pub total_amount: u64,
    pub first_release_ts: i64,
    pub num_months: u16,
}
#[event]
pub struct VestingReleased {
    pub vesting: Pubkey,
    pub amount: u64,
    pub tranches_unlocked: u16,
    pub released_total: u64,
}
#[event]
pub struct BeneficiaryChanged {
    pub vesting: Pubkey,
    pub beneficiary: Pubkey,
}

#[error_code]
pub enum LockError {
    #[msg("Unauthorized")]
    Unauthorized,
    #[msg("Invalid schedule")]
    InvalidSchedule,
    #[msg("Still locked")]
    StillLocked,
    #[msg("Nothing to release yet")]
    NothingToRelease,
    #[msg("Insufficient funds")]
    InsufficientFunds,
    #[msg("Math error")]
    Math,
}
