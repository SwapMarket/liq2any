//! The maker's side of RFQ. Everything arriving here is attacker-reachable, so it is parsed strictly, rate limited, and
//! can only register a swap or take part in its signing session: no message moves funds, and the engine and signer still
//! check every lock on-chain and every signature share.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use liq2any_chain::esplora::Esplora;
use liq2any_chain::evm::{from_hex, Address as EvmAddress};
use liq2any_chain::liquid::usdt;
use liq2any_chain::polygon::{self, lock_id, Rpc as PolygonRpc, State as LockState};
use liq2any_maker_core::engine::{self, Terms};
use liq2any_maker_core::store::Store;
use liq2any_maker_core::LockPoint;
use liq2any_rfq::messages::*;
use liq2any_rfq::relay::{Relay, RelayEvent};
use liq2any_rfq::rules::{self, MakerRules, PairRules, RateLimit};
use liq2any_rfq::wrap;
use liq2any_maker_core::policy::Refusal;
use liq2any_signer::{Call, Client, Reply, SwapTerms};
use nostr::prelude::*;
use serde::{Deserialize, Serialize};

use crate::{accept, lock_address, Details};

/// One direction the maker offers, in USDT0 base units.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PairConfig {
    pub from: Chain,
    pub to: Chain,
    pub min: u64,
    pub max: u64,
    /// What we charge, by size. `[{"up_to":"5000000","bps":30},{"up_to":"25000000","bps":40}]` charges 30 bps on swaps up to
    /// 5 USDT, and 40 above. The last step must reach `max`.
    pub prices: Vec<PriceTier>,
    /// The Liquid lock height, this many blocks ahead of acceptance.
    pub lock_blocks: u32,
    /// L→P only: the POL our lock forwards to the taker's `gas_to`, in wei, as a decimal string. At most the engine's
    /// `max_gas_drop`. With `gas_drop_auto`, the most a drop may be.
    #[serde(default)]
    pub gas_drop: Wei,
    /// L→P only: size each quote's drop to what the taker's claim costs at Polygon's gas price now, half again for the time until
    /// it is sent, and at most `gas_drop`. The page claims with the drop (docs/design.md section 3.2.1), so it needs no more.
    #[serde(default)]
    pub gas_drop_auto: bool,
}

/// What a taker's claim costs in gas: 110–128k measured on Amoy, 119k on mainnet (2026-11-29), rounded up. The page judges a quote's
/// drop by 135,000 at the gas price then (CLAIM_GAS_FOR_QUOTE in client/site/js/swap.js); half again on this stays above that.
pub const CLAIM_GAS: u128 = 130_000;

/// A drop sized to the claim at this base and priority fee, half again for the price to rise before the claim is sent, rounded up to
/// a millionth of a POL, and at most `cap`.
pub fn sized_gas_drop(cap: u128, base_fee: u128, priority_fee: u128) -> u128 {
    let wanted = CLAIM_GAS.saturating_mul(base_fee.saturating_add(priority_fee)).saturating_mul(3) / 2;
    let step = 1_000_000_000_000;
    wanted.div_ceil(step).saturating_mul(step).min(cap)
}

impl PairConfig {
    pub fn pair(&self) -> Pair {
        Pair { from: self.from, to: self.to }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RfqConfig {
    /// The maker's identity. Not a funds key: losing it costs reputation, not money.
    pub nostr_key: PathBuf,
    pub relays: Vec<String>,
    pub network: String,
    pub pairs: Vec<PairConfig>,
    /// The most to admit to in an offer, for a maker who doesn't want to show its full capacity. It also limits what is quoted.
    #[serde(default)]
    pub show_available_up_to: Option<u64>,
    pub quote_secs: u64,
    pub offer_every_secs: u64,
    pub offer_ttl_secs: u64,
    pub max_requests_per_sender: usize,
    pub max_requests_per_window: usize,
    pub window_secs: u64,
    pub max_negotiations: usize,
    /// Trades of L-BTC against L-USDt (docs/lbtc.md). Off unless set; the signer must have trading on too.
    #[serde(default)]
    pub trade: Option<TradeRfqConfig>,
}

/// The daemon's part of trades: the smallest and largest it takes per side, in base units of what the taker gives (L-USDt for a
/// buy, sats for a sell), and the operator's hedge command. The signer checks every trade itself, prices included.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TradeRfqConfig {
    pub buy_min: u64,
    pub buy_max: u64,
    pub sell_min: u64,
    pub sell_max: u64,
    /// Run at once when a trade is in the mempool, with its side ("buy" or "sell", the taker's), what the taker gave, what it got,
    /// and the txid: the operator's hedge. Bitfinex's keys stay with that command, never in the daemon.
    #[serde(default)]
    pub hedge_command: Option<PathBuf>,
    /// Run after each reading of our balances (every two minutes, and at once after a trade or swap) with four numbers: our free
    /// L-BTC in sats and L-USDt in base units, as firm offers count them, then all we hold of each on Liquid. For whatever keeps
    /// our inventory topped up or counts it in its books (`deploy/inventory.sh`).
    #[serde(default)]
    pub inventory_command: Option<PathBuf>,
}

impl RfqConfig {
    pub fn pairs(&self) -> &[PairConfig] {
        &self.pairs
    }
}

/// Why a pair list can't be used, or `None`. The engine's limits come first, because they bind every swap.
pub(crate) fn pairs_problem(pairs: &[PairConfig], engine: &engine::Config) -> Option<String> {
    let offered: Vec<PairOffer> = pairs
        .iter()
        .map(|p| PairOffer {
            from: p.from,
            to: p.to,
            min: Units(p.min),
            max: Units(p.max),
            available: Units(0),
            prices: p.prices.clone(),
        })
        .collect();
    if !rules::pairs_ok(&offered) {
        return Some("each pair must be Liquid to Polygon or back, listed once, with prices that rise in steps and reach its max".into());
    }
    for p in pairs {
        if p.max > engine.max_per_swap {
            return Some(format!("{:?}: max is above the engine's max_per_swap", p.pair()));
        }
        if p.pair().taker_pays_liquid() && p.gas_drop.0 > engine.max_gas_drop {
            return Some(format!("{:?}: the gas drop is above the engine's max_gas_drop", p.pair()));
        }
        if !p.pair().taker_pays_liquid() && (p.gas_drop.0 != 0 || p.gas_drop_auto) {
            return Some(format!("{:?}: only L→P has a gas drop", p.pair()));
        }
        if p.gas_drop_auto && p.gas_drop.0 == 0 {
            return Some(format!("{:?}: gas_drop_auto needs gas_drop, the most a drop may be", p.pair()));
        }
    }
    None
}

fn direction_of(pair: Pair) -> engine::Direction {
    if pair.taker_pays_liquid() {
        engine::Direction::L2P
    } else {
        engine::Direction::P2L
    }
}

struct Negotiation {
    sender: PublicKey,
    pair: Pair,
    quote: Quote,
    quote_rumor_id: String,
    answered: Option<(String, Event)>,
}

pub struct Handler {
    cfg: RfqConfig,
    keys: Keys,
    store: Store,
    chain: Esplora,
    signer: Client,
    me: EvmAddress,
    fee_coin_sats: u64,
    engine: engine::Config,
    rate: RateLimit,
    negotiations: HashMap<String, Negotiation>,
    seen_events: HashSet<String>,
    recent: Vec<u64>,
    /// (Polygon, Liquid) that we hold, in USDT0 base units.
    balances: Arc<Mutex<(u64, u64)>>,
    polygon: PolygonRpc,
    second_polygon: Option<PolygonRpc>,
    ids: polygon::Ids,
    /// Polygon's (base, priority) fee, and when it was read, for `gas_drop_auto`.
    fees: Option<((u128, u128), u64)>,
    /// Firm trade offers sent, by the rumor id of the `TradeReady`.
    trades: HashMap<String, HeldTrade>,
    /// Set when a swap is accepted or a trade goes out: balances are read again at once, and the offers republished with them,
    /// rather than at the next reading (the user's decision, 2026-12-02).
    refresh: Arc<AtomicBool>,
    /// Signed trades whose broadcast failed, by the signer's id: when first failed and when last tried. The signer frees one once
    /// the chain shows it can never confirm (audit C-1, 2026-12-03).
    dead_trades: Vec<(String, u64, u64)>,
}

/// A firm trade offer we sent: who asked, which way, the signer's id for it, and the offer, which the trade is rebuilt from.
#[derive(Clone)]
struct HeldTrade {
    asker: PublicKey,
    side: TradeSide,
    signer_id: String,
    ready: TradeReady,
}

/// How long a fee reading serves quotes: about 15 Polygon blocks.
const FEES_FOR_SECS: u64 = 30;

/// Often enough for an offer, and rarely enough for a public API's rate limit.
const BALANCES_EVERY: Duration = Duration::from_secs(120);
const BALANCES_RETRY: Duration = Duration::from_secs(5);

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Load the identity key, creating it on first use with private permissions.
pub fn load_keys(path: &std::path::Path) -> Result<Keys, String> {
    use std::os::unix::fs::PermissionsExt;
    if !path.exists() {
        let keys = Keys::generate();
        std::fs::write(path, keys.secret_key().to_secret_hex()).map_err(|e| e.to_string())?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    }
    let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    Keys::parse(text.trim()).map_err(|e| e.to_string())
}

impl Handler {
    pub fn new(cfg: RfqConfig, maker: &crate::Config) -> Result<Self, String> {
        // A maker may trade L-BTC alone, with no swap pairs; otherwise the pairs must be sound.
        if !(cfg.pairs.is_empty() && cfg.trade.is_some()) {
            if let Some(problem) = pairs_problem(&cfg.pairs, &maker.engine) {
                return Err(format!("refusing to start: {problem}"));
            }
        }
        let keys = load_keys(&cfg.nostr_key)?;
        let store = Store::open(&maker.db).map_err(|e| e.to_string())?;
        let chain = crate::source(&maker.liquid);
        let mut signer = Client::connect(&maker.signer_socket)?;
        let Reply::Identity { polygon: me, fee_coin_sats, .. } = signer.call(&Call::Identity)? else {
            return Err("unexpected reply from the signer".into());
        };
        Ok(Self {
            cfg,
            keys,
            store,
            chain,
            signer,
            me: EvmAddress::parse(&me)?,
            fee_coin_sats,
            engine: maker.engine.clone(),
            rate: RateLimit::default(),
            negotiations: HashMap::new(),
            seen_events: HashSet::new(),
            recent: vec![],
            balances: Arc::default(),
            polygon: PolygonRpc::new(&maker.polygon.rpc),
            second_polygon: maker.polygon.second_rpc.as_deref().map(PolygonRpc::new),
            // Set by the main loop's start, which runs first and checks the chains.
            ids: polygon::ids(),
            fees: None,
            trades: HashMap::new(),
            refresh: Arc::new(AtomicBool::new(false)),
            dead_trades: vec![],
        })
    }

