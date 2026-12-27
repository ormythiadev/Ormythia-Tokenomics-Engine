//! End-to-end tests of the egg shop against the compiled SBF program (build it first:
//! `cd programs/egg_shop && cargo-build-sbf --tools-version v1.58 --arch v3`), with a Token-2022 mint like the real
//! ORM and Pump, PumpSwap, Pyth and engine accounts laid out like the ones on mainnet.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::solana_program::program_pack::Pack;
use anchor_lang::solana_program::system_instruction;
use anchor_lang::{AccountDeserialize, AccountSerialize, InstructionData, ToAccountMetas};
use anchor_spl::associated_token::{
    get_associated_token_address_with_program_id as ata, spl_associated_token_account,
};
use anchor_spl::token_2022::spl_token_2022;
use egg_shop::price::{self, PriceFeed};
use egg_shop::{
    Buyer, Shop, BUYBACK_VAULT, BUYER_SEED, ENGINE, ENGINE_CONFIG, FEED_SEED, SHOP_SEED,
};
use litesvm::LiteSVM;
use solana_account::Account;
use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction::Transaction;

const T22: Pubkey = spl_token_2022::ID;
const ORM: u64 = 1_000_000; // 6 decimals
const NOW: i64 = 1_800_000_000;
/// Virtual reserves of the real curve on Dec 27 2026, and SOL at $61.05929609: $5 = 2,475,009.98 ORM.
const TOKENS: u64 = 986_369_975_595_936;
const LAMPORTS: u64 = 32_634_813_385;
const SOL_USD: i64 = 6_105_929_609;
const ANY: u64 = u64::MAX;

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &egg_shop::ID).0
}

struct Env {
    svm: LiteSVM,
    deployer: Keypair,
    admin: Keypair,
    keeper: Keypair,
    mint: Pubkey,
}

