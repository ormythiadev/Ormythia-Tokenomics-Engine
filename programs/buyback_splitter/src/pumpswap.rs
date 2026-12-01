//! Derivations for the canonical PumpSwap pool a Pump.fun coin graduates into.
//!
//! ⚠ Verify these seeds against the live pump-swap-sdk / IDL before mainnet
//! (keeper/scripts/verify-pumpswap.ts checks them against a real graduated coin).

use anchor_lang::prelude::*;

use crate::constants::*;

pub fn find_ata(owner: &Pubkey, mint: &Pubkey, token_program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), token_program.as_ref(), mint.as_ref()],
        &anchor_spl::associated_token::ID,
    )
    .0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CanonicalPool {
    pub pool: Pubkey,
    pub lp_mint: Pubkey,
    pub base_vault: Pubkey,
    pub quote_vault: Pubkey,
}

/// pool_authority = PDA(["pool-authority", mint], PUMP)
/// pool           = PDA(["pool", 0u16le, pool_authority, mint, WSOL], PUMPSWAP)
/// lp_mint        = PDA(["pool_lp_mint", pool], PUMPSWAP)
/// base/quote     = ATAs owned by `pool`
pub fn derive_canonical_pool(mint: &Pubkey, token_program: &Pubkey) -> CanonicalPool {
    let (pool_authority, _) =
        Pubkey::find_program_address(&[PUMP_POOL_AUTHORITY_SEED, mint.as_ref()], &PUMP_PROGRAM_ID);
    let pool = Pubkey::find_program_address(
        &[
            PUMPSWAP_POOL_SEED,
            &CANONICAL_POOL_INDEX.to_le_bytes(),
            pool_authority.as_ref(),
            mint.as_ref(),
            WSOL_MINT.as_ref(),
        ],
        &PUMPSWAP_PROGRAM_ID,
    )
    .0;
    derive_pool_accounts(&pool, mint, token_program)
}

pub fn derive_pool_accounts(pool: &Pubkey, mint: &Pubkey, token_program: &Pubkey) -> CanonicalPool {
    let lp_mint =
        Pubkey::find_program_address(&[PUMPSWAP_LP_MINT_SEED, pool.as_ref()], &PUMPSWAP_PROGRAM_ID).0;
    CanonicalPool {
        pool: *pool,
        lp_mint,
        base_vault: find_ata(pool, mint, token_program),
        quote_vault: find_ata(pool, &WSOL_MINT, &anchor_spl::token::ID),
    }
}

pub fn global_config() -> Pubkey {
    Pubkey::find_program_address(&[PUMPSWAP_GLOBAL_CONFIG_SEED], &PUMPSWAP_PROGRAM_ID).0
}

pub fn event_authority() -> Pubkey {
    Pubkey::find_program_address(&[EVENT_AUTHORITY_SEED], &PUMPSWAP_PROGRAM_ID).0
}
