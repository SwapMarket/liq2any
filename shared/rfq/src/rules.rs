//! What each side must check. Pure functions, so every rule can be tested without a relay. From liq2sol's, with pairs of
//! chains and Polygon's fields (docs/design.md section 5).

use crate::messages::*;

/// How far a message's `sent_at` may be from our clock. NIP-59 randomizes the outer timestamps, so this is the only
/// freshness signal, and it is inside the encrypted payload.
pub const MAX_CLOCK_SKEW_SECS: u64 = 120;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refused {
    WrongVersion,
    WrongNetwork,
    BadId,
    Stale,
    UnexpectedMessage,
    UnknownNegotiation,
    QuoteExpired,
    /// The accept names a quote we didn't send, or the terms name an accept we didn't send.
    WrongReference,
    Malformed(&'static str),
    OutOfLimits,
    NotMultipleOf100,
    /// We wouldn't receive what was agreed, or would pay more.
    BadAmounts,
    BadLockHeight,
    /// A Polygon window outside what the taker accepts.
    BadWindow,
    /// The escrow, token or chain isn't the one pinned for this network.
    WrongContract,
    WrongAsset,
    WrongTemplate,
    /// A direction with no Liquid side, or one this maker doesn't fill.
    WrongPair,
    DuplicateHash,
    RateLimited,
    /// A quote paying less than the maker's own offer says it would, for that size.
    WorseThanOffered,
}

/// Checks every message needs, on either side.
pub fn check_envelope(e: &Envelope, network: &str, now: u64) -> Result<(), Refused> {
    if e.v != VERSION {
        return Err(Refused::WrongVersion);
    }
    if e.network != network {
        return Err(Refused::WrongNetwork);
    }
    if hex32(&e.id).is_none() {
        return Err(Refused::BadId);
    }
    if e.sent_at.abs_diff(now) > MAX_CLOCK_SKEW_SECS {
        return Err(Refused::Stale);
    }
    Ok(())
}

/// What a maker offers in one direction, in USDT0 base units.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairRules {
    pub pair: Pair,
    pub min: u64,
    pub max: u64,
    /// What the maker can pay right now, less what open swaps are counting on.
    pub available: u64,
    pub prices: Vec<PriceTier>,
    /// The Liquid lock height, this many blocks ahead of acceptance.
    pub lock_blocks: u32,
    /// L→P: how long the maker's Polygon lock runs. P→L: the least the taker's lock must leave on both clocks.
    pub polygon_window_secs: u64,
    /// L→P: the POL the maker's lock forwards. Zero for P→L.
    pub gas_drop: u128,
}

/// The maker's pricing and limits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MakerRules {
    pub network: String,
    pub pairs: Vec<PairRules>,
    pub quote_secs: u64,
    pub taker_lock_window: u32,
}

impl MakerRules {
    pub fn pair(&self, pair: Pair) -> Option<&PairRules> {
        self.pairs.iter().find(|p| p.pair == pair)
    }
}

/// (send, receive) for a request, always rounding in the maker's favour. `None` if it can't be priced.
pub fn price(request: &Request, bps: u32) -> Option<(u64, u64)> {
    let amount = u128::from(request.amount.0);
    let keep = 10_000u128.checked_sub(u128::from(bps)).filter(|k| *k > 0)?;
    let (send, receive) = match request.amount_side {
        // Sending `amount`: the taker receives it less the spread, rounded down.
        AmountSide::Send => (amount, amount.checked_mul(keep)? / 10_000),
        // Receiving `amount`: the taker sends it plus the spread, rounded up.
        AmountSide::Receive => (amount.checked_mul(10_000)?.div_ceil(keep), amount),
    };
    if send == 0 || receive == 0 {
        return None;
    }
    Some((u64::try_from(send).ok()?, u64::try_from(receive).ok()?))
}

pub const MAX_PRICE_TIERS: usize = 16;
pub const MAX_PAIRS: usize = 8;