impl Env {
    fn new() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program_from_file(egg_shop::ID, "../../target/deploy/egg_shop.so")
            .expect("build the program first");
        let (deployer, admin, keeper) = (Keypair::new(), Keypair::new(), Keypair::new());
        for k in [&deployer, &admin, &keeper] {
            svm.airdrop(&k.pubkey(), 100_000_000_000).unwrap();
        }
        let mut env = Env {
            svm,
            deployer,
            admin,
            keeper,
            mint: Pubkey::default(),
        };
        // Token-2022 mint (no extensions needed for the shop) + the buyback vault's token account
        let mint = Keypair::new();
        let len = spl_token_2022::state::Mint::LEN;
        let rent = env.svm.minimum_balance_for_rent_exemption(len);
        let d = env.deployer.insecure_clone();
        let ixs = [
            system_instruction::create_account(&d.pubkey(), &mint.pubkey(), rent, len as u64, &T22),
            spl_token_2022::instruction::initialize_mint2(
                &T22,
                &mint.pubkey(),
                &d.pubkey(),
                None,
                6,
            )
            .unwrap(),
            spl_associated_token_account::instruction::create_associated_token_account_idempotent(
                &d.pubkey(),
                &BUYBACK_VAULT,
                &mint.pubkey(),
                &T22,
            ),
        ];
        env.send(&ixs, &[&d, &mint]).unwrap();
        env.mint = mint.pubkey();
        env.at(NOW);
        // the shop account as `initialize` left it at launch, with the old fixed price
        let shop = Shop {
            admin: env.admin.pubkey(),
            pending_admin: Pubkey::default(),
            mint: env.mint,
            token_program: T22,
            price: 100_000 * ORM,
            paused: false,
            total_sold: 4,
            total_paid: 400_000 * ORM,
            bump: Pubkey::find_program_address(&[SHOP_SEED], &egg_shop::ID).1,
        };
        let mut d = Vec::new();
        shop.try_serialize(&mut d).unwrap();
        env.put(pda(&[SHOP_SEED]), egg_shop::ID, d);
        let mut c = vec![0u8; 700];
        c[..8].copy_from_slice(&[155, 12, 170, 224, 30, 250, 204, 130]);
        c[72..104].copy_from_slice(env.keeper.pubkey().as_ref());
        env.put(ENGINE_CONFIG, ENGINE, c);
        env.curve(TOKENS, LAMPORTS, false);
        env.pyth(SOL_USD, 1_000_000, NOW, 1);
        env
    }

    /// A shop with an hour of recorded prices, open for sales.
    fn open() -> Self {
        let mut env = Env::new();
        env.record_hour();
        env
    }

    fn put(&mut self, at: Pubkey, owner: Pubkey, data: Vec<u8>) {
        let a = Account {
            lamports: 1_000_000_000,
            data,
            owner,
            ..Default::default()
        };
        self.svm.set_account(at, a).unwrap();
    }

    fn at(&mut self, t: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = t;
        self.svm.set_sysvar(&c);
    }

    fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    fn curve(&mut self, tokens: u64, lamports: u64, complete: bool) {
        let mut d = vec![0u8; 206];
        d[..8].copy_from_slice(&[23, 183, 248, 55, 96, 216, 172, 96]);
        d[8..16].copy_from_slice(&tokens.to_le_bytes());
        d[16..24].copy_from_slice(&lamports.to_le_bytes());
        d[48] = complete as u8;
        self.put(price::curve_address(&self.mint), price::PUMP, d);
    }

    fn pyth(&mut self, sol: i64, conf: u64, at: i64, level: u8) {
        let mut d = vec![0u8; 134];
        d[40] = level;
        d[41..73].copy_from_slice(&price::PYTH_FEED_ID);
        d[73..81].copy_from_slice(&sol.to_le_bytes());
        d[81..89].copy_from_slice(&conf.to_le_bytes());
        d[89..93].copy_from_slice(&(-8i32).to_le_bytes());
        d[93..101].copy_from_slice(&at.to_le_bytes());
        self.put(price::PYTH_SOL_USD, price::PYTH_RECEIVER, d);
    }

    /// The coin graduated: curve complete, canonical PumpSwap pool with these reserves.
    fn graduate(&mut self, base: u64, quote: u64, virtual_quote: i128) {
        self.curve(0, 0, true);
        let pool = price::pool_address(&self.mint);
        let mut d = vec![0u8; 301];
        d[..8].copy_from_slice(&[241, 154, 109, 4, 17, 177, 109, 188]);
        d[245..261].copy_from_slice(&virtual_quote.to_le_bytes());
        self.put(pool, price::PUMPSWAP, d);
        for (mint, program, amount) in [
            (self.mint, T22, base),
            (price::WSOL, anchor_spl::token::ID, quote),
        ] {
            let mut t = vec![0u8; 165];
            t[..32].copy_from_slice(mint.as_ref());
            t[32..64].copy_from_slice(pool.as_ref());
            t[64..72].copy_from_slice(&amount.to_le_bytes());
            t[108] = 1;
            self.put(price::find_ata(&pool, &mint, &program), program, t);
        }
    }

    fn record_ix(&self, keeper: &Pubkey) -> Instruction {
        let pool = price::pool_address(&self.mint);
        Instruction {
            program_id: egg_shop::ID,
            accounts: egg_shop::accounts::RecordPrice {
                keeper: *keeper,
                config: ENGINE_CONFIG,
                shop: pda(&[SHOP_SEED]),
                feed: pda(&[FEED_SEED]),
                curve: price::curve_address(&self.mint),
                pool,
                pool_base: price::find_ata(&pool, &self.mint, &T22),
                pool_quote: price::find_ata(&pool, &price::WSOL, &anchor_spl::token::ID),
                instructions: solana_instructions_sysvar::ID,
                system_program: anchor_lang::system_program::ID,
            }
            .to_account_metas(None),
            data: egg_shop::instruction::RecordPrice {}.data(),
        }
    }

    fn record(&mut self) -> std::result::Result<(), String> {
        let k = self.keeper.insecure_clone();
        let ix = self.record_ix(&k.pubkey());
        self.send(&[ix], &[&k])
    }

    /// 12 records, 5 minutes apart, with a fresh SOL price at the end.
    fn record_hour(&mut self) {
        for _ in 0..12 {
            self.at(self.now() + 300);
            self.record().unwrap();
        }
        self.pyth(SOL_USD, 1_000_000, self.now(), 1);
    }

    /// What one egg should cost with these reserves, worked out without the program's own math.
    fn dollars(&self, raw: u64, tokens: u64, lamports: u64) -> f64 {
        raw as f64 * lamports as f64 / tokens as f64 / 1e9 * SOL_USD as f64 / 1e8
    }

    fn send(
        &mut self,
        ixs: &[Instruction],
        signers: &[&Keypair],
    ) -> std::result::Result<(), String> {
        let tx = Transaction::new_signed_with_payer(
            ixs,
            Some(&signers[0].pubkey()),
            signers,
            self.svm.latest_blockhash(),
        );
        let r = self
            .svm
            .send_transaction(tx)
            .map(|_| ())
            .map_err(|e| format!("{:?}", e.meta.logs));
        self.svm.expire_blockhash();
        r
    }

    fn player(&mut self, orm: u64) -> Keypair {
        let p = Keypair::new();
        self.svm.airdrop(&p.pubkey(), 1_000_000_000).unwrap();
        let d = self.deployer.insecure_clone();
        let to = ata(&p.pubkey(), &self.mint, &T22);
        let ixs = [
            spl_associated_token_account::instruction::create_associated_token_account_idempotent(
                &d.pubkey(),
                &p.pubkey(),
                &self.mint,
                &T22,
            ),
            spl_token_2022::instruction::mint_to(&T22, &self.mint, &to, &d.pubkey(), &[], orm)
                .unwrap(),
        ];
        self.send(&ixs, &[&d]).unwrap();
        p
    }

    fn buy_ix(
        &self,
        buyer: &Pubkey,
        buyer_token: Pubkey,
        dest_owner: Pubkey,
        quantity: u8,
        max_price: u64,
    ) -> Instruction {
        let pool = price::pool_address(&self.mint);
        Instruction {
            program_id: egg_shop::ID,
            accounts: egg_shop::accounts::BuyEggs {
                buyer: *buyer,
                shop: pda(&[SHOP_SEED]),
                buyer_record: pda(&[BUYER_SEED, buyer.as_ref()]),
                mint: self.mint,
                buyer_token,
                buyback_vault: dest_owner,
                buyback_token: ata(&dest_owner, &self.mint, &T22),
                token_program: T22,
                associated_token_program: anchor_spl::associated_token::ID,
                system_program: anchor_lang::system_program::ID,
                feed: pda(&[FEED_SEED]),
                sol_usd: price::PYTH_SOL_USD,
                curve: price::curve_address(&self.mint),
                pool,
                pool_base: price::find_ata(&pool, &self.mint, &T22),
                pool_quote: price::find_ata(&pool, &price::WSOL, &anchor_spl::token::ID),
            }
            .to_account_metas(None),
            data: egg_shop::instruction::BuyEggs {
                quantity,
                max_price,
            }
            .data(),
        }
    }

    fn buy(&mut self, p: &Keypair, quantity: u8) -> std::result::Result<(), String> {
        self.buy_max(p, quantity, ANY)
    }

    fn buy_max(
        &mut self,
        p: &Keypair,
        quantity: u8,
        max_price: u64,
    ) -> std::result::Result<(), String> {
        let ix = self.buy_ix(
            &p.pubkey(),
            ata(&p.pubkey(), &self.mint, &T22),
            BUYBACK_VAULT,
            quantity,
            max_price,
        );
        self.send(&[ix], &[p])
    }

    fn admin_ix(&self, signer: &Pubkey, data: Vec<u8>) -> Instruction {
        Instruction {
            program_id: egg_shop::ID,
            accounts: egg_shop::accounts::AdminOnly {
                shop: pda(&[SHOP_SEED]),
                admin: *signer,
            }
            .to_account_metas(None),
            data,
        }
    }

    fn balance(&self, owner: &Pubkey) -> u64 {
        let a = self.svm.get_account(&ata(owner, &self.mint, &T22)).unwrap();
        u64::from_le_bytes(a.data[64..72].try_into().unwrap())
    }

    fn eggs(&self, wallet: &Pubkey) -> u8 {
        match self.svm.get_account(&pda(&[BUYER_SEED, wallet.as_ref()])) {
            Some(a) if !a.data.is_empty() => {
                Buyer::try_deserialize(&mut a.data.as_slice()).unwrap().eggs
            }
            _ => 0,
        }
    }

    fn shop(&self) -> Shop {
        Shop::try_deserialize(
            &mut self
                .svm
                .get_account(&pda(&[SHOP_SEED]))
                .unwrap()
                .data
                .as_slice(),
        )
        .unwrap()
    }
}

