//! Restart behaviour: nothing committed is forgotten, and a swap id is never accepted twice.

use liq2any_maker_core::engine::*;
use liq2any_maker_core::policy::SwapRecord;
use liq2any_maker_core::store::{SignerLedger, Store, TradeTerms};
use liq2any_maker_core::LockPoint;

fn point(n: u8) -> [u8; 33] {
    let mut p = [n; 33];
    p[0] = 2;
    p
}

fn terms(n: u8) -> Terms {
    Terms {
        direction: Direction::P2L,
        lock_point: LockPoint(point(n)),
        liquid_amount: 100,
        polygon_amount: 1,
        h_accept: 10,
        lock_height: 100,
        gas_drop: 0,
    }
}

fn path(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("liq2any-store-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("maker.db")
}

#[test]
fn a_swap_id_is_never_accepted_twice_even_after_finishing() {
    let p = path("once");
    let s = Store::open(&p).unwrap();
    assert!(s.accept(&terms(1), &State::WatchLock).unwrap());
    assert!(!s.accept(&terms(1), &State::WatchLock).unwrap());
    s.commit_step(&[1; 32], &State::Done { outcome: Outcome::Completed }, &[]).unwrap();
    drop(s);
    let s = Store::open(&p).unwrap();
    assert!(!s.accept(&terms(1), &State::WatchLock).unwrap(), "remembered forever");
}

#[test]
fn state_and_intents_survive_a_restart_together() {
    let p = path("restart");
    let s = Store::open(&p).unwrap();
    s.accept(&terms(1), &State::WatchLock).unwrap();
    s.accept(&terms(2), &State::WatchLock).unwrap();
    let ids = s.commit_step(&[1; 32], &State::LockedLiquid, &[Action::LockLiquid]).unwrap();
    s.commit_step(&[2; 32], &State::Abandoned, &[]).unwrap();
    drop(s);

    let s = Store::open(&p).unwrap();
    assert_eq!(s.state(&[1; 32]).unwrap().unwrap().1, State::LockedLiquid);
    let open = s.open_swaps().unwrap();
    assert_eq!(open.len(), 1, "finished swaps are not reloaded");
    assert_eq!(open[0].0.swap_id(), [1; 32]);
    let pending = s.unfinished_intents().unwrap();
    assert_eq!(pending, vec![(ids[0], [1; 32], Action::LockLiquid)]);
    s.finish_intent(ids[0]).unwrap();
    assert!(s.unfinished_intents().unwrap().is_empty());
}

/// The double-payment guard: a crash between storing and broadcasting can only resend the same bytes.
#[test]
fn only_one_lock_transaction_can_ever_be_stored() {
    let p = path("locktx");
    let s = Store::open(&p).unwrap();
    s.accept(&terms(1), &State::WatchLock).unwrap();
    assert!(s.store_lock_tx(&[1; 32], b"tx").is_err(), "no intent yet");
    s.commit_step(&[1; 32], &State::LockedLiquid, &[Action::LockLiquid]).unwrap();
    s.store_lock_tx(&[1; 32], b"tx").unwrap();
    s.store_lock_tx(&[1; 32], b"tx").unwrap();
    assert!(s.store_lock_tx(&[1; 32], b"different").is_err());
    drop(s);
    let s = Store::open(&p).unwrap();
    assert_eq!(s.stored_lock_tx(&[1; 32]).unwrap().unwrap(), b"tx");
    assert!(s.store_lock_tx(&[1; 32], b"different").is_err(), "still refused after a restart");
}

#[test]
fn the_rollback_alarm_stays_until_cleared() {
    let p = path("alarm");
    let s = Store::open(&p).unwrap();
    assert!(!s.rollback().unwrap());
    s.set_rollback(true).unwrap();
    drop(s);
    let s = Store::open(&p).unwrap();
    assert!(s.rollback().unwrap());
    s.set_last_tip(50, "gone").unwrap();
    s.set_rollback(false).unwrap();
    assert!(!s.rollback().unwrap());
    assert_eq!(s.last_tip().unwrap(), None, "the old tip is forgotten, or the alarm would return at once");
}

#[test]
fn a_pause_lasts_until_resumed_and_apart_from_the_rollback_alarm() {
    let p = path("pause");
    let s = Store::open(&p).unwrap();
    assert!(!s.paused().unwrap());
    s.set_paused(true).unwrap();
    drop(s);
    let s = Store::open(&p).unwrap();
    assert!(s.paused().unwrap(), "a pause survives a restart");
    assert!(!s.rollback().unwrap(), "and is its own flag");
    s.set_paused(false).unwrap();
    assert!(!s.paused().unwrap());
}

#[test]
fn only_p2l_swaps_locked_on_liquid_and_unsettled_need_pol_kept() {
    let p = path("unsettled").with_file_name("signer.db");
    let ledger = SignerLedger::open(&p).unwrap();
    let record = |direction, locked_amount, polygon_claimed, liquid_refunded| SwapRecord {
        direction: Some(direction),
        locked_amount,
        polygon_claimed,
        liquid_refunded,
        ..SwapRecord::default()
    };
    let swaps = [
        record(Direction::P2L, 10, false, false),
        record(Direction::P2L, 10, true, false),
        record(Direction::P2L, 10, false, true),
        record(Direction::P2L, 0, false, false),
        record(Direction::L2P, 10, false, false),
    ];
    for (n, r) in swaps.iter().enumerate() {
        ledger.commit(&[n as u8; 32], r, None, None, &[], None).unwrap();
    }
    assert_eq!(ledger.unsettled_p2l_locks().unwrap(), 1, "only the locked P→L swap not yet claimed nor refunded");
}

/// The engine works from what it read a moment ago, so it mustn't be able to undo a swap being dropped meanwhile.
#[test]
fn an_abandoned_swap_stays_abandoned_and_starts_nothing() {
    let s = Store::open(&path("abandoned")).unwrap();
    assert!(s.accept(&terms(1), &State::WatchLock).unwrap());
    s.commit_step(&[1; 32], &State::Abandoned, &[]).unwrap();
    let ids = s.commit_step(&[1; 32], &State::WatchLock, &[Action::LockLiquid]).unwrap();
    assert!(ids.is_empty(), "no action starts");
    assert_eq!(s.state(&[1; 32]).unwrap().map(|(_, state)| state), Some(State::Abandoned));
    assert!(s.unfinished_intents().unwrap().is_empty());
}

/// What a report is made of: spread by direction, each cost once, and no day for what finished before days were kept.
#[test]
fn the_report_counts_spread_and_each_cost_once() {
    let s = Store::open(&path("report")).unwrap();
    let (mut l2p, mut p2l, mut refunded) = (terms(1), terms(2), terms(3));
    (l2p.direction, l2p.liquid_amount, l2p.polygon_amount) = (Direction::L2P, 1_000_000_00, 997_000);
    (p2l.direction, p2l.liquid_amount, p2l.polygon_amount) = (Direction::P2L, 995_000_00, 1_000_000);
    (refunded.direction, refunded.liquid_amount, refunded.polygon_amount) = (Direction::L2P, 500_000_00, 498_000);
    for t in [&l2p, &p2l, &refunded] {
        assert!(s.accept(t, &State::WatchLock).unwrap());
    }
    let done = State::Done { outcome: Outcome::Completed };
    s.commit_step(&l2p.swap_id(), &done, &[]).unwrap();
    s.commit_step(&p2l.swap_id(), &done, &[]).unwrap();
    s.commit_step(&refunded.swap_id(), &State::Done { outcome: Outcome::Refunded }, &[]).unwrap();
    s.record_cost(&l2p.swap_id(), "ClaimLiquid", 30, 0).unwrap();
    s.record_cost(&l2p.swap_id(), "ClaimLiquid", 30, 0).unwrap();
    s.record_cost(&l2p.swap_id(), "LockPolygon", 0, 3_000).unwrap();
    s.record_cost(&l2p.swap_id(), "LockPolygon", 0, 3_000).unwrap();
    let r = s.report().unwrap();
    let total = |d: &str, o: &str| r.swaps.iter().find(|((_, dir, out), _)| dir == d && out == o).map(|(_, l)| *l).unwrap();
    assert_eq!(total("L2P", "Completed"), liq2any_maker_core::store::ReportLine { swaps: 1, volume: 1_000_000, spread: 3_000 });
    assert_eq!(total("P2L", "Completed"), liq2any_maker_core::store::ReportLine { swaps: 1, volume: 1_000_000, spread: 5_000 });
    let refund = total("L2P", "Refunded");
    assert_eq!((refund.swaps, refund.spread), (1, 0), "a refund earns nothing");
    assert_eq!(r.costs.values().copied().fold((0, 0), |a, c| (a.0 + c.0, a.1 + c.1)), (30, 3_000), "a retry isn't a second cost");
}

#[test]
fn a_date_comes_out_right() {
    assert_eq!(liq2any_maker_core::store::day_of(0), "1970-01-01");
    assert_eq!(liq2any_maker_core::store::day_of(1_793_996_585), "2026-11-06");
    assert_eq!(liq2any_maker_core::store::day_of(951_782_400), "2000-02-29");
}

/// Trades (docs/lbtc.md): a firm offer holds its coins for its minute and no longer; no two offers hold one coin; a signed trade
/// spends its coins for good, keeps its bytes for a retry, and counts toward the hourly limit.
#[test]
fn trade_offers_hold_coins_for_their_minute_and_a_signed_trade_spends_them() {
    let p = path("trades").with_file_name("signer-trades.db");
    let ledger = SignerLedger::open(&p).unwrap();
    let (a, b, c) = ("aa:0".to_string(), "bb:1".to_string(), "cc:2".to_string());
    assert!(ledger.hold_trade_coins("one", "{}", &[a.clone(), b.clone()], 1_000, 1_060).unwrap());
    assert!(ledger.is_trade_held(&a, 1_030).unwrap() && ledger.is_trade_held(&b, 1_060).unwrap());
    assert!(!ledger.hold_trade_coins("two", "{}", &[b.clone(), c.clone()], 1_030, 1_090).unwrap(), "a coin held by another offer");
    assert!(!ledger.is_trade_held(&c, 1_030).unwrap(), "and nothing of the refused offer is held");
    assert!(!ledger.is_trade_held(&a, 1_061).unwrap(), "past its minute, released");
    assert!(ledger.hold_trade_coins("three", "{}", &[b.clone(), c.clone()], 1_061, 1_121).unwrap(), "so another offer may take it");
    assert_eq!(ledger.trade_offer("three").unwrap(), Some(("{}".into(), 1_121)));
    assert_eq!(ledger.trade_offer("nope").unwrap(), None);

    assert_eq!(ledger.signed_trade("three").unwrap(), None);
    ledger.commit_trade("three", 1_100, 1_000_00000000, b"raw", &[b.clone(), c.clone()], &TradeTerms { side: "buy".into(), give: 1_000_00000000, got: 1_900_000, fee: 40, hedge: 52_000_00000000 }).unwrap();
    assert_eq!(ledger.signed_trade("three").unwrap(), Some(b"raw".to_vec()), "a retry gets the same bytes");
    assert!(ledger.is_used(&b).unwrap() && ledger.is_used(&c).unwrap(), "its coins are spent for good");
    assert!(!ledger.is_trade_held(&b, 1_110).unwrap(), "and no longer held");
    assert_eq!(ledger.traded_since(1_000).unwrap(), 1_000_00000000);
    assert_eq!(ledger.traded_since(1_101).unwrap(), 0);
    assert_eq!(ledger.trades_since(1_000).unwrap(), vec![b"raw".to_vec()], "the trades we signed, for their change");
    assert!(ledger.trades_since(1_101).unwrap().is_empty());
    let rows = ledger.trade_rows().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].terms.as_ref().map(|k| (k.side.as_str(), k.got, k.hedge)), Some(("buy", 1_900_000, 52_000_00000000)), "its terms, for the report");
    assert!(!ledger.held_trade_coins(1_110).unwrap().contains(&b), "a signed trade's coins aren't held by an offer");

    // An offer its taker replaced: its coins free at once, the offer gone; a signed trade can't be released.
    let d = "dd:3".to_string();
    assert!(ledger.hold_trade_coins("four", "{}", &[a.clone(), d.clone()], 1_200, 1_220).unwrap());
    assert!(ledger.release_trade("four").unwrap());
    assert!(!ledger.is_trade_held(&d, 1_201).unwrap(), "free again before its time");
    assert_eq!(ledger.trade_offer("four").unwrap(), None, "and nothing can be signed against it");
    assert!(ledger.hold_trade_coins("five", "{}", &[d.clone()], 1_201, 1_221).unwrap(), "so the next offer may take it");
    assert_eq!(ledger.held_trade_coins(1_205).unwrap(), vec![d.clone()], "what live offers hold, for the report");
    assert!(ledger.held_trade_coins(1_222).unwrap().is_empty(), "and not once they end");
    assert!(!ledger.release_trade("three").unwrap(), "a trade already signed stays");
    assert_eq!(ledger.signed_trade("three").unwrap(), Some(b"raw".to_vec()));
    assert!(!ledger.release_trade("nope").unwrap());
    drop(ledger);
    let again = SignerLedger::open(&p).unwrap();
    assert_eq!(again.signed_trade("three").unwrap(), Some(b"raw".to_vec()), "kept across a restart");

    // A signed trade that can never confirm: its coins free, out of the hourly total and the trades with change, its offer gone.
    assert!(again.abort_trade("three", &[b.clone(), c.clone()]).unwrap());
    assert!(!again.is_used(&b).unwrap() && !again.is_used(&c).unwrap(), "its coins are free again");
    assert_eq!(again.traded_since(1_000).unwrap(), 0, "it no longer counts towards the hourly limit");
    assert!(again.trades_since(1_000).unwrap().is_empty());
    assert!(again.trade_rows().unwrap().is_empty(), "nor in the report");
    assert_eq!(again.trade_offer("three").unwrap(), None, "and it can't be signed again");
    assert!(!again.abort_trade("three", std::slice::from_ref(&b)).unwrap(), "only once");
    assert!(!again.abort_trade("five", std::slice::from_ref(&d)).unwrap(), "an offer never signed isn't a trade to abort");
}

