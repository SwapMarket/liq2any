//! Bitfinex's BTC/USDt book (`tBTCUST`), as both the maker and the page keep it (docs/lbtc.md section 4), with no I/O: messages
//! in, the book, its checksum, its mid, the price walked for a size, and a record over time with gaps where it wasn't live.
//!
//! Subscribed with checksums and timestamps on (flags 131072 | 32768), the channel sends, each ending with Bitfinex's time in
//! milliseconds: a snapshot `[chan, [[price, count, amount], ...], ts]`, updates `[chan, [price, count, amount], ts]`, checksums
//! `[chan, "cs", crc, ts]` and heartbeats `[chan, "hb", ts]`. A positive amount is a bid, a negative one an ask, and a count of 0
//! removes the price. The checksum is the CRC-32 of the top 25 bids and asks, interleaved, each `price:amount` as Bitfinex wrote
//! them, joined by `:`, read as a signed 32-bit integer; so prices and amounts are kept as their own text as well as parsed.
//! Checked against a recorded stream in `tests/book.rs`.

use std::collections::{BTreeMap, VecDeque};

use serde_json::value::RawValue;

/// How many levels a side keeps, and the checksum covers.
pub const DEPTH: usize = 25;

/// A decimal as Bitfinex writes it (`60653`, `0.00101`, `-1`, `1e-8`), in base units of 8 decimals, exactly, or `None` if it has
/// more precision than that or isn't a number.
pub fn units(text: &str) -> Option<i128> {
    let (mantissa, exp) = match text.split_once(['e', 'E']) {
        Some((m, e)) => (m, e.parse::<i32>().ok()?),
        None => (text, 0),
    };
    let (neg, digits) = match mantissa.strip_prefix('-') {
        Some(d) => (true, d),
        None => (false, mantissa),
    };
    let (int, frac) = digits.split_once('.').unwrap_or((digits, ""));
    if int.is_empty() && frac.is_empty() || !int.bytes().chain(frac.bytes()).all(|b| b.is_ascii_digit()) {
        return None;
    }
    // All the digits as one integer, and where the point is: value = all * 10^(exp - frac.len()), then times 10^8.
    let all: i128 = format!("{int}{frac}").parse().ok()?;
    let shift = exp - frac.len() as i32 + 8;
    let v = if shift >= 0 {
        all.checked_mul(10i128.checked_pow(shift as u32)?)?
    } else {
        let d = 10i128.checked_pow((-shift) as u32)?;
        if all % d != 0 {
            return None;
        }
        all / d
    };
    Some(if neg { -v } else { v })
}

/// The CRC-32 Bitfinex uses (IEEE, as zlib's), read as a signed 32-bit integer.
pub fn crc32(bytes: &[u8]) -> i32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
        }
    }
    (!crc) as i32
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Level {
    /// Base units: L-USDt per BTC for the price, sats for the amount (negative for an ask), and both as Bitfinex wrote them.
    amount: i128,
    text: (String, String),
}

/// One side of the book's top levels, best first: (price, sats), in base units.
pub type Side = Vec<(u64, u64)>;

/// The top of the book at one moment: what a hedge is priced from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Top {
    pub bids: Side,
    pub asks: Side,
}

impl Top {
    /// Halfway between the best bid and ask, rounded down.
    pub fn mid(&self) -> Option<u64> {
        let (b, a) = (self.bids.first()?.0, self.asks.first()?.0);
        (b < a).then(|| b + (a - b) / 2)
    }

    /// The average price of buying `sats` from the asks, or of selling them into the bids, walked level by level: what a hedge of
    /// that size costs. `None` if the top levels don't hold that much.
    pub fn walk(&self, buy: bool, sats: u64) -> Option<u64> {
        let side = if buy { &self.asks } else { &self.bids };
        let (mut left, mut cost) = (u128::from(sats), 0u128);
        for (price, amount) in side {
            let take = left.min(u128::from(*amount));
            cost += take * u128::from(*price);
            left -= take;
            if left == 0 {
                // Rounded against the maker's hedge: up when buying, down when selling.
                let s = u128::from(sats);
                return u64::try_from(if buy { cost.div_ceil(s) } else { cost / s }).ok();
            }
        }
        None
    }
}