#[test]
fn an_egg_costs_five_dollars_and_payment_goes_to_the_buyback_vault() {
    let mut env = Env::open();
    let p = env.player(20_000_000 * ORM);
    env.buy(&p, 1).unwrap();
    let paid = env.balance(&BUYBACK_VAULT);
    let usd = env.dollars(paid, TOKENS, LAMPORTS);
    assert!((usd - 5.0).abs() < 1e-6, "{usd}");
    assert_eq!(paid / ORM, 2_475_009);
    assert_eq!(env.balance(&p.pubkey()), 20_000_000 * ORM - paid);
    env.buy(&p, 3).unwrap();
    assert_eq!(env.balance(&BUYBACK_VAULT), 4 * paid);
    assert_eq!(env.eggs(&p.pubkey()), 4);
    assert!(env.buy(&p, 1).unwrap_err().contains("LimitReached"));
    let q = env.player(20_000_000 * ORM);
    assert!(env.buy(&q, 5).unwrap_err().contains("LimitReached"));
    assert!(env.buy(&q, 0).unwrap_err().contains("InvalidQuantity"));
    // the shop kept its history from before the upgrade
    let s = env.shop();
    assert_eq!((s.total_sold, s.price), (8, paid));
    assert_eq!(s.total_paid, 400_000 * ORM + 4 * paid);
}