/// The audit's P2L-02: P→L swaps an older engine marked lost too early are watched again, once per database, and nothing else is.
#[test]
fn p2l_swaps_an_older_engine_marked_lost_are_reopened_once() {
    let p = path("reopen-lost");
    let lost = State::Done { outcome: Outcome::Lost };
    let s = Store::open(&p).unwrap();
    let p2l = terms(1);
    let l2p = Terms { direction: Direction::L2P, ..terms(2) };
    let done = terms(3);
    for t in [&p2l, &l2p, &done] {
        s.accept(t, &State::WatchLock).unwrap();
    }
    s.commit_step(&p2l.swap_id(), &lost, &[]).unwrap();
    s.commit_step(&l2p.swap_id(), &lost, &[]).unwrap();
    s.commit_step(&done.swap_id(), &State::Done { outcome: Outcome::Completed }, &[]).unwrap();
    drop(s);
    // As a database from before the migration: no mark that it ran.
    rusqlite::Connection::open(&p).unwrap().execute("DELETE FROM flags WHERE name = 'reopened_lost_p2l'", []).unwrap();

    let s = Store::open(&p).unwrap();
    assert_eq!(s.state(&p2l.swap_id()).unwrap().unwrap().1, State::LockedLiquid, "watched again");
    assert_eq!(s.state(&l2p.swap_id()).unwrap().unwrap().1, lost, "only P→L");
    assert_eq!(s.state(&done.swap_id()).unwrap().unwrap().1, State::Done { outcome: Outcome::Completed });
    assert_eq!(s.open_swaps().unwrap().iter().map(|(t, _)| t.swap_id()).collect::<Vec<_>>(), vec![p2l.swap_id()]);
    // Lost for good this time, by the new engine: it stays so across restarts.
    s.commit_step(&p2l.swap_id(), &lost, &[]).unwrap();
    drop(s);
    let s = Store::open(&p).unwrap();
    assert_eq!(s.state(&p2l.swap_id()).unwrap().unwrap().1, lost, "once per database");
}