/// Whether a list of prices can be used: steps in rising order, each a possible spread, and covering every size up to `max`.
pub fn prices_ok(tiers: &[PriceTier], max: u64) -> bool {
    !tiers.is_empty()
        && tiers.len() <= MAX_PRICE_TIERS
        && tiers.iter().all(|t| t.bps < 10_000)
        && tiers.windows(2).all(|w| w[0].up_to < w[1].up_to)
        && tiers.last().is_some_and(|t| t.up_to.0 >= max)
}

/// Whether an offer's pairs can be used: valid directions, each listed once, with usable prices and limits.
pub fn pairs_ok(pairs: &[PairOffer]) -> bool {
    !pairs.is_empty()
        && pairs.len() <= MAX_PAIRS
        && pairs.iter().all(|p| p.pair().is_valid() && p.min <= p.max && prices_ok(&p.prices, p.max.0))
        && pairs.iter().enumerate().all(|(i, p)| pairs[..i].iter().all(|q| q.pair() != p.pair()))
}

/// The spread for this request: the first tier covering what the taker would send.
pub fn bps_for(tiers: &[PriceTier], request: &Request) -> Option<u32> {
    tiers.iter().find(|t| price(request, t.bps).is_some_and(|(send, _)| send <= t.up_to.0)).map(|t| t.bps)
}

/// The maker's answer to a request.
pub fn make_quote(r: &MakerRules, request: &Request, now: u64) -> Result<Quote, Refused> {
    let pair = request.pair();
    if !pair.is_valid() {
        return Err(Refused::WrongPair);
    }
    let p = r.pair(pair).ok_or(Refused::WrongPair)?;
    let bps = bps_for(&p.prices, request).ok_or(Refused::OutOfLimits)?;
    let (send, receive) = price(request, bps).ok_or(Refused::OutOfLimits)?;
    // The minimum is what the taker sends, so an order of exactly the minimum fills (liq2sol's user decision, 2026-11-18). The
    // maximum and the mainnet cap still hold for both sides.
    if send.max(receive) > p.max || send < p.min {
        return Err(Refused::OutOfLimits);
    }
    if send.checked_mul(100).is_none() || receive.checked_mul(100).is_none() {
        return Err(Refused::OutOfLimits);
    }
    // The maker pays `receive`. A quote it can't fill would tie up the taker's funds until a refund.
    if receive > p.available {
        return Err(Refused::OutOfLimits);
    }
    let gas_drop = if pair.taker_pays_liquid() { p.gas_drop } else { 0 };
    Ok(Quote {
        send: Units(send),
        receive: Units(receive),
        quote_expiry: now + r.quote_secs,
        taker_lock_window: r.taker_lock_window,
        gas_drop: Wei(gas_drop),
    })
}

/// An accept the maker has checked, with its fields decoded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckedAccept {
    pub lock_point: [u8; 33],
    pub taker_key: [u8; 33],
    pub blinding_key: [u8; 32],
    pub taker_polygon: String,
    pub gas_to: Option<String>,
}