#[test]
fn the_buyer_never_pays_more_than_the_maximum_they_signed() {
    let mut env = Env::open();
    let p = env.player(20_000_000 * ORM);
    env.buy(&p, 1).unwrap();
    let paid = env.balance(&BUYBACK_VAULT);
    let e = env.buy_max(&p, 1, paid - 1).unwrap_err();
    assert!(e.contains("PriceChanged"), "{e}");
    env.buy_max(&p, 1, paid).unwrap();
    // SOL halves in dollars: twice the ORM, above what was signed
    env.pyth(SOL_USD / 2, 1_000_000, env.now(), 1);
    assert!(env
        .buy_max(&p, 1, paid)
        .unwrap_err()
        .contains("PriceChanged"));
}

#[test]
fn pumping_the_price_wins_ten_percent_at_most_and_a_fall_counts_in_full() {
    let mut env = Env::open();
    let p = env.player(50_000_000 * ORM);
    env.buy(&p, 1).unwrap();
    let fair = env.balance(&BUYBACK_VAULT);
    env.curve(TOKENS / 10, LAMPORTS * 10, false); // 100× in one go
    env.buy(&p, 1).unwrap();
    let pumped = env.balance(&BUYBACK_VAULT) - fair;
    let r = fair as f64 / pumped as f64;
    assert!((r - 1.1).abs() < 1e-6, "{r}");
    env.curve(TOKENS, LAMPORTS / 2, false);
    env.buy(&p, 1).unwrap();
    let fell = env.balance(&BUYBACK_VAULT) - fair - pumped;
    let usd = env.dollars(fell, TOKENS, LAMPORTS / 2);
    assert!((usd - 5.0).abs() < 1e-6, "{usd}");
}

