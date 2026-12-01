//! The book against a real recording of Bitfinex's `tBTCUST` channel (checksums and timestamps on), 2026-12-01: every checksum
//! Bitfinex sent matches the book kept from its snapshot and updates, and a change it didn't send makes the next one fail.

use liq2any_rfq::book::*;

const RECORDING: &str = include_str!("fixtures/bitfinex-tbtcust.jsonl");

#[test]
fn every_checksum_in_a_real_recording_matches() {
    let mut book = Book::default();
    let (mut checked, mut changes) = (0, 0);
    let mut last = 0;
    for line in RECORDING.lines() {
        match book.read(line).unwrap() {
            Msg::Checksum { at, ok } => {
                assert!(ok, "the checksum at {at} didn't match");
                checked += 1;
                last = at;
            }
            Msg::Changed(_) => changes += 1,
            Msg::Heartbeat(_) => {}
        }
    }
    assert!(checked >= 4 && changes > 100, "{checked} checksums, {changes} changes");
    let top = book.top();
    let mid = top.mid().unwrap();
    assert!(top.bids.len() == DEPTH && top.asks.len() == DEPTH);
    assert!(top.bids[0].0 < mid && mid < top.asks[0].0, "the mid is inside the spread");
    // 0.0164 BTC walked: the ask side costs at least the best ask, the bid side brings at most the best bid.
    assert!(top.walk(true, 1_640_000).unwrap() >= top.asks[0].0);
    assert!(top.walk(false, 1_640_000).unwrap() <= top.bids[0].0);
    println!("    {checked} checksums matched over {changes} changes; mid {mid}, last at {last}");
}

#[test]
fn a_change_bitfinex_didnt_send_fails_the_next_checksum() {
    let mut book = Book::default();
    let mut started = false;
    for line in RECORDING.lines() {
        // Just before a checksum (after the snapshot), the best bid removed though Bitfinex never said so: inside the 25 levels the
        // checksum covers. Earlier, a real update to that price would put it back before the checksum came.
        if started && line.contains("\"cs\"") {
            let best = book.top().bids[0].0;
            let price = format!("{}.{:08}", best / 100_000_000, best % 100_000_000);
            book.read(&format!("[1,[{price},0,1],1]")).unwrap();
            assert_ne!(book.top().bids[0].0, best);
            let Msg::Checksum { ok, .. } = book.read(line).unwrap() else { panic!("not a checksum") };
            assert!(!ok, "a book that drifted must not match");
            return;
        }
        started |= matches!(book.read(line).unwrap(), Msg::Changed(_));
    }
    panic!("no checksum in the recording");
}

#[test]
fn messages_without_timestamps_or_of_another_shape_are_refused() {
    let mut book = Book::default();
    assert!(book.read("[1,[60000,1,0.5]]").is_err(), "no timestamp: flag 32768 is needed");
    assert!(book.read("[1,\"hb\"]").is_err());
    assert!(book.read("{\"event\":\"info\"}").is_err());
    assert!(book.read("[1,[60000,1,0],5]").is_err(), "a level with nothing at it");
    assert!(book.read("[1,[\"x\",1,0.5],5]").is_err());
    assert_eq!(book.read("[1,\"hb\",7]").unwrap(), Msg::Heartbeat(7));
}