/// `0x` and 40 hex digits. The checksum, when there is one, is checked where the address is used.
pub fn plausible_evm(s: &str) -> bool {
    s.len() == 42 && s.starts_with("0x") && s[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

/// The zero address, which can't receive and must never be a party.
fn is_zero(s: &str) -> bool {
    s[2..].bytes().all(|b| b == b'0')
}

/// The maker's check of an accept. It must also refuse any point it has ever seen, in its store.
pub fn check_accept(accept: &Accept, quote: &Quote, quote_rumor_id: &str, now: u64) -> Result<CheckedAccept, Refused> {
    if accept.quote_event != quote_rumor_id {
        return Err(Refused::WrongReference);
    }
    if now > quote.quote_expiry {
        return Err(Refused::QuoteExpired);
    }
    let lock_point = hex33(&accept.lock_point).ok_or(Refused::Malformed("lock_point"))?;
    let taker_key = hex33(&accept.taker_key).ok_or(Refused::Malformed("taker_key"))?;
    let blinding_key = hex32(&accept.blinding_key).ok_or(Refused::Malformed("blinding_key"))?;
    if !plausible_evm(&accept.taker_polygon) || is_zero(&accept.taker_polygon) {
        return Err(Refused::Malformed("taker_polygon"));
    }
    // A gas drop needs somewhere to go, and there is none to direct without one.
    match (&accept.gas_to, quote.gas_drop.0) {
        (Some(to), drop) if drop > 0 && plausible_evm(to) && !is_zero(to) => {}
        (None, 0) => {}
        _ => return Err(Refused::Malformed("gas_to")),
    }
    Ok(CheckedAccept {
        lock_point,
        taker_key,
        blinding_key,
        taker_polygon: accept.taker_polygon.clone(),
        gas_to: accept.gas_to.clone(),
    })
}

/// What a taker holds to, pinned per network in the released code. Nothing here comes from the maker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TakerRules {
    pub network: String,
    pub usdt_asset: String,
    pub chain_id: u64,
    /// Lowercase, so a checksummed spelling still matches.
    pub escrow: String,
    pub token: String,
    pub template_version: u32,
    /// L→P: the taker's funds are locked until this far ahead. Near enough not to tie them up, far enough for the swap.
    pub l2p_min_blocks: u32,
    pub l2p_max_blocks: u32,
    /// P→L: how long the taker has to claim on Liquid.
    pub p2l_min_blocks: u32,
    pub p2l_max_blocks: u32,
    /// L→P: the maker's Polygon lock must give the taker at least this long to claim, and no more than the most.
    pub l2p_min_window_secs: u64,
    pub l2p_max_window_secs: u64,
    /// P→L: the most the maker may ask the taker's lock to leave, which sets how long the taker's own funds are tied up.
    pub p2l_max_window_secs: u64,
    /// The worst spread the taker accepts, in basis points.
    pub max_spread_bps: u32,
}

/// The taker's check of a quote against what it asked for.
pub fn check_quote(r: &TakerRules, request: &Request, quote: &Quote, now: u64) -> Result<(), Refused> {
    if now > quote.quote_expiry {
        return Err(Refused::QuoteExpired);
    }
    let (send, receive) = (quote.send.0, quote.receive.0);
    let asked = match request.amount_side {
        AmountSide::Send => send == request.amount.0,
        AmountSide::Receive => receive == request.amount.0,
    };
    if !asked || receive == 0 || receive > send {
        return Err(Refused::BadAmounts);
    }
    // Spread = (send - receive) / send, compared without division.
    let lost = u128::from(send - receive) * 10_000;
    if lost > u128::from(send) * u128::from(r.max_spread_bps) {
        return Err(Refused::BadAmounts);
    }
    if !request.pair().taker_pays_liquid() && quote.gas_drop.0 != 0 {
        return Err(Refused::BadAmounts);
    }
    Ok(())
}

/// The taker's check of a quote against the maker's published prices for this direction: it must pay at least what `make_quote`
/// gives at those prices, for what the taker sends. A maker that advertises one spread and quotes a worse one is refused, even
/// within the taker's own limit (the user's decision, 2026-12-08).
pub fn check_quote_offered(prices: &[PriceTier], request: &Request, quote: &Quote) -> Result<(), Refused> {
    let bps = bps_for(prices, request).ok_or(Refused::WorseThanOffered)?;
    let (_, receive) = price(request, bps).ok_or(Refused::WorseThanOffered)?;
    if quote.receive.0 < receive {
        return Err(Refused::WorseThanOffered);
    }
    Ok(())
}

/// The taker's last check before funding. `tip` is from the taker's own chain view.
pub fn check_terms(
    r: &TakerRules,
    pair: Pair,
    quote: &Quote,
    accept_rumor_id: &str,
    terms: &MakerTerms,
    tip: u32,
) -> Result<(), Refused> {
    if !pair.is_valid() {
        return Err(Refused::WrongPair);
    }
    if terms.accept_event != accept_rumor_id {
        return Err(Refused::WrongReference);
    }
    if terms.chain_id != r.chain_id
        || !terms.escrow.eq_ignore_ascii_case(&r.escrow)
        || !terms.token.eq_ignore_ascii_case(&r.token)
    {
        return Err(Refused::WrongContract);
    }
    if terms.usdt_asset != r.usdt_asset {
        return Err(Refused::WrongAsset);
    }
    if terms.template_version != r.template_version {
        return Err(Refused::WrongTemplate);
    }
    let (send, receive) = (quote.send.0, quote.receive.0);
    let (liquid, polygon) = if pair.taker_pays_liquid() {
        // The taker pays Liquid and receives Polygon.
        (send.checked_mul(100), receive)
    } else {
        // The taker pays Polygon and receives Liquid.
        (receive.checked_mul(100), send)
    };
    if Some(terms.liquid_amount.0) != liquid || terms.polygon_amount.0 != polygon || terms.gas_drop != quote.gas_drop {
        return Err(Refused::BadAmounts);
    }
    if !terms.liquid_amount.0.is_multiple_of(100) {
        return Err(Refused::NotMultipleOf100);
    }
    let blocks = terms.lock_height.saturating_sub(tip);
    let (min, max) =
        if pair.taker_pays_liquid() { (r.l2p_min_blocks, r.l2p_max_blocks) } else { (r.p2l_min_blocks, r.p2l_max_blocks) };
    if blocks < min || blocks > max {
        return Err(Refused::BadLockHeight);
    }
    let window_ok = if pair.taker_pays_liquid() {
        (r.l2p_min_window_secs..=r.l2p_max_window_secs).contains(&terms.polygon_window_secs)
    } else {
        terms.polygon_window_secs <= r.p2l_max_window_secs
    };
    if !window_ok {
        return Err(Refused::BadWindow);
    }
    if hex33(&terms.maker_key).is_none() || !plausible_evm(&terms.maker_polygon) || is_zero(&terms.maker_polygon) {
        return Err(Refused::Malformed("maker keys"));
    }
    Ok(())
}

/// Per-sender rate limiting. Sender keys are free, so this only raises the cost: the maker's caps are the real bound.
#[derive(Debug, Default)]
pub struct RateLimit {
    hits: std::collections::HashMap<String, Vec<u64>>,
}

impl RateLimit {
    /// Allow at most `max` per `window` seconds for this sender. Also caps how many senders are remembered.
    pub fn allow(&mut self, sender: &str, now: u64, window: u64, max: usize) -> bool {
        const MAX_SENDERS: usize = 10_000;
        if self.hits.len() >= MAX_SENDERS && !self.hits.contains_key(sender) {
            self.hits.retain(|_, times| times.iter().any(|t| now.saturating_sub(*t) < window));
            if self.hits.len() >= MAX_SENDERS {
                return false;
            }
        }
        let times = self.hits.entry(sender.to_string()).or_default();
        times.retain(|t| now.saturating_sub(*t) < window);
        if times.len() >= max {
            return false;
        }
        times.push(now);
        true
    }
}

// ---- Trades on Liquid (docs/lbtc.md) ----

/// How long a maker's firm offer of its coins for a trade lasts, and so how long they are reserved: a minute at most (the user's
/// decision, 2026-12-01). Long enough to watch the live price and accept, not to tie coins up.
pub const MAX_TRADE_READY_SECS: u64 = 60;
/// How long a maker holds its coins for one firm offer: the page's 30 seconds to confirm it, and Nostr's delays either way. A taker
/// gets one offer; asking again, where a page does, frees the offer it replaces.
pub const TRADE_HOLD_SECS: u64 = 45;
/// The oldest acceptance a maker honours, in milliseconds: Nostr delays messages by seconds, and the taker's cancel follows 15
/// seconds after it signs.
pub const MAX_TRADE_ACCEPT_AGE_MS: u64 = 10_000;
/// The most a maker may name as the trade's fee, in sats. The maker pays it; this only bounds the shape the taker builds.
pub const MAX_TRADE_FEE: u64 = 2_000;
/// The most coins a maker may bring to one trade.
pub const MAX_TRADE_COINS: usize = 8;
/// L-BTC's base units per BTC, and L-USDt's per dollar: both 8 decimals on Liquid.
const COIN: u128 = 100_000_000;

/// What a trade pays the taker, from Bitfinex's `price` (L-USDt base units per BTC; see `trade_quote`) and the maker's spread: a
/// buy gives L-USDt for L-BTC at the price plus the spread, a sell L-BTC for L-USDt at the price less it. Rounded down, so the taker
/// never gets more than the price. The page and the maker run this same function, so they agree to the unit.
pub fn trade_get(side: TradeSide, give: u64, price: u64, spread_bps: u32) -> Option<u64> {
    let (give, mid, bps) = (u128::from(give), u128::from(price), u128::from(spread_bps));
    if mid == 0 || bps >= 10_000 {
        return None;
    }
    let get = match side {
        TradeSide::Buy => give.checked_mul(COIN)?.checked_mul(10_000)? / mid.checked_mul(10_000 + bps)?,
        TradeSide::Sell => give.checked_mul(mid)?.checked_mul(10_000 - bps)? / (COIN * 10_000),
    };
    u64::try_from(get).ok().filter(|g| *g > 0)
}

/// The price a trade of `give` is made at, and what it pays, from Bitfinex's top levels: the bid walked for the L-BTC a seller gives,
/// or the ask walked for the L-BTC a buyer gets, which is what the maker hedges at (the user's decision, 2026-12-02). A buyer's size
/// is known only from the price, so the ask is walked for what its best level alone would buy, and the trade made at that average:
/// one pass, the same on the page and at the maker. `None` if the top levels can't fill it.
pub fn trade_quote(side: TradeSide, give: u64, top: &crate::book::Top, spread_bps: u32) -> Option<(u64, u64)> {
    let price = match side {
        TradeSide::Sell => top.walk(false, give)?,
        TradeSide::Buy => top.walk(true, trade_get(side, give, top.asks.first()?.0, spread_bps)?)?,
    };
    Some((price, trade_get(side, give, price, spread_bps)?))
}

/// A Liquid address's shape only; that it is confidential and of this network is checked where it is parsed. The longest is a
/// confidential taproot address: 121 characters on testnet (`tlq1`), 120 on mainnet (`lq1`), 119 on regtest (`el1`).
/// The most a taker may give on this side, in its own base units, that the maker's free coins can pay at `price`: L-BTC for a buy
/// (less the trade's `fee`, which is the maker's), L-USDt for a sell (with `lbtc` covering the fee). The maker holds 2% over what
/// it pays (the firm offer's margin), so that comes off too. What the trade offer may say is available.
pub fn trade_capacity(side: TradeSide, usdt: u64, lbtc: u64, price: u64, spread_bps: u32, fee: u64) -> u64 {
    let (price, bps) = (u128::from(price), u128::from(spread_bps));
    if price == 0 || bps >= 10_000 || lbtc < fee {
        return 0;
    }
    let max = match side {
        // Paying L-BTC: what it can pay, less the fee and the margin, priced at the ask with the spread.
        TradeSide::Buy => u128::from(lbtc - fee) * 50 / 51 * price * (10_000 + bps) / (COIN * 10_000),
        // Paying L-USDt: what it can pay, less the margin, as L-BTC at the bid less the spread.
        TradeSide::Sell => u128::from(usdt) * 50 / 51 * COIN * 10_000 / (price * (10_000 - bps)),
    };
    u64::try_from(max).unwrap_or(u64::MAX)
}

fn plausible_address(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// The taker's check of the maker's coins for a trade, before building anything. That the secrets open the coins on chain, and
/// that the addresses are confidential and of this network, are checked where those are read (`trade::secrets_open`, address
/// parsing).
pub fn check_trade_ready(prepare: &TradePrepare, ready: &TradeReady, now: u64) -> Result<(), Refused> {
    if now > ready.valid_until {
        return Err(Refused::QuoteExpired);
    }
    if ready.valid_until > now + MAX_TRADE_READY_SECS {
        return Err(Refused::Malformed("coins offered too long"));
    }
    if ready.give != prepare.give {
        return Err(Refused::BadAmounts);
    }
    if ready.fee.0 == 0 || ready.fee.0 > MAX_TRADE_FEE {
        return Err(Refused::Malformed("the trade's fee"));
    }
    if ready.coins.is_empty() || ready.coins.len() > MAX_TRADE_COINS {
        return Err(Refused::Malformed("the maker's coins"));
    }
    coins_ok(&ready.coins).ok_or(Refused::Malformed("a maker's coin"))?;
    if !plausible_address(&ready.pay_to) || !plausible_address(&ready.change_to) {
        return Err(Refused::Malformed("a maker's address"));
    }
    Ok(())
}

/// Each coin well formed, and none named twice.
fn coins_ok(coins: &[TradeCoin]) -> Option<()> {
    for c in coins {
        if hex32(&c.txid).is_none() || hex32(&c.asset).is_none() || hex32(&c.asset_bf).is_none() || hex32(&c.value_bf).is_none() || c.value.0 == 0 {
            return None;
        }
    }
    let mut outpoints: Vec<(&str, u32)> = coins.iter().map(|c| (c.txid.as_str(), c.vout)).collect();
    outpoints.sort();
    outpoints.dedup();
    (outpoints.len() == coins.len()).then_some(())
}

/// The maker's check of a signed trade's shape, before reading anything on chain: a seed, the taker's coins (as many as a maker
/// may bring), one Schnorr signature for each, an address and a txid.
pub fn check_trade_signed(signed: &TradeSigned) -> Result<(), Refused> {
    if hex32(&signed.seed).is_none() || hex32(&signed.txid).is_none() || hex32(&signed.ready_event).is_none() {
        return Err(Refused::Malformed("the trade's seed or ids"));
    }
    if signed.coins.is_empty() || signed.coins.len() > MAX_TRADE_COINS || coins_ok(&signed.coins).is_none() {
        return Err(Refused::Malformed("the taker's coins"));
    }
    let sig_ok = |s: &String| matches!(s.len(), 128 | 130) && s.bytes().all(|b| b.is_ascii_hexdigit());
    if signed.signatures.len() != signed.coins.len() || !signed.signatures.iter().all(sig_ok) {
        return Err(Refused::Malformed("the taker's signatures"));
    }
    if !plausible_address(&signed.to) {
        return Err(Refused::Malformed("the taker's address"));
    }
    Ok(())
}

/// The maker's check of the price a taker accepted at, before it signs (the user's decision, 2026-12-01). `hedge` is the price the
/// maker could hedge at the acceptance's `at`, from its own record of Bitfinex's book: the ask walked for the size when the taker
/// buys L-BTC (the maker buys it back), the bid when the taker sells (the maker sells it on), in L-USDt base units per BTC.
/// `tolerance_bps`, the maker's own setting, is how far the trade may fall short of that hedge. Within those, and no older than
/// `MAX_TRADE_ACCEPT_AGE_MS`, the maker must settle and hedge at once: declining then is the abandonment the page records.
pub fn check_trade_price(side: TradeSide, give: u64, signed: &TradeSigned, spread_bps: u32, hedge: u64, tolerance_bps: u32, now_ms: u64) -> Result<(), Refused> {
    if signed.at > now_ms + MAX_CLOCK_SKEW_SECS * 1_000 || now_ms > signed.at + MAX_TRADE_ACCEPT_AGE_MS {
        return Err(Refused::Stale);
    }
    // The taker's own arithmetic, at the mid it saw: it must be what it signed for.
    if trade_get(side, give, signed.price.0, spread_bps) != Some(signed.get.0) {
        return Err(Refused::BadAmounts);
    }
    let (give, get, hedge, tol) = (u128::from(give), u128::from(signed.get.0), u128::from(hedge), u128::from(tolerance_bps));
    if hedge == 0 || tol >= 10_000 {
        return Err(Refused::BadAmounts);
    }
    let covered = match side {
        // The maker receives `give` L-USDt and buys back `get` sats at the ask: give >= get * ask * (1 - tol).
        TradeSide::Buy => give * COIN * 10_000 >= get * hedge * (10_000 - tol),
        // The maker pays `get` L-USDt and sells the `give` sats at the bid: get <= give * bid * (1 + tol).
        TradeSide::Sell => get * COIN * 10_000 <= give * hedge * (10_000 + tol),
    };
    covered.then_some(()).ok_or(Refused::BadAmounts)
}

/// A trade offer's sides: each at most once, with sensible limits.
pub fn trade_sides_ok(sides: &[TradeSideOffer]) -> bool {
    let mut seen = vec![];
    sides.iter().all(|s| {
        let fresh = !seen.contains(&s.side);
        seen.push(s.side);
        fresh && s.min.0 > 0 && s.min <= s.max && s.spread_bps <= 1_000
    })
}
