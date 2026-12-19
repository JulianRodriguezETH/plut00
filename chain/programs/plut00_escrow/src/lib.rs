//! Plut00 escrow: holds both stakes of a duel on chain, records the duel itself, and pays the winner.
//!
//! Nobody holds the players' money, and nobody decides who won: each duel is its own account (a PDA) that
//! receives both stakes, shows the question, records every answer in the order the chain received it, and pays the
//! first right one. The referee (the match server) only pairs players, posts the question, and at the end shows the
//! right answer it sealed before the question was seen; the program checks it against the seal and works out the
//! winner itself. If the referee never does its part, anyone can return both stakes once the time limit passes.
//!
//!   create_duel     player A puts up the stake, the least they would also play for, and a session key (it
//!                   answers for A without wallet prompts)
//!   cancel          player A (or the referee) closes an open duel; A gets it back (less the referee's network
//!                   fee, when the referee has to clean up after A)
//!   join_duel       player B puts up a stake between A's least and A's stake (A gets the difference back at once)
//!                   and names a session key, with the referee's signature and its sealed answer; the duel is locked
//!   open_question   the referee posts the question; the clock starts
//!   answer          a player's session key answers; the chain keeps the order
//!   settle          the referee reveals the sealed answer; the program finds the first right answer and pays it.
//!                   A duel whose question never opened can only be settled as a tie.
//!   expire          anyone, after the time limit: both stakes go back
//!
//! The referee can never play: neither player may be the referee's own key.
//!
//! The lucky question (slots): one player against the house. Three reels (theme, clock, prize) build one question;
//! a right answer in time pays stake × prize from the house, three skulls pay ×50 with no question, a skull on the
//! prize reel takes the stake. Nobody chooses the reels: the referee commits sha256(its seed) on chain before the
//! spin, the player adds a seed of their own in the spin, and the program reads the reels from both.
//!
//!   open_house      the admin, once: the account that holds the house's SOL (anyone can send it SOL)
//!   withdraw_house  the admin takes SOL out of the house, never what pending spins may need
//!   commit_seed     the referee commits sha256(server seed) for a player's next spin
//!   spin            the player puts up the stake and a seed, against that commitment; the house reserves the most
//!                   the spin could pay
//!   reveal          the referee shows its seed; the program checks it and reads the reels. If they ask a question,
//!                   the referee posts it with a seal of its right answer, and the clock starts
//!   pick            the player's session key answers, once, within the clock (plus a grace for the network)
//!   settle_spin     the referee shows the sealed answer; the program pays or keeps the stake
//!   expire_spin     anyone, past the time limit. A roll the referee never showed pays the jackpot; an answer it
//!                   never judged pays as right. So hiding a result never pays the referee.

use anchor_lang::prelude::*;
use anchor_lang::system_program::{transfer, Transfer};

declare_id!("6YCgVFbXRxxjyCpszV2hpKPcKkPMM5DQx1n6A62eTjXX");

pub const MAX_FEE_BPS: u16 = 1_000; // the fee can never be set above 10%
pub const MIN_TIMEOUT_SECS: i64 = 60;
pub const MAX_TIMEOUT_SECS: i64 = 86_400;
/// What the referee is paid back from an open duel it has to close for player A: one signature's network fee.
pub const CLEANUP_LAMPORTS: u64 = 5_000;
/// What each player puts in their session key: enough to exist on chain and pay for its answers.
pub const SESSION_LAMPORTS: u64 = 1_000_000;
/// Answers are taken for this long after the question opens (the players see 12 seconds; the rest covers the
/// time a transaction takes to land).
pub const ANSWER_SECS: i64 = 15;
/// A player's answers must be at least this far apart: a wrong answer locks the player out for a moment, so
/// trying every option at once does not pay.
pub const MIN_GAP_SECS: i64 = 4;
pub const MAX_QUESTION_LEN: usize = 256;
pub const OPTIONS: u8 = 4;
pub const MAX_ANSWERS: usize = 8; // each player can try each of the four options once

// ---- the lucky question. These tables must match lib/slots.mjs exactly.
pub const SLOT_MIN_STAKE: u64 = 5_000_000; // 0.005 SOL
pub const SLOT_MAX_STAKE: u64 = 120_000_000; // 0.12 SOL
pub const JACKPOT_X: u64 = 50;
/// An answer still counts this long after the clock the player saw runs out (the time a transaction takes to land).
pub const PICK_GRACE_SECS: i64 = 3;
pub const NO_PICK: u8 = u8::MAX;
pub const MAX_PACK: u16 = 50; // the most spins one pack can hold
/// Each reel reads one byte of the chance: a symbol covers as many of the 256 values as its weight. The last
/// symbol of every reel is the skull.
pub const THEME_WEIGHTS: [u16; 8] = [34, 34, 34, 34, 34, 34, 34, 18];
pub const CLOCK_WEIGHTS: [u16; 5] = [70, 66, 56, 44, 20];
pub const CLOCK_SECS: [i64; 5] = [10, 8, 6, 4, 3];
pub const PRIZE_WEIGHTS: [u16; 7] = [64, 60, 44, 26, 14, 8, 40];
pub const PRIZE_BPS: [u64; 7] = [11_000, 13_000, 16_000, 25_000, 40_000, 60_000, 0];
pub const KIND_QUESTION: u8 = 0;
pub const KIND_EATEN: u8 = 1;
pub const KIND_JACKPOT: u8 = 2;

#[program]
pub mod plut00_escrow {
    use super::*;

    /// Sets the rules once. Only the program's upgrade authority may do it.
    pub fn initialize(ctx: Context<Initialize>, settings: Settings) -> Result<()> {
        settings.check()?;
        let config = &mut ctx.accounts.config;
        config.admin = ctx.accounts.admin.key();
        config.apply(settings);
        config.bump = ctx.bumps.config;
        Ok(())
    }

    /// Changes the rules. Duels already open keep the stake and the fee they were created with.
    pub fn update_config(ctx: Context<UpdateConfig>, settings: Settings) -> Result<()> {
        settings.check()?;
        ctx.accounts.config.apply(settings);
        Ok(())
    }

    /// `floor` is the least player A also accepts to play for, if a rival comes with less (at most `stake`).
    pub fn create_duel(ctx: Context<CreateDuel>, duel_id: u64, stake: u64, floor: u64) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(!config.paused, EscrowError::Paused);
        require!(stake >= config.min_stake && stake <= config.max_stake, EscrowError::StakeOutOfRange);
        require!(floor >= config.min_stake && floor <= stake, EscrowError::StakeOutOfRange);
        let player_a = ctx.accounts.player_a.key();
        require_keys_neq!(player_a, config.referee, EscrowError::RefereeCannotPlay);
        let session = ctx.accounts.session.key();
        require!(session != player_a && session != config.referee, EscrowError::BadSession);

