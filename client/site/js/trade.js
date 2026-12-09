// L-BTC against L-USDt in one Liquid transaction (docs/lbtc.md): the page's side. The taker sends to a one-time address the page
// holds, asks a maker for a firm offer of its coins (a minute, no price), watches Bitfinex's book live, and accepts at the price
// shown, irrevocably, by signing the whole trade. The maker signs last and broadcasts; if the trade isn't in the mempool within 30
// seconds, the page cancels, which also returns the coins. What the taker gets, and its change, go to its own address.
//
// app.js gives this module what it shares: the WebAssembly, the network, the Esplora clients, the relays and the messaging.

const STORE = (network) => `liq2any.trade.${network}`;
const ABANDONED = (network) => `liq2any.trade-abandoned.${network}`;
// How long the maker has to complete a signed trade (the user's decision, 2026-12-02, in place of 15 seconds).
const CANCEL_AFTER_MS = 30_000;
const BITFINEX = 'wss://api-pub.bitfinex.com/ws/2';

let ctx = null;
let feed = null;
let socket = null;
let ticking = null;
let watching = null;
// A firm offer being asked for, so the watch doesn't ask twice at once.
let asking = false;
// The last press that failed, shown on the trade's card until the next one.
let lastError = null;
// A press being carried out: said on the card, and its buttons stay off until it is done.
let working = null;
// A Swap press being carried out: no new offer is asked for meanwhile, which would overwrite the trade it signs.
let accepting = false;
let lastSpentLook = 0;
// The quote the review last drew, read when Accept is pressed. Not kept in the button's handler: a redraw keeps a button that looks
// the same, handler and all, and Accept always looks the same, so its handler would hold the price it was first drawn with.
let shownQuote = null;
// How long the maker has to answer with its firm offer before the page offers the refund (the user's decision, 2026-12-02).
const MAKER_ANSWER_MS = 60_000;
// One firm offer, with 30 seconds to confirm it; then only a refund (the user's decision, 2026-12-02), so a taker can't keep a
// maker's coins tied up by asking without trading.
const CONFIRM_MS = 30_000;
const MAX_ASKS = 1;
// Until the 5 seconds are up, or the maker's hold ends, whichever is first: the maker takes no acceptance after that.
const confirmLeft = (t) => Math.min(t.readyAt + CONFIRM_MS, (t.ready.valid_until - 1) * 1000) - Date.now();
// A press just after the countdown shows 0 still counts: the countdown is drawn once a second, rounded up. Only while the maker's
// own hold has 5 seconds left, so the maker still takes it.
const GRACE_MS = 2_000;
const pressable = (t) => confirmLeft(t) + GRACE_MS > 0 && t.ready.valid_until * 1000 - Date.now() > 5_000;

const read = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
};
const load = () => read(STORE(ctx.NETWORK.name), null);
const HISTORY = (network) => `liq2any.trade-history.${network}`;
const ENDED = ['done', 'cancelled', 'spent'];
const save = (t) => {
  // A check that started before the trade ended saves what it read then: it must not undo the ending (a refund just sent, say).
  // Only a restore, or another ending, follows one.
  const stored = load();
  if (stored?.id === t.id && ENDED.includes(stored.state) && !ENDED.includes(t.state) && t.state !== 'restoring') return;
  localStorage.setItem(STORE(ctx.NETWORK.name), JSON.stringify(t));
  if (ENDED.includes(t.state)) keepRecord(t);
  ctx.render();
};

// ---- History: a record of each trade once it ends, without its key, kept in this browser like swaps ----

const records = () => read(HISTORY(ctx.NETWORK.name), {});
function keepRecord(t) {
  const all = records();
  all[t.id] = {
    id: t.id, side: t.side, give: t.give, get: t.signed?.get ?? null, state: t.state, maker: t.maker ?? null, byMaker: !!t.byMaker,
    created: t.created, ended: all[t.id]?.ended ?? Date.now(),
    // The transaction that ended it, and what shows the taker's own amounts on the explorer; for a spent address, the address.
    txid: t.state === 'done' ? t.signed?.txid : t.state === 'cancelled' ? t.cancel : t.spentBy?.txid ?? null,
    spentBy: t.spentBy?.kind ?? null,
    blinders: t.state === 'done' ? t.signed?.blinders ?? null : t.state === 'cancelled' ? t.cancelBlinders ?? null : null,
    address: ctx.W.plain_address(t.key.address),
  };
  localStorage.setItem(HISTORY(ctx.NETWORK.name), JSON.stringify(all));
}

// History's rows for trades: { at, el } as the swaps' are, newest first by `at` (seconds). `expanded` keeps rows open across redraws.
export function tradeHistoryItems(expanded) {
  const { h } = ctx;
  const fact = (name, value) => h('div', {}, h('dt', {}, name), h('dd', {}, value));
  const ended = { done: 'done', cancelled: 'refunded', spent: 'spent' };
  // A spent address read from the chain shows as what it was.
  const endedAs = (r) => (r.state === 'spent' && r.spentBy === 'trade' ? 'done' : r.state === 'spent' && r.spentBy === 'refund' ? 'refunded' : ended[r.state]);
  return Object.values(records()).map((r) => {
    const key = `trade:${r.id}`;
    const price = r.get && effectivePrice(r.side, r.give, r.get);
    const href = r.txid ? `${ctx.NETWORK.explorer}/tx/${r.txid}${r.blinders ? `#blinded=${r.blinders}` : ''}` : `${ctx.NETWORK.explorer}/address/${r.address}`;
    const details = h('dl', { class: 'facts history-details', hidden: !expanded.has(key) },
      fact('Created', new Date(r.created).toLocaleString()),
      fact('Gave', fmt(r.side, r.give)),
      r.state === 'done' && fact('Got', fmtGet(r.side, r.get)),
      price && fact('Price', `${usd(price)} L-USDt per BTC`),
      r.maker && fact('Maker', h('span', { class: 'mono', title: r.maker }, `${r.maker.slice(0, 8)}…${r.maker.slice(-6)}`)),
      r.state === 'cancelled' && fact('Refund', r.byMaker ? "The maker didn't complete it in time; your coins came back" : 'Your coins came back'),
      fact('Explorer', h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, r.blinders ? 'See on the explorer, with your amount unblinded' : 'See on the explorer')),
      h('div', { class: 'history-actions' }, h('button', {
        class: 'btn quiet', onclick: () => {
          const all = records();
          delete all[r.id];
          localStorage.setItem(HISTORY(ctx.NETWORK.name), JSON.stringify(all));
          expanded.delete(key);
          ctx.render();
        },
      }, 'Forget')));
    const summary = h('button', {
      class: 'history-row', type: 'button', 'aria-expanded': String(!details.hidden),
      onclick: () => {
        details.hidden = !details.hidden;
        if (details.hidden) expanded.delete(key);
        else expanded.add(key);
        summary.setAttribute('aria-expanded', String(!details.hidden));
      },
    },
    h('span', { class: 'history-swap' }, h('span', { class: 'nowrap' }, fmt(r.side, r.give)), ' ', h('span', { class: 'nowrap' }, `→ ${gets(r.side)}`)),
    h('span', { class: 'mono history-state' }, endedAs(r)),
    h('span', { class: 'history-date' }, new Date(r.created).toLocaleDateString(undefined, { dateStyle: 'short' })));
    return { at: Math.floor(r.created / 1000), el: h('div', { class: 'history-item trade-record' }, summary, details) };
  });
}
const forget = () => { localStorage.removeItem(STORE(ctx.NETWORK.name)); ctx.render(); };
const abandoned = () => read(ABANDONED(ctx.NETWORK.name), {});

