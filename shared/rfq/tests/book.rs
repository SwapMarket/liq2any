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

// ---- The feed's logic, driven by the recording and a clock of our own ----

fn chan_of(line: &str) -> String {
    line[1..line.find(',').unwrap()].to_string()
}
fn ts_of(line: &str) -> u64 {
    line.trim_end_matches(']').rsplit(',').next().unwrap().parse().unwrap()
}

// Opens, subscribes and replays the recording, our clock 40 ms behind Bitfinex's, answering a ping first so the clock is known.
fn replayed(cfg: FeedConfig) -> (Feed, u64) {
    let mut feed = Feed::new(cfg);
    let lines: Vec<&str> = RECORDING.lines().collect();
    let start = ts_of(lines[0]) - 40;
    let first = feed.opened(start - 1_000);
    assert!(first[0].contains("163840") && first[1].contains("tBTCUST"), "checksums and timestamps on, the right book");
    assert_eq!(feed.on_tick(start), Some(Do::Send(format!(r#"{{"event":"ping","cid":{start}}}"#))));
    feed.on_text(start + 20, &format!(r#"{{"event":"pong","cid":{start},"ts":{}}}"#, start + 10 + 40));
    feed.on_text(start + 20, &format!(r#"{{"event":"subscribed","channel":"book","chanId":{},"symbol":"tBTCUST","prec":"P0"}}"#, chan_of(lines[0])));
    let mut local = start;
    for line in &lines {
        local = ts_of(line) - 40;
        assert_eq!(feed.on_text(local, line), None, "{line}");
    }
    (feed, local)
}

#[test]
fn the_feed_keeps_the_book_live_and_its_record_unbroken_while_all_is_well() {
    let (feed, local) = replayed(FeedConfig::default());
    assert_eq!(feed.bitfinex_now(local), Some(local + 40), "Bitfinex's clock from the pong");
    let live = feed.live(local).expect("live");
    let last = ts_of(RECORDING.lines().last().unwrap());
    assert_eq!(feed.at(last, local), Some(live), "the record's latest is the book now");
    assert_eq!(feed.at(local + 40, local), Some(live), "now, after the last change, is the book now");
    assert!(feed.at(local + 41 + 1_000, local).is_none(), "but not the future");
    assert!(feed.at(last - 2_000, local).is_some(), "and a moment ago is in the record");
}

#[test]
fn a_quiet_feed_or_a_missing_pong_goes_stale_and_reconnects() {
    let cfg = FeedConfig::default();
    let (mut feed, local) = replayed(cfg);
    // Nothing for over 5 seconds: stale, and the record is forgotten.
    assert_eq!(feed.on_tick(local + cfg.silent_ms + 1), Some(Do::Reconnect));
    assert!(feed.live(local + cfg.silent_ms + 1).is_none());
    assert!(feed.at(ts_of(RECORDING.lines().last().unwrap()), local).is_none(), "nothing is looked up across a break");

    let (mut feed, local) = replayed(cfg);
    // A ping sent, then messages keep coming but no pong: stale after 2 seconds.
    let Some(Do::Send(ping)) = feed.on_tick(local + cfg.ping_every_ms) else { panic!("a ping") };
    assert!(ping.contains("\"ping\""));
    let later = local + cfg.ping_every_ms + cfg.pong_within_ms + 1;
    feed.on_text(later - 1, &format!("[{},\"hb\",{}]", chan_of(RECORDING.lines().next().unwrap()), later + 39));
    assert_eq!(feed.on_tick(later), Some(Do::Reconnect));
}

#[test]
fn a_mismatched_checksum_or_a_bad_message_breaks_the_record_and_reconnects() {
    let (mut feed, local) = replayed(FeedConfig::default());
    let chan = chan_of(RECORDING.lines().next().unwrap());
    assert_eq!(feed.on_text(local, &format!("[{chan},\"cs\",12345,{}]", local + 40)), Some(Do::Reconnect));
    assert!(feed.live(local).is_none());
    let (mut feed, local) = replayed(FeedConfig::default());
    assert_eq!(feed.on_text(local, &format!("[{chan},[\"x\",1,1],{}]", local + 40)), Some(Do::Reconnect));
    // Another channel's messages, and events it doesn't need, are ignored; an error event reconnects.
    let (mut feed, local) = replayed(FeedConfig::default());
    assert_eq!(feed.on_text(local, &format!("[{}9,\"cs\",1,{}]", chan, local)), None);
    assert_eq!(feed.on_text(local, r#"{"event":"info","version":2}"#), None);
    assert_eq!(feed.on_text(local, r#"{"event":"error","msg":"subscribe: limit","code":10305}"#), Some(Do::Reconnect));
    // A pong for a ping it didn't send doesn't set the clock.
    let mut fresh = Feed::new(FeedConfig::default());
    fresh.opened(0);
    fresh.on_text(10, r#"{"event":"pong","cid":999,"ts":5000}"#);
    assert_eq!(fresh.bitfinex_now(10), None);
}

/// Against Bitfinex itself: the thread connects, the book goes live within seconds, the record holds the last moments, and
/// Bitfinex's clock is close to ours. `cargo test --test book -- --ignored --nocapture`
#[test]
#[ignore = "needs the network"]
fn the_live_feed_connects_and_keeps_an_unbroken_record() {
    let live = liq2any_rfq::bitfinex::Live::start(liq2any_rfq::bitfinex::URL, FeedConfig::default());
    let t = std::time::Instant::now();
    while live.live().is_none() {
        assert!(t.elapsed() < std::time::Duration::from_secs(20), "not live within 20 seconds");
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    let to_live = t.elapsed();
    std::thread::sleep(std::time::Duration::from_secs(4));
    let now = live.bitfinex_now().expect("Bitfinex's clock");
    let local = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    let top = live.live().expect("still live");
    let back = live.at(now - 2_000).expect("two seconds ago is in the record");
    let mid = top.mid().unwrap();
    println!("    live after {:?}; mid {}, Bitfinex's clock {} ms from ours; 0.0164 BTC: ask {} bid {}; 2 s ago mid {}",
        to_live, mid, now as i64 - local, top.walk(true, 1_640_000).unwrap(), top.walk(false, 1_640_000).unwrap(), back.mid().unwrap());
    assert!((now as i64 - local).abs() < 1_000, "clocks within a second");
}
