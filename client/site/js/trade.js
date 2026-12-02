// L-BTC against L-USDt in one Liquid transaction (docs/lbtc.md): the page's side. The taker sends to a one-time address the page
// holds, asks a maker for a firm offer of its coins (a minute, no price), watches Bitfinex's book live, and accepts at the price
// shown, irrevocably, by signing the whole trade. The maker signs last and broadcasts; if the trade isn't in the mempool within 15
// seconds, the page cancels, which also returns the coins. What the taker gets, and its change, go to its own address.
//
// app.js gives this module what it shares: the WebAssembly, the network, the Esplora clients, the relays and the messaging.

const STORE = (network) => `liq2any.trade.${network}`;
const ABANDONED = (network) => `liq2any.trade-abandoned.${network}`;
const CANCEL_AFTER_MS = 15_000;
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
// A Swap press being carried out: no new offer is asked for meanwhile, which would overwrite the trade it signs.
let accepting = false;
// How long the maker has to answer with its firm offer before the page offers the refund (the user's decision, 2026-12-02).
const MAKER_ANSWER_MS = 60_000;
// One firm offer, with 30 seconds to confirm it; then only a refund (the user's decision, 2026-12-02), so a taker can't keep a
// maker's coins tied up by asking without trading.
const CONFIRM_MS = 30_000;
const MAX_ASKS = 1;
// Until the 5 seconds are up, or the maker's hold ends, whichever is first: the maker takes no acceptance after that.
const confirmLeft = (t) => Math.min(t.readyAt + CONFIRM_MS, (t.ready.valid_until - 1) * 1000) - Date.now();