    /// What we can pay in each direction, less what open swaps are counting on. The balances come from a background reader,
    /// because reading them takes chain calls, and a taker asking for a quote shouldn't wait on that. Nothing read yet, or a
    /// failed read, shows nothing available.
    fn available(&mut self, pair: Pair) -> u64 {
        // Paused by the operator: nothing to offer, so pages route orders elsewhere, while open swaps carry on.
        if self.store.paused().unwrap_or(false) {
            return 0;
        }
        let (polygon, liquid) = self.balances.lock().map_or((0, 0), |b| *b);
        let direction = direction_of(pair);
        let open = self.store.open_swaps().unwrap_or_default();
        let committed: u64 = open
            .iter()
            .filter(|(t, s)| t.direction == direction && *s == engine::State::WatchLock)
            .map(|(t, _)| t.polygon_amount)
            .sum();
        // L→P pays out USDT0, P→L Liquid USDt.
        let have = if direction == engine::Direction::L2P { polygon } else { liquid };
        have.saturating_sub(committed).min(self.cfg.show_available_up_to.unwrap_or(u64::MAX))
    }

    /// L→P: how long our lock runs. P→L: the least the taker's lock must leave when we check it.
    fn window_secs(&self, pair: Pair) -> u64 {
        match direction_of(pair) {
            engine::Direction::L2P => self.engine.l2p_deadline_secs,
            engine::Direction::P2L => self.engine.p2l_gate_secs,
        }
    }

    /// `gas_drop_auto`'s drop, from a fee reading at most `FEES_FOR_SECS` old. Without one, the most allowed, so a taker is never
    /// left short for a failed read.
    fn auto_gas_drop(&mut self, cap: u128) -> u128 {
        let now = now_secs();
        if !self.fees.is_some_and(|(_, at)| now.saturating_sub(at) < FEES_FOR_SECS) {
            match self.polygon.fees() {
                Ok(f) => self.fees = Some((f, now)),
                Err(e) => {
                    eprintln!("gas drop: Polygon's fees unread ({e}), so the drop is the most allowed");
                    return cap;
                }
            }
        }
        let ((base, priority), _) = self.fees.expect("read above");
        sized_gas_drop(cap, base, priority)
    }

    fn rules(&mut self) -> MakerRules {
        let pairs = self.cfg.pairs.clone();
        MakerRules {
            network: self.cfg.network.clone(),
            pairs: pairs
                .iter()
                .map(|p| PairRules {
                    pair: p.pair(),
                    min: p.min,
                    max: p.max,
                    available: self.available(p.pair()),
                    prices: p.prices.clone(),
                    lock_blocks: p.lock_blocks,
                    polygon_window_secs: self.window_secs(p.pair()),
                    gas_drop: if p.gas_drop_auto { self.auto_gas_drop(p.gas_drop.0) } else { p.gas_drop.0 },
                })
                .collect(),
            quote_secs: self.cfg.quote_secs,
            taker_lock_window: self.engine.l2p_fund_window_blocks,
        }
    }