        let duel = &mut ctx.accounts.duel;
        duel.player_a = player_a;
        duel.player_b = Pubkey::default();
        duel.stake = stake;
        duel.duel_id = duel_id;
        duel.state = DuelState::Open;
        duel.opened_at = Clock::get()?.unix_timestamp;
        duel.locked_at = 0;
        duel.bump = ctx.bumps.duel;
        duel.fee_bps = config.fee_bps; // a later change of the fee only applies to new duels
        duel.answer_seal = [0u8; 32];
        duel.session_a = session;
        duel.session_b = Pubkey::default();
        duel.question_at = 0;
        duel.floor = floor;
        duel.question = Vec::new();
        duel.answers = Vec::new();

        let a = ctx.accounts.player_a.to_account_info();
        transfer(CpiContext::new(System::id(), Transfer { from: a.clone(), to: duel.to_account_info() }), stake)?;
        transfer(CpiContext::new(System::id(), Transfer { from: a, to: ctx.accounts.session.to_account_info() }), SESSION_LAMPORTS)?;
        emit!(DuelOpened { duel: duel.key(), player_a: duel.player_a, stake });
        Ok(())
    }

    /// Player A, or the referee, closes a duel nobody joined. Its lamports go back to player A. When the referee
    /// does it, it first takes back the network fee it paid to do so, so leaving duels open costs whoever opened
    /// them and not the referee.
    pub fn cancel(ctx: Context<Cancel>) -> Result<()> {
        let who = ctx.accounts.signer.key();
        let by_a = who == ctx.accounts.duel.player_a;
        require!(by_a || who == ctx.accounts.config.referee, EscrowError::NotAllowed);
        if !by_a {
            move_lamports(&ctx.accounts.duel.to_account_info(), &ctx.accounts.signer.to_account_info(), CLEANUP_LAMPORTS)?;
        }
        emit!(DuelClosed { duel: ctx.accounts.duel.key(), outcome: Outcome::Cancelled });
        Ok(())
    }

    /// `answer_seal` is sha256(duel address, salt, right answer, question): the referee fixes the question and its
    /// right answer before anyone sees them, and must show them for the duel to be paid.
    /// `stake` is what player B puts up: player A's stake, or less down to A's floor; A gets the difference back now.
    pub fn join_duel(ctx: Context<JoinDuel>, answer_seal: [u8; 32], stake: u64) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(!config.paused, EscrowError::Paused);
        let player_b = ctx.accounts.player_b.key();
        require_keys_neq!(player_b, config.referee, EscrowError::RefereeCannotPlay);
        let session = ctx.accounts.session.key();
        let duel = &mut ctx.accounts.duel;
        require!(duel.state == DuelState::Open, EscrowError::WrongState);
        require_keys_neq!(player_b, duel.player_a, EscrowError::SamePlayer);
        require!(
            session != player_b && session != duel.player_a && session != duel.session_a && session != config.referee,
            EscrowError::BadSession
        );
        require!(answer_seal != [0u8; 32], EscrowError::BadSeal);
        require!(stake >= duel.floor && stake <= duel.stake && stake >= config.min_stake, EscrowError::StakeOutOfRange);

        let back = duel.stake - stake;
        duel.stake = stake;
        duel.player_b = player_b;
        duel.session_b = session;
        duel.answer_seal = answer_seal;
        duel.state = DuelState::Locked;
        duel.locked_at = Clock::get()?.unix_timestamp;

        let b = ctx.accounts.player_b.to_account_info();
        transfer(CpiContext::new(System::id(), Transfer { from: b.clone(), to: duel.to_account_info() }), stake)?;
        transfer(CpiContext::new(System::id(), Transfer { from: b, to: ctx.accounts.session.to_account_info() }), SESSION_LAMPORTS)?;
        // after the transfers: lamports moved by hand before a CPI would not add up for the runtime
        move_lamports(&duel.to_account_info(), &ctx.accounts.player_a.to_account_info(), back)?;
        emit!(DuelLocked { duel: duel.key(), player_b });
        Ok(())
    }

    /// The referee posts the question (JSON: id, question, options in the order shown). Answers count from now.
    pub fn open_question(ctx: Context<OpenQuestion>, question: Vec<u8>) -> Result<()> {
        let duel = &mut ctx.accounts.duel;
        require!(duel.state == DuelState::Locked, EscrowError::WrongState);
        require!(!question.is_empty() && question.len() <= MAX_QUESTION_LEN, EscrowError::BadQuestion);
        duel.question = question;
        duel.question_at = Clock::get()?.unix_timestamp;
        duel.state = DuelState::Asking;
        emit!(QuestionOpened { duel: duel.key() });
        Ok(())
    }

    /// A player's session key answers. Each player may try each option once, and not within MIN_GAP_SECS of
    /// their previous try. The chain's order of these transactions is the order of the answers.
    pub fn answer(ctx: Context<Answer>, index: u8) -> Result<()> {
        let duel = &mut ctx.accounts.duel;
        require!(duel.state == DuelState::Asking, EscrowError::WrongState);
        let now = Clock::get()?.unix_timestamp;
        require!(now <= duel.question_at.saturating_add(ANSWER_SECS), EscrowError::TooLate);
        require!(index < OPTIONS, EscrowError::BadAnswer);
        let who = ctx.accounts.session.key();
        let by = if who == duel.session_a {
            0u8
        } else if who == duel.session_b {
            1u8
        } else {
            return err!(EscrowError::BadSession);
        };
        let mine = duel.answers.iter().filter(|e| e.by == by);
        let mut last = None;
        for e in mine {
            require!(e.index != index, EscrowError::BadAnswer);
            last = Some(e.at);
        }
        if let Some(at) = last {
            require!(now >= at.saturating_add(MIN_GAP_SECS), EscrowError::TooSoon);
        }
        require!(duel.answers.len() < MAX_ANSWERS, EscrowError::BadAnswer);
        duel.answers.push(Entry { by, index, at: now });
        Ok(())
    }

    /// The referee shows the answer it sealed. The program checks it, finds the first right answer in the order
    /// the chain recorded them and pays its player the pot minus the duel's fee. With no right answer, once the
    /// time is up, each stake goes back. A duel whose question never opened can only end as a tie (pass zeros).
    pub fn settle(ctx: Context<Settle>, salt: [u8; 32], right: u8) -> Result<()> {
        let duel = &ctx.accounts.duel;
        let winner: Option<u8> = match duel.state {
            DuelState::Locked => None,
            DuelState::Asking => {
                let duel_key = duel.key();
                let seal = solana_sha256_hasher::hashv(&[duel_key.as_ref(), &salt, &[right], &duel.question]).to_bytes();
                require!(seal == duel.answer_seal, EscrowError::BadSeal);
                let first = duel.answers.iter().find(|e| e.index == right).map(|e| e.by);
                if first.is_none() {
                    let now = Clock::get()?.unix_timestamp;
                    require!(now > duel.question_at.saturating_add(ANSWER_SECS), EscrowError::NotOver);
                }
                first
            }
            DuelState::Open => return err!(EscrowError::WrongState),
        };
        let stake = duel.stake;
        let fee_bps = duel.fee_bps;
        let duel_info = ctx.accounts.duel.to_account_info();

        match winner {
            Some(by) => {
                let pot = stake.checked_mul(2).ok_or(EscrowError::Overflow)?;
                let fee = fee_of(pot, fee_bps)?;
                let payout = pot.checked_sub(fee).ok_or(EscrowError::Overflow)?;
                let to = if by == 0 { ctx.accounts.player_a.to_account_info() } else { ctx.accounts.player_b.to_account_info() };
                move_lamports(&duel_info, &to, payout)?;
                move_lamports(&duel_info, &ctx.accounts.treasury.to_account_info(), fee)?;
            }
            None => {
                move_lamports(&duel_info, &ctx.accounts.player_b.to_account_info(), stake)?;
                // player A's stake leaves with the rent when the account closes
            }
        }
        let outcome = match winner { Some(0) => Outcome::WonByA, Some(_) => Outcome::WonByB, None => Outcome::Tie };
        emit!(DuelClosed { duel: ctx.accounts.duel.key(), outcome });
        Ok(())
    }

    /// Past its time limit, anyone may close a duel: each player gets their own stake back.
    /// For an open duel, pass no player B.
    pub fn expire(ctx: Context<Expire>) -> Result<()> {
        let duel = &ctx.accounts.duel;
        let now = Clock::get()?.unix_timestamp;
        let timeout = ctx.accounts.config.timeout_secs;
        match duel.state {
            DuelState::Locked | DuelState::Asking => {
                require!(now > duel.locked_at.saturating_add(timeout), EscrowError::NotExpired);
                let stake = duel.stake;
                let player_b = ctx.accounts.player_b.as_ref().ok_or(EscrowError::WrongPlayer)?;
                move_lamports(&ctx.accounts.duel.to_account_info(), &player_b.to_account_info(), stake)?;
            }
            DuelState::Open => {
                require!(now > duel.opened_at.saturating_add(timeout), EscrowError::NotExpired);
                // whoever cleans up an abandoned duel gets their network fee back from it
                move_lamports(&ctx.accounts.duel.to_account_info(), &ctx.accounts.caller.to_account_info(), CLEANUP_LAMPORTS)?;
            }
        }
        emit!(DuelClosed { duel: ctx.accounts.duel.key(), outcome: Outcome::Expired });
        Ok(())
    }

    // ---------- the lucky question ----------

    /// The admin opens the house once. Anyone can then fund it with a plain SOL transfer to its address.
    pub fn open_house(ctx: Context<OpenHouse>) -> Result<()> {
        let house = &mut ctx.accounts.house;
        house.reserved = 0;
        house.bump = ctx.bumps.house;
        Ok(())
    }

    /// The admin takes SOL out of the house. What pending spins could still pay stays in.
    pub fn withdraw_house(ctx: Context<WithdrawHouse>, amount: u64) -> Result<()> {
        let house = &ctx.accounts.house;
        require!(amount <= house_free(&house.to_account_info(), house.reserved)?, EscrowError::HouseTooSmall);
        move_lamports(&ctx.accounts.house.to_account_info(), &ctx.accounts.admin.to_account_info(), amount)
    }

    /// The referee commits sha256(server seed) for this player's next spin. The spin names the commitment it
    /// plays against, so it cannot be changed under the player. `nonce` counts the player's commitments (it must be
    /// the next one): the referee derives each seed from its key and this count, so it can find them again after a
    /// restart instead of leaving spins to expire.
    pub fn commit_seed(ctx: Context<CommitSeed>, commitment: [u8; 32], nonce: u64) -> Result<()> {
        require!(commitment != [0u8; 32], EscrowError::BadCommitment);
        let seed = &mut ctx.accounts.seed;
        require!(nonce == seed.nonce.checked_add(1).ok_or(EscrowError::Overflow)?, EscrowError::BadCommitment);
        seed.player = ctx.accounts.player.key();
        seed.commitment = commitment;
        seed.nonce = nonce;
        seed.bump = ctx.bumps.seed;
        Ok(())
    }

    /// The player spins: the stake goes into the spin, 0.001 SOL into the session key that will answer, and the
    /// house sets aside the most this spin could pay (the jackpot).
    pub fn spin(ctx: Context<Spin>, spin_id: u64, stake: u64, player_seed: [u8; 32], commitment: [u8; 32]) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(!config.paused, EscrowError::Paused);
        require!(stake >= SLOT_MIN_STAKE && stake <= SLOT_MAX_STAKE, EscrowError::StakeOutOfRange);
        let player = ctx.accounts.player.key();
        require_keys_neq!(player, config.referee, EscrowError::RefereeCannotPlay);
        let session = ctx.accounts.session.key();
        require!(session != player && session != config.referee, EscrowError::BadSession);
        let seed = &mut ctx.accounts.seed;
        require!(commitment != [0u8; 32] && seed.commitment == commitment, EscrowError::BadCommitment);
        seed.commitment = [0u8; 32]; // used: the next spin needs a new one
        let seed_nonce = seed.nonce;

        open_spin(&mut ctx.accounts.house, &mut ctx.accounts.spin, player, session, stake, spin_id, commitment, seed_nonce, player_seed, ctx.bumps.spin)?;
        let s = &ctx.accounts.spin;
        let p = ctx.accounts.player.to_account_info();
        transfer(CpiContext::new(System::id(), Transfer { from: p.clone(), to: s.to_account_info() }), stake)?;
        transfer(CpiContext::new(System::id(), Transfer { from: p, to: ctx.accounts.session.to_account_info() }), SESSION_LAMPORTS)?;
        emit!(SpinOpened { spin: s.key(), player, stake });
        Ok(())
    }

    /// The player buys `count` spins at one stake, with one signature: their stakes (and the rent each spin
    /// account will need, which comes back as each spin closes) go into the player's pack, and the session key
    /// that will spin and answer for them gets its float. A player holds one pack at a time.
    pub fn buy_pack(ctx: Context<BuyPack>, stake: u64, count: u16) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(!config.paused, EscrowError::Paused);
        require!(stake >= SLOT_MIN_STAKE && stake <= SLOT_MAX_STAKE, EscrowError::StakeOutOfRange);
        require!(count >= 1 && count <= MAX_PACK, EscrowError::BadPack);
        let player = ctx.accounts.player.key();
        require_keys_neq!(player, config.referee, EscrowError::RefereeCannotPlay);
        let session = ctx.accounts.session.key();
        require!(session != player && session != config.referee, EscrowError::BadSession);
        let pack = &mut ctx.accounts.pack;
        require!(pack.left == 0, EscrowError::PackInUse);
        pack.player = player;
        pack.session = session;
        pack.stake = stake;
        pack.left = count;
        pack.bump = ctx.bumps.pack;

        let rent = Rent::get()?.minimum_balance(8 + SpinAccount::INIT_SPACE);
        let each = stake.checked_add(rent).ok_or(EscrowError::Overflow)?;
        let total = each.checked_mul(count as u64).ok_or(EscrowError::Overflow)?;
        let p = ctx.accounts.player.to_account_info();
        transfer(CpiContext::new(System::id(), Transfer { from: p.clone(), to: pack.to_account_info() }), total)?;
        // the float: one spin account's rent (paid back to it on every spin) and its fees
        let float = rent.checked_add(SESSION_LAMPORTS).ok_or(EscrowError::Overflow)?;
        transfer(CpiContext::new(System::id(), Transfer { from: p, to: ctx.accounts.session.to_account_info() }), float)?;
        emit!(PackBought { player, stake, count });
        Ok(())
    }

    /// The pack's session key spins one of the pack's spins: no wallet signature. The spin belongs to the player
    /// (its payout and its rent go to them), exactly as if they had spun it themselves.
    pub fn spin_from_pack(ctx: Context<SpinFromPack>, spin_id: u64, player_seed: [u8; 32], commitment: [u8; 32]) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(!config.paused, EscrowError::Paused);
        let pack = &mut ctx.accounts.pack;
        require!(pack.left > 0, EscrowError::PackEmpty);
        let (player, session, stake) = (pack.player, pack.session, pack.stake);
        pack.left -= 1;
        let seed = &mut ctx.accounts.seed;
        require!(commitment != [0u8; 32] && seed.commitment == commitment, EscrowError::BadCommitment);
        seed.commitment = [0u8; 32];
        let seed_nonce = seed.nonce;
        open_spin(&mut ctx.accounts.house, &mut ctx.accounts.spin, player, session, stake, spin_id, commitment, seed_nonce, player_seed, ctx.bumps.spin)?;

        // the stake moves from the pack into the spin; the rent the session key just paid goes back to it
        let rent = Rent::get()?.minimum_balance(8 + SpinAccount::INIT_SPACE);
        let pack_info = ctx.accounts.pack.to_account_info();
        move_lamports(&pack_info, &ctx.accounts.spin.to_account_info(), stake)?;
        move_lamports(&pack_info, &ctx.accounts.session.to_account_info(), rent)?;
        emit!(SpinOpened { spin: ctx.accounts.spin.key(), player, stake });
        Ok(())
    }

    /// The player takes back what is left in their pack (the spins not played, and its rent) and closes it.
    pub fn close_pack(_ctx: Context<ClosePack>) -> Result<()> {
        Ok(())
    }

    /// The referee shows its seed. The program checks it against the commitment and reads the reels from
    /// sha256(server seed, player seed, spin address). If they ask a question, `question` is the JSON the page
    /// shows and `answer_seal` is sha256(spin address, salt, right answer, question); otherwise pass them empty.
    pub fn reveal(ctx: Context<Reveal>, server_seed: [u8; 32], question: Vec<u8>, answer_seal: [u8; 32]) -> Result<()> {
        let spin_key = ctx.accounts.spin.key();
        let s = &mut ctx.accounts.spin;
        require!(s.state == SpinState::Rolling, EscrowError::WrongState);
        let committed = solana_sha256_hasher::hashv(&[&server_seed]).to_bytes();
        require!(committed == s.commitment, EscrowError::BadCommitment);
        let chance = solana_sha256_hasher::hashv(&[&server_seed, &s.player_seed, spin_key.as_ref()]).to_bytes();
        let (reels, kind, bps, secs) = read_reels(&chance);
        s.server_seed = server_seed;
        s.reels = reels;
        s.kind = kind;
        s.prize_bps = bps;
        if kind == KIND_QUESTION {
            require!(!question.is_empty() && question.len() <= MAX_QUESTION_LEN, EscrowError::BadQuestion);
            require!(answer_seal != [0u8; 32], EscrowError::BadSeal);
            s.question = question;
            s.answer_seal = answer_seal;
            s.answer_secs = secs;
            s.question_at = Clock::get()?.unix_timestamp;
            s.state = SpinState::Asking;
        } else {
            s.state = SpinState::Decided;
        }
        emit!(SpinRevealed { spin: spin_key, reels, kind });
        Ok(())
    }

    /// The player's session key answers, once, before the clock (plus the grace) runs out.
    pub fn pick(ctx: Context<Pick>, index: u8) -> Result<()> {
        let s = &mut ctx.accounts.spin;
        require!(s.state == SpinState::Asking, EscrowError::WrongState);
        require_keys_eq!(ctx.accounts.session.key(), s.session, EscrowError::BadSession);
        require!(s.choice == NO_PICK, EscrowError::BadAnswer);
        require!(index < OPTIONS, EscrowError::BadAnswer);
        let now = Clock::get()?.unix_timestamp;
        require!(now <= s.question_at.saturating_add(s.answer_secs).saturating_add(PICK_GRACE_SECS), EscrowError::TooLate);
        s.choice = index;
        s.chosen_at = now;
        Ok(())
    }

    /// The referee shows the answer it sealed; the program checks it and pays. A spin with no question (the
    /// jackpot or the skull) is closed as its reels decided.
    pub fn settle_spin(ctx: Context<SettleSpin>, salt: [u8; 32], right: u8) -> Result<()> {
        let s = &ctx.accounts.spin;
        let won = match s.state {
            SpinState::Rolling => return err!(EscrowError::WrongState),
            SpinState::Decided => s.kind == KIND_JACKPOT,
            SpinState::Asking => {
                let seal = solana_sha256_hasher::hashv(&[s.key().as_ref(), &salt, &[right], &s.question]).to_bytes();
                require!(seal == s.answer_seal, EscrowError::BadSeal);
                if s.choice == NO_PICK {
                    let now = Clock::get()?.unix_timestamp;
                    require!(now > s.question_at.saturating_add(s.answer_secs).saturating_add(PICK_GRACE_SECS), EscrowError::NotOver);
                }
                s.choice == right
            }
        };
        close_spin(&ctx.accounts.spin, &mut ctx.accounts.house, &ctx.accounts.player.to_account_info(), won)
    }

    /// Past the time limit, anyone closes a spin. The referee never gains by staying silent: a roll it never
    /// showed pays the jackpot, and an answer it never judged pays as right. No answer at all loses the stake.
    pub fn expire_spin(ctx: Context<ExpireSpin>) -> Result<()> {
        let s = &mut ctx.accounts.spin;
        let now = Clock::get()?.unix_timestamp;
        require!(now > s.created_at.saturating_add(ctx.accounts.config.timeout_secs), EscrowError::NotExpired);
        let won = match s.state {
            SpinState::Rolling => {
                s.kind = KIND_JACKPOT;
                true
            }
            SpinState::Decided => s.kind == KIND_JACKPOT,
            SpinState::Asking => s.choice != NO_PICK,
        };
        close_spin(&ctx.accounts.spin, &mut ctx.accounts.house, &ctx.accounts.player.to_account_info(), won)
    }
}