// Base units, 8 decimals both: to text, and from what was typed.
const units = (text) => {
  const m = /^(\d+)(?:\.(\d{0,8}))?$/.exec(String(text).trim());
  return m ? BigInt(m[1]) * 100_000_000n + BigInt((m[2] ?? '').padEnd(8, '0')) : null;
};
const show = (u, places = 8) => {
  const v = BigInt(u);
  const frac = (v % 100_000_000n).toString().padStart(8, '0').slice(0, places);
  return `${(v / 100_000_000n).toLocaleString('en-US')}${places ? `.${frac}` : ''}`;
};
const usd = (u) => show(u, 2);
// What a trade came to, all in: L-USDt units per BTC, from what was given and got (both in 10^-8 units).
const effectivePrice = (side, give, get) => (side === 'buy' ? (BigInt(give) * 100_000_000n) / BigInt(get) : (BigInt(get) * 100_000_000n) / BigInt(give));
const btc = (u) => show(u, 8);
const gives = (side) => (side === 'buy' ? 'L-USDt' : 'L-BTC');
const gets = (side) => (side === 'buy' ? 'L-BTC' : 'L-USDt');
const fmt = (side, u) => (side === 'buy' ? `${usd(u)} L-USDt` : `${btc(u)} L-BTC`);
const fmtGet = (side, u) => (side === 'buy' ? `${btc(u)} L-BTC` : `${usd(u)} L-USDt`);

// ---- Bitfinex's book, kept by the shared feed logic over the page's own WebSocket ----

function connect() {
  if (socket && socket.readyState <= 1) return;
  feed ??= new ctx.W.BookFeed();
  socket = new WebSocket(BITFINEX);
  socket.onopen = () => { for (const m of JSON.parse(feed.opened(Date.now()))) socket.send(m); };
  socket.onmessage = (e) => act(feed.text(Date.now(), e.data));
  socket.onclose = () => { socket = null; };
  socket.onerror = () => socket?.close();
  ticking ??= setInterval(() => {
    if (!socket) connect();
    else if (socket.readyState === 1) act(feed.tick(Date.now()));
  }, 250);
}

function act(todo) {
  const d = JSON.parse(todo);
  if (d?.send) socket?.send(d.send);
  if (d?.reconnect) socket?.close();
}

// The book now, if live: { at, mid, bid, ask }, base units, Bitfinex's time.
const live = () => (feed ? JSON.parse(feed.live(Date.now())) : null);

// ---- Makers' trade offers ----

// The maker to ask: the best spread on this side among those whose limits fit and that haven't abandoned a trade of ours.
function bestMaker(side, give) {
  let best = null;
  for (const [maker, o] of ctx.tradeOffers) {
    const s = o.offer.sides.find((x) => x.side === side);
    if (!s || give < BigInt(s.min) || give > BigInt(s.max)) continue;
    // The taker's own choice, as for swaps: its favorites and the vetted list, if it asked for them. No maker is skipped for a
    // trade it left incomplete: that is shown in the book, and the taker decides (the user's decision, 2026-12-02).
    if (!ctx.shownMaker(maker)) continue;
    if (!best || s.spread_bps < best.spread_bps) best = { maker, spread_bps: s.spread_bps };
  }
  return best;
}

// What a trade of `give` makes now at this spread, from Bitfinex's book walked for its size, as the maker hedges it (shared code,
// rules::trade_quote): { get, price, rate, at }, or null without a live book that can fill it.
const priceFor = (side, give, spread) => {
  if (!feed) return null;
  try {
    const q = JSON.parse(feed.quote(side, give.toString(), spread, Date.now()));
    return q && { get: BigInt(q.get), price: q.price, rate: BigInt(q.rate), at: q.at };
  } catch {
    return null;
  }
};

// ---- The trade ----

function start(side, give, to) {
  const key = JSON.parse(ctx.W.new_trade_key());
  save({ id: key.secret.slice(0, 16), side, give: give.toString(), to, key, created: Date.now(), state: 'deposit' });
}

async function coinsOf(t) {
  const plain = ctx.W.plain_address(t.key.address);
  return ctx.esplora()[0].readCoins(plain, ctx.W.address_script(t.key.address), t.key.blinding);
}

const sum = (coins, pred) => coins.filter(pred).reduce((a, c) => a + BigInt(c.amount), 0n);

// Enough at the one-time address: what the taker gives.
// Confirmed coins only: a payment still in the mempool could be replaced after the trade, which the maker would already have
// hedged (the user's decision, 2026-12-02). The maker's signer refuses unconfirmed coins too.
async function funded(t) {
  const coins = (await coinsOf(t)).filter((c) => c.confirmations >= 1);
  const give = BigInt(t.give);
  const ok = t.side === 'buy' ? sum(coins, (c) => c.is_usdt) >= give : sum(coins, (c) => c.is_lbtc) >= give;
  return ok ? coins.filter((c) => c.is_usdt || c.is_lbtc) : null;
}