/// The book itself, kept from a snapshot and its updates.
#[derive(Debug, Default, Clone)]
pub struct Book {
    bids: BTreeMap<u64, Level>,
    asks: BTreeMap<u64, Level>,
}

/// What one message of the channel was.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Msg {
    /// The book changed (a snapshot or an update), at this time.
    Changed(u64),
    /// A checksum, and whether it matched the book kept here.
    Checksum { at: u64, ok: bool },
    Heartbeat(u64),
}

impl Book {
    fn apply(&mut self, level: &[Box<RawValue>]) -> Result<(), String> {
        let [p, c, a] = level else { return Err("a level isn't [price, count, amount]".into()) };
        let (p, a) = (p.get().to_string(), a.get().to_string());
        let price = u64::try_from(units(&p).ok_or("a price isn't a number")?).map_err(|_| "a negative price")?;
        let amount = units(&a).ok_or("an amount isn't a number")?;
        let count: i64 = c.get().parse().map_err(|_| "a count isn't an integer")?;
        let side = if amount > 0 { &mut self.bids } else { &mut self.asks };
        if count == 0 {
            // Bitfinex removes with an amount of 1 for a bid and -1 for an ask.
            side.remove(&price);
        } else if amount == 0 {
            return Err("a level with nothing at it".into());
        } else {
            side.insert(price, Level { amount, text: (p, a) });
        }
        Ok(())
    }

    /// Bitfinex's checksum of this book.
    pub fn checksum(&self) -> i32 {
        let (bids, asks): (Vec<&Level>, Vec<&Level>) = (self.bids.values().rev().take(DEPTH).collect(), self.asks.values().take(DEPTH).collect());
        let mut parts = vec![];
        for i in 0..DEPTH {
            for side in [&bids, &asks] {
                if let Some(l) = side.get(i) {
                    parts.push(format!("{}:{}", l.text.0, l.text.1));
                }
            }
        }
        crc32(parts.join(":").as_bytes())
    }

    /// The top levels, best first.
    pub fn top(&self) -> Top {
        let lvl = |(p, l): (&u64, &Level)| (*p, l.amount.unsigned_abs() as u64);
        Top { bids: self.bids.iter().rev().take(DEPTH).map(lvl).collect(), asks: self.asks.iter().take(DEPTH).map(lvl).collect() }
    }

    /// Read one message of the book's channel, after its `chanId` (checked by the caller): changes the book, or checks it.
    pub fn read(&mut self, message: &str) -> Result<Msg, String> {
        let items: Vec<Box<RawValue>> = serde_json::from_str(message).map_err(|_| "not a channel message")?;
        let at = |v: &RawValue| v.get().parse::<u64>().map_err(|_| "no timestamp: subscribe with flag 32768".to_string());
        match items.as_slice() {
            [_, kind, ts] if kind.get() == "\"hb\"" => Ok(Msg::Heartbeat(at(ts)?)),
            [_, kind, crc, ts] if kind.get() == "\"cs\"" => {
                let crc: i32 = crc.get().parse().map_err(|_| "a checksum isn't an integer")?;
                Ok(Msg::Checksum { at: at(ts)?, ok: crc == self.checksum() })
            }
            [_, data, ts] => {
                let levels: Vec<Box<RawValue>> = serde_json::from_str(data.get()).map_err(|_| "a change isn't a list")?;
                if levels.first().is_some_and(|l| l.get().starts_with('[')) {
                    // A snapshot: the whole book anew.
                    *self = Book::default();
                    for l in &levels {
                        let level: Vec<Box<RawValue>> = serde_json::from_str(l.get()).map_err(|_| "a level isn't a list")?;
                        self.apply(&level)?;
                    }
                } else {
                    self.apply(&levels)?;
                }
                Ok(Msg::Changed(at(ts)?))
            }
            _ => Err("not a book message".into()),
        }
    }
}

