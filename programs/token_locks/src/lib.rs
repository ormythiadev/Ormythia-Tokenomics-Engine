//! Governance treasury lock.
//!
//! `TimeLock` — the 5% treasury share of incoming SOL is sent here by
//! `buyback_splitter`. Rules (permanent once this program is made immutable):
//!   * The unlock time is fixed at creation and can NEVER be changed.
//!   * The DAO is pinned at creation: `realm` = one specific SPL Governance (Realms)
//!     Realm. Only a Governance account of THAT realm can ever take control — not
//!     any other DAO, even one built on the same token.
//!   * The initial `authority` (your Squads multisig) has exactly ONE power:
//!     nominate a Governance account of the pinned realm (or cancel a nomination).
//!     The nominee can accept only after NOMINATION_DELAY (7 days), by signing
//!     through an executed DAO proposal.
//!   * Withdrawals require the authority to be that DAO's governance AND the lock
//!     to have expired. A multisig or any wallet can never withdraw.
//!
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
/// Time a nomination must stand before the nominated governance can accept it.
pub const NOMINATION_DELAY_SECS: i64 = 7 * 24 * 60 * 60;
/// SPL Governance account types (first byte), verified on mainnet.
pub const GOV_ACCOUNT_REALM_V2: u8 = 16;
pub const GOV_ACCOUNT_GOVERNANCE_V2: u8 = 18;
/// SPL Governance (Realms) program. Only accounts it owns (Governance accounts, which
/// sign via executed DAO proposals) can become the authority or withdraw.
pub const SPL_GOVERNANCE_PROGRAM_ID: Pubkey = pubkey!("GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw");

#[program]
pub mod token_locks {
    use super::*;

    // ───────────────────────────── TimeLock ─────────────────────────────

    /// `realm` must be an existing SPL Governance Realm; it is pinned forever.
    pub fn create_timelock(
        ctx: Context<CreateTimeLock>,
        seed: u64,
        unlock_ts: i64,
        authority: Pubkey,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(unlock_ts > now, LockError::InvalidSchedule);
        {
            let realm = ctx.accounts.realm.to_account_info();
            let data = realm.try_borrow_data()?;
            require!(
                *realm.owner == SPL_GOVERNANCE_PROGRAM_ID && data.first() == Some(&GOV_ACCOUNT_REALM_V2),
                LockError::NotGovernance
            );
        }
        let l = &mut ctx.accounts.timelock;
        l.realm = ctx.accounts.realm.key();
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

    /// Step 1 of handing control to governance: the current authority nominates an
    /// SPL Governance account. This is the multisig's ONLY power over the lock.
    /// Pass `Pubkey::default()` to cancel a pending nomination.
    pub fn propose_timelock_authority(ctx: Context<TimeLockAuthority>, new_authority: Pubkey) -> Result<()> {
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

    /// Step 2 — the nominated governance account accepts (signs via an executed DAO
    /// proposal). Rejected unless it is owned by the SPL Governance program.
    pub fn accept_timelock_authority(ctx: Context<AcceptTimeLockAuthority>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &mut ctx.accounts.timelock;
        require!(
            now >= l.pending_since.saturating_add(NOMINATION_DELAY_SECS),
            LockError::NominationDelay
        );
        {
            // Must be a GovernanceV2 account of the PINNED realm.
            let gov = ctx.accounts.new_authority.to_account_info();
            let data = gov.try_borrow_data()?;
            require!(
                data.len() >= 33 && data[0] == GOV_ACCOUNT_GOVERNANCE_V2 && data[1..33] == l.realm.to_bytes(),
                LockError::WrongRealm
            );
        }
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
    /// The only Realms DAO whose governance can ever control this lock.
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
    /// CHECK: validated in handler as an SPL Governance RealmV2 account.
    pub realm: UncheckedAccount<'info>,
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
    #[msg("Authority must be an SPL Governance (Realms) governance account")]
    NotGovernance,
    #[msg("Governance account does not belong to the pinned Realm")]
    WrongRealm,
    #[msg("Nomination must stand for 7 days before it can be accepted")]
    NominationDelay,
}