/// Where the reels stop, read from the first three bytes of the chance, and what the spin is.
/// Returns (reels, kind, prize in basis points, seconds to answer).
pub fn read_reels(chance: &[u8; 32]) -> ([u8; 3], u8, u64, i64) {
    fn land(weights: &[u16], byte: u8) -> u8 {
        let mut edge = 0u16;
        for (i, w) in weights.iter().enumerate() {
            edge += *w;
            if (byte as u16) < edge {
                return i as u8;
            }
        }
        (weights.len() - 1) as u8
    }
    let reels = [land(&THEME_WEIGHTS, chance[0]), land(&CLOCK_WEIGHTS, chance[1]), land(&PRIZE_WEIGHTS, chance[2])];
    let skull = [
        reels[0] as usize == THEME_WEIGHTS.len() - 1,
        reels[1] as usize == CLOCK_WEIGHTS.len() - 1,
        reels[2] as usize == PRIZE_WEIGHTS.len() - 1,
    ];
    let kind = if skull[0] && skull[1] && skull[2] {
        KIND_JACKPOT
    } else if skull[2] {
        KIND_EATEN
    } else {
        KIND_QUESTION
    };
    (reels, kind, PRIZE_BPS[reels[2] as usize], CLOCK_SECS[reels[1] as usize])
}