async function prepare(t) {
  const best = bestMaker(t.side, BigInt(t.give));
  if (!best) throw new Error(`No maker offers this trade now. Try another amount later, or take your coins back.`);
  // One key for all of a trade's asks, so the maker can tell the same taker replacing its own offer.
  const nostr = t.n?.nostr && t.maker === best.maker ? t.n.nostr : JSON.parse(ctx.W.new_nostr_key());
  const n = { id: JSON.parse(ctx.W.new_nostr_key()).secret, nostr, maker: best.maker, onMessage: () => {} };
  ctx.negotiations.set(nostr.public, n);
  ctx.relays().subscribe(`trade-${nostr.public.slice(0, 12)}`, { kinds: [ctx.WRAP_KIND], '#p': [nostr.public], since: ctx.now() - 300 });
  await new Promise((r) => setTimeout(r, 300));
  // Asking again: the offer it replaces is named, and the maker frees its coins first.
  const request = { side: t.side, give: t.give, ...(t.readyRumor && t.maker === best.maker ? { replaces: t.readyRumor } : {}) };
  const answered = ctx.waitFor(n, (g) => ['trade-ready', 'rfq-reject'].includes(g.body.type), MAKER_ANSWER_MS, "the maker's firm offer");
  ctx.sendTo(n, 'trade-prepare', request);
  const got = await answered;
  if (got.body.type === 'rfq-reject') throw new Error(`The maker declined: ${got.body.body.reason}.`);
  const problem = ctx.W.check_trade_ready(JSON.stringify(request), JSON.stringify(got.body.body), BigInt(ctx.now()));
  if (problem) throw new Error(`The maker's offer isn't acceptable: ${problem}.`);
  // Kept only if the trade is still waiting for this offer: nothing that happened meanwhile is overwritten.
  const cur = load();
  if (cur?.id !== t.id || cur.state !== 'funded') return;
  save({ ...cur, state: 'ready', maker: best.maker, spread: best.spread_bps, n: { id: n.id, nostr }, ready: got.body.body, readyRumor: got.rumor_id, readyAt: Date.now() });
}

// The price on the review is what gets signed (the user's decision, 2026-12-02): `shown` is that quote and when it was drawn.
// Older than this, the price now is signed instead, at once: it always moves, so asking to press again would only stall the trade
// (the user's decision, 2026-12-03).
const SHOWN_MAX_MS = 2_000;

async function accept(t, shown) {
  if (accepting) return;
  const now = load();
  if (now?.state !== 'ready' || now.readyRumor !== t.readyRumor || !pressable(now)) throw new Error('Too late for that offer. Nothing was sent.');
  accepting = true;
  try {
    await acceptNow(t, shown);
  } finally {
    accepting = false;
  }
}

async function acceptNow(t, shown) {
  let price = shown?.price;
  if (!price || Date.now() - shown.drawn > SHOWN_MAX_MS) {
    const fresh = priceFor(t.side, BigInt(t.give), t.spread);
    if (!fresh) throw new Error("The page's view of Bitfinex's book isn't live, so there's no price to accept. Nothing was sent.");
    price = fresh;
  }
  if (ctx.now() > t.ready.valid_until) throw new Error("The maker's firm offer ran out. Ask again. Nothing was sent.");
  const coins = await funded(t);
  if (!coins) throw new Error('The coins at the one-time address are gone or short. Nothing was sent.');
  const es = ctx.esplora()[0];
  const parents = await Promise.all(t.ready.coins.map((c) => es.txHex(c.txid)));
  const built = JSON.parse(ctx.W.build_trade(JSON.stringify({
    secret: t.key.secret, blinding: t.key.blinding, coins: coins.map((c) => ({ tx: c.hex, vout: c.vout })),
    maker_coins: t.ready.coins, maker_parents: parents, maker_pay_to: t.ready.pay_to, maker_change_to: t.ready.change_to, to: t.to,
    side: t.side, give: t.give, get: price.get.toString(), fee: t.ready.fee, genesis: ctx.NETWORK.genesis,
  })));
  // Kept before it is sent: from here the page must be able to follow or cancel it, reloaded or not.
  const signed = { tx: built.tx, txid: built.txid, blinders: built.blinders, get: price.get.toString(), price: price.price, at: price.at, sent: Date.now() };
  save({ ...t, state: 'signed', signed, coins: coins.map((c) => ({ tx: c.hex, vout: c.vout })) });
  const n = { id: t.n.id, nostr: t.n.nostr, maker: t.maker, onMessage: () => {} };
  ctx.negotiations.set(t.n.nostr.public, n);
  // Not the transaction, whose proofs are too big for a message: what the maker builds the same one from.
  ctx.sendTo(n, 'trade-signed', {
    ready_event: t.readyRumor, seed: built.seed, coins: built.coins, to: t.to, signatures: built.signatures, txid: built.txid,
    get: signed.get, price: signed.price, at: signed.at,
  });
  // The maker's answer, if it comes before a reload: done, with the trade's id, or declined, with why. Neither is taken on its word
  // alone. Done gives the trade MAKER_SAYS_DONE_MS more to show on the chain before any cancel; declined cancels at once, and says why.
  ctx.waitFor(n, (g) => g.body.type === 'trade-done', CANCEL_AFTER_MS + MAKER_SAYS_DONE_MS, 'the trade')
    .then((got) => {
      const cur = load();
      if (cur?.id === t.id && cur.state === 'signed' && got.body.body.txid === signed.txid) save({ ...cur, makerSaysDone: true });
    })
    .catch((e) => {
      const cur = load();
      if (cur?.id === t.id && cur.state === 'signed' && e.message.startsWith('The maker declined')) save({ ...cur, declined: e.message.replace(/^The maker declined: /, '').replace(/\.$/, '') });
    });
}

// Whether a transaction is in a mempool or a block: fetched whole. Esplora's status of a transaction it has never seen is
// `{"confirmed": false}`, as for one in its mempool, so it can't tell the two apart; that once made a trade that never went out
// look done.
// On any of the Liquid sources: the maker broadcasts through its own, and the others may not have it yet.
const onChain = (txid) => Promise.any(ctx.esplora().map((es) => es.txHex(txid))).then(() => true, () => false);
// Confirmed, by any source.
const confirmedOn = (txid) => Promise.any(ctx.esplora().map((es) => es.status(txid).then((st) => (st.confirmed ? true : Promise.reject())))).then(() => true, () => false);