#[test]
fn no_safe_price_means_no_sale() {
    let mut env = Env::new();
    let p = env.player(50_000_000 * ORM);
    // nothing recorded, then too few records
    assert!(env.buy(&p, 1).is_err());
    for _ in 0..5 {
        env.at(env.now() + 300);
        env.record().unwrap();
    }
    env.pyth(SOL_USD, 1_000_000, env.now(), 1);
    assert!(env.buy(&p, 1).unwrap_err().contains("PriceUnavailable"));
    env.at(env.now() + 300);
    env.record().unwrap();
    // SOL/USD: too old, from the future, unsure, only partly verified, zero, another feed
    let now = env.now();
    for (sol, conf, at, level) in [
        (SOL_USD, 1_000_000, now - 121, 1),
        (SOL_USD, 1_000_000, now + 31, 1),
        (SOL_USD, SOL_USD as u64 / 49, now, 1),
        (SOL_USD, 1_000_000, now, 0),
        (0, 0, now, 1),
    ] {
        env.pyth(sol, conf, at, level);
        let e = env.buy(&p, 1).unwrap_err();
        assert!(
            e.contains("PriceUnavailable"),
            "{sol} {conf} {at} {level}: {e}"
        );
    }
    env.pyth(SOL_USD, 1_000_000, now, 1);
    let mut a = env.svm.get_account(&price::PYTH_SOL_USD).unwrap();
    a.data[41] ^= 1;
    env.svm.set_account(price::PYTH_SOL_USD, a).unwrap();
    assert!(env.buy(&p, 1).unwrap_err().contains("PriceUnavailable"));
    env.pyth(SOL_USD, 1_000_000, now, 1);
    env.buy(&p, 1).unwrap();
    // the keeper stopped: an hour later the records are too old
    env.at(now + 3600);
    env.pyth(SOL_USD, 1_000_000, now + 3600, 1);
    assert!(env.buy(&p, 1).unwrap_err().contains("PriceUnavailable"));
    assert_eq!(env.eggs(&p.pubkey()), 1);
}

#[test]
fn made_up_price_accounts_are_refused() {
    let mut env = Env::open();
    let p = env.player(50_000_000 * ORM);
    let good = env.buy_ix(
        &p.pubkey(),
        ata(&p.pubkey(), &env.mint, &T22),
        BUYBACK_VAULT,
        1,
        ANY,
    );
    let n = good.accounts.len();
    // feed, sol_usd and curve, each replaced by a byte-for-byte copy somewhere else
    for i in [n - 6, n - 5, n - 4] {
        let copy = env.svm.get_account(&good.accounts[i].pubkey).unwrap();
        let fake = Pubkey::new_unique();
        env.svm.set_account(fake, copy).unwrap();
        let mut ix = good.clone();
        ix.accounts[i].pubkey = fake;
        assert!(env.send(&[ix], &[&p]).is_err(), "account {i}");
    }
    // the right address, owned by someone else
    for at in [price::curve_address(&env.mint), price::PYTH_SOL_USD] {
        let real = env.svm.get_account(&at).unwrap();
        let mut a = real.clone();
        a.owner = Pubkey::new_unique();
        env.svm.set_account(at, a).unwrap();
        assert!(env.send(&[good.clone()], &[&p]).is_err());
        env.svm.set_account(at, real).unwrap();
    }
    env.send(&[good], &[&p]).unwrap();
}

#[test]
fn after_graduation_the_price_comes_from_the_pool() {
    let mut env = Env::open();
    let p = env.player(50_000_000 * ORM);
    // between the last curve buy and the pool's creation there is no price
    env.curve(0, 0, true);
    assert!(env.buy(&p, 1).is_err());
    assert!(env.record().is_err());
    // the pool opens at the same price; part of its SOL side is virtual
    let (base, quote) = (TOKENS / 5, LAMPORTS / 5);
    env.graduate(base, quote - 1_000_000_000, 1_000_000_000);
    env.at(env.now() + 300);
    env.record().unwrap();
    env.pyth(SOL_USD, 1_000_000, env.now(), 1);
    env.buy(&p, 1).unwrap();
    let paid = env.balance(&BUYBACK_VAULT);
    let usd = env.dollars(paid, base, quote);
    assert!((usd - 5.0).abs() < 1e-6, "{usd}");
    // copies of the pool or its vaults are refused
    let good = env.buy_ix(
        &p.pubkey(),
        ata(&p.pubkey(), &env.mint, &T22),
        BUYBACK_VAULT,
        1,
        ANY,
    );
    let n = good.accounts.len();
    for i in [n - 3, n - 2, n - 1] {
        let copy = env.svm.get_account(&good.accounts[i].pubkey).unwrap();
        let fake = Pubkey::new_unique();
        env.svm.set_account(fake, copy).unwrap();
        let mut ix = good.clone();
        ix.accounts[i].pubkey = fake;
        let e = env.send(&[ix], &[&p]).unwrap_err();
        assert!(e.contains("WrongPriceAccount"), "account {i}: {e}");
    }
}