/// The book's top over time, in Bitfinex's milliseconds, with gaps where it wasn't live: a lookup at a moment in a gap finds
/// nothing, so a trade whose hedge price there is unknown is declined rather than guessed.
#[derive(Debug, Default)]
pub struct History {
    /// Each change, oldest first; only while live.
    tops: VecDeque<(u64, Top)>,
    /// From when the record is unbroken, and up to when it was last known live (a change, a matching checksum, a heartbeat or a pong).
    pub(crate) live_since: Option<u64>,
    live_until: u64,
    keep_ms: u64,
}

impl History {
    pub fn new(keep_ms: u64) -> Self {
        Self { keep_ms, ..Self::default() }
    }

    /// The book changed at `at`.
    pub fn record(&mut self, at: u64, top: Top) {
        self.live_since.get_or_insert(at);
        self.live_until = self.live_until.max(at);
        self.tops.push_back((at, top));
        while self.tops.front().is_some_and(|(t, _)| t + self.keep_ms < at) {
            self.tops.pop_front();
        }
    }

    /// Still live at `at`, with no change: a heartbeat, a matching checksum, or a pong.
    pub fn alive(&mut self, at: u64) {
        if self.live_since.is_some() {
            self.live_until = self.live_until.max(at);
        }
    }

    /// The feed went stale, or a checksum didn't match: everything recorded so far is no longer an unbroken record from now.
    pub fn broken(&mut self) {
        self.tops.clear();
        self.live_since = None;
        self.live_until = 0;
    }

    /// The top as it was at `at`: the last change at or before it, provided the record was unbroken from that change to `at`.
    pub fn at(&self, at: u64) -> Option<&Top> {
        let since = self.live_since?;
        if at < since || at > self.live_until {
            return None;
        }
        self.tops.iter().rev().find(|(t, _)| *t <= at).map(|(_, top)| top)
    }