// After signing: in the mempool or confirmed is done; not there 30 seconds after sending, cancelled.
// Extra time before cancelling a trade the maker says it sent: enough for it to spread to the page's sources (seconds), and no more.
// It is time the maker could watch the price before sending one it hadn't, so it stays short (security review, 2026-12-09: it was
// a minute, which let a maker hold a free option for 90 s).
const MAKER_SAYS_DONE_MS = 15_000;

// One cancel at a time: the watch ticks every second, and a second broadcast of the same cancel is only refused.
let cancelling = false;
async function follow(t) {
  const seen = await onChain(t.signed.txid);
  if (seen) return save({ ...t, state: 'done' });
  // Declined: no reason to wait. Said done by the maker: a little more for the trade to reach a source this page reads.
  const wait = t.makerSaysDone ? CANCEL_AFTER_MS + MAKER_SAYS_DONE_MS : CANCEL_AFTER_MS;
  if (!t.declined && Date.now() - t.signed.sent < wait) return;
  if (cancelling) return;
  cancelling = true;
  try {
    await cancel(t, true);
  } catch (e) {
    // The trade may have just won the race: look once more before saying so.
    if (await onChain(t.signed.txid)) return save({ ...t, state: 'done' });
    throw e;
  } finally {
    cancelling = false;
  }
}

// Every coin at the one-time address back to the taker's own address. Spending what the trade would spend, it also stops it. L-USDt
// alone can't pay the fee: then the page asks for a little L-BTC at the same address, and sends everything back once it is there.
async function cancel(t, abandonedByMaker) {
  // The maker is noted as not completing only once this cancel confirms (settleCancel): its trade may still get there first.
  // Every coin at the address, whatever its asset: a wrong one comes back too.
  const coins = await coinsOf(t);
  if (!coins.length) {
    // Gone because the signed trade went through: done, not a failed refund.
    if (t.signed && (await onChain(t.signed.txid))) return save({ ...t, state: 'done' });
    // Spent by something this page has no record of: what it was, read from the chain.
    return spent(t);
  }
  const built = JSON.parse(ctx.W.build_trade_cancel(JSON.stringify({ secret: t.key.secret, blinding: t.key.blinding, coins: coins.map((c) => ({ tx: c.hex, vout: c.vout })), to: t.to, genesis: ctx.NETWORK.genesis })));
  // Liquid's fees are paid in L-BTC, so sending L-USDt back needs some: asked for only now (the user's decision, 2026-12-02), the
  // refund's own fee at Liquid's floor, and anything over it comes back with the L-USDt.
  if (built.need) return save({ ...t, state: 'refund-fee', byMaker: !!abandonedByMaker, need: built.need });
  await ctx.esplora()[0].broadcast(built.tx);
  save({ ...t, state: 'cancelled', cancel: built.txid, cancelBlinders: built.blinders, byMaker: !!abandonedByMaker });
}

// Waiting for the taker's coins: enough of the asset it gives starts the trade. Anything else that arrived (too little, the other
// asset, or one this trade doesn't use) is said, with what's wrong, and can be returned. Kept with the trade only when it changes.
// Assets this page doesn't trade, by id: their registry entry once looked up, or null where there is none.
const assetInfo = new Map();
async function assetOf(id) {
  if (!assetInfo.has(id)) {
    const r = await ctx.esplora()[0].asset(id).catch(() => null);
    assetInfo.set(id, r?.ticker || r?.name ? { ticker: r.ticker ?? null, name: r.name ?? null, precision: Number.isInteger(r.precision) ? r.precision : 0 } : null);
  }
  return assetInfo.get(id);
}

async function deposited(t) {
  const coins = await coinsOf(t);
  const give = BigInt(t.give);
  const of = (pred) => coins.filter(pred).reduce((a, c) => a + BigInt(c.amount), 0n);
  const right = (c) => (t.side === 'buy' ? c.is_usdt : c.is_lbtc);
  const confirmed = of((c) => right(c) && c.confirmations >= 1);
  // Enough, confirmed: the trade goes on. What is over the amount comes back with it, as change, and the card says so.
  if (confirmed >= give) return save({ ...t, state: 'funded', arrived: null, seen: null, extra: confirmed > give ? (confirmed - give).toString() : null });
  // Enough, but some still in the mempool: said, and waited for.
  if (of(right) >= give) {
    await nextBlockAt(t);
    if (!t.seen) save({ ...t, seen: true, arrived: null });
    else ctx.render();
    return;
  }
  const arrived = coins.length ? await Promise.all(coins.map(async (c) => ({
    asset: c.asset, amount: c.amount, usdt: c.is_usdt, lbtc: c.is_lbtc, info: c.is_usdt || c.is_lbtc ? null : await assetOf(c.asset),
  }))) : null;
  if (JSON.stringify(arrived) !== JSON.stringify(t.arrived ?? null)) save({ ...t, arrived });
  else ctx.render();
}

// When the next Liquid block is due, in ms: 60 seconds after the latest one's timestamp (measured on testnet and mainnet,
// 2026-12-02: 59 to 61 seconds apart). Read once per trade, when its coins are first seen, so the countdown runs once (the
// user's decision); tried again every 10 seconds only while it can't be read.
let nextBlock = { trade: null, at: null, read: 0 };
// A block's timestamp is when the federation made it. The page sees its confirmation only once the block has spread and Esplora has
// indexed it, and at its next look: 10 to 15 s later, as taken on testnet (2026-12-09). Without this, "due now" came that much early.
const SEEN_AFTER_BLOCK_S = 15;
async function nextBlockAt(t) {
  if (nextBlock.trade !== t.id || (!nextBlock.at && Date.now() - nextBlock.read > 10_000)) {
    const ts = await ctx.esplora()[0].tipTime().catch(() => null);
    // The block's time is the federation's clock, near true time; this computer's may be off. Bitfinex's clock, which the book's
    // connection keeps within milliseconds, gives the offset; without a live book, this computer's clock is used as it is.
    const offset = (live()?.at ?? Date.now()) - Date.now();
    nextBlock = { trade: t.id, at: Number.isFinite(ts) ? (ts + 60 + SEEN_AFTER_BLOCK_S) * 1000 - offset : null, read: Date.now() };
  }
  return nextBlock.at;
}

