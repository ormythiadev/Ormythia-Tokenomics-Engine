//! Ormythia egg shop.
//!
//! A player buys eggs with ORM. The payment goes straight into the tokenomics engine's BUYBACK
//! vault token account (from there `route_bought_tokens` splits it like bought tokens: LP /
//! weekly rewards / daily airdrop). Each wallet can own at most `MAX_EGGS_PER_WALLET` eggs from
//! this shop, ever. The shop records every wallet's egg count on-chain (`Buyer` account) and emits
//! an `EggsPurchased` event, so a website can credit the eggs to the player's inventory.
//!
//! The admin (the Squads multisig vault, behind its time lock) can only change the price, pause /
//! resume sales, and hand the admin role over (two-step). It can never move anyone's tokens, change
//! where payments go, or raise the per-wallet limit.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

declare_id!("2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB");

/// Lifetime limit of eggs one wallet can buy from this shop.
pub const MAX_EGGS_PER_WALLET: u8 = 4;
/// The tokenomics engine's buyback vault PDA (`["buyback"]` of program
/// 3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT). Payments go to its ORM token account.
pub const BUYBACK_VAULT: Pubkey = pubkey!("CDzo1Gfv2aikonCfnESWEQwnoH3ji3MdHWpyvjBhA4Bs");
pub const SHOP_SEED: &[u8] = b"shop";
pub const BUYER_SEED: &[u8] = b"buyer";

#[program]
pub mod egg_shop {
    use super::*;

    /// One-time setup by the program's upgrade authority (prevents anyone else initializing first).
    pub fn initialize(ctx: Context<Initialize>, price: u64, admin: Pubkey) -> Result<()> {
        require!(price > 0, EggError::InvalidPrice);
        require!(admin != Pubkey::default(), EggError::InvalidAdmin);
        let s = &mut ctx.accounts.shop;
        s.admin = admin;
        s.pending_admin = Pubkey::default();
        s.mint = ctx.accounts.mint.key();
        s.token_program = ctx.accounts.token_program.key();
        s.price = price;
        s.paused = false;
        s.total_sold = 0;
        s.total_paid = 0;
        s.bump = ctx.bumps.shop;
        emit!(PriceChanged { price });
        Ok(())
    }

    /// Buy `quantity` eggs at `expected_price` ORM (raw units) each. `expected_price` must equal the
    /// current price, so a buyer is never charged more than the website showed.
    pub fn buy_eggs(ctx: Context<BuyEggs>, quantity: u8, expected_price: u64) -> Result<()> {
        let shop = &ctx.accounts.shop;
        require!(!shop.paused, EggError::SalePaused);
        require!(quantity > 0, EggError::InvalidQuantity);
        require!(expected_price == shop.price, EggError::PriceChanged);
        let b = &mut ctx.accounts.buyer_record;
        let owned = b.eggs.checked_add(quantity).ok_or(EggError::LimitReached)?;
        require!(owned <= MAX_EGGS_PER_WALLET, EggError::LimitReached);

        let cost = shop
            .price
            .checked_mul(quantity as u64)
            .ok_or(EggError::MathOverflow)?;
        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.buyer_token.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.buyback_token.to_account_info(),
                    authority: ctx.accounts.buyer.to_account_info(),
                },
            ),
            cost,
            ctx.accounts.mint.decimals,
        )?;

        b.wallet = ctx.accounts.buyer.key();
        b.eggs = owned;
        b.bump = ctx.bumps.buyer_record;
        let s = &mut ctx.accounts.shop;
        s.total_sold = s
            .total_sold
            .checked_add(quantity as u64)
            .ok_or(EggError::MathOverflow)?;
        s.total_paid = s
            .total_paid
            .checked_add(cost)
            .ok_or(EggError::MathOverflow)?;
        emit!(EggsPurchased {
            buyer: b.wallet,
            quantity,
            wallet_total: owned,
            price: s.price,
            paid: cost,
            total_sold: s.total_sold,
            timestamp: Clock::get()?.unix_timestamp,
        });
        Ok(())
    }

    pub fn set_price(ctx: Context<AdminOnly>, price: u64) -> Result<()> {
        require!(price > 0, EggError::InvalidPrice);
        ctx.accounts.shop.price = price;
        emit!(PriceChanged { price });
        Ok(())
    }

    pub fn set_paused(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
        ctx.accounts.shop.paused = paused;
        emit!(SalePausedChanged { paused });
        Ok(())
    }

    pub fn propose_admin(ctx: Context<AdminOnly>, new_admin: Pubkey) -> Result<()> {
        ctx.accounts.shop.pending_admin = new_admin;
        Ok(())
    }

    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        let s = &mut ctx.accounts.shop;
        s.admin = ctx.accounts.new_admin.key();
        s.pending_admin = Pubkey::default();
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct Shop {
    pub admin: Pubkey,
    pub pending_admin: Pubkey,
    pub mint: Pubkey,
    pub token_program: Pubkey,
    /// ORM (raw units, i.e. × 10^decimals) per egg.
    pub price: u64,
    pub paused: bool,
    pub total_sold: u64,
    pub total_paid: u64,
    pub bump: u8,
}