#[test]
fn only_the_keeper_records_alone_and_not_too_often() {
    let mut env = Env::new();
    let (k, x) = (env.keeper.insecure_clone(), Keypair::new());
    env.svm.airdrop(&x.pubkey(), 1_000_000_000).unwrap();
    let e = env.send(&[env.record_ix(&x.pubkey())], &[&x]).unwrap_err();
    assert!(e.contains("Unauthorized"), "{e}");
    // with a transfer next to it (or twice at once): refused; with a compute budget: fine
    let ix = env.record_ix(&k.pubkey());
    let pay = system_instruction::transfer(&k.pubkey(), &x.pubkey(), 1);
    let e = env.send(&[ix.clone(), pay], &[&k]).unwrap_err();
    assert!(e.contains("NotAlone"), "{e}");
    assert!(env.send(&[ix.clone(), ix.clone()], &[&k]).is_err());
    let budget = Instruction {
        program_id: anchor_lang::pubkey!("ComputeBudget111111111111111111111111111111"),
        accounts: vec![],
        data: [&[2u8][..], &200_000u32.to_le_bytes()].concat(),
    };
    env.send(&[budget, ix], &[&k]).unwrap();
    env.at(env.now() + 239);
    assert!(env.record().unwrap_err().contains("TooSoon"));
    env.at(env.now() + 1);
    env.record().unwrap();
    let a = env.svm.get_account(&pda(&[FEED_SEED])).unwrap();
    let f = PriceFeed::try_deserialize(&mut a.data.as_slice()).unwrap();
    assert_eq!(f.count, 2);
    // a rotated keeper key works at once, the old one stops
    let mut c = env.svm.get_account(&ENGINE_CONFIG).unwrap();
    c.data[72..104].copy_from_slice(x.pubkey().as_ref());
    env.svm.set_account(ENGINE_CONFIG, c).unwrap();
    env.at(env.now() + 300);
    assert!(env.record().unwrap_err().contains("Unauthorized"));
    env.send(&[env.record_ix(&x.pubkey())], &[&x]).unwrap();
}

#[test]
fn not_enough_orm_fails_and_records_nothing() {
    let mut env = Env::open();
    let p = env.player(2_475_000 * ORM);
    assert!(env.buy(&p, 1).is_err());
    assert_eq!(env.eggs(&p.pubkey()), 0);
    assert_eq!(env.balance(&BUYBACK_VAULT), 0);
}

#[test]
fn payment_cannot_be_redirected_or_taken_from_someone_else() {
    let mut env = Env::open();
    let p = env.player(10_000_000 * ORM);
    let victim = env.player(10_000_000 * ORM);
    for (from, to) in [(&p, p.pubkey()), (&victim, BUYBACK_VAULT)] {
        let ix = env.buy_ix(
            &p.pubkey(),
            ata(&from.pubkey(), &env.mint, &T22),
            to,
            1,
            ANY,
        );
        assert!(env.send(&[ix], &[&p]).is_err());
    }
    assert_eq!(env.balance(&victim.pubkey()), 10_000_000 * ORM);
    assert_eq!(env.eggs(&p.pubkey()), 0);
    env.buy(&p, 1).unwrap();
}

#[test]
fn only_the_admin_can_pause() {
    let mut env = Env::open();
    let p = env.player(10_000_000 * ORM);
    let admin = env.admin.insecure_clone();
    let set = |paused| egg_shop::instruction::SetPaused { paused }.data();
    assert!(env
        .send(&[env.admin_ix(&p.pubkey(), set(true))], &[&p])
        .is_err());
    env.send(&[env.admin_ix(&admin.pubkey(), set(true))], &[&admin])
        .unwrap();
    assert!(env.buy(&p, 1).unwrap_err().contains("SalePaused"));
    env.send(&[env.admin_ix(&admin.pubkey(), set(false))], &[&admin])
        .unwrap();
    env.buy(&p, 1).unwrap();
}

