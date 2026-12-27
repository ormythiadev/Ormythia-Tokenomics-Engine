//! Ormythia egg shop.
//!
//! One egg costs $5, paid in ORM at the live price (price.rs). A player buys eggs with ORM. The payment goes straight into the tokenomics engine's BUYBACK
//! vault token account (from there `route_bought_tokens` splits it like bought tokens: LP /
//! weekly rewards / daily airdrop). Each wallet can own at most `MAX_EGGS_PER_WALLET` eggs from
//! this shop, ever. The shop records every wallet's egg count on-chain (`Buyer` account) and emits
//! an `EggsPurchased` event, so a website can credit the eggs to the player's inventory.
//!
//! The admin (the Squads multisig vault, behind its time lock) can only pause / resume sales
//! and hand the admin role over (two-step). It can never move anyone's tokens, change where payments
//! go, the price, or the per-wallet limit.
//!
//! The shop account was set up at launch; `initialize` and `set_price` left with the fixed ORM price.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

pub mod price;
use price::PriceFeed;

declare_id!("2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB");

/// Lifetime limit of eggs one wallet can buy from this shop.
pub const MAX_EGGS_PER_WALLET: u8 = 4;
/// The tokenomics engine's buyback vault PDA (`["buyback"]` of program
/// 3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT). Payments go to its ORM token account.
pub const BUYBACK_VAULT: Pubkey = pubkey!("CDzo1Gfv2aikonCfnESWEQwnoH3ji3MdHWpyvjBhA4Bs");
pub const SHOP_SEED: &[u8] = b"shop";
pub const BUYER_SEED: &[u8] = b"buyer";
pub const FEED_SEED: &[u8] = b"price_feed";
/// The tokenomics engine and its config, which names the keeper: the only key that records prices.
pub const ENGINE: Pubkey = pubkey!("3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT");
pub const ENGINE_CONFIG: Pubkey = pubkey!("J7S1E5f5yMa7K2AXobTastTYZsoA3fVfH59hhaZZP81T");
const ENGINE_CONFIG_DISC: [u8; 8] = [155, 12, 170, 224, 30, 250, 204, 130];
const COMPUTE_BUDGET: Pubkey = pubkey!("ComputeBudget111111111111111111111111111111");

#[program]
pub mod egg_shop {
    use super::*;

    /// The keeper stores the live ORM/SOL price (at most every 4 minutes). It must be alone in its
    /// transaction, so not even the keeper key can record a price it is pushing in the same breath.
    pub fn record_price(ctx: Context<RecordPrice>) -> Result<()> {
        only_instruction(&ctx.accounts.instructions)?;
        let now = Clock::get()?.unix_timestamp;
        let a = &ctx.accounts;
        let spot = price::spot(
            &a.shop.mint,
            &a.shop.token_program,
            &a.curve,
            &a.pool,
            &a.pool_base,
            &a.pool_quote,
        )?;
        let feed = &mut ctx.accounts.feed;
        feed.bump = ctx.bumps.feed;
        require!(
            now >= feed.last_ts().saturating_add(price::MIN_INTERVAL),
            EggError::TooSoon
        );
        feed.push(now, spot);
        emit!(PriceRecorded {
            ts: now,
            price_x64: spot
        });
        Ok(())
    }

    /// Buy `quantity` eggs at $5 each in ORM. `max_price` is the most ORM (raw units) per egg the
    /// buyer agreed to: if the price moved above it, nothing is bought.
    pub fn buy_eggs(ctx: Context<BuyEggs>, quantity: u8, max_price: u64) -> Result<()> {
        let a = &ctx.accounts;
        let shop = &a.shop;
        require!(!shop.paused, EggError::SalePaused);
        require!(quantity > 0, EggError::InvalidQuantity);
        let now = Clock::get()?.unix_timestamp;
        let spot = price::spot(
            &shop.mint,
            &shop.token_program,
            &a.curve,
            &a.pool,
            &a.pool_base,
            &a.pool_quote,
        )?;
        let median = a.feed.median(now).ok_or(EggError::PriceUnavailable)?;
        let (sol, expo) = price::sol_usd(&a.sol_usd, now)?;
        let price = price::guarded(spot, median)
            .and_then(|p| price::egg_price(p, sol, expo))
            .ok_or(EggError::PriceUnavailable)?;
        require!(price <= max_price, EggError::PriceChanged);
        let b = &mut ctx.accounts.buyer_record;
        let owned = b.eggs.checked_add(quantity).ok_or(EggError::LimitReached)?;
        require!(owned <= MAX_EGGS_PER_WALLET, EggError::LimitReached);

        let cost = price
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
        s.price = price;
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
            price,
            paid: cost,
            total_sold: s.total_sold,
            timestamp: Clock::get()?.unix_timestamp,
        });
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
    /// ORM (raw units, i.e. × 10^decimals) per egg in the last sale. The price now is price.rs.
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