    pub fn offer(&mut self, now: u64) -> Result<Event, String> {
        let pairs = self.cfg.pairs.clone();
        let offer = Offer {
            v: VERSION,
            network: self.cfg.network.clone(),
            template_version: TEMPLATE_VERSION,
            chains: Chains {
                liquid: LiquidInfo {
                    asset: usdt().to_string(),
                    confirmations: self.engine.confirmations,
                    fee_coin_sats: self.fee_coin_sats,
                },
                polygon: PolygonInfo {
                    chain_id: self.ids.chain_id,
                    escrow: self.ids.escrow.checksummed(),
                    token: self.ids.token.checksummed(),
                    max_gas_drop: Wei(pairs.iter().map(|p| p.gas_drop.0).max().unwrap_or(0)),
                },
            },
            pairs: pairs
                .iter()
                .map(|p| PairOffer {
                    from: p.from,
                    to: p.to,
                    min: Units(p.min),
                    max: Units(p.max),
                    available: Units(self.available(p.pair())),
                    prices: p.prices.clone(),
                })
                .collect(),
            relays: self.cfg.relays.clone(),
        };
        wrap::offer_event(&self.keys, &offer, now, self.cfg.offer_ttl_secs).map_err(|e| format!("{e:?}"))
    }

    fn reply(&self, to: &PublicKey, id: &str, body: Body, now: u64) -> Result<(Event, String), String> {
        let envelope =
            Envelope { v: VERSION, id: id.to_string(), network: self.cfg.network.clone(), sent_at: now, body };
        wrap::wrap(&self.keys, to, &envelope, now).map_err(|e| format!("{e:?}"))
    }

    /// Everything else in this file serves this: turn one event into at most one answer.
    pub fn on_event(&mut self, event: &Event, now: u64) -> Option<Event> {
        // The cheapest check first, so a flood of copies costs almost nothing.
        if !self.seen_events.insert(event.id.to_hex()) {
            return None;
        }
        if self.seen_events.len() > 100_000 {
            self.seen_events.clear();
        }
        let got = wrap::unwrap(&self.keys, event).ok()?;
        rules::check_envelope(&got.envelope, &self.cfg.network, now).ok()?;
        let sender = got.sender.to_hex();
        if !self.rate.allow(&sender, now, self.cfg.window_secs, self.cfg.max_requests_per_sender) {
            return None;
        }
        self.recent.retain(|t| now.saturating_sub(*t) < self.cfg.window_secs);
        if self.recent.len() >= self.cfg.max_requests_per_window {
            return None;
        }
        self.recent.push(now);
        let id = got.envelope.id.clone();
        match got.envelope.body {
            Body::RfqRequest(request) => self.on_request(&got.sender, &id, request, now),
            Body::RfqAccept(acc) => self.on_accept(&got.sender, &id, &got.rumor_id, acc, now),
            Body::ClaimAnswer(a) => self.on_claim_answer(&got.sender, &id, a),
            Body::EarlyRefundAsk(a) => self.on_early_refund(&got.sender, &id, a, now),
            Body::ReleaseAsk(a) => self.on_release(&got.sender, &id, a, now),
            Body::CancelAsk(a) => self.on_cancel(&got.sender, &id, a, now),
            Body::SessionOpen(o) => self.on_session_open(&got.sender, &id, o, now),
            Body::TakerShare(s) => self.on_taker_share(&got.sender, &id, s, now),
            // A taker has no business sending these, and a reject has nothing to free up in this version.
            Body::RfqQuote(_)
            | Body::RfqTerms(_)
            | Body::RfqReject(_)
            | Body::ClaimOffer(_)
            | Body::SessionNonce(_)
            | Body::MakerShare(_)
            | Body::EarlyRefundShare(_)
            | Body::Cancelled(_) => None,
            // Trades on Liquid (docs/lbtc.md): not answered by this daemon yet, as a maker that doesn't trade wouldn't.
            Body::TradePrepare(p) => self.on_trade_prepare(&got.sender, &id, p, now),
            Body::TradeSigned(t) => self.on_trade_signed(&got.sender, &id, t, now),
            Body::TradeReady(_) | Body::TradeDone(_) => None,
        }
    }

    // ---- Trades on Liquid (docs/lbtc.md) ----

    /// The trade offer, published beside the swap offer only while the signer trades and its book is live.
    pub fn trade_offer(&mut self, now: u64) -> Option<Event> {
        let t = self.cfg.trade.clone()?;
        self.retry_dead_trades(now);
        let Ok(Reply::TradeTerms { buy_spread_bps, sell_spread_bps, live: true, buy_max, sell_max, .. }) = self.signer.call(&Call::TradeTerms) else {
            return None;
        };
        // No more than our coins can pay now, nor than configured; a side we can't fill even at its least isn't offered.
        let side = |side, min: u64, max: u64, can: u64, spread_bps| {
            let max = max.min(can);
            (max >= min).then_some(TradeSideOffer { side, min: Units(min), max: Units(max), available: Units(max), spread_bps })
        };
        let sides: Vec<TradeSideOffer> = [side(TradeSide::Buy, t.buy_min, t.buy_max, buy_max, buy_spread_bps), side(TradeSide::Sell, t.sell_min, t.sell_max, sell_max, sell_spread_bps)]
            .into_iter()
            .flatten()
            .collect();
        if sides.is_empty() {
            return None;
        }
        let offer = TradeOffer {
            v: VERSION,
            network: self.cfg.network.clone(),
            sides,
            relays: self.cfg.relays.clone(),
        };
        wrap::trade_offer_event(&self.keys, &offer, now, self.cfg.offer_ttl_secs).ok()
    }

    /// Each failed trade, once a minute: the signer frees it once a conflicting spend of one of its coins has confirmed. One that
    /// stays neither confirmed nor freed for a day is left for the operator, loudly.
    fn retry_dead_trades(&mut self, now: u64) {
        let mut keep = vec![];
        for (id, since, tried) in std::mem::take(&mut self.dead_trades) {
            if now < tried + 60 {
                keep.push((id, since, tried));
                continue;
            }
            match self.signer.call(&Call::AbortTrade { id: id.clone() }) {
                Ok(Reply::Held(false)) => {
                    println!("trade {id}: it can never confirm, so its coins are free again");
                    self.refresh.store(true, Ordering::SeqCst);
                }
                _ if now > since + 86_400 => eprintln!("rfq: ATTENTION trade {id} was signed, failed to broadcast and still holds our coins after a day: check it by hand"),
                _ => keep.push((id, since, now)),
            }
        }
        self.dead_trades = keep;
    }

    /// A signed trade declined: said to the taker, and in our log, since the taker's page then waits for nothing.
    fn decline(&self, sender: &PublicKey, id: &str, reason: &str, now: u64) -> Option<Event> {
        eprintln!("rfq: signed trade declined: {reason}");
        self.reject(sender, id, reason, now)
    }

    fn reject(&self, sender: &PublicKey, id: &str, reason: &str, now: u64) -> Option<Event> {
        self.reply(sender, id, Body::RfqReject(Reject { reason: reason.into() }), now).ok().map(|(event, _)| event)
    }

