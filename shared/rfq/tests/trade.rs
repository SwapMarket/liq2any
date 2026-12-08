//! The trade messages (docs/lbtc.md): their wire form; the price, from Bitfinex's mid and the maker's spread, which the page and the
//! maker compute alike; the taker's check of the maker's coins; the maker's check of the price a taker accepted at; and the trade
//! offer, kept apart from the swap offer so clients that don't trade never see it.

use liq2any_rfq::messages::*;
use liq2any_rfq::rules::*;
use liq2any_rfq::wrap::*;
use nostr::prelude::*;

const NOW: u64 = 1_793_888_350;
const NOW_MS: u64 = NOW * 1_000;
const NET: &str = "testnet";
// Bitfinex's BTC/USDt mid at 60,804, in L-USDt base units (8 decimals) per BTC.
const MID: u64 = 60_804 * 100_000_000;
const GIVE: u64 = 1_000 * 100_000_000;

fn envelope(body: Body) -> Envelope {
    Envelope { v: VERSION, id: hex(&[7; 32]), network: NET.into(), sent_at: NOW, body }
}

fn coin(n: u8) -> TradeCoin {
    TradeCoin { txid: hex(&[n; 32]), vout: 1, asset: hex(&[0x6f; 32]), value: Units(2_000_000), asset_bf: hex(&[1; 32]), value_bf: hex(&[2; 32]) }
}

fn prepare() -> TradePrepare {
    TradePrepare { side: TradeSide::Buy, give: Units(GIVE), replaces: None }
}

fn ready() -> TradeReady {
    TradeReady { give: Units(GIVE), fee: Units(112), valid_until: NOW + 60, coins: vec![coin(3)], pay_to: "tlq1qqmakerpay".into(), change_to: "tlq1qqmakerchange".into() }
}

fn signed(get: u64, mid: u64, at: u64) -> TradeSigned {
    TradeSigned {
        ready_event: hex(&[9; 32]),
        seed: hex(&[5; 32]),
        coins: vec![coin(4), coin(6)],
        to: "el1qqtakerownaddress".into(),
        signatures: vec![hex(&[0x51; 64]), hex(&[0x52; 64])],
        txid: hex(&[8; 32]),
        get: Units(get),
        price: Units(mid),
        at,
    }
}

#[test]
fn a_signed_trade_is_checked_for_shape_and_fits_a_message_at_its_largest() {
    assert_eq!(check_trade_signed(&signed(1, MID, NOW_MS)), Ok(()));
    let bad = |f: fn(&mut TradeSigned)| {
        let mut s = signed(1, MID, NOW_MS);
        f(&mut s);
        check_trade_signed(&s).is_err()
    };
    assert!(bad(|s| s.seed = "05".into()), "a short seed");
    assert!(bad(|s| s.txid = String::new()), "no txid");
    assert!(bad(|s| s.coins.clear()), "no coins");
    assert!(bad(|s| s.coins = (0..=MAX_TRADE_COINS as u8).map(coin).collect()), "too many coins");
    assert!(bad(|s| s.coins[1] = s.coins[0].clone()), "a coin named twice");
    assert!(bad(|s| { s.signatures.pop(); }), "a signature short");
    assert!(bad(|s| s.signatures[0] = hex(&[1; 63])), "a signature of the wrong size");
    assert!(bad(|s| s.to = "el1 spaces".into()), "an address that can't be one");
    // The largest a taker may send, gift-wrapped, is well within a message: the transaction itself was not (docs/lbtc.md).
    let mut big = signed(u64::MAX, u64::MAX, NOW_MS);
    big.coins = (0..MAX_TRADE_COINS as u8).map(coin).collect();
    big.signatures = vec![hex(&[0x51; 65]); MAX_TRADE_COINS];
    big.to = "x".repeat(120);
    let (event, _) = wrap(&Keys::generate(), &Keys::generate().public_key(), &envelope(Body::TradeSigned(big)), NOW).unwrap();
    let size = event.as_json().len();
    assert!(size < MAX_EVENT_BYTES / 2, "{size} bytes");
}

#[test]
fn trade_bodies_round_trip_and_refuse_unknown_fields() {
    for body in [
        Body::TradePrepare(prepare()),
        Body::TradeReady(ready()),
        Body::TradeSigned(signed(1_640_527, MID, NOW_MS)),
        Body::TradeDone(TradeDone { ready_event: hex(&[9; 32]), txid: hex(&[8; 32]) }),
    ] {
        let e = envelope(body);
        let json = serde_json::to_string(&e).unwrap();
        assert_eq!(serde_json::from_str::<Envelope>(&json).unwrap(), e);
    }
    let json = serde_json::to_value(envelope(Body::TradePrepare(prepare()))).unwrap();
    assert_eq!(json["type"], "trade-prepare");
    assert_eq!(json["body"]["side"], "buy");
    assert_eq!(json["body"]["give"], GIVE.to_string(), "amounts as decimal strings");
    let mut extra = json.clone();
    extra["body"]["price"] = "1".into();
    assert!(serde_json::from_value::<Envelope>(extra).is_err(), "an unknown field is refused");
    let mut side = json;
    side["body"]["side"] = "short".into();
    assert!(serde_json::from_value::<Envelope>(side).is_err(), "only buy or sell");
}