/// The engine config names the keeper (disc 8 | admin 32 | pending_admin 32 | keeper 32 | …), so a
/// rotated keeper key works here at once.
fn is_keeper(config: &AccountInfo, who: &Pubkey) -> bool {
    config.owner == &ENGINE
        && config.try_borrow_data().is_ok_and(|d| {
            d.get(..8) == Some(&ENGINE_CONFIG_DISC) && d.get(72..104) == Some(who.as_ref())
        })
}

/// Fails if anything but compute budget settings runs next to this instruction, or if another
/// program calls it.
fn only_instruction(sysvar: &AccountInfo) -> Result<()> {
    use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};
    require!(
        anchor_lang::solana_program::instruction::get_stack_height() == 1,
        EggError::NotAlone
    );
    let current = load_current_index_checked(sysvar)? as usize;
    let mut i = 0usize;
    while let Ok(ix) = load_instruction_at_checked(i, sysvar) {
        let own = if i == current {
            crate::ID
        } else {
            COMPUTE_BUDGET
        };
        require!(ix.program_id == own, EggError::NotAlone);
        i += 1;
    }
    Ok(())
}

#[derive(Accounts)]
pub struct RecordPrice<'info> {
    #[account(mut, constraint = is_keeper(&config, keeper.key) @ EggError::Unauthorized)]
    pub keeper: Signer<'info>,
    /// CHECK: fixed address, owner and layout checked in is_keeper.
    #[account(address = ENGINE_CONFIG)]
    pub config: UncheckedAccount<'info>,
    #[account(seeds = [SHOP_SEED], bump = shop.bump)]
    pub shop: Box<Account<'info, Shop>>,
    #[account(init_if_needed, payer = keeper, space = 8 + PriceFeed::INIT_SPACE, seeds = [FEED_SEED], bump)]
    pub feed: Box<Account<'info, PriceFeed>>,
    /// CHECK: address and owner checked in price::spot.
    pub curve: UncheckedAccount<'info>,
    /// CHECK: address and owner checked in price::spot (after graduation).
    pub pool: UncheckedAccount<'info>,
    /// CHECK: address and owner checked in price::spot (after graduation).
    pub pool_base: UncheckedAccount<'info>,
    /// CHECK: address and owner checked in price::spot (after graduation).
    pub pool_quote: UncheckedAccount<'info>,
    /// CHECK: instructions sysvar (address-checked).
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct BuyEggs<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(mut, seeds = [SHOP_SEED], bump = shop.bump, has_one = mint, has_one = token_program)]
    pub shop: Box<Account<'info, Shop>>,
    #[account(
        init_if_needed,
        payer = buyer,
        space = 8 + Buyer::INIT_SPACE,
        seeds = [BUYER_SEED, buyer.key().as_ref()],
        bump
    )]
    pub buyer_record: Box<Account<'info, Buyer>>,
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    /// The buyer's own ORM token account (any account of theirs for this mint).
    #[account(mut, token::mint = mint, token::authority = buyer, token::token_program = token_program)]
    pub buyer_token: Box<InterfaceAccount<'info, TokenAccount>>,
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
    pub buyback_token: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    #[account(seeds = [FEED_SEED], bump = feed.bump)]
    pub feed: Box<Account<'info, PriceFeed>>,
    /// CHECK: Pyth's sponsored SOL/USD feed; owner and content checked in price::sol_usd.
    #[account(address = price::PYTH_SOL_USD)]
    pub sol_usd: UncheckedAccount<'info>,
    /// CHECK: address and owner checked in price::spot.
    pub curve: UncheckedAccount<'info>,
    /// CHECK: address and owner checked in price::spot (after graduation).
    pub pool: UncheckedAccount<'info>,
    /// CHECK: address and owner checked in price::spot (after graduation).
    pub pool_base: UncheckedAccount<'info>,
    /// CHECK: address and owner checked in price::spot (after graduation).
    pub pool_quote: UncheckedAccount<'info>,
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
pub struct PriceRecorded {
    pub ts: i64,
    pub price_x64: u128,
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
    #[msg("The egg price moved above what you agreed to — refresh and try again")]
    PriceChanged,
    #[msg("Egg sales are paused")]
    SalePaused,
    #[msg("Arithmetic overflow")]
    MathOverflow,
    // new errors go at the end: the website knows the old ones by number
    #[msg("The live $ORM price can't be read safely right now — try again in a few minutes")]
    PriceUnavailable,
    #[msg("Not the price account of this coin")]
    WrongPriceAccount,
    #[msg("A price was recorded less than 4 minutes ago")]
    TooSoon,
    #[msg("record_price must be the only instruction in its transaction")]
    NotAlone,
}