    /// A taker getting ready to trade: the signer holds coins for a firm offer of a minute, and they go back with no price.
    fn on_trade_prepare(&mut self, sender: &PublicKey, id: &str, p: TradePrepare, now: u64) -> Option<Event> {
        let t = self.cfg.trade.clone()?;
        let (min, max) = match p.side {
            TradeSide::Buy => (t.buy_min, t.buy_max),
            TradeSide::Sell => (t.sell_min, t.sell_max),
        };
        if p.give.0 < min || p.give.0 > max {
            return self.reject(sender, id, "outside this maker's trade limits", now);
        }
        if self.store.paused().unwrap_or(false) {
            return self.reject(sender, id, "this maker is paused and takes no new trades for now", now);
        }
        // One firm offer per taker at a time (audit H-1, 2026-12-03): asking again frees its earlier offers' coins first, named in
        // `replaces` or not, so one key can't hold batch after batch of our coins. Only the taker they were made to can.
        let old: Vec<(String, String)> = self.trades.iter().filter(|(_, h)| h.asker == *sender).map(|(r, h)| (r.clone(), h.signer_id.clone())).collect();
        for (rumor, signer_id) in old {
            if matches!(self.signer.call(&Call::ReleaseTrade { id: signer_id }), Ok(Reply::Nothing)) {
                self.trades.remove(&rumor);
                println!("trade offer {rumor} replaced by its taker: its coins are free again");
            }
        }
        let ready = match self.signer.call(&Call::TradeCoins { side: p.side, give: p.give.0 }) {
            Ok(Reply::TradeReady { id: signer_id, coins, pay_to, change_to, fee, valid_until }) => (signer_id, coins, pay_to, change_to, fee, valid_until),
            Ok(Reply::Refused(Refusal::TradeNoBook)) => return self.reject(sender, id, "this maker's price feed is down; no trades now", now),
            other => {
                eprintln!("rfq: trade prepare refused: {other:?}");
                return self.reject(sender, id, "this maker can't trade that amount right now", now);
            }
        };
        let (signer_id, coins, pay_to, change_to, fee, valid_until) = ready;
        let ready = TradeReady { give: p.give, fee: Units(fee), valid_until, coins, change_to, pay_to };
        let (event, rumor) = self.reply(sender, id, Body::TradeReady(ready.clone()), now).ok()?;
        println!(
            "trade offer {} to {}: the taker {}…, {} of our coins held until {}",
            signer_id,
            &sender.to_hex()[..12],
            match p.side {
                TradeSide::Buy => format!("buys L-BTC for {:.8} L-USDt", p.give.0 as f64 / 1e8),
                TradeSide::Sell => format!("sells {:.8} L-BTC", p.give.0 as f64 / 1e8),
            },
            ready.coins.len(),
            ready.valid_until
        );
        self.trades.retain(|_, h| h.ready.valid_until + 600 >= now);
        self.trades.insert(rumor, HeldTrade { asker: *sender, side: p.side, signer_id, ready });
        Some(event)
    }

    /// The taker's irrevocable acceptance: the signer checks it and signs last; we broadcast at once and, as soon as the node takes
    /// it, hedge. Within the signer's checks there is no choice left (the user's decision, 2026-12-01).
    fn on_trade_signed(&mut self, sender: &PublicKey, id: &str, t: TradeSigned, now: u64) -> Option<Event> {
        let Some(held) = self.trades.get(&t.ready_event).cloned() else {
            return self.decline(sender, id, "no firm offer of this maker matches", now);
        };
        if held.asker != *sender {
            return self.decline(sender, id, "no firm offer of this maker matches", now);
        }
        println!("trade offer {}: the taker signed, for {} at Bitfinex's {} ms", held.signer_id, t.get.0, t.at);
        if let Err(e) = rules::check_trade_signed(&t) {
            return self.decline(sender, id, &format!("declined: {e:?}"), now);
        }
        let (side, give) = (held.side, held.ready.give.0);
        // Whatever we build here, the signer checks it pays us the terms before it signs.
        let tx = match self.rebuild_trade(&held, &t) {
            Ok(tx) => tx,
            Err(e) => return self.decline(sender, id, &format!("declined: {e}"), now),
        };
        let call = Call::SignTrade { id: held.signer_id.clone(), tx: simplicityhl::elements::encode::serialize_hex(&tx), get: t.get.0, price: t.price.0, at: t.at };
        let raw = match self.signer.call(&call) {
            Ok(Reply::SignedTrade(raw)) => raw,
            Ok(Reply::Refused(Refusal::TradeNoBook)) => return self.decline(sender, id, "this maker's record of the book has a gap at that moment; not traded", now),
            other => {
                // The detail stays in our log: it would tell a prober about our signer and our book (audit L-2).
                eprintln!("rfq: trade refused by the signer: {other:?}");
                return self.decline(sender, id, "this maker's signer refused the trade", now);
            }
        };
        let tx: simplicityhl::elements::Transaction = match from_hex(&raw).ok().and_then(|b| simplicityhl::elements::encode::deserialize(&b).ok()) {
            Some(tx) => tx,
            None => return self.decline(sender, id, "the signer's trade can't be read", now),
        };
        let txid = match self.chain.broadcast(&tx) {
            Ok(txid) => txid,
            Err(e) => {
                // Signed and committed, so our coins stay used until the signer sees from the chain that it can never confirm.
                eprintln!("rfq: ATTENTION trade {} signed but its broadcast was refused ({e}); its coins stay used until a conflicting spend confirms", held.signer_id);
                self.dead_trades.push((held.signer_id.clone(), now, now));
                self.trades.remove(&t.ready_event);
                return self.decline(sender, id, "the trade couldn't be broadcast: the taker's coins were spent first, or it expired", now);
            }
        };
        self.trades.remove(&t.ready_event);
        println!("trade {txid}: broadcast, the taker {} (offer {}, at Bitfinex's {} ms)", trade_text(side, give, t.get.0), held.signer_id, t.at);
        // Our coins changed: the trade offer's sizes, and the swaps', republished now, not at the next reading.
        self.refresh.store(true, Ordering::SeqCst);
        if let Some(cmd) = self.cfg.trade.as_ref().and_then(|c| c.hedge_command.clone()) {
            let side = match side {
                TradeSide::Buy => "buy",
                TradeSide::Sell => "sell",
            };
            if run_detached(&cmd, &[side.to_string(), give.to_string(), t.get.0.to_string(), txid.to_string()]) {
                println!("trade {txid}: hedging: {side} {give} {}", t.get.0);
            } else {
                eprintln!("rfq: trade {txid} is in the mempool but its hedge command didn't start");
            }
        }
        let body = Body::TradeDone(TradeDone { ready_event: t.ready_event, txid: txid.to_string() });
        match self.reply(sender, id, body, now) {
            Ok((event, _)) => Some(event),
            Err(e) => {
                // The trade stands either way: the taker's page also watches the chain for it.
                eprintln!("rfq: trade {txid}: telling the taker it is done failed: {e:?}");
                None
            }
        }
    }