#[test]
fn the_price_is_the_mid_and_the_spread_rounded_against_the_taker() {
    // 1,000 L-USDt at 60,804 plus 25 bps buys 1,640,527 sats; 1,640,000 sats at 60,804 less 25 bps sell for 994.69263600.
    assert_eq!(trade_get(TradeSide::Buy, GIVE, MID, 25), Some(1_640_527));
    assert_eq!(trade_get(TradeSide::Sell, 1_640_000, MID, 25), Some(99_469_263_600));
    // A wider spread pays less, both ways; no spread at all pays the mid.
    assert!(trade_get(TradeSide::Buy, GIVE, MID, 50).unwrap() < trade_get(TradeSide::Buy, GIVE, MID, 25).unwrap());
    assert!(trade_get(TradeSide::Sell, 1_640_000, MID, 50).unwrap() < trade_get(TradeSide::Sell, 1_640_000, MID, 25).unwrap());
    assert_eq!(trade_get(TradeSide::Buy, MID, MID, 0), Some(100_000_000), "a mid's worth buys one BTC");
    // A round trip loses about both spreads, and never gains.
    let sats = trade_get(TradeSide::Buy, GIVE, MID, 25).unwrap();
    let back = trade_get(TradeSide::Sell, sats, MID, 25).unwrap();
    assert!(back < GIVE && back > GIVE - GIVE / 10_000 * 51, "{back}");
    // Nonsense refused rather than divided by zero or overflowed.
    assert_eq!(trade_get(TradeSide::Buy, GIVE, 0, 25), None);
    assert_eq!(trade_get(TradeSide::Buy, GIVE, MID, 10_000), None);
    assert_eq!(trade_get(TradeSide::Buy, 1, MID, 25), None, "too little to buy one sat");
    assert_eq!(trade_get(TradeSide::Sell, u64::MAX, u64::MAX, 0), None, "too much to pay out");
}

#[test]
fn the_taker_checks_every_field_of_the_makers_coins() {
    check_trade_ready(&prepare(), &ready(), NOW).unwrap();
    let refused = |r: TradeReady| check_trade_ready(&prepare(), &r, NOW).unwrap_err();
    assert_eq!(refused(TradeReady { valid_until: NOW - 1, ..ready() }), Refused::QuoteExpired);
    assert!(matches!(refused(TradeReady { valid_until: NOW + MAX_TRADE_READY_SECS + 1, ..ready() }), Refused::Malformed(_)));
    assert_eq!(refused(TradeReady { give: Units(1), ..ready() }), Refused::BadAmounts, "coins for another amount");
    assert!(matches!(refused(TradeReady { fee: Units(0), ..ready() }), Refused::Malformed(_)));
    assert!(matches!(refused(TradeReady { fee: Units(MAX_TRADE_FEE + 1), ..ready() }), Refused::Malformed(_)));
    assert!(matches!(refused(TradeReady { coins: vec![], ..ready() }), Refused::Malformed(_)));
    assert!(matches!(refused(TradeReady { coins: (0..=MAX_TRADE_COINS as u8).map(coin).collect(), ..ready() }), Refused::Malformed(_)));
    assert!(matches!(refused(TradeReady { coins: vec![coin(3), coin(3)], ..ready() }), Refused::Malformed(_)), "a coin twice");
    for bad in [
        TradeCoin { txid: "ab".into(), ..coin(3) },
        TradeCoin { asset: hex(&[0x6f; 31]), ..coin(3) },
        TradeCoin { asset_bf: "XY".repeat(32), ..coin(3) },
        TradeCoin { value_bf: hex(&[2; 33]), ..coin(3) },
        TradeCoin { value: Units(0), ..coin(3) },
    ] {
        assert!(matches!(refused(TradeReady { coins: vec![bad], ..ready() }), Refused::Malformed(_)));
    }
    assert!(matches!(refused(TradeReady { pay_to: String::new(), ..ready() }), Refused::Malformed(_)));
    assert!(matches!(refused(TradeReady { change_to: "tlq1 <script>".into(), ..ready() }), Refused::Malformed(_)));
}