/// Fills in a new spin and sets aside, out of the house, the most it could pay (the jackpot).
#[allow(clippy::too_many_arguments)]
fn open_spin(
    house: &mut Account<House>,
    s: &mut Account<SpinAccount>,
    player: Pubkey,
    session: Pubkey,
    stake: u64,
    spin_id: u64,
    commitment: [u8; 32],
    seed_nonce: u64,
    player_seed: [u8; 32],
    bump: u8,
) -> Result<()> {
    let reserve = stake.checked_mul(JACKPOT_X - 1).ok_or(EscrowError::Overflow)?;
    require!(reserve <= house_free(&house.to_account_info(), house.reserved)?, EscrowError::HouseTooSmall);
    house.reserved = house.reserved.checked_add(reserve).ok_or(EscrowError::Overflow)?;
    s.player = player;
    s.session = session;
    s.stake = stake;
    s.spin_id = spin_id;
    s.state = SpinState::Rolling;
    s.commitment = commitment;
    s.seed_nonce = seed_nonce;
    s.player_seed = player_seed;
    s.server_seed = [0u8; 32];
    s.created_at = Clock::get()?.unix_timestamp;
    s.reels = [0u8; 3];
    s.kind = KIND_QUESTION;
    s.prize_bps = 0;
    s.answer_secs = 0;
    s.question = Vec::new();
    s.answer_seal = [0u8; 32];
    s.question_at = 0;
    s.choice = NO_PICK;
    s.chosen_at = 0;
    s.bump = bump;
    Ok(())
}