    /// The latest top, if live within `max_age_ms` of `now` (Bitfinex's time).
    pub fn now(&self, now: u64, max_age_ms: u64) -> Option<&Top> {
        (self.live_since.is_some() && now <= self.live_until + max_age_ms).then(|| self.tops.back().map(|(_, top)| top)).flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimals_are_read_exactly_or_not_at_all() {
        assert_eq!(units("60653"), Some(6_065_300_000_000));
        assert_eq!(units("0.00101"), Some(101_000));
        assert_eq!(units("-0.08251649"), Some(-8_251_649));
        assert_eq!(units("-1"), Some(-100_000_000));
        assert_eq!(units("1e-8"), Some(1));
        assert_eq!(units("1.5E-7"), Some(15));
        assert_eq!(units("2.5e3"), Some(250_000_000_000));
        assert_eq!(units("1e-9"), None, "finer than a sat");
        assert_eq!(units("0.123456789"), None);
        for bad in ["", "-", "abc", "1.2.3", "1e", "--1", " 1"] {
            assert_eq!(units(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn crc32_is_zlibs() {
        // zlib.crc32("123456789") is 0xCBF43926, the standard check value.
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926u32 as i32);
        assert_eq!(crc32(b""), 0);
    }

    fn top(bids: &[(u64, u64)], asks: &[(u64, u64)]) -> Top {
        Top { bids: bids.to_vec(), asks: asks.to_vec() }
    }

    #[test]
    fn walking_the_book_averages_across_levels_and_rounds_against_the_hedge() {
        let t = top(&[(100, 5), (98, 10)], &[(102, 5), (105, 10)]);
        assert_eq!(t.mid(), Some(101));
        // Buying 10: 5 at 102 and 5 at 105, 103.5, rounded up to 104; selling 10: 5 at 100, 5 at 98, 99.
        assert_eq!(t.walk(true, 10), Some(104));
        assert_eq!(t.walk(false, 10), Some(99));
        assert_eq!(t.walk(true, 5), Some(102));
        assert_eq!(t.walk(true, 16), None, "more than the top holds");
        assert_eq!(top(&[(100, 1)], &[(100, 1)]).mid(), None, "a crossed book has no mid");
        assert_eq!(top(&[], &[(100, 1)]).mid(), None);
    }

    #[test]
    fn the_record_has_gaps_where_the_feed_wasnt_live() {
        let mut h = History::new(60_000);
        assert!(h.at(1_000).is_none(), "nothing recorded");
        h.record(1_000, top(&[(100, 1)], &[(102, 1)]));
        h.record(2_000, top(&[(101, 1)], &[(103, 1)]));
        h.alive(3_000);
        assert_eq!(h.at(1_500).unwrap().bids[0].0, 100, "the change in force then");
        assert_eq!(h.at(2_500).unwrap().bids[0].0, 101);
        assert_eq!(h.at(3_000).unwrap().bids[0].0, 101, "known live up to the heartbeat");
        assert!(h.at(3_001).is_none(), "beyond the last sign of life");
        assert!(h.at(999).is_none(), "before the record starts");
        assert!(h.now(4_000, 2_000).is_some());
        assert!(h.now(5_001, 2_000).is_none(), "stale");
        h.broken();
        assert!(h.at(2_500).is_none(), "a break forgets what came before");
        h.record(10_000, top(&[(110, 1)], &[(112, 1)]));
        assert!(h.at(5_000).is_none(), "the gap stays a gap");
        assert_eq!(h.at(10_000).unwrap().bids[0].0, 110);
        // Old changes are dropped once past the window, and a lookup there finds nothing earlier than kept.
        let mut short = History::new(1_000);
        short.record(1_000, top(&[(1, 1)], &[(3, 1)]));
        short.record(5_000, top(&[(2, 1)], &[(4, 1)]));
        assert!(short.at(1_500).is_none());
    }
}

/// When the feed counts as live (the user's decision, 2026-12-01, docs/lbtc.md section 4): a ping every `ping_every_ms`, each
/// answered within `pong_within_ms`, and never `silent_ms` without a message; the record kept for `keep_ms`.
#[derive(Debug, Clone, Copy)]
pub struct FeedConfig {
    pub ping_every_ms: u64,
    pub pong_within_ms: u64,
    pub silent_ms: u64,
    pub keep_ms: u64,
}

impl Default for FeedConfig {
    fn default() -> Self {
        Self { ping_every_ms: 1_000, pong_within_ms: 2_000, silent_ms: 5_000, keep_ms: 120_000 }
    }
}

/// What the connection must do next.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Do {
    Send(String),
    /// Drop the connection and open a new one: stale, out of sync, or refused.
    Reconnect,
}

/// The feed's logic, with no I/O: the connection gives it what arrives and the local clock in milliseconds, and does what it
/// says. It keeps the book, the record, and Bitfinex's clock, from pongs.
#[derive(Debug)]
pub struct Feed {
    cfg: FeedConfig,
    book: Book,
    history: History,
    chan: Option<String>,
    synced: bool,
    /// Bitfinex's milliseconds less ours, from the latest pong.
    offset: Option<i64>,
    heard: u64,
    last_ping: u64,
    pending: Option<u64>,
}

impl Feed {
    pub fn new(cfg: FeedConfig) -> Self {
        Self { cfg, book: Book::default(), history: History::new(cfg.keep_ms), chan: None, synced: false, offset: None, heard: 0, last_ping: 0, pending: None }
    }

    fn break_off(&mut self) -> Option<Do> {
        self.history.broken();
        self.synced = false;
        Some(Do::Reconnect)
    }

    /// A new connection: what to send first. The record starts over, since nothing in between was seen.
    pub fn opened(&mut self, local: u64) -> Vec<String> {
        self.book = Book::default();
        self.history.broken();
        (self.chan, self.synced, self.pending) = (None, false, None);
        (self.heard, self.last_ping) = (local, local);
        vec![
            r#"{"event":"conf","flags":163840}"#.to_string(),
            r#"{"event":"subscribe","channel":"book","symbol":"tBTCUST","prec":"P0","len":"25"}"#.to_string(),
        ]
    }

    /// A text message from Bitfinex, at our `local` milliseconds.
    pub fn on_text(&mut self, local: u64, text: &str) -> Option<Do> {
        self.heard = local;
        if text.starts_with('{') {
            let v: serde_json::Value = serde_json::from_str(text).ok()?;
            match v["event"].as_str() {
                Some("subscribed") if v["channel"] == "book" && v["symbol"] == "tBTCUST" => self.chan = Some(v["chanId"].to_string()),
                Some("pong") if v["cid"].as_u64().is_some() && v["cid"].as_u64() == self.pending => {
                    let sent = self.pending.take()?;
                    let ts = v["ts"].as_u64()?;
                    // Halfway through the round trip is when Bitfinex stamped it.
                    let offset = ts as i64 - (sent + local.saturating_sub(sent) / 2) as i64;
                    self.offset = Some(offset);
                    self.history.alive(ts);
                }
                Some("error") => return self.break_off(),
                Some("conf") if v["status"] != "OK" => return self.break_off(),
                _ => {}
            }
            return None;
        }
        let chan = self.chan.as_deref()?;
        if !text.strip_prefix('[').is_some_and(|t| t.starts_with(chan) && t[chan.len()..].starts_with(',')) {
            return None;
        }
        match self.book.read(text) {
            Ok(Msg::Changed(at)) => {
                self.synced = true;
                self.history.record(at, self.book.top());
                None
            }
            Ok(Msg::Checksum { ok: false, .. }) => self.break_off(),
            Ok(Msg::Checksum { at, ok: true }) | Ok(Msg::Heartbeat(at)) => {
                self.history.alive(at);
                None
            }
            Err(_) => self.break_off(),
        }
    }

    /// Called often (every few hundred milliseconds): pings, and notices a feed gone quiet or a pong that never came.
    pub fn on_tick(&mut self, local: u64) -> Option<Do> {
        if local.saturating_sub(self.heard) > self.cfg.silent_ms {
            return self.break_off();
        }
        if let Some(sent) = self.pending {
            if local.saturating_sub(sent) > self.cfg.pong_within_ms {
                return self.break_off();
            }
        } else if local.saturating_sub(self.last_ping) >= self.cfg.ping_every_ms {
            (self.pending, self.last_ping) = (Some(local), local);
            return Some(Do::Send(format!(r#"{{"event":"ping","cid":{local}}}"#)));
        }
        None
    }

    /// Bitfinex's time now, in milliseconds, once a pong has given its clock.
    pub fn bitfinex_now(&self, local: u64) -> Option<u64> {
        u64::try_from(local as i64 + self.offset?).ok()
    }

    /// The book now, if live: synced, and heard from within `silent_ms`.
    pub fn live(&self, local: u64) -> Option<&Top> {
        if !self.synced {
            return None;
        }
        self.history.now(self.bitfinex_now(local)?, self.cfg.silent_ms)
    }

    /// The book as it was at `at`, Bitfinex's milliseconds, if the record was unbroken then. A moment after the last sign of life
    /// but not after now, while the feed is live, is the book now: nothing has changed it since.
    pub fn at(&self, at: u64, local: u64) -> Option<&Top> {
        if let Some(top) = self.history.at(at) {
            return Some(top);
        }
        let now = self.bitfinex_now(local)?;
        (at <= now && at >= self.history.live_since?).then(|| self.live(local)).flatten()
    }
}