#[test]
fn admin_handover_is_two_step() {
    let mut env = Env::new();
    let (admin, next) = (env.admin.insecure_clone(), Keypair::new());
    env.svm.airdrop(&next.pubkey(), 1_000_000_000).unwrap();
    let accept = |who: &Pubkey| Instruction {
        program_id: egg_shop::ID,
        accounts: egg_shop::accounts::AcceptAdmin {
            shop: pda(&[SHOP_SEED]),
            new_admin: *who,
        }
        .to_account_metas(None),
        data: egg_shop::instruction::AcceptAdmin {}.data(),
    };
    assert!(
        env.send(&[accept(&next.pubkey())], &[&next]).is_err(),
        "not proposed yet"
    );
    env.send(
        &[env.admin_ix(
            &admin.pubkey(),
            egg_shop::instruction::ProposeAdmin {
                new_admin: next.pubkey(),
            }
            .data(),
        )],
        &[&admin],
    )
    .unwrap();
    env.send(&[accept(&next.pubkey())], &[&next]).unwrap();
    assert_eq!(env.shop().admin, next.pubkey());
    assert!(
        env.send(
            &[env.admin_ix(
                &admin.pubkey(),
                egg_shop::instruction::SetPaused { paused: true }.data()
            )],
            &[&admin]
        )
        .is_err(),
        "old admin lost its powers"
    );
}

/// Same accounts, same price: the website and the keeper work out the price in TypeScript. This writes
/// what the program charged for a set of prices, for their tests to repeat:
/// `EGG_VECTORS=../../keeper/test/egg-price-vectors.json cargo test -p egg_shop vectors`
#[test]
fn vectors_for_the_typescript_price() {
    let mut out = Vec::new();
    let hex = |d: &[u8]| d.iter().map(|b| format!("{b:02x}")).collect::<String>();
    let mut env = Env::open();
    let k = LAMPORTS as u128 * TOKENS as u128;
    for step in 0..24u64 {
        let p = env.player(900_000_000 * ORM);
        let sol = SOL_USD / 7 * (1 + step as i64);
        env.pyth(sol, (sol / 100) as u64, env.now() - step as i64 * 5, 1);
        if step < 12 {
            // the curve from far below to far above the recorded hour
            let lamports = LAMPORTS / 10 * (3 + 2 * step);
            env.curve((k / lamports as u128) as u64, lamports, false);
        } else {
            let base = TOKENS / 5 + step * 1_234_567_891_011;
            env.graduate(
                base,
                LAMPORTS / 60 * step,
                777_777_777 - 100_000_000 * step as i128,
            );
        }
        let before = env.balance(&BUYBACK_VAULT);
        env.buy(&p, 1).unwrap();
        let price = env.balance(&BUYBACK_VAULT) - before;
        let pool = price::pool_address(&env.mint);
        let named = [
            ("feed", pda(&[FEED_SEED])),
            ("solUsd", price::PYTH_SOL_USD),
            ("curve", price::curve_address(&env.mint)),
            ("pool", pool),
            ("poolBase", price::find_ata(&pool, &env.mint, &T22)),
            (
                "poolQuote",
                price::find_ata(&pool, &price::WSOL, &anchor_spl::token::ID),
            ),
        ];
        let accounts: Vec<String> = named
            .iter()
            .filter_map(|(n, a)| {
                Some(format!(
                    "\"{n}\":\"{}\"",
                    hex(&env.svm.get_account(a)?.data)
                ))
            })
            .collect();
        out.push(format!(
            "{{\"now\":{},\"price\":\"{price}\",{}}}",
            env.now(),
            accounts.join(",")
        ));
        if step % 3 == 2 {
            env.at(env.now() + 300);
            env.record().unwrap();
        }
    }
    if let Ok(path) = std::env::var("EGG_VECTORS") {
        std::fs::write(path, format!("[\n{}\n]\n", out.join(",\n"))).unwrap();
    }
}