// What arrived at the one-time address, and why it doesn't start the trade.
function arrivedText(t) {
  // Another asset by its registry ticker and name, in its own decimals; with no entry, by its id.
  const inUnits = (amount, places) => {
    const v = BigInt(amount);
    const unit = 10n ** BigInt(places);
    return places ? `${v / unit}.${(v % unit).toString().padStart(places, '0')}` : `${v}`;
  };
  const other = (c) => (c.info
    ? `${inUnits(c.amount, c.info.precision)} ${c.info.ticker ?? ''}${c.info.name ? ` (${c.info.name})` : ''}`.replace('  ', ' ')
    : `${c.amount} units of asset ${c.asset.slice(0, 8)}…`);
  const name = (c) => (c.usdt ? `${usd(c.amount)} L-USDt` : c.lbtc ? `${btc(c.amount)} L-BTC` : other(c));
  const right = t.arrived.filter((c) => (t.side === 'buy' ? c.usdt : c.lbtc));
  const why = !right.length ? `this trade takes ${gives(t.side)}`
    : `that is less than ${fmt(t.side, t.give)}`;
  return `Arrived at the one-time address: ${t.arrived.map(name).join(', ')}. It doesn't start the trade: ${why}. Send the rest, or take what arrived back.`;
}

// A trade back from its recovery file: its coins still at the one-time address, it goes on; gone, the address was used and the
// trade is over, so it isn't offered to be paid again; never paid, it waits for the coins as at the start.
let lookingUp = false;
async function restored(t) {
  // One look at a time: the watch ticks each second, and an address's history can take longer.
  if (lookingUp) return;
  lookingUp = true;
  try {
    await lookUp(t);
  } finally {
    lookingUp = false;
  }
}
async function lookUp(t) {
  if (await funded(t)) return save({ ...t, state: 'funded' });
  // Some coins, but short: nothing more is asked of a used address, only a refund.
  if ((await coinsOf(t)).some((c) => c.is_usdt || c.is_lbtc)) return save({ ...t, state: 'no-offer', asks: MAX_ASKS, why: "Less than this trade's amount is at its one-time address." });
  const history = await ctx.esplora()[0].history(ctx.W.plain_address(t.key.address));
  if (history.length) return spent(t);
  save({ ...t, state: 'deposit' });
}

// What spent the one-time address's coins, from the chain, when this page has no record of it (signed in another tab or browser,
// or before a reload lost the step): the transaction that spent from the address, and what it was. With coins of others too and a
// payment to the taker's address, the trade; with only the address's coins and a payment there, a refund; otherwise something
// else, such as the recovery file used elsewhere. `null` if the chain can't be read now.
async function spentBy(t) {
  try {
    const es = ctx.esplora()[0];
    const ours = ctx.W.address_script(t.key.address);
    const to = ctx.W.address_script(t.to);
    for (const tx of await es.history(ctx.W.plain_address(t.key.address))) {
      const inputs = tx.vin.map((i) => i.prevout?.scriptpubkey ?? null);
      if (!inputs.includes(ours)) continue;
      const paysTo = tx.vout.some((o) => o.scriptpubkey === to);
      const others = inputs.some((s) => s !== ours);
      return { txid: tx.txid, kind: paysTo ? (others ? 'trade' : 'refund') : 'other' };
    }
    // The coins are gone, so something spent them: not listed yet, it is looked for again.
    return null;
  } catch (e) {
    ctx.log?.('warn', `trade ${t.id}: what spent its address: ${e.message}`);
    return null;
  }
}
const spent = async (t) => {
  const how = await spentBy(t);
  // The lookup takes a while: if the trade moved on meanwhile (a refund this page just sent, say), that stands.
  const cur = load();
  if (cur?.id !== t.id || cur.state !== t.state) return;
  // The very trade this page signed, gone through after the page stopped waiting for it: done, with what it signed for.
  if (how?.txid && how.txid === t.signed?.txid) return save({ ...t, state: 'done' });
  return save({ ...t, state: 'spent', spentBy: how ?? undefined });
};

// A cancel sent because the maker seemed not to complete in time races the maker's trade, which may already be on its way through
// another source: whichever confirms is what happened. The trade: done, and nothing noted against the maker. The cancel: final,
// and then noted (2026-12-08: a trade the maker sent at 26 s reached the page's source after its cancel, and won).
async function settleCancel(t) {
  if (await confirmedOn(t.signed.txid)) {
    // A mark the page made for this very trade before it checked (as it once did) comes off: the maker completed it.
    const all = abandoned();
    if (t.maker && all[t.maker]?.trade === t.signed.txid) {
      delete all[t.maker];
      localStorage.setItem(ABANDONED(ctx.NETWORK.name), JSON.stringify(all));
    }
    return save({ ...t, state: 'done', byMaker: false });
  }
  if (!t.cancel || !(await confirmedOn(t.cancel))) return;
  if (t.byMaker && t.maker && !abandoned()[t.maker]) {
    const all = abandoned();
    all[t.maker] = { at: Date.now(), trade: t.signed.txid };
    localStorage.setItem(ABANDONED(ctx.NETWORK.name), JSON.stringify(all));
  }
  save({ ...t, settled: true });
}
let lastSettleLook = 0;

// Waiting for the refund's fee: sent back once it arrives. A maker completing the trade meanwhile, which it still can, makes it done.
async function refundWhenPaid(t) {
  if (t.signed && (await onChain(t.signed.txid))) return save({ ...t, state: 'done' });
  const coins = await coinsOf(t);
  if (sum(coins, (c) => c.is_lbtc) >= BigInt(t.need)) await cancel(t, t.byMaker);
}

// ---- The view ----