/// What a spin pays back in total (the stake included) when it is won.
pub fn spin_payout(stake: u64, kind: u8, prize_bps: u64) -> Result<u64> {
    if kind == KIND_JACKPOT {
        return stake.checked_mul(JACKPOT_X).ok_or(error!(EscrowError::Overflow));
    }
    let paid = (stake as u128) * (prize_bps as u128) / 10_000u128;
    u64::try_from(paid).map_err(|_| error!(EscrowError::Overflow))
}

/// The house's SOL that pending spins do not need, above its rent.
fn house_free(house: &AccountInfo, reserved: u64) -> Result<u64> {
    let rent = Rent::get()?.minimum_balance(house.data_len());
    Ok(house.lamports().saturating_sub(rent).saturating_sub(reserved))
}

/// Pays a spin out (or keeps its stake), frees what the house had set aside for it, and leaves the rest of the
/// spin account (its rent) to go back to the player when it closes.
fn close_spin<'info>(spin: &Account<'info, SpinAccount>, house: &mut Account<'info, House>, player: &AccountInfo<'info>, won: bool) -> Result<()> {
    let stake = spin.stake;
    let reserve = stake.checked_mul(JACKPOT_X - 1).ok_or(EscrowError::Overflow)?;
    house.reserved = house.reserved.saturating_sub(reserve);
    let spin_info = spin.to_account_info();
    let house_info = house.to_account_info();
    let paid = if won { spin_payout(stake, spin.kind, spin.prize_bps)? } else { 0 };
    if paid >= stake {
        move_lamports(&spin_info, player, stake)?;
        move_lamports(&house_info, player, paid - stake)?;
    } else {
        // a loss (or a prize under the stake, which the tables never give): the house keeps what is not paid
        move_lamports(&spin_info, player, paid)?;
        move_lamports(&spin_info, &house_info, stake - paid)?;
    }
    emit!(SpinClosed { spin: spin.key(), kind: spin.kind, paid });
    Ok(())
}

fn fee_of(pot: u64, fee_bps: u16) -> Result<u64> {
    let fee = (pot as u128) * (fee_bps as u128) / 10_000u128;
    u64::try_from(fee).map_err(|_| error!(EscrowError::Overflow))
}

