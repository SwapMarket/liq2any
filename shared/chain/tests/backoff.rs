//! A rate-limited API: one request per 429, then every request to that host refused at once, unasked, for as long as it asks.
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use liq2any_chain::esplora::{backoff, Esplora};

/// Answers the first `limited` requests with 429 and `Retry-After: 2`, then the height 100.
fn server(limited: usize) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let count = Arc::new(AtomicUsize::new(0));
    let seen = count.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            while reader.read_line(&mut line).unwrap() > 2 {
                line.clear();
            }
            let n = seen.fetch_add(1, Ordering::SeqCst);
            let reply = if n < limited {
                "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 2\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
            } else {
                "HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\n100".to_string()
            };
            let _ = stream.write_all(reply.as_bytes());
        }
    });
    (url, count)
}

#[test]
fn a_429_is_asked_once_and_then_left_alone_until_its_pause_ends() {
    let (url, count) = server(1);
    let api = Esplora::http(vec![url]);
    let err = api.tip().unwrap_err();
    assert!(err.contains("429"), "{err}");
    assert_eq!(count.load(Ordering::SeqCst), 1, "no quick retries into a rate limit");
    // During the pause: refused at once, without asking the host, so a caller holding the signer isn't kept waiting.
    let start = Instant::now();
    let err = api.tip().unwrap_err();
    assert!(err.contains("rate limited"), "{err}");
    assert!(start.elapsed() < Duration::from_millis(500), "it didn't wait out the pause");
    assert_eq!(count.load(Ordering::SeqCst), 1, "the host wasn't asked during its pause");
    // Once it ends, the next request goes.
    std::thread::sleep(Duration::from_millis(2100));
    assert_eq!(api.tip(), Ok(100));
    assert_eq!(count.load(Ordering::SeqCst), 2);
}

#[test]
fn the_pause_follows_retry_after_or_doubles_within_bounds() {
    assert_eq!(backoff(Some("7"), 3), Duration::from_secs(7));
    assert_eq!(backoff(Some(" 0 "), 0), Duration::from_secs(1), "never zero");
    assert_eq!(backoff(Some("99999"), 0), Duration::from_secs(300), "never longer than 5 minutes");
    assert_eq!(backoff(Some("Wed, 21 Oct 2026 07:28:00 GMT"), 0), Duration::from_secs(15), "a date reads as no hint");
    assert_eq!(backoff(None, 0), Duration::from_secs(15));
    assert_eq!(backoff(None, 1), Duration::from_secs(30));
    assert_eq!(backoff(None, 4), Duration::from_secs(240));
    assert_eq!(backoff(None, 9), Duration::from_secs(300));
}

/// A port with nothing listening: every request to it fails at once.
fn dead() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    url
}

#[test]
fn several_hosts_are_tried_in_turn_and_the_one_that_answers_is_kept() {
    let (up, count) = server(0);
    let api = Esplora::http(vec![dead(), up]);
    assert_eq!(api.tip(), Ok(100), "the second answers for the first");
    let start = Instant::now();
    assert_eq!(api.tip(), Ok(100));
    assert!(start.elapsed() < Duration::from_millis(500), "and is asked first next time, without trying the dead one again");
    assert_eq!(count.load(Ordering::SeqCst), 2);
}

#[test]
fn a_host_in_its_429_pause_is_passed_over_for_the_next() {
    let (limited, first) = server(usize::MAX);
    let (up, second) = server(0);
    let api = Esplora::http(vec![limited, up]);
    assert_eq!(api.tip(), Ok(100), "the 429 sends it to the next host");
    assert_eq!(api.tip(), Ok(100));
    assert_eq!(first.load(Ordering::SeqCst), 1, "the limited host was asked once, then left alone");
    assert_eq!(second.load(Ordering::SeqCst), 2);
}

#[test]
fn every_host_failing_says_why_for_each() {
    let api = Esplora::http(vec![dead(), dead()]);
    let err = api.tip().unwrap_err();
    assert_eq!(err.matches("GET http://127.0.0.1").count(), 2, "{err}");
}

#[test]
fn a_transaction_we_made_is_kept_and_needs_no_api() {
    use simplicityhl::elements::{LockTime, Transaction};
    let tx = Transaction { version: 2, lock_time: LockTime::ZERO, input: vec![], output: vec![] };
    let api = Esplora::http(vec![dead()]);
    assert!(api.tx(&tx.txid()).is_err(), "unknown and unreachable");
    api.remember(&tx);
    assert_eq!(api.tx(&tx.txid()), Ok(tx), "served from what we kept, though no API can be reached");
}

/// Answers every request with this status line and body.
fn answering(status: &'static str, body: &'static str) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            while reader.read_line(&mut line).unwrap() > 2 {
                line.clear();
            }
            let reply = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            let _ = stream.write_all(reply.as_bytes());
        }
    });
    url
}

#[test]
fn a_transaction_is_unknown_only_when_every_source_says_so() {
    use simplicityhl::elements::{LockTime, Transaction};
    let tx = Transaction { version: 2, lock_time: LockTime::ZERO, input: vec![], output: vec![] };
    let txid = tx.txid();
    let not_found = || answering("404 Not Found", "Transaction not found");
    assert_eq!(Esplora::http(vec![not_found(), not_found()]).exists(&txid), Ok(false), "every source: not found");
    assert!(Esplora::http(vec![not_found(), dead()]).exists(&txid).is_err(), "one can't be read: unknown isn't known");
    // What we keep doesn't count: a transaction of ours the chain dropped is still unknown to it.
    let api = Esplora::http(vec![not_found()]);
    api.remember(&tx);
    assert_eq!(api.exists(&txid), Ok(false), "kept by us, unknown to the chain");
}

#[test]
fn a_block_is_missing_only_when_every_source_says_so() {
    let not_found = || answering("404 Not Found", "Block not found");
    let hash = || answering("200 OK", "abc123\n");
    assert_eq!(Esplora::http(vec![not_found(), not_found()]).block_hash_if_any(7), Ok(None), "every source: no such block");
    assert_eq!(Esplora::http(vec![not_found(), hash()]).block_hash_if_any(7), Ok(Some("abc123".into())), "one behind, one has it");
    assert!(Esplora::http(vec![not_found(), dead()]).block_hash_if_any(7).is_err(), "one can't be read: missing isn't known");
}