const read = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
};
const load = () => read(STORE(ctx.NETWORK.name), null);
const save = (t) => { localStorage.setItem(STORE(ctx.NETWORK.name), JSON.stringify(t)); ctx.render(); };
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
    if (abandoned()[maker]) continue;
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
async function funded(t) {
  const coins = await coinsOf(t);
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

// The price on the Swap button is what gets signed (the user's decision, 2026-12-02): `shown` is that quote and when it was drawn.
// Older than this, it is read again: the same amount is signed at the newer moment; a different one isn't signed, and the button
// shows it instead.
const SHOWN_MAX_MS = 2_000;

async function accept(t, shown) {
  if (accepting) return;
  const now = load();
  if (now?.state !== 'ready' || now.readyRumor !== t.readyRumor || confirmLeft(now) <= 0) throw new Error('Too late for that offer: a new one is being asked for. Nothing was sent.');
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
    if (price && fresh.get !== price.get) {
      ctx.render();
      throw new Error(`The price moved: you'd now get ${fmtGet(t.side, fresh.get)}. Press again to swap at that. Nothing was sent.`);
    }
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
}

// After signing: in the mempool or confirmed is done; not there 15 seconds after sending, cancelled.
async function follow(t) {
  const es = ctx.esplora()[0];
  const seen = await es.status(t.signed.txid).then(() => true, () => false);
  if (seen) return save({ ...t, state: 'done' });
  if (Date.now() - t.signed.sent < CANCEL_AFTER_MS) return;
  try {
    await cancel(t, true);
  } catch (e) {
    // The trade may have just won the race: look once more before saying so.
    if (await es.status(t.signed.txid).then(() => true, () => false)) return save({ ...t, state: 'done' });
    throw e;
  }
}

// Every coin at the one-time address back to the taker's own address. Spending what the trade would spend, it also stops it. L-USDt
// alone can't pay the fee: then the page asks for a little L-BTC at the same address, and sends everything back once it is there.
async function cancel(t, abandonedByMaker) {
  if (abandonedByMaker && t.maker && !abandoned()[t.maker]) {
    const all = abandoned();
    all[t.maker] = { at: Date.now(), trade: t.signed?.txid };
    localStorage.setItem(ABANDONED(ctx.NETWORK.name), JSON.stringify(all));
  }
  const coins = (await coinsOf(t)).filter((c) => c.is_usdt || c.is_lbtc);
  if (!coins.length) {
    // Gone because the signed trade went through: done, not a failed refund.
    if (t.signed && (await ctx.esplora()[0].status(t.signed.txid).then(() => true, () => false))) return save({ ...t, state: 'done' });
    // Spent by something this page has no record of: said so, with the address to look up, and the trade can be dropped.
    return save({ ...t, state: 'spent' });
  }
  const built = JSON.parse(ctx.W.build_trade_cancel(JSON.stringify({ secret: t.key.secret, blinding: t.key.blinding, coins: coins.map((c) => ({ tx: c.hex, vout: c.vout })), to: t.to, genesis: ctx.NETWORK.genesis })));
  // Liquid's fees are paid in L-BTC, so sending L-USDt back needs some: asked for only now (the user's decision, 2026-12-02), the
  // refund's own fee at Liquid's floor, and anything over it comes back with the L-USDt.
  if (built.need) return save({ ...t, state: 'refund-fee', byMaker: !!abandonedByMaker, need: built.need });
  await ctx.esplora()[0].broadcast(built.tx);
  save({ ...t, state: 'cancelled', cancel: built.txid, cancelBlinders: built.blinders, byMaker: !!abandonedByMaker });
}

// Waiting for the refund's fee: sent back once it arrives. A maker completing the trade meanwhile, which it still can, makes it done.
async function refundWhenPaid(t) {
  if (t.signed && (await ctx.esplora()[0].status(t.signed.txid).then(() => true, () => false))) return save({ ...t, state: 'done' });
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
      if (t.state === 'deposit' && (await funded(t))) save({ ...t, state: 'funded' });
      // Coins in: the maker's firm offer is asked for at once. Not confirmed in time, only a refund is left (MAX_ASKS).
      else if ((t.state === 'funded' || (t.state === 'ready' && confirmLeft(t) <= 0)) && !asking && !accepting) {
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
      else if (t.state === 'signed') await follow(t);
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
  if (t?.id === raw.id) return;
  if (t) throw new Error('Another L-BTC trade is under way in this browser. Finish or drop it first, then restore this one.');
  save({ id: raw.id, side: raw.side, give: raw.give, to: raw.to, key: raw.key, created: raw.created, state: 'deposit', recoverySaved: true, restored: true });
}

// The swap form's figures for an L-BTC pair: `side` is the taker's, `typed` what it typed to give. What it would get now, the line
// about Bitfinex's book, the makers' limits on this side, and what stops it starting, if anything.
export function tradeForm(side, typed) {
  connect();
  keepWatching();
  const b = live();
  // Said only while there is no live book, as the reason there is no price.
  const bookLine = b ? null : 'Connecting to Bitfinex\'s book… No trade without a live price.';
  const sides = [...ctx.tradeOffers].filter(([maker]) => !abandoned()[maker]).map(([, o]) => o.offer.sides.find((x) => x.side === side)).filter(Boolean);
  const limits = sides.length ? { min: sides.reduce((a, x) => (BigInt(x.min) < a ? BigInt(x.min) : a), BigInt(sides[0].min)), max: sides.reduce((a, x) => (BigInt(x.max) > a ? BigInt(x.max) : a), 0n) } : null;
  const give = units(typed ?? '');
  const best = give && bestMaker(side, give);
  const p = best && priceFor(side, give, best.spread_bps);
  const problem = !give ? 'Enter an amount' : !sides.length ? 'No maker offers L-BTC trades now' : !best ? 'No maker fits this amount' : !p ? 'Waiting for a live price' : null;
  return { give, get: p ? p.get : null, getText: p ? (side === 'buy' ? btc(p.get) : usd(p.get)) : '', spread: best?.spread_bps ?? null, bookLine, limits, problem };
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
  const b = live();
  const card = (...children) => h('div', { class: 'card trade', id: 'trade' }, h('h2', {}, t.side === 'buy' ? 'L-USDt → L-BTC' : 'L-BTC → L-USDt'), ...children);
  const book = !b && h('p', { class: 'note', id: 'trade-book' }, 'Connecting to Bitfinex\'s book… No trade without a live price.');
  // What went wrong last, kept until the next press: the card is drawn again each second, which would wipe it.
  const status = h('p', { class: 'warn', id: 'trade-status', hidden: !(lastError?.id === t.id) }, lastError?.id === t.id ? lastError.text : '');
  const run = (f) => async (e) => {
    e.currentTarget.disabled = true;
    lastError = null;
    try {
      await f();
    } catch (err) {
      lastError = { id: t.id, text: err.message };
      ctx.log?.('warn', `trade ${t.id}: ${err.message}`);
      ctx.render();
    }
  };
  const giveBack = t.state === 'ready' && h('button', { class: 'btn quiet', id: 'trade-return', onclick: run(() => cancel(t, false)) }, 'Return my coins to my address');

  const head = h('p', { class: 'note' }, `${t.side === 'buy' ? 'Buying L-BTC' : 'Selling L-BTC'}: ${fmt(t.side, t.give)} → your address ${t.to.slice(0, 10)}…${t.to.slice(-6)}`);
  // The one-time address, to copy or scan, as a swap's pay address is shown.
  const payTo = () => [ctx.copyable('pay-address', t.key.address, t.key.address, 'Address'), ctx.qr(t.key.address)];
  // Before the address shows: a recovery file saved and read back, so the coins don't depend on this browser's storage.
  if (t.state === 'deposit' && !t.recoverySaved) {
    return card(head, ctx.tradeRecovery(t, () => save({ ...load(), recoverySaved: true })),
      h('button', { class: 'btn quiet', onclick: () => forget() }, 'Cancel. Nothing was sent'), status);
  }
  if (t.state === 'deposit') {
    const amount = (t.side === 'buy' ? show(t.give, 8) : btc(t.give)).replaceAll(',', '');
    return card(head, h('p', { class: 'note' }, `Send exactly this amount of ${gives(t.side)}, once, from any Liquid wallet:`),
      ctx.copyable('pay-amount', `${amount} ${gives(t.side)}`, amount, 'Amount'), payTo(),
      h('p', { class: 'status spin' }, 'Waiting for your coins…'),
      t.restored && h('p', { class: 'note' }, 'Restored from its recovery file. If this trade already went through, or its coins already came back, nothing is left at this address: drop it below.'),
      h('button', { class: 'btn quiet', onclick: () => forget() }, t.restored ? 'Drop it' : 'Cancel (only if you sent nothing)'), status);
  }
  if (t.state === 'refund-fee') {
    return card(head,
      t.byMaker && h('p', { class: 'warn' }, "The maker didn't complete the trade in time, so the page is sending your coins back. This maker is skipped from now on."),
      h('p', { class: 'note', id: 'trade-fee' }, `Liquid's fees are paid in L-BTC, which the one-time address doesn't hold. Send at least this much L-BTC to it, from any Liquid wallet, for the refund's network fee: your ${gives(t.side)} then comes back to your address, with any L-BTC the fee doesn't use.`),
      ctx.copyable('pay-amount', `${btc(t.need).replace(/0+$/, '')} L-BTC (${t.need} sats)`, btc(t.need).replace(/0+$/, ''), 'Amount'),
      payTo(),
      h('p', { class: 'status spin' }, 'Waiting for the L-BTC…'), status);
  }
  if (t.state === 'funded') {
    return card(head, book, h('p', { class: 'good' }, 'Your coins arrived.'),
      h('p', { class: 'status spin', id: 'trade-asking' }, "Asking the maker for its firm offer…"), status);
  }
  if (t.state === 'no-offer') {
    const again = (t.asks ?? 0) < MAX_ASKS;
    return card(head, h('p', { class: 'warn', id: 'trade-no-offer' }, `${t.why ?? 'The maker gave no firm offer.'} Your coins are at the one-time address: ${again ? 'take them back, or ask again' : 'take them back'}.`),
      h('button', { class: 'btn', id: 'trade-return', onclick: run(() => cancel(t, false)) }, 'Return my coins to my address'),
      again && h('button', { class: 'btn quiet', id: 'trade-again', onclick: run(() => save({ ...t, state: 'funded' })) }, 'Ask again'), status);
  }
  if (t.state === 'ready') {
    const left = Math.max(0, Math.ceil(confirmLeft(t) / 1000));
    const p = priceFor(t.side, BigInt(t.give), t.spread);
    const drawn = Date.now();
    return card(head, book,
      h('p', { class: 'big', id: 'trade-price' }, p ? `You get ${fmtGet(t.side, p.get)}` : 'No live price: swapping is off until the book is back.'),
      h('button', { class: 'btn', id: 'trade-accept', disabled: !p || !left, onclick: run(() => accept(t, { price: p, drawn })) }, p ? `Swap: ${fmt(t.side, t.give)} for ${fmtGet(t.side, p.get)} (${left})` : 'No live price'),
      h('p', { class: 'note' }, "The price follows Bitfinex's book until you press, and is then fixed: the swap can't be taken back. The maker completes it within 15 seconds, or the page cancels it."),
      giveBack, status);
  }
  if (t.state === 'spent') {
    const plain = ctx.W.plain_address(t.key.address);
    return card(head, h('p', { class: 'warn', id: 'trade-spent' }, "Nothing is at the one-time address any more: its coins were spent, and this page has no record of how. If you pressed Swap, the trade most likely went through: look for it at your address. The explorer shows where the coins went."),
      h('p', { class: 'note' }, h('a', { href: `${ctx.NETWORK.explorer}/address/${plain}`, target: '_blank', rel: 'noopener noreferrer' }, 'The one-time address on the explorer')),
      h('button', { class: 'btn', id: 'trade-drop', onclick: () => forget() }, 'Drop it'));
  }
  if (t.state === 'signed') {
    const waited = Math.floor((Date.now() - t.signed.sent) / 1000);
    return card(head, h('p', { class: 'status spin' }, `Signed at ${fmtGet(t.side, t.signed.get)}. Waiting for the maker to complete it… ${waited}s of 15.`), status);
  }
  // A transaction on the explorer, with what this page paid to the taker's address shown in the clear.
  const onExplorer = (txid, blinders) => h('p', { class: 'note' }, h('a', {
    class: 'explorer-trade', href: `${ctx.NETWORK.explorer}/tx/${txid}${blinders ? `#blinded=${blinders}` : ''}`, target: '_blank', rel: 'noopener noreferrer',
  }, blinders ? 'On the explorer, with your amounts unblinded' : 'On the explorer'));
  if (t.state === 'done') {
    return card(head, h('p', { class: 'good', id: 'trade-done' }, `Done: ${fmtGet(t.side, t.signed.get)} paid to your address.`),
      onExplorer(t.signed.txid, t.signed.blinders),
      h('button', { class: 'btn', onclick: () => forget() }, 'New trade'));
  }
  return card(head, h('p', { class: t.byMaker ? 'warn' : 'note', id: 'trade-cancelled' },
    t.byMaker ? `The maker didn't complete it in time, so the page cancelled it: your coins went back to your address. This maker is skipped from now on.`
      : 'Your coins went back to your address.'),
  onExplorer(t.cancel, t.cancelBlinders),
  h('button', { class: 'btn', onclick: () => forget() }, 'New trade'));
}