/// Moves lamports out of an account this program owns. The duel never drops below its rent-exempt
/// minimum here: what is left (rent, plus player A's stake on a tie or an expiry) goes to player A when
/// the account is closed at the end of the instruction.
fn move_lamports(from: &AccountInfo, to: &AccountInfo, amount: u64) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let left = from.lamports().checked_sub(amount).ok_or(EscrowError::Overflow)?;
    let rent = Rent::get()?.minimum_balance(from.data_len());
    require!(left >= rent, EscrowError::Overflow);
    **from.try_borrow_mut_lamports()? = left;
    **to.try_borrow_mut_lamports()? = to.lamports().checked_add(amount).ok_or(EscrowError::Overflow)?;
    Ok(())
}

// ---------- accounts ----------

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct Settings {
    pub referee: Pubkey,
    pub treasury: Pubkey,
    pub fee_bps: u16,
    pub min_stake: u64,
    pub max_stake: u64,
    pub timeout_secs: i64,
    pub paused: bool,
}

impl Settings {
    fn check(&self) -> Result<()> {
        require!(self.fee_bps <= MAX_FEE_BPS, EscrowError::FeeTooHigh);
        require!(self.min_stake > 0 && self.min_stake <= self.max_stake, EscrowError::StakeOutOfRange);
        require!(
            self.timeout_secs >= MIN_TIMEOUT_SECS && self.timeout_secs <= MAX_TIMEOUT_SECS,
            EscrowError::BadTimeout
        );
        require_keys_neq!(self.referee, Pubkey::default(), EscrowError::NotAllowed);
        require_keys_neq!(self.treasury, Pubkey::default(), EscrowError::NotAllowed);
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub referee: Pubkey,
    pub treasury: Pubkey,
    pub fee_bps: u16,
    pub min_stake: u64,
    pub max_stake: u64,
    pub timeout_secs: i64,
    pub paused: bool,
    pub bump: u8,
}

impl Config {
    fn apply(&mut self, s: Settings) {
        self.referee = s.referee;
        self.treasury = s.treasury;
        self.fee_bps = s.fee_bps;
        self.min_stake = s.min_stake;
        self.max_stake = s.max_stake;
        self.timeout_secs = s.timeout_secs;
        self.paused = s.paused;
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum DuelState {
    Open,
    Locked,
    Asking,
}

/// One answer: who gave it (0 = player A, 1 = player B), which option, and the chain's clock at the time.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub struct Entry {
    pub by: u8,
    pub index: u8,
    pub at: i64,
}

#[account]
#[derive(InitSpace)]
pub struct Duel {
    pub player_a: Pubkey,
    pub player_b: Pubkey,
    pub stake: u64,
    pub duel_id: u64,
    pub state: DuelState,
    pub opened_at: i64,
    pub locked_at: i64,
    pub bump: u8,
    /// The fee in force when the duel was opened; it is the one charged.
    pub fee_bps: u16,
    /// sha256(duel address, salt, right answer, question), set by the referee at join time.
    pub answer_seal: [u8; 32],
    /// The keys that answer for each player, so the wallet is not asked to sign every answer.
    pub session_a: Pubkey,
    pub session_b: Pubkey,
    pub question_at: i64,
    /// The least player A accepted to play for; the stake can come down to it when B joins.
    pub floor: u64,
    #[max_len(256)]
    pub question: Vec<u8>,
    #[max_len(8)]
    pub answers: Vec<Entry>,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ EscrowError::NotAllowed)]
    pub program: Program<'info, crate::program::Plut00Escrow>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ EscrowError::NotAllowed)]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::NotAllowed)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
#[instruction(duel_id: u64)]
pub struct CreateDuel<'info> {
    #[account(mut)]
    pub player_a: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        init,
        payer = player_a,
        space = 8 + Duel::INIT_SPACE,
        seeds = [b"duel", player_a.key().as_ref(), &duel_id.to_le_bytes()],
        bump
    )]
    pub duel: Account<'info, Duel>,
    /// CHECK: a fresh key made by player A's page; it only receives SESSION_LAMPORTS and later signs answers
    #[account(mut)]
    pub session: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Cancel<'info> {
    /// player A or the referee (it may be player A itself, hence dup)
    #[account(mut, dup)]
    pub signer: Signer<'info>,
    /// CHECK: receives the duel's lamports; must be the duel's player A
    #[account(mut, address = duel.player_a @ EscrowError::WrongPlayer)]
    pub player_a: UncheckedAccount<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        close = player_a,
        constraint = duel.state == DuelState::Open @ EscrowError::WrongState,
        seeds = [b"duel", duel.player_a.as_ref(), &duel.duel_id.to_le_bytes()],
        bump = duel.bump
    )]
    pub duel: Account<'info, Duel>,
}

#[derive(Accounts)]
pub struct JoinDuel<'info> {
    #[account(mut)]
    pub player_b: Signer<'info>,
    /// The match server must co-sign: it decides who meets whom.
    #[account(address = config.referee @ EscrowError::NotReferee)]
    pub referee: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [b"duel", duel.player_a.as_ref(), &duel.duel_id.to_le_bytes()], bump = duel.bump)]
    pub duel: Account<'info, Duel>,
    /// CHECK: gets back the part of A's stake above B's; must be the duel's player A
    #[account(mut, address = duel.player_a @ EscrowError::WrongPlayer)]
    pub player_a: UncheckedAccount<'info>,
    /// CHECK: a fresh key made by player B's page; it only receives SESSION_LAMPORTS and later signs answers
    #[account(mut)]
    pub session: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OpenQuestion<'info> {
    #[account(address = config.referee @ EscrowError::NotReferee)]
    pub referee: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [b"duel", duel.player_a.as_ref(), &duel.duel_id.to_le_bytes()], bump = duel.bump)]
    pub duel: Account<'info, Duel>,
}

