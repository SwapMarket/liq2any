//! The trade messages (docs/lbtc.md): their wire form, the taker's check of a quote, and the trade offer, kept apart from the swap
//! offer so clients that don't trade never see it.

use liq2any_rfq::messages::*;
use liq2any_rfq::rules::*;
use liq2any_rfq::wrap::*;
use nostr::prelude::*;

const NOW: u64 = 1_793_888_350;
const NET: &str = "testnet";

fn envelope(body: Body) -> Envelope {
    Envelope { v: VERSION, id: hex(&[7; 32]), network: NET.into(), sent_at: NOW, body }
}

fn coin(n: u8) -> TradeCoin {
    TradeCoin { txid: hex(&[n; 32]), vout: 1, asset: hex(&[0x6f; 32]), value: Units(2_000_000), asset_bf: hex(&[1; 32]), value_bf: hex(&[2; 32]) }
}

fn request() -> TradeRequest {
    TradeRequest { side: TradeSide::Buy, give: Units(100_000_000_000) }
}

// 1,000 L-USDt (8 decimals) for 1,640,000 sats of L-BTC, at Bitfinex's 60,804 less the spread.
fn quote() -> TradeQuote {
    TradeQuote {
        give: Units(100_000_000_000),
        get: Units(1_640_000),
        fee: Units(112),
        expiry: NOW + 10,
        reference: Units(6_080_400_000_000),
        coins: vec![coin(3)],
        pay_to: "tlq1qqmakerpay".into(),
        change_to: "tlq1qqmakerchange".into(),
    }
}

#[test]
fn trade_bodies_round_trip_and_refuse_unknown_fields() {
    for body in [
        Body::TradeRequest(request()),
        Body::TradeQuote(quote()),
        Body::TradeSigned(TradeSigned { quote_event: hex(&[9; 32]), tx: "02ab".into() }),
        Body::TradeDone(TradeDone { quote_event: hex(&[9; 32]), txid: hex(&[8; 32]) }),
    ] {
        let e = envelope(body);
        let json = serde_json::to_string(&e).unwrap();
        assert_eq!(serde_json::from_str::<Envelope>(&json).unwrap(), e);
    }
    let json = serde_json::to_value(envelope(Body::TradeRequest(request()))).unwrap();
    assert_eq!(json["type"], "trade-request");
    assert_eq!(json["body"]["side"], "buy");
    assert_eq!(json["body"]["give"], "100000000000", "amounts as decimal strings");
    let mut extra = json.clone();
    extra["body"]["price"] = "1".into();
    assert!(serde_json::from_value::<Envelope>(extra).is_err(), "an unknown field is refused");
    let mut side = json;
    side["body"]["side"] = "short".into();
    assert!(serde_json::from_value::<Envelope>(side).is_err(), "only buy or sell");
}

#[test]
fn the_taker_checks_every_field_of_a_quote() {
    check_trade_quote(&request(), &quote(), NOW).unwrap();
    let refused = |q: TradeQuote| check_trade_quote(&request(), &q, NOW).unwrap_err();
    assert_eq!(refused(TradeQuote { expiry: NOW - 1, ..quote() }), Refused::QuoteExpired);
    assert!(matches!(refused(TradeQuote { expiry: NOW + MAX_TRADE_QUOTE_SECS + 1, ..quote() }), Refused::Malformed(_)), "valid too long");
    assert_eq!(refused(TradeQuote { give: Units(1), ..quote() }), Refused::BadAmounts, "a quote for another amount");
    assert_eq!(refused(TradeQuote { get: Units(0), ..quote() }), Refused::BadAmounts);
    assert_eq!(refused(TradeQuote { reference: Units(0), ..quote() }), Refused::BadAmounts);
    assert!(matches!(refused(TradeQuote { fee: Units(0), ..quote() }), Refused::Malformed(_)));
    assert!(matches!(refused(TradeQuote { fee: Units(MAX_TRADE_FEE + 1), ..quote() }), Refused::Malformed(_)));
    assert!(matches!(refused(TradeQuote { coins: vec![], ..quote() }), Refused::Malformed(_)));
    assert!(matches!(refused(TradeQuote { coins: (0..=MAX_TRADE_COINS as u8).map(coin).collect(), ..quote() }), Refused::Malformed(_)));
    assert!(matches!(refused(TradeQuote { coins: vec![coin(3), coin(3)], ..quote() }), Refused::Malformed(_)), "a coin twice");
    for bad in [
        TradeCoin { txid: "ab".into(), ..coin(3) },
        TradeCoin { asset: hex(&[0x6f; 31]), ..coin(3) },
        TradeCoin { asset_bf: "XY".repeat(32), ..coin(3) },
        TradeCoin { value_bf: hex(&[2; 33]), ..coin(3) },
        TradeCoin { value: Units(0), ..coin(3) },
    ] {
        assert!(matches!(refused(TradeQuote { coins: vec![bad], ..quote() }), Refused::Malformed(_)));
    }
    assert!(matches!(refused(TradeQuote { pay_to: String::new(), ..quote() }), Refused::Malformed(_)));
    assert!(matches!(refused(TradeQuote { change_to: "tlq1 <script>".into(), ..quote() }), Refused::Malformed(_)));
}

#[test]
fn a_trade_offer_is_its_own_event_and_neither_reader_takes_the_other() {
    let maker = Keys::generate();
    let side = |side, min, max| TradeSideOffer { side, min: Units(min), max: Units(max), available: Units(max), spread_bps: 25 };
    let offer = TradeOffer { v: VERSION, network: NET.into(), sides: vec![side(TradeSide::Buy, 1_000_000, 100_000_000_000), side(TradeSide::Sell, 10_000, 1_640_000)], relays: vec![] };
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
