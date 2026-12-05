//! End-to-end tests of the egg shop against the compiled SBF program (run `anchor build` first),
//! with a Token-2022 mint like the real ORM.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::solana_program::program_pack::Pack;
use anchor_lang::solana_program::system_instruction;
use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use anchor_spl::associated_token::{
    get_associated_token_address_with_program_id as ata, spl_associated_token_account,
};
use anchor_spl::token_2022::spl_token_2022;
use egg_shop::{Buyer, Shop, BUYBACK_VAULT, BUYER_SEED, SHOP_SEED};
use litesvm::LiteSVM;
use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction::Transaction;

const T22: Pubkey = spl_token_2022::ID;
const ORM: u64 = 1_000_000; // 6 decimals
const PRICE: u64 = 100_000 * ORM;

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &egg_shop::ID).0
}

struct Env {
    svm: LiteSVM,
    deployer: Keypair,
    admin: Keypair,
    mint: Pubkey,
}

impl Env {
    fn new() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program_from_file(egg_shop::ID, "../../target/deploy/egg_shop.so")
            .expect("run `anchor build` first");
        let (deployer, admin) = (Keypair::new(), Keypair::new());
        for k in [&deployer, &admin] {
            svm.airdrop(&k.pubkey(), 100_000_000_000).unwrap();
        }
        // the deployer is the program's upgrade authority (only it may initialize)
        let pd = Pubkey::find_program_address(
            &[egg_shop::ID.as_ref()],
            &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
        )
        .0;
        let mut acc = svm.get_account(&pd).unwrap();
        acc.data[12] = 1;
        acc.data[13..45].copy_from_slice(deployer.pubkey().as_ref());
        svm.set_account(pd, acc).unwrap();
        let mut env = Env {
            svm,
            deployer,
            admin,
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
        env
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

    fn init_ix(&self, authority: &Pubkey, price: u64) -> Instruction {
        Instruction {
            program_id: egg_shop::ID,
            accounts: egg_shop::accounts::Initialize {
                authority: *authority,
                shop: pda(&[SHOP_SEED]),
                mint: self.mint,
                token_program: T22,
                program: egg_shop::ID,
                program_data: Pubkey::find_program_address(
                    &[egg_shop::ID.as_ref()],
                    &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
                )
                .0,
                system_program: anchor_lang::system_program::ID,
            }
            .to_account_metas(None),
            data: egg_shop::instruction::Initialize {
                price,
                admin: self.admin.pubkey(),
            }
            .data(),
        }
    }

    fn init(&mut self) {
        let d = self.deployer.insecure_clone();
        let ix = self.init_ix(&d.pubkey(), PRICE);
        self.send(&[ix], &[&d]).unwrap();
    }

    fn buy_ix(
        &self,
        buyer: &Pubkey,
        buyer_token: Pubkey,
        dest_owner: Pubkey,
        quantity: u8,
        expected_price: u64,
    ) -> Instruction {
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
            }
            .to_account_metas(None),
            data: egg_shop::instruction::BuyEggs {
                quantity,
                expected_price,
            }
            .data(),
        }
    }

    fn buy(&mut self, p: &Keypair, quantity: u8) -> std::result::Result<(), String> {
        let ix = self.buy_ix(
            &p.pubkey(),
            ata(&p.pubkey(), &self.mint, &T22),
            BUYBACK_VAULT,
            quantity,
            PRICE,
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
fn only_the_upgrade_authority_can_initialize() {
    let mut env = Env::new();
    let outsider = Keypair::new();
    env.svm.airdrop(&outsider.pubkey(), 1_000_000_000).unwrap();
    let ix = env.init_ix(&outsider.pubkey(), PRICE);
    assert!(env.send(&[ix], &[&outsider]).is_err());
    env.init();
    let s = env.shop();
    assert_eq!(
        (s.price, s.paused, s.admin, s.mint),
        (PRICE, false, env.admin.pubkey(), env.mint)
    );
}

#[test]
fn payment_goes_to_the_buyback_vault_and_the_limit_is_four_per_wallet() {
    let mut env = Env::new();
    env.init();
    let p = env.player(1_000_000 * ORM);
    env.buy(&p, 1).unwrap();
    assert_eq!(env.balance(&BUYBACK_VAULT), PRICE);
    assert_eq!(env.balance(&p.pubkey()), 1_000_000 * ORM - PRICE);
    assert_eq!(env.eggs(&p.pubkey()), 1);
    env.buy(&p, 3).unwrap();
    assert_eq!(env.eggs(&p.pubkey()), 4);
    assert_eq!(env.balance(&BUYBACK_VAULT), 4 * PRICE);
    let e = env.buy(&p, 1).unwrap_err();
    assert!(e.contains("LimitReached"), "{e}");
    // a fresh wallet can't buy 5 at once either
    let q = env.player(1_000_000 * ORM);
    assert!(env.buy(&q, 5).unwrap_err().contains("LimitReached"));
    assert!(env.buy(&q, 0).unwrap_err().contains("InvalidQuantity"));
    env.buy(&q, 4).unwrap();
    let s = env.shop();
    assert_eq!((s.total_sold, s.total_paid), (8, 8 * PRICE));
}

#[test]
fn not_enough_orm_fails_and_records_nothing() {
    let mut env = Env::new();
    env.init();
    let p = env.player(PRICE - 1);
    assert!(env.buy(&p, 1).is_err());
    assert_eq!(env.eggs(&p.pubkey()), 0);
    assert_eq!(env.balance(&BUYBACK_VAULT), 0);
}

#[test]
fn payment_cannot_be_redirected_or_taken_from_someone_else() {
    let mut env = Env::new();
    env.init();
    let p = env.player(1_000_000 * ORM);
    let victim = env.player(1_000_000 * ORM);
    // another destination (the buyer's own account) is refused
    let ix = env.buy_ix(
        &p.pubkey(),
        ata(&p.pubkey(), &env.mint, &T22),
        p.pubkey(),
        1,
        PRICE,
    );
    assert!(env.send(&[ix], &[&p]).is_err());
    // paying from someone else's token account is refused
    let ix = env.buy_ix(
        &p.pubkey(),
        ata(&victim.pubkey(), &env.mint, &T22),
        BUYBACK_VAULT,
        1,
        PRICE,
    );
    assert!(env.send(&[ix], &[&p]).is_err());
    assert_eq!(env.balance(&victim.pubkey()), 1_000_000 * ORM);
    assert_eq!(env.eggs(&p.pubkey()), 0);
}

#[test]
fn only_the_admin_can_change_the_price_or_pause_and_buyers_are_protected_from_price_changes() {
    let mut env = Env::new();
    env.init();
    let p = env.player(10_000_000 * ORM);
    let (admin, outsider) = (env.admin.insecure_clone(), p.insecure_clone());
    let set = |v: u64| egg_shop::instruction::SetPrice { price: v }.data();
    assert!(env
        .send(&[env.admin_ix(&outsider.pubkey(), set(1))], &[&outsider])
        .is_err());
    assert!(env
        .send(
            &[env.admin_ix(
                &outsider.pubkey(),
                egg_shop::instruction::SetPaused { paused: true }.data()
            )],
            &[&outsider]
        )
        .is_err());
    env.send(&[env.admin_ix(&admin.pubkey(), set(2 * PRICE))], &[&admin])
        .unwrap();
    // the website showed the old price: refused instead of charging double
    assert!(env.buy(&p, 1).unwrap_err().contains("PriceChanged"));
    let ix = env.buy_ix(
        &p.pubkey(),
        ata(&p.pubkey(), &env.mint, &T22),
        BUYBACK_VAULT,
        1,
        2 * PRICE,
    );
    env.send(&[ix], &[&p]).unwrap();
    assert_eq!(env.balance(&BUYBACK_VAULT), 2 * PRICE);
    assert!(env
        .send(&[env.admin_ix(&admin.pubkey(), set(0))], &[&admin])
        .unwrap_err()
        .contains("InvalidPrice"));
    // pause / resume
    env.send(
        &[env.admin_ix(
            &admin.pubkey(),
            egg_shop::instruction::SetPaused { paused: true }.data(),
        )],
        &[&admin],
    )
    .unwrap();
    let ix = env.buy_ix(
        &p.pubkey(),
        ata(&p.pubkey(), &env.mint, &T22),
        BUYBACK_VAULT,
        1,
        2 * PRICE,
    );
    assert!(env.send(&[ix], &[&p]).unwrap_err().contains("SalePaused"));
    env.send(
        &[env.admin_ix(
            &admin.pubkey(),
            egg_shop::instruction::SetPaused { paused: false }.data(),
        )],
        &[&admin],
    )
    .unwrap();
    let ix = env.buy_ix(
        &p.pubkey(),
        ata(&p.pubkey(), &env.mint, &T22),
        BUYBACK_VAULT,
        1,
        2 * PRICE,
    );
    env.send(&[ix], &[&p]).unwrap();
    assert_eq!(env.eggs(&p.pubkey()), 2);
}

#[test]
fn admin_handover_is_two_step() {
    let mut env = Env::new();
    env.init();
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