    /// The transaction the taker signed, built again from its seed, its coins (read from the chain, which their secrets must open)
    /// and ours as offered, with its signatures added: it must have the txid the taker named.
    fn rebuild_trade(&self, held: &HeldTrade, t: &TradeSigned) -> Result<simplicityhl::elements::Transaction, String> {
        use liq2any_chain::liquid::{lbtc, network, SecretCoin};
        use liq2any_chain::trade::{named_coin, rebuild, secrets_from_text, Side, Terms as TradeTerms};
        use simplicityhl::elements::{Address, Txid};
        use std::str::FromStr;
        let coin = |c: &TradeCoin| -> Result<SecretCoin, String> {
            let parent = self.chain.tx(&Txid::from_str(&c.txid).map_err(|e| e.to_string())?)?;
            named_coin(&parent, c.vout, secrets_from_text(&c.asset, c.value.0, &c.asset_bf, &c.value_bf)?)
        };
        let address = |s: &str| -> Result<Address, String> {
            let a = Address::from_str(s).map_err(|_| format!("{s} isn't a Liquid address"))?;
            if *a.params != *network().params || !a.is_blinded() {
                return Err(format!("{s} isn't a confidential address of this network"));
            }
            Ok(a)
        };
        let taker = Side { coins: t.coins.iter().map(coin).collect::<Result<_, _>>()?, pay_to: address(&t.to)?, change_to: address(&t.to)? };
        let maker = Side {
            coins: held.ready.coins.iter().map(coin).collect::<Result<_, _>>()?,
            pay_to: address(&held.ready.pay_to)?,
            change_to: address(&held.ready.change_to)?,
        };
        let (give_asset, get_asset) = match held.side {
            TradeSide::Buy => (usdt(), lbtc()),
            TradeSide::Sell => (lbtc(), usdt()),
        };
        let terms = TradeTerms { give_asset, give: held.ready.give.0, get_asset, get: t.get.0, fee: held.ready.fee.0 };
        let seed = hex32(&t.seed).ok_or("the seed isn't 32 bytes")?;
        let signatures = t.signatures.iter().map(|s| from_hex(s)).collect::<Result<Vec<_>, _>>()?;
        Ok(rebuild(&terms, &taker, &maker, &seed, &signatures, &t.txid)?.0)
    }

    fn on_request(&mut self, sender: &PublicKey, id: &str, request: Request, now: u64) -> Option<Event> {
        if self.negotiations.contains_key(id) {
            return None;
        }
        self.negotiations.retain(|_, n| now <= n.quote.quote_expiry + 600);
        if self.negotiations.len() >= self.cfg.max_negotiations {
            return None;
        }
        if self.store.paused().unwrap_or(false) {
            let body = Body::RfqReject(Reject { reason: "this maker is paused and takes no new swaps for now".into() });
            return self.reply(sender, id, body, now).ok().map(|(event, _)| event);
        }
        let rules = self.rules();
        // Say so, or the taker can only time out and can't tell a refusal from a maker that is gone.
        let Ok(quote) = rules::make_quote(&rules, &request, now) else {
            let body = Body::RfqReject(Reject { reason: "this maker can't quote that amount right now".into() });
            return self.reply(sender, id, body, now).ok().map(|(event, _)| event);
        };
        let (event, quote_rumor_id) = self.reply(sender, id, Body::RfqQuote(quote.clone()), now).ok()?;
        self.negotiations.insert(
            id.to_string(),
            Negotiation { sender: *sender, pair: request.pair(), quote, quote_rumor_id, answered: None },
        );
        Some(event)
    }