#[test]
fn the_maker_settles_when_the_trade_covers_its_hedge_within_its_tolerance() {
    // Bitfinex at 60,804 mid; the ask walked for 0.0164 BTC is 60,810 (1 bp above), the bid 60,798 (1 bp below).
    let (ask, bid) = (60_810 * 100_000_000, 60_798 * 100_000_000);
    let fair = trade_get(TradeSide::Buy, GIVE, MID, 25).unwrap();
    let buy = |s: &TradeSigned, hedge: u64, tol: u32, now_ms: u64| check_trade_price(TradeSide::Buy, GIVE, s, 25, hedge, tol, now_ms);
    // The taker priced at the mid plus 25 bps, the maker can buy back at 1 bp over the mid: covered, even with no tolerance.
    buy(&signed(fair, MID, NOW_MS), ask, 0, NOW_MS + 4_000).unwrap();
    // The book moved: the ask walked for the size is now 30 bps over the mid, more than the spread. Not covered with no tolerance;
    // covered with 10 bps.
    let moved = MID + MID / 10_000 * 30;
    assert_eq!(buy(&signed(fair, MID, NOW_MS), moved, 0, NOW_MS), Err(Refused::BadAmounts));
    buy(&signed(fair, MID, NOW_MS), moved, 10, NOW_MS).unwrap();
    // A `get` that isn't what its own mid gives, even by one sat.
    assert_eq!(buy(&signed(fair + 1, MID, NOW_MS), ask, 100, NOW_MS), Err(Refused::BadAmounts));
    // Accepted more than 10 seconds before, or in the future beyond the clock skew allowed: stale.
    assert_eq!(buy(&signed(fair, MID, NOW_MS), ask, 100, NOW_MS + MAX_TRADE_ACCEPT_AGE_MS + 1), Err(Refused::Stale));
    assert_eq!(buy(&signed(fair, MID, NOW_MS + 200_000), ask, 100, NOW_MS), Err(Refused::Stale));
    // A taker selling is held to the bid the maker can sell at.
    let sold = trade_get(TradeSide::Sell, 1_640_000, MID, 25).unwrap();
    check_trade_price(TradeSide::Sell, 1_640_000, &signed(sold, MID, NOW_MS), 25, bid, 0, NOW_MS).unwrap();
    let crashed = MID - MID / 10_000 * 40;
    assert_eq!(check_trade_price(TradeSide::Sell, 1_640_000, &signed(sold, MID, NOW_MS), 25, crashed, 10, NOW_MS), Err(Refused::BadAmounts));
    check_trade_price(TradeSide::Sell, 1_640_000, &signed(sold, MID, NOW_MS), 25, crashed, 20, NOW_MS).unwrap();
    // Nonsense refused.
    assert_eq!(buy(&signed(fair, MID, NOW_MS), 0, 10, NOW_MS), Err(Refused::BadAmounts));
    assert_eq!(buy(&signed(fair, MID, NOW_MS), ask, 10_000, NOW_MS), Err(Refused::BadAmounts));
}

#[test]
fn a_trade_offer_is_its_own_event_and_neither_reader_takes_the_other() {
    let maker = Keys::generate();
    let side = |side, min, max| TradeSideOffer { side, min: Units(min), max: Units(max), available: Units(max), spread_bps: 25 };
    let offer = TradeOffer { v: VERSION, network: NET.into(), sides: vec![side(TradeSide::Buy, 1_000_000, GIVE), side(TradeSide::Sell, 10_000, 1_640_000)], relays: vec![] };
    let event = trade_offer_event(&maker, &offer, NOW, 60).unwrap();
    assert_eq!(read_trade_offer(&event, NET, NOW), Some(offer.clone()));
    assert!(read_offer(&event, NET, NOW).is_none(), "the swap offer's reader ignores a trade offer");
    assert!(read_trade_offer(&event, "mainnet", NOW).is_none(), "another network");
    assert!(read_trade_offer(&event, NET, NOW + 61).is_none(), "past its expiry");
    let twice = TradeOffer { sides: vec![side(TradeSide::Buy, 1, 2), side(TradeSide::Buy, 1, 2)], ..offer.clone() };
    assert!(read_trade_offer(&trade_offer_event(&maker, &twice, NOW, 60).unwrap(), NET, NOW).is_none(), "a side twice");
    let upside_down = TradeOffer { sides: vec![side(TradeSide::Sell, 5, 2)], ..offer.clone() };
    assert!(read_trade_offer(&trade_offer_event(&maker, &upside_down, NOW, 60).unwrap(), NET, NOW).is_none(), "min above max");
    let greedy = TradeOffer { sides: vec![TradeSideOffer { spread_bps: 1_001, ..side(TradeSide::Buy, 1, 2) }], ..offer };
    assert!(read_trade_offer(&trade_offer_event(&maker, &greedy, NOW, 60).unwrap(), NET, NOW).is_none(), "a spread over 10%");
}