function keepWatching() {
  if (watching) return;
  watching = setInterval(async () => {
    const t = load();
    // The price and the book's state are live: the form is drawn again each second while it shows an L-BTC pair.
    if (!t) {
      if (ctx.trading()) ctx.render();
      return;
    }
    try {
      if (t.state === 'deposit') await deposited(t);
      // Coins in: the maker's firm offer is asked for at once. Not confirmed in time, only a refund is left (MAX_ASKS).
      else if ((t.state === 'funded' || (t.state === 'ready' && !pressable(t))) && !asking && !accepting) {
        if ((t.asks ?? 0) >= MAX_ASKS) {
          save({ ...t, state: 'no-offer', why: "The maker's firm offer wasn't confirmed in time." });
        } else {
          asking = true;
          save({ ...t, state: 'funded', asks: (t.asks ?? 0) + 1 });
          prepare(load())
            .catch((e) => {
              const cur = load();
              if (cur?.id === t.id && cur.state === 'funded') save({ ...cur, state: 'no-offer', why: /did not answer in time/.test(e.message) ? "The maker didn't give a firm offer within a minute." : e.message });
            })
            .finally(() => { asking = false; });
        }
      }
      // Spent with no record of how, including trades saved so before the page could tell: read from the chain, every 10 s at most.
      else if (t.state === 'spent' && !t.spentBy && Date.now() - lastSpentLook > 10_000) {
        lastSpentLook = Date.now();
        await spent(t);
      }
      else if (t.state === 'signed') {
        await follow(t);
        // Still waiting: drawn again, so its countdown moves.
        if (load()?.state === 'signed') ctx.render();
      }
      else if (t.state === 'restoring') await restored(t);
      // A cancel racing a signed trade, every 10 s until one of them confirms: by each one's status, which a source answers
      // without an error for one it hasn't seen.
      else if (t.state === 'cancelled' && t.signed && !t.settled && Date.now() - lastSettleLook > 10_000) {
        lastSettleLook = Date.now();
        await settleCancel(t);
      }
      else if (t.state === 'refund-fee') await refundWhenPaid(t);
      else ctx.render();
    } catch (e) {
      ctx.log?.('warn', `trade: ${e.message}`);
    }
  }, 1_000);
}

export function initTrade(shared) {
  ctx = shared;
}

// A trade left open, by a reload or a closed tab, is followed again at once. Called once the WebAssembly is loaded and the
// network chosen, which the feed and the coins' reading need.
export function resumeTrade() {
  if (load()) {
    connect();
    keepWatching();
  }
}

// Whether a trade is under way, which takes the form's place until it is done or dropped.
export const tradeActive = () => !!load();

// A trade from its recovery file (Rescue): back in this browser, from the start. The card then goes on from wherever its coins
// are: at the one-time address, it goes on with the trade or sends them back; already gone, there is nothing left to do.
export function restoreTrade(raw) {
  const t = load();
  // The same trade, still under way here: nothing to restore. Ended here, it is looked up again, since what ended it may be wrong.
  if (t?.id === raw.id && !ENDED.includes(t.state)) return;
  if (t?.id === raw.id) localStorage.removeItem(STORE(ctx.NETWORK.name));
  if (t && t.id !== raw.id) throw new Error('Another L-BTC trade is under way in this browser. Finish or drop it first, then restore this one.');
  // Checked on the chain before anything is shown: an address already used is never shown to be paid again.
  save({ id: raw.id, side: raw.side, give: raw.give, to: raw.to, key: raw.key, created: raw.created, state: 'restoring', recoverySaved: true, restored: true });
}

// The swap form's figures for an L-BTC pair: `side` is the taker's, `typed` what it typed to give. What it would get now, the line
// about Bitfinex's book, the makers' limits on this side, and what stops it starting, if anything.
export function tradeForm(side, typed) {
  connect();
  keepWatching();
  const sides = [...ctx.tradeOffers].filter(([maker]) => ctx.shownMaker(maker)).map(([, o]) => o.offer.sides.find((x) => x.side === side)).filter(Boolean);
  const limits = sides.length ? { min: sides.reduce((a, x) => (BigInt(x.min) < a ? BigInt(x.min) : a), BigInt(sides[0].min)), max: sides.reduce((a, x) => (BigInt(x.max) > a ? BigInt(x.max) : a), 0n) } : null;
  const give = units(typed ?? '');
  const best = give && bestMaker(side, give);
  const p = best && priceFor(side, give, best.spread_bps);
  // Offers there, but every one hidden by the book's switches: said so.
  const hidden = !sides.length && [...ctx.tradeOffers].some(([, o]) => o.offer.sides.some((x) => x.side === side));
  const problem = !give ? 'Enter an amount' : hidden ? 'The makers offering trades are hidden by the switches below' : !sides.length ? 'No maker offers L-BTC trades now' : !best ? 'No maker fits this amount' : !p ? 'Waiting for a live price' : null;
  return { give, get: p ? p.get : null, getText: p ? (side === 'buy' ? btc(p.get) : usd(p.get)) : '', spread: best?.spread_bps ?? null, limits, problem };
}

// The makers' book for an L-BTC pair: every maker offering this side, its price now (Bitfinex's mid plus or minus its spread, in
// L-USDt base units per BTC, or null without a live book), its limits in what the taker gives, whether it abandoned a trade of ours
// (shown, not hidden: the user's decision), and whether it is the one a trade of `typed` would go to. Best spread first.
export function tradeBook(side, typed) {
  const give = units(typed ?? '');
  const best = give && bestMaker(side, give);
  return [...ctx.tradeOffers]
    .map(([maker, o]) => ({ maker, s: o.offer.sides.find((x) => x.side === side) }))
    .filter((x) => x.s)
    .map(({ maker, s }) => ({
      maker,
      spread: s.spread_bps,
      // For the amount typed, or before one is, for the maker's smallest trade.
      price: priceFor(side, give || BigInt(s.min), s.spread_bps)?.rate ?? null,
      min: BigInt(s.min),
      max: BigInt(s.max),
      abandoned: abandoned()[maker] ?? null,
      chosen: best?.maker === maker,
    }))
    .sort((a, b2) => a.spread - b2.spread);
}

// Starts a trade from the form: a one-time address for the taker's coins.
export function startTrade(side, typed, to) {
  const give = units(typed ?? '');
  if (!give) throw new Error('Enter an amount.');
  if (!bestMaker(side, give)) throw new Error('No maker offers this amount now.');
  start(side, give, to);
}

// Amounts as the form shows them: L-BTC to as many places as it needs, up to 8, and L-USDt to 2.
export const tradeAmountText = (side, u) => (side === 'buy' ? usd(u) : btc(u).replace(/\.?0+$/, '')).replaceAll(',', '');