    fn on_accept(&mut self, sender: &PublicKey, id: &str, rumor_id: &str, acc: Accept, now: u64) -> Option<Event> {
        let n = self.negotiations.get(id)?;
        // Only the key that asked may accept, so nobody can hijack a quote.
        if n.sender != *sender {
            return None;
        }
        // The same accept delivered again gets the same answer, in case the first was lost.
        if let Some((answered_id, event)) = &n.answered {
            return (answered_id == rumor_id).then(|| event.clone());
        }
        let checked = rules::check_accept(&acc, &n.quote, &n.quote_rumor_id, now).ok()?;
        // A quote given before the pause doesn't start a swap after it.
        if self.store.paused().unwrap_or(false) {
            let body = Body::RfqReject(Reject { reason: "this maker is paused and takes no new swaps for now".into() });
            return self.reply(sender, id, body, now).ok().map(|(e, _)| e);
        }
        let (pair, quote) = (n.pair, n.quote.clone());
        match self.terms_for(sender, id, rumor_id, pair, &quote, checked, now) {
            Ok(event) => {
                if let Some(n) = self.negotiations.get_mut(id) {
                    n.answered = Some((rumor_id.to_string(), event.clone()));
                }
                // What this swap commits comes off what we offer: republished now.
                self.refresh.store(true, Ordering::SeqCst);
                Some(event)
            }
            Err(reason) => {
                eprintln!("rfq: accept refused: {}", reason.chars().take(200).collect::<String>());
                let body = Body::RfqReject(Reject { reason: "this swap can't be accepted".into() });
                self.reply(sender, id, body, now).ok().map(|(e, _)| e)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn terms_for(
        &mut self,
        sender: &PublicKey,
        id: &str,
        accept_rumor_id: &str,
        pair: Pair,
        quote: &Quote,
        c: rules::CheckedAccept,
        now: u64,
    ) -> Result<Event, String> {
        let p = self.cfg.pairs.iter().find(|p| p.pair() == pair).ok_or("a pair we don't offer")?.clone();
        let direction = direction_of(pair);
        let tip = self.chain.tip()?;
        let (send, receive) = (quote.send.0, quote.receive.0);
        let (liquid_amount, polygon_amount) = match direction {
            engine::Direction::L2P => (send.checked_mul(100), receive),
            engine::Direction::P2L => (receive.checked_mul(100), send),
        };
        let liquid_amount = liquid_amount.ok_or("amount overflow")?;
        let lock_height = tip.checked_add(p.lock_blocks).ok_or("height overflow")?;
        // A bad address, or a bad checksum, is refused here, and not when it would later fail on-chain. Both are kept
        // checksummed, so every later reading of them agrees.
        let taker_polygon = EvmAddress::parse(&c.taker_polygon)?;
        if taker_polygon == self.me || taker_polygon == self.ids.escrow || taker_polygon == self.ids.token {
            return Err("the taker's Polygon address is one of ours".into());
        }
        let gas_to = c.gas_to.as_deref().map(EvmAddress::parse).transpose()?;
        // The quote's drop: it is zero for P→L, and the accept named a destination exactly when it isn't.
        let gas_drop = quote.gas_drop.0;

        let lock_point = LockPoint(c.lock_point);
        let Reply::SwapKey { key } = self.signer.call(&Call::SwapKey { swap_id: lock_point.id() })? else {
            return Err("unexpected reply from the signer".into());
        };
        let swap = SwapTerms {
            direction,
            lock_point,
            taker_key: LockPoint(c.taker_key),
            blinding_key: c.blinding_key,
            lock_height,
            liquid_amount,
            polygon_amount,
            taker_polygon: taker_polygon.checksummed(),
            gas_to: gas_to.map(|a| a.checksummed()),
            gas_drop,
        };
        // A point off the curve, a bad key or a bad blinding key is refused here, and not when funds depend on it.
        lock_address(&lock_point)?;
        swap.address(&key)?;
        let details = Details { terms: swap.clone(), taker_nostr: sender.to_hex(), negotiation: id.to_string() };
        let terms =
            Terms { direction, lock_point, liquid_amount, polygon_amount, h_accept: tip, lock_height, gas_drop };
        // The forever check: a point ever seen before is refused, because its secret may be public.
        if !accept(&self.store, &terms, &details)? {
            return Err("this lock point has been used before".into());
        }
        let body = Body::RfqTerms(MakerTerms {
            accept_event: accept_rumor_id.to_string(),
            h_accept: tip,
            lock_height,
            maker_key: key.to_hex(),
            maker_polygon: self.me.checksummed(),
            usdt_asset: usdt().to_string(),
            chain_id: self.ids.chain_id,
            escrow: self.ids.escrow.checksummed(),
            token: self.ids.token.checksummed(),
            template_version: TEMPLATE_VERSION,
            liquid_amount: Units(liquid_amount),
            polygon_amount: Units(polygon_amount),
            polygon_window_secs: self.window_secs(pair),
            gas_drop: Wei(gas_drop),
        });
        self.reply(sender, id, body, now).map(|(event, _)| event)
    }

    /// Send a signed Polygon transaction through every endpoint.
    fn send_polygon(&self, reply: Reply) -> Result<(), String> {
        let Reply::Polygon { raw, .. } = reply else {
            return Err(format!("{reply:?}"));
        };
        let raw = from_hex(&raw)?;
        let first = self.polygon.send_raw(&raw).map(|_| ());
        if let Some(second) = &self.second_polygon {
            let _ = second.send_raw(&raw);
        }
        first
    }

    /// The swap a session message belongs to. Only that swap's taker, in that swap's negotiation, gets anywhere, and
    /// nobody does while the rollback alarm is on: what we believe about the chain can't be trusted then.
    fn swap_for(&self, sender: &PublicKey, id: &str, lock_point: &str) -> Option<SwapTerms> {
        if self.store.rollback().unwrap_or(true) {
            return None;
        }
        let point = LockPoint::from_hex(lock_point)?;
        let body = self.store.details(&point.id()).ok()??;
        let details: Details = serde_json::from_str(&body).ok()?;
        (details.taker_nostr == sender.to_hex() && details.negotiation == id && details.terms.lock_point == point)
            .then_some(details.terms)
    }

    /// L→P. Nothing goes back: the engine sees the stored signature on its next tick, and locks.
    fn on_claim_answer(&mut self, sender: &PublicKey, id: &str, a: ClaimAnswer) -> Option<Event> {
        let terms = self.swap_for(sender, id, &a.lock_point)?;
        let call = Call::StoreAdaptor { terms, taker_nonce: a.nonce, taker_share: a.share };
        match self.signer.call(&call) {
            Ok(Reply::Held(true)) => println!("{} adapter signature stored", a.lock_point),
            other => eprintln!("rfq: claim answer refused: {other:?}"),
        }
        None
    }

    /// L→P: the signer promises never to lock, or refuses because it already has. The refund is signed later, on request.
    /// P→L: see `cancel_p2l`.
    fn on_cancel(&mut self, sender: &PublicKey, id: &str, a: CancelAsk, now: u64) -> Option<Event> {
        let terms = self.swap_for(sender, id, &a.lock_point)?;
        if terms.direction == engine::Direction::P2L {
            return self.cancel_p2l(sender, id, terms, a, now);
        }
        let swap = terms.lock_point.id();
        let body = match self.signer.call(&Call::Cancel { terms }) {
            Ok(Reply::Nothing) => {
                if let Err(e) = self.store.commit_step(&swap, &engine::State::Abandoned, &[]) {
                    eprintln!("rfq: couldn't mark {} abandoned: {e}", a.lock_point);
                }
                println!("{} cancelled, at the taker's request", a.lock_point);
                Body::Cancelled(Cancelled { lock_point: a.lock_point })
            }
            other => {
                eprintln!("rfq: cancel refused: {other:?}");
                Body::RfqReject(Reject { reason: "this maker can't cancel now".into() })
            }
        };
        self.reply(sender, id, body, now).ok().map(|(e, _)| e)
    }

    /// P→L, before the taker locks: the taker cancelled, so give the swap up now rather than at the end of its lock window, which
    /// frees what it held of our Liquid for other takers. We lock only after seeing the taker's lock, so nothing of ours is promised
    /// and the signer isn't asked. Refused once the taker has locked, even unfinalized, or when Polygon can't be read, since the
    /// swap must go on then.
    fn cancel_p2l(&mut self, sender: &PublicKey, id: &str, terms: SwapTerms, a: CancelAsk, now: u64) -> Option<Event> {
        let swap = terms.lock_point.id();
        let waiting = matches!(self.store.state(&swap), Ok(Some((_, engine::State::WatchLock))));
        let taker_locked = (|| -> Result<bool, String> {
            let id = lock_id(&terms.taker()?, &lock_address(&terms.lock_point)?);
            Ok(self.polygon.lock_at(&self.ids.escrow, &id, "latest")?.state != LockState::None)
        })();
        let body = match (waiting, taker_locked) {
            (true, Ok(false)) => {
                if let Err(e) = self.store.commit_step(&swap, &engine::State::Abandoned, &[]) {
                    eprintln!("rfq: couldn't mark {} abandoned: {e}", a.lock_point);
                    return None;
                }
                println!("{} cancelled before the taker locked, at the taker's request", a.lock_point);
                Body::Cancelled(Cancelled { lock_point: a.lock_point })
            }
            (_, Ok(true)) => Body::RfqReject(Reject { reason: "the taker has locked already".into() }),
            (_, Err(e)) => {
                eprintln!("rfq: cancel of {}: can't read Polygon: {e}", a.lock_point);
                Body::RfqReject(Reject { reason: "this maker can't cancel now".into() })
            }
            (false, _) => Body::RfqReject(Reject { reason: "this maker can't cancel now".into() }),
        };
        self.reply(sender, id, body, now).ok().map(|(e, _)| e)
    }

    /// L→P. The signer decides, and if it agrees it has already promised never to lock.
    fn on_early_refund(&mut self, sender: &PublicKey, id: &str, a: EarlyRefundAsk, now: u64) -> Option<Event> {
        let terms = self.swap_for(sender, id, &a.lock_point)?;
        let swap = terms.lock_point.id();
        let call = Call::EarlyRefund { terms, tx: a.tx, taker_nonce: a.nonce };
        let body = match self.signer.call(&call) {
            Ok(Reply::EarlyRefundShare { nonce, share }) => {
                if let Err(e) = self.store.commit_step(&swap, &engine::State::Abandoned, &[]) {
                    eprintln!("rfq: couldn't mark {} abandoned: {e}", a.lock_point);
                }
                println!("{} refunded early, at the taker's request", a.lock_point);
                Body::EarlyRefundShare(EarlyRefundShare { lock_point: a.lock_point, nonce, share })
            }
            other => {
                eprintln!("rfq: early refund refused: {other:?}");
                Body::RfqReject(Reject { reason: "this maker can't refund early now".into() })
            }
        };
        self.reply(sender, id, body, now).ok().map(|(e, _)| e)
    }

    /// P→L. The signer refuses once we have locked on Liquid, and promises never to afterwards. The escrow sends the tokens
    /// back to the lock's own initiator, so nothing here can redirect them. Asking again sends the release again.
    fn on_release(&mut self, sender: &PublicKey, id: &str, a: ReleaseAsk, now: u64) -> Option<Event> {
        let terms = self.swap_for(sender, id, &a.lock_point)?;
        if terms.direction != engine::Direction::P2L {
            return None;
        }
        let swap = terms.lock_point.id();
        let call = Call::Release { taker_polygon: terms.taker_polygon.clone(), lock_point: terms.lock_point };
        let sent = self.signer.call(&call).and_then(|reply| self.send_polygon(reply));
        match sent {
            Ok(()) => {
                if let Err(e) = self.store.commit_step(&swap, &engine::State::Abandoned, &[]) {
                    eprintln!("rfq: couldn't mark {} abandoned: {e}", a.lock_point);
                }
                println!("{} released to the taker, at the taker's request", a.lock_point);
                None
            }
            Err(e) => {
                eprintln!("rfq: release refused: {}", e.chars().take(200).collect::<String>());
                let body = Body::RfqReject(Reject { reason: "this maker can't refund early now".into() });
                self.reply(sender, id, body, now).ok().map(|(e, _)| e)
            }
        }
    }

    fn on_session_open(&mut self, sender: &PublicKey, id: &str, o: SessionOpen, now: u64) -> Option<Event> {
        let terms = self.swap_for(sender, id, &o.lock_point)?;
        let call = Call::OpenSession { terms, claim_tx: o.tx, taker_nonce: o.nonce };
        match self.signer.call(&call) {
            Ok(Reply::Nonce(nonce)) => {
                let body = Body::SessionNonce(SessionNonce { lock_point: o.lock_point, nonce });
                self.reply(sender, id, body, now).ok().map(|(e, _)| e)
            }
            other => {
                eprintln!("rfq: signing session refused: {other:?}");
                None
            }
        }
    }

    fn on_taker_share(&mut self, sender: &PublicKey, id: &str, s: SessionShare, now: u64) -> Option<Event> {
        let terms = self.swap_for(sender, id, &s.lock_point)?;
        match self.signer.call(&Call::FinishSession { terms, taker_share: s.share }) {
            Ok(Reply::Share(share)) => {
                let body = Body::MakerShare(SessionShare { lock_point: s.lock_point, share });
                self.reply(sender, id, body, now).ok().map(|(e, _)| e)
            }
            other => {
                eprintln!("rfq: taker's share refused: {other:?}");
                None
            }
        }
    }
}

/// How the main loop reaches a taker. Everything goes out through every relay.
#[derive(Clone)]
pub struct Outbox {
    keys: Keys,
    network: String,
    relays: Vec<Sender<Event>>,
}

impl Outbox {
    pub fn send(&self, to_hex: &str, id: &str, body: Body) -> Result<(), String> {
        let to = PublicKey::from_hex(to_hex).map_err(|e| e.to_string())?;
        let now = now_secs();
        let envelope = Envelope { v: VERSION, id: id.to_string(), network: self.network.clone(), sent_at: now, body };
        let (event, _) = wrap::wrap(&self.keys, &to, &envelope, now).map_err(|e| format!("{e:?}"))?;
        for relay in &self.relays {
            // A relay thread only goes away with the process, so a failure here means nothing is listening anyway.
            let _ = relay.send(event.clone());
        }
        Ok(())
    }
}

/// One relay, forever: reconnect on failure, publish offers, and answer what arrives. A relay that goes away costs
/// quotes on that relay, and nothing else.
fn run_relay(
    url: String,
    handler: Arc<Mutex<Handler>>,
    pubkey: PublicKey,
    offer_every: Duration,
    balances_changed: Arc<AtomicU64>,
    outgoing: Receiver<Event>,
) {
    loop {
        let mut relay = match Relay::connect(&url, Duration::from_secs(1)) {
            Ok(r) => r,
            Err(e) => {
                eprintln!("rfq: {e}");
                std::thread::sleep(Duration::from_secs(10));
                continue;
            }
        };
        // Wrappers carry randomized timestamps up to two days old, so a shorter window would lose messages.
        let since = now_secs().saturating_sub(2 * 86_400);
        if let Err(e) = relay.subscribe("liq2any-maker", &[Kind::from(WRAP_KIND)], Some(&pubkey), since) {
            eprintln!("rfq: {url}: {e}");
            continue;
        }
        let mut last_offer: Option<Instant> = None;
        let mut offered_for = balances_changed.load(Ordering::SeqCst);
        // Whatever piled up during an outage is stale, and the engine will ask again.
        while outgoing.try_recv().is_ok() {}
        'connected: loop {
            while let Ok(event) = outgoing.try_recv() {
                if let Err(e) = relay.publish(&event) {
                    eprintln!("rfq: {url}: {e}");
                    break 'connected;
                }
            }
            let balances_now = balances_changed.load(Ordering::SeqCst);
            if last_offer.is_none_or(|t| t.elapsed() >= offer_every) || balances_now != offered_for {
                offered_for = balances_now;
                // No swap offer from a maker that only trades.
                let offer = handler.lock().map_err(|_| "poisoned".to_string()).and_then(|mut h| if h.cfg.pairs.is_empty() { Ok(None) } else { h.offer(now_secs()).map(Some) });
                // The trade offer beside it, only while the signer trades and its book is live.
                if let Some(t) = handler.lock().ok().and_then(|mut h| h.trade_offer(now_secs())) {
                    if let Err(e) = relay.publish(&t) {
                        eprintln!("rfq: {url}: {e}");
                    }
                }
                match offer.and_then(|o| o.map_or(Ok(()), |o| relay.publish(&o))) {
                    Ok(()) => last_offer = Some(Instant::now()),
                    Err(e) => {
                        eprintln!("rfq: {url}: {e}");
                        break;
                    }
                }
            }
            match relay.next_event() {
                Ok(Some(RelayEvent::Event(event))) => {
                    let answer = handler.lock().ok().and_then(|mut h| h.on_event(&event, now_secs()));
                    if let Some(answer) = answer {
                        if let Err(e) = relay.publish(&answer) {
                            eprintln!("rfq: {url}: {e}");
                            break;
                        }
                    }
                }
                Ok(_) => {}
                Err(e) => {
                    eprintln!("rfq: {url}: {e}");
                    break;
                }
            }
        }
        std::thread::sleep(Duration::from_secs(5));
    }
}

/// One read of what we hold. A failure reads as nothing, so we don't quote on stale funds. A change bumps `changed`, which has
/// every relay publish a new offer at once, rather than at its next turn: funds just arrived, or ran out.
/// `force`: the offers are republished even if these two balances didn't change (a trade moves L-BTC too, which the trade offer
/// sizes from).
fn read_balances(signer: &mut Client, balances: &Mutex<(u64, u64)>, changed: &AtomicU64, force: bool) -> bool {
    let (read, ok) = match signer.call(&Call::Capacity) {
        Ok(Reply::Capacity { polygon_units, liquid_units }) => ((polygon_units, liquid_units / 100), true),
        other => {
            eprintln!("rfq: could not read our balances: {other:?}");
            ((0, 0), false)
        }
    };
    if let Ok(mut b) = balances.lock() {
        if *b != read || force {
            changed.fetch_add(1, Ordering::SeqCst);
        }
        *b = read;
    }
    ok
}

/// Our inventory to the operator's command: free L-BTC in sats and L-USDt in base units, as firm offers count them, then all we
/// hold of each on Liquid.
fn report_inventory(signer: &mut Client, cmd: &std::path::Path) {
    let liquid = match signer.call(&Call::TradeTerms) {
        Ok(Reply::TradeTerms { usdt_free, lbtc_free, usdt_total, lbtc_total, .. }) => [lbtc_free, usdt_free, lbtc_total, usdt_total],
        other => return eprintln!("rfq: no inventory to report: {other:?}"),
    };
    let polygon = match signer.call(&Call::Balances) {
        Ok(Reply::Balances { polygon_usdt, pol_wei, .. }) => [u128::from(polygon_usdt), pol_wei / 1_000_000_000],
        other => return eprintln!("rfq: no Polygon inventory to report: {other:?}"),
    };
    run_detached(cmd, &inventory_args(liquid, polygon));
}

/// The inventory command's arguments: free L-BTC sats, free L-USDt units, all L-BTC sats, all L-USDt units, then USDT0 (6
/// decimals) and POL in gwei, which a uint64 holds where wei wouldn't past 18.4 POL.
fn inventory_args([lbtc, usdt, lbtc_total, usdt_total]: [u64; 4], [usdt0, pol_gwei]: [u128; 2]) -> Vec<String> {
    [lbtc, usdt, lbtc_total, usdt_total].iter().map(u64::to_string).chain([usdt0, pol_gwei].iter().map(u128::to_string)).collect()
}

/// Start an operator's command and let it run, reaped on a thread of its own: one never waited for would linger as a zombie.
fn run_detached(cmd: &std::path::Path, args: &[String]) -> bool {
    match std::process::Command::new(cmd).args(args).spawn() {
        Ok(mut child) => {
            std::thread::spawn(move || child.wait());
            true
        }
        Err(e) => {
            eprintln!("rfq: {} failed to start: {e}", cmd.display());
            false
        }
    }
}

/// A trade for the log, from the taker's side: what it gave and got.
fn trade_text(side: TradeSide, give: u64, get: u64) -> String {
    match side {
        TradeSide::Buy => format!("bought {:.8} L-BTC for {:.8} L-USDt", get as f64 / 1e8, give as f64 / 1e8),
        TradeSide::Sell => format!("sold {:.8} L-BTC for {:.8} L-USDt", give as f64 / 1e8, get as f64 / 1e8),
    }
}

/// Start answering on every configured relay.
pub fn start(cfg: RfqConfig, maker: &crate::Config) -> Result<(PublicKey, Outbox), String> {
    let relays = cfg.relays.clone();
    let every = Duration::from_secs(cfg.offer_every_secs);
    let handler = Handler::new(cfg, maker)?;
    let pubkey = handler.keys.public_key();
    let mut outbox = Outbox { keys: handler.keys.clone(), network: handler.cfg.network.clone(), relays: vec![] };
    // Once before any relay starts, so the first offer is right, and then in the background, on a connection of its own.
    let mut reader = Client::connect(&maker.signer_socket)?;
    let balances = handler.balances.clone();
    let changed = Arc::new(AtomicU64::new(0));
    read_balances(&mut reader, &balances, &changed, false);
    let bump = changed.clone();
    let refresh = handler.refresh.clone();
    let inventory = handler.cfg.trade.as_ref().and_then(|t| t.inventory_command.clone());
    // Reported once at the start too, so whatever counts it needn't wait for the first reading.
    if let Some(cmd) = &inventory {
        report_inventory(&mut reader, cmd);
    }
    // A failed read, such as the first after the signer restarts, is tried again soon, so the offer isn't left at nothing. A swap
    // accepted or a trade sent asks for a reading at once.
    std::thread::spawn(move || {
        let mut wait = BALANCES_EVERY;
        loop {
            let start = Instant::now();
            let mut now_please = false;
            while start.elapsed() < wait && !now_please {
                std::thread::sleep(Duration::from_millis(250));
                now_please = refresh.swap(false, Ordering::SeqCst);
            }
            wait = if read_balances(&mut reader, &balances, &bump, now_please) { BALANCES_EVERY } else { BALANCES_RETRY };
            if let Some(cmd) = &inventory {
                report_inventory(&mut reader, cmd);
            }
        }
    });
    let handler = Arc::new(Mutex::new(handler));
    for url in relays {
        let h = handler.clone();
        let (send, receive) = channel();
        outbox.relays.push(send);
        let changed = changed.clone();
        std::thread::spawn(move || run_relay(url, h, pubkey, every, changed, receive));
    }
    Ok((pubkey, outbox))
}

#[cfg(test)]
mod gas_drop_tests {
    use super::*;

    const GWEI: u128 = 1_000_000_000;

    #[test]
    fn a_drop_covers_the_claim_with_half_again_and_no_more_than_the_cap() {
        // 288 gwei, as on 2026-11-29: 130k gas is 0.03744 POL, half again 0.05616.
        assert_eq!(sized_gas_drop(10u128.pow(17), 280 * GWEI, 8 * GWEI), 56_160_000_000_000_000);
        assert_eq!(sized_gas_drop(10u128.pow(16), 280 * GWEI, 8 * GWEI), 10u128.pow(16), "never above the cap");
        // Rounded up, never down, to a millionth of a POL.
        assert_eq!(sized_gas_drop(10u128.pow(18), 1, 0), 1_000_000_000_000);
        assert_eq!(sized_gas_drop(10u128.pow(18), 0, 0), 0);
        assert_eq!(sized_gas_drop(10u128.pow(17), u128::MAX, u128::MAX), 10u128.pow(17), "no overflow");
    }

    #[test]
    fn auto_needs_a_cap_and_l2p() {
        let engine = engine::Config { max_gas_drop: 10u128.pow(18), ..engine::Config::default() };
        let pair = |from: Chain, to: Chain, gas_drop: u128, gas_drop_auto: bool| PairConfig {
            from,
            to,
            min: 1_000_000,
            max: 10_000_000,
            prices: vec![PriceTier { up_to: Units(10_000_000), bps: 50 }],
            lock_blocks: 480,
            gas_drop: Wei(gas_drop),
            gas_drop_auto,
        };
        assert!(pairs_problem(&[pair(Chain::Liquid, Chain::Polygon, 10u128.pow(17), true)], &engine).is_none());
        assert!(pairs_problem(&[pair(Chain::Liquid, Chain::Polygon, 0, true)], &engine).unwrap().contains("needs gas_drop"));
        assert!(pairs_problem(&[pair(Chain::Polygon, Chain::Liquid, 0, true)], &engine).unwrap().contains("only L→P"));
    }
}

#[cfg(test)]
mod inventory_tests {
    use super::*;

    #[test]
    fn the_polygon_amounts_follow_the_liquid_ones_with_pol_in_gwei() {
        // 25 POL in wei is past u64::MAX, which is why it goes out in gwei.
        let pol_wei: u128 = 25 * 10u128.pow(18);
        assert!(pol_wei > u128::from(u64::MAX));
        let args = inventory_args([1, 2, 3, 4], [902_490_000, pol_wei / 1_000_000_000]);
        assert_eq!(args, ["1", "2", "3", "4", "902490000", "25000000000"]);
    }
}