#[derive(Accounts)]
pub struct Answer<'info> {
    /// one of the duel's two session keys; it also pays the network fee
    #[account(mut)]
    pub session: Signer<'info>,
    #[account(mut, seeds = [b"duel", duel.player_a.as_ref(), &duel.duel_id.to_le_bytes()], bump = duel.bump)]
    pub duel: Account<'info, Duel>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(address = config.referee @ EscrowError::NotReferee)]
    pub referee: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        close = player_a,
        seeds = [b"duel", duel.player_a.as_ref(), &duel.duel_id.to_le_bytes()],
        bump = duel.bump
    )]
    pub duel: Account<'info, Duel>,
    /// CHECK: paid out; must be the duel's player A
    #[account(mut, address = duel.player_a @ EscrowError::WrongPlayer)]
    pub player_a: UncheckedAccount<'info>,
    /// CHECK: paid out; must be the duel's player B
    #[account(mut, address = duel.player_b @ EscrowError::WrongPlayer)]
    pub player_b: UncheckedAccount<'info>,
    /// CHECK: receives the fee; must be the configured treasury (it may also be a player)
    #[account(mut, dup, address = config.treasury @ EscrowError::WrongTreasury)]
    pub treasury: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Expire<'info> {
    /// anyone, a player included (hence dup)
    #[account(mut, dup)]
    pub caller: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        close = player_a,
        seeds = [b"duel", duel.player_a.as_ref(), &duel.duel_id.to_le_bytes()],
        bump = duel.bump
    )]
    pub duel: Account<'info, Duel>,
    /// CHECK: refunded; must be the duel's player A
    #[account(mut, address = duel.player_a @ EscrowError::WrongPlayer)]
    pub player_a: UncheckedAccount<'info>,
    /// CHECK: refunded when the duel was locked; must be the duel's player B. Left out for an open duel.
    #[account(mut, address = duel.player_b @ EscrowError::WrongPlayer)]
    pub player_b: Option<UncheckedAccount<'info>>,
}

// ---------- the lucky question: accounts ----------

#[account]
#[derive(InitSpace)]
pub struct House {
    /// What pending spins could still pay out of the house (stake × 49 each): never withdrawn.
    pub reserved: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Seed {
    pub player: Pubkey,
    /// sha256 of the referee's seed for this player's next spin; zero once a spin has used it.
    pub commitment: [u8; 32],
    /// How many commitments this player has had; the latest one's number.
    pub nonce: u64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum SpinState {
    Rolling,
    Asking,
    Decided,
}

#[account]
#[derive(InitSpace)]
pub struct SpinAccount {
    pub player: Pubkey,
    pub session: Pubkey,
    pub stake: u64,
    pub spin_id: u64,
    pub state: SpinState,
    pub commitment: [u8; 32],
    /// Which of the player's commitments this spin used.
    pub seed_nonce: u64,
    pub player_seed: [u8; 32],
    /// Shown by the referee in `reveal`, so anyone can check the reels later.
    pub server_seed: [u8; 32],
    pub created_at: i64,
    pub reels: [u8; 3],
    pub kind: u8,
    pub prize_bps: u64,
    pub answer_secs: i64,
    #[max_len(256)]
    pub question: Vec<u8>,
    pub answer_seal: [u8; 32],
    pub question_at: i64,
    pub choice: u8,
    pub chosen_at: i64,
    pub bump: u8,
}

/// Spins bought ahead at one stake, played by a session key without the wallet.
#[account]
#[derive(InitSpace)]
pub struct Pack {
    pub player: Pubkey,
    pub session: Pubkey,
    pub stake: u64,
    /// Spins not played yet; the pack holds their stakes and spin rent.
    pub left: u16,
    pub bump: u8,
}

#[derive(Accounts)]
pub struct BuyPack<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(init_if_needed, payer = player, space = 8 + Pack::INIT_SPACE, seeds = [b"pack", player.key().as_ref()], bump)]
    pub pack: Account<'info, Pack>,
    /// CHECK: a fresh key made by the player's page; it receives the float and signs the pack's spins and answers
    #[account(mut)]
    pub session: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(spin_id: u64)]
pub struct SpinFromPack<'info> {
    #[account(mut)]
    pub session: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [b"pack", pack.player.as_ref()], bump = pack.bump, has_one = session @ EscrowError::BadSession)]
    pub pack: Account<'info, Pack>,
    #[account(mut, seeds = [b"seed", pack.player.as_ref()], bump = seed.bump)]
    pub seed: Account<'info, Seed>,
    #[account(mut, seeds = [b"house"], bump = house.bump)]
    pub house: Account<'info, House>,
    #[account(
        init,
        payer = session,
        space = 8 + SpinAccount::INIT_SPACE,
        seeds = [b"spin", pack.player.as_ref(), &spin_id.to_le_bytes()],
        bump
    )]
    pub spin: Account<'info, SpinAccount>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClosePack<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut, close = player, seeds = [b"pack", player.key().as_ref()], bump = pack.bump, has_one = player @ EscrowError::WrongPlayer)]
    pub pack: Account<'info, Pack>,
}

#[derive(Accounts)]
pub struct OpenHouse<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::NotAllowed)]
    pub config: Account<'info, Config>,
    #[account(init, payer = admin, space = 8 + House::INIT_SPACE, seeds = [b"house"], bump)]
    pub house: Account<'info, House>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct WithdrawHouse<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::NotAllowed)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [b"house"], bump = house.bump)]
    pub house: Account<'info, House>,
}

#[derive(Accounts)]
pub struct CommitSeed<'info> {
    #[account(mut, address = config.referee @ EscrowError::NotReferee)]
    pub referee: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    /// CHECK: the player this commitment is for; only its address is used
    pub player: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = referee, space = 8 + Seed::INIT_SPACE, seeds = [b"seed", player.key().as_ref()], bump)]
    pub seed: Account<'info, Seed>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(spin_id: u64)]
pub struct Spin<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [b"seed", player.key().as_ref()], bump = seed.bump)]
    pub seed: Account<'info, Seed>,
    #[account(mut, seeds = [b"house"], bump = house.bump)]
    pub house: Account<'info, House>,
    #[account(
        init,
        payer = player,
        space = 8 + SpinAccount::INIT_SPACE,
        seeds = [b"spin", player.key().as_ref(), &spin_id.to_le_bytes()],
        bump
    )]
    pub spin: Account<'info, SpinAccount>,
    /// CHECK: a fresh key made by the player's page; it only receives SESSION_LAMPORTS and later signs the answer
    #[account(mut)]
    pub session: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Reveal<'info> {
    #[account(address = config.referee @ EscrowError::NotReferee)]
    pub referee: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [b"spin", spin.player.as_ref(), &spin.spin_id.to_le_bytes()], bump = spin.bump)]
    pub spin: Account<'info, SpinAccount>,
}

#[derive(Accounts)]
pub struct Pick<'info> {
    /// the spin's session key; it also pays the network fee
    #[account(mut)]
    pub session: Signer<'info>,
    #[account(mut, seeds = [b"spin", spin.player.as_ref(), &spin.spin_id.to_le_bytes()], bump = spin.bump)]
    pub spin: Account<'info, SpinAccount>,
}