export function tradeView() {
  connect();
  keepWatching();
  const { h } = ctx;
  const t = load();
  let title = t.side === 'buy' ? 'L-USDt → L-BTC' : 'L-BTC → L-USDt';
  const card = (...children) => {
    const el = h('div', { class: 'card trade', id: 'trade' }, h('h2', {}, title), ...children,
      working === t.id && h('p', { class: 'status spin', id: 'trade-working' }, 'Working on it…'));
    if (working === t.id) for (const b of el.querySelectorAll('button')) b.disabled = true;
    return el;
  };
  const book = null;
  // What went wrong last, kept until the next press: the card is drawn again each second, which would wipe it.
  // Only on the card it happened on: once the trade moves on, it no longer applies.
  const shownError = lastError?.id === t.id && lastError.state === t.state ? lastError.text : '';
  const status = h('p', { class: 'warn', id: 'trade-status', hidden: !shownError }, shownError);
  const run = (f) => async (e) => {
    if (working) return;
    e.currentTarget.disabled = true;
    lastError = null;
    working = t.id;
    ctx.render();
    try {
      await f();
    } catch (err) {
      lastError = { id: t.id, state: t.state, text: err.message };
      ctx.log?.('warn', `trade ${t.id}: ${err.message}`);
    } finally {
      working = null;
      ctx.render();
    }
  };
  const extraNote = t.extra && h('p', { class: 'note', id: 'trade-extra' }, `${fmt(t.side, t.extra)} more than the trade's amount arrived: it comes back to your address with the trade.`);

  const head = h('p', { class: 'note' }, `${t.side === 'buy' ? 'Buying L-BTC' : 'Selling L-BTC'}: ${fmt(t.side, t.give)} → your address ${t.to.slice(0, 10)}…${t.to.slice(-6)}`);
  // The one-time address, to copy or scan, as a swap's pay address is shown.
  const payTo = () => [ctx.copyable('pay-address', t.key.address, t.key.address, 'Address'), ctx.qr(t.key.address)];
  // Before the address shows: a recovery file saved and read back, so the coins don't depend on this browser's storage.
  if (t.state === 'deposit' && !t.recoverySaved) {
    return card(head, ctx.tradeRecovery(t, () => save({ ...load(), recoverySaved: true })),
      h('button', { class: 'btn quiet', onclick: () => forget() }, 'Cancel. Nothing was sent'), status);
  }
  // What both review cards show: the trade's facts, with `last` as the final row. The buttons go after everything else.
  const row = (label, value, attrs = {}) => h('div', {}, h('dt', {}, label), h('dd', attrs, value));
  const facts = (p, maker, last) => h('dl', { class: 'facts' },
    row('You send', fmt(t.side, t.give)),
    row('You receive', p ? `${maker ? '' : '≈ '}${fmtGet(t.side, p.get)}` : 'No live price', { id: 'trade-get' }),
    p && row('Price', `${usd(p.rate)} L-USDt per L-BTC`, { id: 'trade-rate' }),
    maker && row('Maker', `${maker.slice(0, 8)}…${maker.slice(-6)}`, { class: 'mono' }),
    row('Paid to', `${t.to.slice(0, 10)}…${t.to.slice(-6)}`, { class: 'mono' }),
    row('Network fee', 'Paid by the maker'),
    row('If the maker never completes it', 'The page cancels it after 30 s and returns your coins'),
    last);
  // Coins seen in the mempool: the review already, priced live from the best maker's spread, Accept off until they confirm.
  if (t.state === 'deposit' && t.seen && !t.arrived) {
    title = 'Accept the trade';
    const best = bestMaker(t.side, BigInt(t.give));
    const p = best && priceFor(t.side, BigInt(t.give), best.spread_bps);
    const due = nextBlock.trade !== t.id || !nextBlock.at ? 'waiting for 1 confirmation'
      : nextBlock.at > Date.now() ? `waiting for 1 confirmation, in about ${Math.ceil((nextBlock.at - Date.now()) / 1000)} s`
        : 'waiting for 1 confirmation, due now';
    return card(facts(p, null, row('Your coins', h('span', { id: 'trade-seen' }, `In the mempool, ${due}`))),
      h('p', { class: 'note' }, "Once they confirm, the maker makes a firm offer, and the price follows Bitfinex's book until you accept."),
      status,
      h('button', { class: 'btn spin', id: 'trade-accept', disabled: true }, 'Accept: waiting for 1 confirmation'));
  }
  if (t.state === 'deposit') {
    const amount = (t.side === 'buy' ? show(t.give, 8) : btc(t.give)).replaceAll(',', '');
    return card(head, h('p', { class: 'note' }, `Send exactly this amount of ${gives(t.side)}, once, from any Liquid wallet:`),
      ctx.copyable('pay-amount', `${amount} ${gives(t.side)}`, amount, 'Amount'), payTo(),
      t.arrived ? h('p', { class: 'warn', id: 'trade-arrived' }, arrivedText(t))
        : h('p', { class: 'status spin' }, 'Waiting for your coins…'),
      t.arrived && h('button', { class: 'btn', id: 'trade-return', onclick: run(() => cancel(t, false)) }, 'Return my coins to my address'),
      // Never drops a trade whose address holds coins: they would be left behind.
      !t.arrived && h('button', {
        class: 'btn quiet', id: 'trade-drop', onclick: run(async () => {
          if ((await coinsOf(t)).length) throw new Error('Coins are at the one-time address: return them to your address instead.');
          forget();
        }),
      }, 'Cancel (only if you sent nothing)'), status);
  }
  if (t.state === 'refund-fee') {
    return card(head,
      t.byMaker && h('p', { class: 'warn' }, "The maker didn't complete the trade in time, so the page is sending your coins back. The makers' book notes it beside this maker."),
      h('p', { class: 'note', id: 'trade-fee' }, `Liquid's fees are paid in L-BTC, which the one-time address doesn't hold. Send at least this much L-BTC to it, from any Liquid wallet, for the refund's network fee: everything at the one-time address then comes back to your address, with any L-BTC the fee doesn't use.`),
      ctx.copyable('pay-amount', `${btc(t.need).replace(/0+$/, '')} L-BTC (${t.need} sats)`, btc(t.need).replace(/0+$/, ''), 'Amount'),
      payTo(),
      h('p', { class: 'status spin' }, 'Waiting for the L-BTC…'), status);
  }
  if (t.state === 'funded') {
    return card(head, book, h('p', { class: 'good' }, 'Your coins arrived and confirmed.'), extraNote,
      h('p', { class: 'status spin', id: 'trade-asking' }, "Asking the maker for its firm offer…"), status);
  }
  if (t.state === 'no-offer') {
    const again = (t.asks ?? 0) < MAX_ASKS;
    return card(head, h('p', { class: 'warn', id: 'trade-no-offer' }, `${(t.why ?? 'The maker gave no firm offer.').replace(/([^.!?])$/, '$1.')} Your coins are at the one-time address: ${again ? 'take them back, or ask again' : 'take them back'}.`),
      h('button', { class: 'btn', id: 'trade-return', onclick: run(() => cancel(t, false)) }, 'Return my coins to my address'),
      again && h('button', { class: 'btn quiet', id: 'trade-again', onclick: run(() => save({ ...t, state: 'funded' })) }, 'Ask again'), status);
  }
  if (t.state === 'ready') {
    const left = Math.max(0, Math.ceil(confirmLeft(t) / 1000));
    const p = priceFor(t.side, BigInt(t.give), t.spread);
    const drawn = Date.now();
    shownQuote = p ? { id: t.id, price: p, drawn } : null;
    // Laid out as a swap's quote is reviewed: the facts and notes, then Accept or Cancel, last.
    title = 'Accept the trade';
    return card(facts(p, t.maker),
      extraNote,
      h('p', { class: 'note' }, "The price follows Bitfinex's book until you accept. Then it's fixed, and the trade can't be taken back."),
      status,
      // Kept across redraws (data-morph), its countdown changing in place: its handler reads the trade and the quote at the click.
      h('button', { class: 'btn', id: 'trade-accept', 'data-morph': `${t.id}:${t.readyRumor}`, disabled: !p || !pressable(t), onclick: (e) => {
        // Taken at the click itself: `run` draws the card again (to say it's working) before it accepts, which would read a newer price.
        const now = load();
        const quote = shownQuote?.id === now?.id ? shownQuote : null;
        return run(() => accept(now, quote))(e);
      } }, p ? `Accept (${left} s left)` : 'No live price'),
      // Read at the press too: this button is kept across redraws, and across a new offer.
      h('button', { class: 'btn quiet', id: 'trade-return', onclick: run(() => cancel(load() ?? t, false)) }, 'Cancel and return my coins'));
  }
  if (t.state === 'restoring') {
    return card(head, h('p', { class: 'status spin', id: 'trade-restoring' }, 'Restored from its recovery file. Looking up its one-time address on the chain…'));
  }
  if (t.state === 'spent') {
    const plain = ctx.W.plain_address(t.key.address);
    const how = t.spentBy;
    const link = how?.txid
      ? h('a', { href: `${ctx.NETWORK.explorer}/tx/${how.txid}`, target: '_blank', rel: 'noopener noreferrer' }, 'The transaction on the explorer')
      : h('a', { href: `${ctx.NETWORK.explorer}/address/${plain}`, target: '_blank', rel: 'noopener noreferrer' }, 'The one-time address on the explorer');
    // Read from the chain: what spent the address's coins. Only an unknown spend warns.
    const said = how?.kind === 'trade'
      ? h('p', { class: 'good', id: 'trade-spent' }, `The trade went through: the ${t.side === 'buy' ? 'L-BTC' : 'L-USDt'} was paid to your address. This page didn't follow it to the end, so its amount isn't shown here; your wallet and the explorer show it.`)
      : how?.kind === 'refund'
        ? h('p', { class: 'good', id: 'trade-spent' }, 'Your coins came back to your address.')
        : how?.kind === 'other'
          ? h('p', { class: 'warn', id: 'trade-spent' }, "The coins at the one-time address were sent somewhere other than your address. Only its key can do that: was its recovery file used in another browser? The explorer shows where they went.")
          : h('p', { class: 'status spin', id: 'trade-spent' }, 'The one-time address was spent: looking up what spent it…');
    return card(head, said, h('p', { class: 'note' }, link),
      h('button', { class: 'btn', id: 'trade-drop', onclick: () => forget() }, how?.kind === 'trade' || how?.kind === 'refund' ? 'New trade' : 'Drop it'));
  }
  if (t.state === 'signed') {
    const left = Math.max(0, Math.ceil((t.signed.sent + CANCEL_AFTER_MS - Date.now()) / 1000));
    // Two lines by design: a long sentence wrapped wherever the card's width put it, leaving "it: 25 s left." alone below.
    return card(head, h('p', { class: 'status spin', id: 'trade-waiting' },
      `Signed: ${fmtGet(t.side, t.signed.get)} `, h('span', { class: 'nowrap' }, `at ${usd(effectivePrice(t.side, t.give, t.signed.get))} L-USDt/BTC.`), h('br'), left
      ? `Waiting for the maker to complete it: ${left} s left.`
      : "The maker didn't complete it in time: sending your coins back…"), status);
  }
  // A transaction on the explorer, with what this page paid to the taker's address shown in the clear.
  const onExplorer = (txid, blinders) => h('p', { class: 'note' }, h('a', {
    class: 'explorer-trade', href: `${ctx.NETWORK.explorer}/tx/${txid}${blinders ? `#blinded=${blinders}` : ''}`, target: '_blank', rel: 'noopener noreferrer',
  }, blinders ? 'See on the explorer, with your amount unblinded' : 'See on the explorer'));
  if (t.state === 'done') {
    return card(head, h('p', { class: 'good', id: 'trade-done' }, `Done: ${fmtGet(t.side, t.signed.get)} paid to your address.`),
      onExplorer(t.signed.txid, t.signed.blinders),
      h('button', { class: 'btn', onclick: () => forget() }, 'New trade'));
  }
  // Sent, not yet confirmed: said plainly, with no way on until it settles. Should the maker's trade confirm instead, the card
  // becomes the done one.
  const why = t.declined ? `The maker declined: ${t.declined}.` : "The maker didn't complete the trade within 30 seconds.";
  if (t.signed && !t.settled) {
    return card(head, h('p', { class: 'warn', id: 'trade-why' }, why),
      h('p', { class: 'status spin', id: 'trade-cancelled' }, 'Your coins are on their way back to your address: waiting for 1 confirmation.'),
      onExplorer(t.cancel, t.cancelBlinders));
  }
  return card(head, h('p', { class: t.byMaker ? 'warn' : 'note', id: 'trade-cancelled' },
    t.byMaker ? `${why} Your coins went back to your address. The makers' book notes it beside this maker.` : 'Your coins went back to your address.'),
  onExplorer(t.cancel, t.cancelBlinders),
  h('button', { class: 'btn', onclick: () => forget() }, 'New trade'));
}
