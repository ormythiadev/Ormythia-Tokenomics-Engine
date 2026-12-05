use anchor_lang::prelude::*;

#[error_code]
pub enum TokenomicsError {
    #[msg("Signer is not authorized for this action")]
    Unauthorized,
    #[msg("Arithmetic overflow")]
    MathOverflow,
    #[msg("Nothing to distribute above the rent-exempt minimum")]
    InsufficientFunds,
    #[msg("Invalid parameter")]
    InvalidParam,
    #[msg("No tokens to route")]
    NoTokensToRoute,
    #[msg("Token has not graduated to PumpSwap yet")]
    NotGraduated,
    #[msg("Token is already graduated")]
    AlreadyGraduated,
    #[msg("Pre-graduation buybacks are disabled")]
    PreGraduationBuybackDisabled,
    #[msg("Account does not match the canonical PumpSwap pool derivation")]
    InvalidPoolAccount,
    #[msg("Swap exceeds the per-call cap (5 SOL and 1% of the pool's effective SOL reserve)")]
    SwapTooLarge,
    #[msg("Swap returned fewer tokens than the minimum")]
    SlippageExceeded,
    #[msg("Swap price is worse than the pool-reserve price guard allows")]
    PriceGuardTripped,
    #[msg("Router spent more than allowed or tampered with vault accounts")]
    RouterMisbehaved,
    #[msg("No LP tokens were minted")]
    NoLpTokensMinted,
    #[msg("Invalid distribution kind")]
    InvalidKind,
    #[msg("Epoch must be exactly last_epoch + 1")]
    InvalidEpoch,
    #[msg("Too soon since the previous distribution of this kind")]
    EpochTooSoon,
    #[msg("Distribution exceeds uncommitted vault balance")]
    Underfunded,
    #[msg("This distribution kind pays the other asset (hourly = SOL only; weekly / daily = tokens only)")]
    WrongPayoutAsset,
    #[msg("Too many leaves for one distribution")]
    TooManyLeaves,
    #[msg("Claims are not open yet (challenge period)")]
    ClaimsNotOpen,
    #[msg("Claim window has closed")]
    ClaimWindowClosed,
    #[msg("Claim window still open")]
    ClaimWindowOpen,
    #[msg("Leaf already claimed")]
    AlreadyClaimed,
    #[msg("Leaf index out of range")]
    IndexOutOfRange,
    #[msg("Invalid merkle proof")]
    InvalidProof,
    #[msg("Distribution can only be revoked during its challenge period")]
    CannotRevoke,
    #[msg("NFT registry is finalized")]
    RegistryFinalized,
    #[msg("NFT registry is not finalized")]
    RegistryNotFinalized,
    #[msg("Every NFT slot must hold a unique, non-default mint")]
    RegistryIncomplete,
    #[msg("Signer does not hold this NFT")]
    NotNftHolder,
    #[msg("Nothing to claim")]
    NothingToClaim,
    #[msg("Data URI too long")]
    UriTooLong,
    #[msg("Treasury and dev beneficiary must be set before revenue can be split")]
    SinksNotSet,
    #[msg("Already set; cannot be changed")]
    AlreadySet,
    #[msg("Treasury must be a token_locks TimeLock account")]
    InvalidTreasury,
    #[msg("LP rebalance exceeds the LP vault's SOL surplus")]
    RebalanceTooLarge,
    #[msg("Distribution exceeds the per-epoch payout cap (hourly 75% of free SOL; weekly / daily 100% of free tokens)")]
    PayoutCapExceeded,
    #[msg("Swap/LP instructions must be the only instruction in the transaction (besides compute budget) and called directly")]
    NotSoleInstruction,
    #[msg("Cooldown: one swap (buyback or LP rebalance) per minute")]
    Cooldown,
    #[msg("Price oracle has too few recent observations (needs 10 in the last 30 minutes)")]
    OracleStale,
    #[msg("Pool price deviates more than 5% from the 30-minute oracle median")]
    OracleDeviation,
    #[msg("Price already recorded within the last minute")]
    OracleTooSoon,
    #[msg("A bot key changed since this proposal was made (e.g. the guardian disabled it) — re-propose with the current keys")]
    RoleChanged,
}
