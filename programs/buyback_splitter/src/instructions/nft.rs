//! 50 commemorative alpha NFTs. 10% of all rewards SOL accrues in the NFT reserve
//! from day one; once the collection is minted and registered, each NFT can claim
//! its 1/50 share (0.2% of rewards SOL) — including everything accrued before it
//! was registered. Entitlement follows the NFT: the current holder claims.
//!
//! Works with SPL / Token-2022 NFTs (supply 1, 0 decimals, incl. Metaplex pNFTs).
//! Metaplex Core assets are not token accounts and would need a different check.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount};

use crate::constants::*;
use crate::error::TokenomicsError;
use crate::instructions::revenue::pda_transfer;
use crate::state::*;

#[derive(Accounts)]
pub struct ManageNfts<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bumps.config, has_one = admin @ TokenomicsError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    pub admin: Signer<'info>,
    #[account(mut, seeds = [NFT_REGISTRY_SEED], bump = nft_registry.bump)]
    pub nft_registry: Box<Account<'info, NftRegistry>>,
}

/// Admin writes mints into slots [start, start+len). Editable until finalized.
pub fn register_nfts(ctx: Context<ManageNfts>, start: u8, mints: Vec<Pubkey>) -> Result<()> {
    let r = &mut ctx.accounts.nft_registry;
    require!(!r.finalized, TokenomicsError::RegistryFinalized);
    let start = start as usize;
    require!(
        start + mints.len() <= NFT_COUNT,
        TokenomicsError::InvalidParam
    );
    for (i, m) in mints.iter().enumerate() {
        r.mints[start + i] = *m;
    }
    Ok(())
}

/// Irreversibly locks the 50-mint set. Claims are only possible after this.
pub fn finalize_nfts(ctx: Context<ManageNfts>) -> Result<()> {
    let r = &mut ctx.accounts.nft_registry;
    require!(!r.finalized, TokenomicsError::RegistryFinalized);
    for i in 0..NFT_COUNT {
        require!(
            r.mints[i] != Pubkey::default(),
            TokenomicsError::RegistryIncomplete
        );
        for j in (i + 1)..NFT_COUNT {
            require!(
                r.mints[i] != r.mints[j],
                TokenomicsError::RegistryIncomplete
            );
        }
    }
    r.finalized = true;
    emit!(NftRegistryFinalized {
        total_deposited: r.total_deposited
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(index: u8)]
pub struct ClaimNftDrip<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bumps.config)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [NFT_REGISTRY_SEED], bump = nft_registry.bump)]
    pub nft_registry: Box<Account<'info, NftRegistry>>,
    #[account(mut, seeds = [NFT_RESERVE_SEED], bump = config.bumps.nft_reserve)]
    pub nft_reserve: SystemAccount<'info>,

    #[account(mut)]
    pub holder: Signer<'info>,
    #[account(
        constraint = nft_registry.mints.get(index as usize) == Some(&nft_mint.key()) @ TokenomicsError::InvalidParam,
        constraint = nft_mint.supply == 1 && nft_mint.decimals == 0 @ TokenomicsError::InvalidParam,
    )]
    pub nft_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        token::mint = nft_mint,
        constraint = nft_token.owner == holder.key() && nft_token.amount == 1 @ TokenomicsError::NotNftHolder,
    )]
    pub nft_token: Box<InterfaceAccount<'info, TokenAccount>>,

    pub system_program: Program<'info, System>,
}

pub fn claim_nft_drip(ctx: Context<ClaimNftDrip>, index: u8) -> Result<()> {
    let r = &mut ctx.accounts.nft_registry;
    require!(r.finalized, TokenomicsError::RegistryNotFinalized);
    let i = index as usize;
    require!(i < NFT_COUNT, TokenomicsError::InvalidParam);

    let amount = r
        .entitlement_per_nft()
        .checked_sub(r.claimed[i])
        .ok_or(TokenomicsError::MathOverflow)?;
    require!(amount > 0, TokenomicsError::NothingToClaim);
    r.claimed[i] += amount;

    pda_transfer(
        &ctx.accounts.nft_reserve.to_account_info(),
        &ctx.accounts.holder.to_account_info(),
        amount,
        NFT_RESERVE_SEED,
        ctx.accounts.config.bumps.nft_reserve,
    )?;

    emit!(NftDripClaimed {
        index,
        mint: ctx.accounts.nft_mint.key(),
        holder: ctx.accounts.holder.key(),
        amount,
    });
    Ok(())
}

#[event]
pub struct NftRegistryFinalized {
    pub total_deposited: u64,
}

#[event]
pub struct NftDripClaimed {
    pub index: u8,
    pub mint: Pubkey,
    pub holder: Pubkey,
    pub amount: u64,
}