#[derive(Accounts)]
pub struct SettleSpin<'info> {
    #[account(address = config.referee @ EscrowError::NotReferee)]
    pub referee: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, close = player, seeds = [b"spin", spin.player.as_ref(), &spin.spin_id.to_le_bytes()], bump = spin.bump)]
    pub spin: Account<'info, SpinAccount>,
    #[account(mut, seeds = [b"house"], bump = house.bump)]
    pub house: Account<'info, House>,
    /// CHECK: paid out; must be the spin's player
    #[account(mut, address = spin.player @ EscrowError::WrongPlayer)]
    pub player: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ExpireSpin<'info> {
    /// anyone, the player included
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, close = player, seeds = [b"spin", spin.player.as_ref(), &spin.spin_id.to_le_bytes()], bump = spin.bump)]
    pub spin: Account<'info, SpinAccount>,
    #[account(mut, seeds = [b"house"], bump = house.bump)]
    pub house: Account<'info, House>,
    /// CHECK: paid out; must be the spin's player (it may also be the caller, hence dup)
    #[account(mut, dup, address = spin.player @ EscrowError::WrongPlayer)]
    pub player: UncheckedAccount<'info>,
}

#[event]
pub struct PackBought {
    pub player: Pubkey,
    pub stake: u64,
    pub count: u16,
}

#[event]
pub struct SpinOpened {
    pub spin: Pubkey,
    pub player: Pubkey,
    pub stake: u64,
}

#[event]
pub struct SpinRevealed {
    pub spin: Pubkey,
    pub reels: [u8; 3],
    pub kind: u8,
}

#[event]
pub struct SpinClosed {
    pub spin: Pubkey,
    pub kind: u8,
    pub paid: u64,
}

// ---------- events and errors ----------

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum Outcome {
    WonByA,
    WonByB,
    Tie,
    Cancelled,
    Expired,
}

#[event]
pub struct DuelOpened {
    pub duel: Pubkey,
    pub player_a: Pubkey,
    pub stake: u64,
}

#[event]
pub struct DuelLocked {
    pub duel: Pubkey,
    pub player_b: Pubkey,
}

#[event]
pub struct QuestionOpened {
    pub duel: Pubkey,
}

#[event]
pub struct DuelClosed {
    pub duel: Pubkey,
    pub outcome: Outcome,
}

#[error_code]
pub enum EscrowError {
    #[msg("Duels are paused")]
    Paused,
    #[msg("The stake is outside the allowed range")]
    StakeOutOfRange,
    #[msg("The fee cannot be above 10%")]
    FeeTooHigh,
    #[msg("The time limit must be between 1 minute and 1 day")]
    BadTimeout,
    #[msg("Not allowed")]
    NotAllowed,
    #[msg("Only the referee can do this")]
    NotReferee,
    #[msg("The duel is not in the right state for this")]
    WrongState,
    #[msg("A player cannot duel themselves")]
    SamePlayer,
    #[msg("That account is not a player of this duel")]
    WrongPlayer,
    #[msg("That account is not the treasury")]
    WrongTreasury,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("The duel has not run out of time yet")]
    NotExpired,
    #[msg("The referee cannot play")]
    RefereeCannotPlay,
    #[msg("The revealed answer does not match the one sealed when the duel was joined")]
    BadSeal,
    #[msg("That is not a session key of this duel")]
    BadSession,
    #[msg("The question must be between 1 and 256 bytes")]
    BadQuestion,
    #[msg("Not a valid answer: options are 0 to 3, each tried once")]
    BadAnswer,
    #[msg("The time to answer is over")]
    TooLate,
    #[msg("Too soon after your last answer")]
    TooSoon,
    #[msg("Nobody has answered right and the time is not up yet")]
    NotOver,
    #[msg("The house cannot cover what this spin could pay")]
    HouseTooSmall,
    #[msg("That is not the commitment the referee made for this spin")]
    BadCommitment,
    #[msg("A pack holds 1 to 50 spins")]
    BadPack,
    #[msg("This wallet still has spins in its pack: play them or take them back first")]
    PackInUse,
    #[msg("This pack has no spins left")]
    PackEmpty,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chance(a: u8, b: u8, c: u8) -> [u8; 32] {
        let mut x = [0u8; 32];
        x[0] = a;
        x[1] = b;
        x[2] = c;
        x
    }

    #[test]
    fn every_reel_covers_all_256_values() {
        assert_eq!(THEME_WEIGHTS.iter().sum::<u16>(), 256);
        assert_eq!(CLOCK_WEIGHTS.iter().sum::<u16>(), 256);
        assert_eq!(PRIZE_WEIGHTS.iter().sum::<u16>(), 256);
    }

    /// The same bytes land on the same symbols as in lib/slots.mjs (these cases come from it).
    #[test]
    fn reels_match_the_page() {
        let cases: [([u8; 3], [u8; 3], u8, u64, i64); 8] = [
            ([0, 0, 0], [0, 0, 0], KIND_QUESTION, 11_000, 10),
            ([255, 255, 255], [7, 4, 6], KIND_JACKPOT, 0, 3),
            ([237, 235, 215], [6, 3, 5], KIND_QUESTION, 60_000, 4),
            ([238, 236, 216], [7, 4, 6], KIND_JACKPOT, 0, 3),
            ([100, 140, 170], [2, 2, 3], KIND_QUESTION, 25_000, 6),
            ([33, 69, 63], [0, 0, 0], KIND_QUESTION, 11_000, 10),
            ([34, 70, 64], [1, 1, 1], KIND_QUESTION, 13_000, 8),
            ([200, 150, 250], [5, 2, 6], KIND_EATEN, 0, 6),
        ];
        for (bytes, reels, kind, bps, secs) in cases {
            assert_eq!(read_reels(&chance(bytes[0], bytes[1], bytes[2])), (reels, kind, bps, secs), "bytes {:?}", bytes);
        }
    }

    #[test]
    fn payouts() {
        assert_eq!(spin_payout(10_000_000, KIND_JACKPOT, 0).unwrap(), 500_000_000);
        assert_eq!(spin_payout(10_000_000, KIND_QUESTION, 16_000).unwrap(), 16_000_000);
        assert_eq!(spin_payout(SLOT_MAX_STAKE, KIND_QUESTION, 60_000).unwrap(), 720_000_000);
        // the house never sets aside less than the most a spin can pay
        for bps in PRIZE_BPS {
            assert!(spin_payout(SLOT_MAX_STAKE, KIND_QUESTION, bps).unwrap() - SLOT_MAX_STAKE.min(spin_payout(SLOT_MAX_STAKE, KIND_QUESTION, bps).unwrap()) <= SLOT_MAX_STAKE * (JACKPOT_X - 1));
        }
        assert!(spin_payout(SLOT_MAX_STAKE, KIND_JACKPOT, 0).unwrap() - SLOT_MAX_STAKE <= SLOT_MAX_STAKE * (JACKPOT_X - 1));
    }
}