/// One per wallet that has bought: how many eggs it owns from this shop (never more than 4).
#[account]
#[derive(InitSpace)]
pub struct Buyer {
    pub wallet: Pubkey,
    pub eggs: u8,
    pub bump: u8,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(init, payer = authority, space = 8 + Shop::INIT_SPACE, seeds = [SHOP_SEED], bump)]
    pub shop: Account<'info, Shop>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    pub token_program: Interface<'info, TokenInterface>,
    /// Only the program's upgrade authority may initialize.
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ EggError::Unauthorized)]
    pub program: Program<'info, crate::program::EggShop>,
    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()) @ EggError::Unauthorized)]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct BuyEggs<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(mut, seeds = [SHOP_SEED], bump = shop.bump, has_one = mint, has_one = token_program)]
    pub shop: Account<'info, Shop>,
    #[account(
        init_if_needed,
        payer = buyer,
        space = 8 + Buyer::INIT_SPACE,
        seeds = [BUYER_SEED, buyer.key().as_ref()],
        bump
    )]
    pub buyer_record: Account<'info, Buyer>,
    pub mint: InterfaceAccount<'info, Mint>,
    /// The buyer's own ORM token account (any account of theirs for this mint).
    #[account(mut, token::mint = mint, token::authority = buyer, token::token_program = token_program)]
    pub buyer_token: InterfaceAccount<'info, TokenAccount>,
    /// CHECK: fixed address — the tokenomics buyback vault PDA (only used to pin the ATA below).
    #[account(address = BUYBACK_VAULT)]
    pub buyback_vault: UncheckedAccount<'info>,
    /// The buyback vault's ORM account: the ONLY place payments can go.
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = buyback_vault,
        associated_token::token_program = token_program,
    )]
    pub buyback_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    #[account(mut, seeds = [SHOP_SEED], bump = shop.bump, has_one = admin @ EggError::Unauthorized)]
    pub shop: Account<'info, Shop>,
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    #[account(
        mut,
        seeds = [SHOP_SEED],
        bump = shop.bump,
        constraint = shop.pending_admin == new_admin.key() && new_admin.key() != Pubkey::default() @ EggError::Unauthorized
    )]
    pub shop: Account<'info, Shop>,
    pub new_admin: Signer<'info>,
}

#[event]
pub struct EggsPurchased {
    pub buyer: Pubkey,
    pub quantity: u8,
    pub wallet_total: u8,
    pub price: u64,
    pub paid: u64,
    pub total_sold: u64,
    pub timestamp: i64,
}
#[event]
pub struct PriceChanged {
    pub price: u64,
}
#[event]
pub struct SalePausedChanged {
    pub paused: bool,
}

#[error_code]
pub enum EggError {
    #[msg("Signer is not authorized for this action")]
    Unauthorized,
    #[msg("Price must be greater than zero")]
    InvalidPrice,
    #[msg("Admin cannot be the default address")]
    InvalidAdmin,
    #[msg("Quantity must be at least 1")]
    InvalidQuantity,
    #[msg("This wallet would own more than 4 eggs")]
    LimitReached,
    #[msg("The egg price changed — refresh and try again")]
    PriceChanged,
    #[msg("Egg sales are paused")]
    SalePaused,
    #[msg("Arithmetic overflow")]
    MathOverflow,
}