#[test]
fn a_trade_is_priced_from_the_book_walked_for_its_size() {
    use liq2any_rfq::book::Top;
    const USD: u64 = 100_000_000;
    // 0.01 BTC at each of two levels a side.
    let top = Top { bids: vec![(59_990 * USD, 1_000_000), (59_900 * USD, 1_000_000)], asks: vec![(60_010 * USD, 1_000_000), (60_100 * USD, 1_000_000)] };
    // Small: the best level alone.
    assert_eq!(trade_quote(TradeSide::Sell, 500_000, &top, 0), Some((59_990 * USD, trade_get(TradeSide::Sell, 500_000, 59_990 * USD, 0).unwrap())));
    let (price, get) = trade_quote(TradeSide::Buy, 300 * USD, &top, 0).unwrap();
    assert_eq!((price, get), (60_010 * USD, trade_get(TradeSide::Buy, 300 * USD, 60_010 * USD, 0).unwrap()));
    // Through both levels: the average, worse than the best, rounded against the maker's hedge.
    let (sell, _) = trade_quote(TradeSide::Sell, 1_500_000, &top, 0).unwrap();
    assert_eq!(sell, (59_990 * USD + 59_900 * USD / 2) * 2 / 3, "a third at the second level");
    let (buy, got) = trade_quote(TradeSide::Buy, 900 * USD, &top, 50).unwrap();
    assert!(buy > 60_010 * USD && buy < 60_100 * USD, "{buy}");
    assert_eq!(got, trade_get(TradeSide::Buy, 900 * USD, buy, 50).unwrap(), "made at the walked price, with the spread");
    // What the maker's own check then sees: it covers the hedge walked for what the taker gets.
    let hedge = top.walk(true, got).unwrap();
    assert_eq!(check_trade_price(TradeSide::Buy, 900 * USD, &TradeSigned { get: Units(got), price: Units(buy), at: NOW_MS, ..Default::default() }, 50, hedge, 0, NOW_MS), Ok(()));
    // More than the top levels hold: no price.
    assert_eq!(trade_quote(TradeSide::Sell, 2_000_001, &top, 0), None);
    assert_eq!(trade_quote(TradeSide::Buy, 2_000 * USD, &top, 0), None);
}

#[test]
fn a_confidential_taproot_address_of_testnet_is_a_plausible_address_both_ways() {
    // 121 characters: once refused as longer than any address, which stopped every trade on testnet.
    let testnet = "tlq1pqvd5qf9vjghhl6cd5v2t5yp6rxj9r7e8q3lxttjtt9zfvmykjk8tskcf060v44lx2gzrmpu9zad8ad400ncvuq58st3s7anpuqvpugyaaj8fe0wqwa26";
    assert_eq!(testnet.len(), 121);
    let ready = TradeReady { pay_to: testnet.into(), change_to: testnet.into(), ..ready() };
    assert_eq!(check_trade_ready(&prepare(), &ready, NOW), Ok(()), "the maker's addresses, at the page");
    assert_eq!(check_trade_signed(&TradeSigned { to: testnet.into(), ..signed(1, MID, NOW_MS) }), Ok(()), "the taker's, at the maker");
    assert!(check_trade_signed(&TradeSigned { to: "x".repeat(129), ..signed(1, MID, NOW_MS) }).is_err(), "still bounded");
}

#[test]
fn a_trade_offer_offers_no_more_than_the_makers_coins_pay() {
    const USD: u64 = 100_000_000;
    let mid = 60_000 * USD;
    // 59.37 L-USDt can pay a sale of about 0.000970 L-BTC at a 0.5% spread, with the 2% margin: not 0.002.
    let sell = trade_capacity(TradeSide::Sell, 5_937_206_650, 225_463, mid, 50, 204);
    assert!((96_000..98_000).contains(&sell), "{sell}");
    let get = trade_get(TradeSide::Sell, sell, mid, 50).unwrap();
    assert!(get + get / 50 <= 5_937_206_650, "what it pays, and the margin held, fit what it has");
    // 225,463 sats can pay a buy of about 131 L-USDt.
    let buy = trade_capacity(TradeSide::Buy, 0, 225_463, mid, 50, 204);
    let got = trade_get(TradeSide::Buy, buy, mid, 50).unwrap();
    assert!(got + got / 50 + 204 <= 225_463 && buy > 130 * USD, "{buy}");
    // No L-BTC for the fee: nothing either way.
    assert_eq!(trade_capacity(TradeSide::Sell, 5_937_206_650, 100, mid, 50, 204), 0);
    assert_eq!(trade_capacity(TradeSide::Buy, 0, 0, mid, 50, 204), 0);
}
