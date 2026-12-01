// L-BTC against L-USDt in one Liquid transaction (docs/lbtc.md): the page's side. The taker sends to a one-time address the page
// holds, asks a maker for a firm offer of its coins (a minute, no price), watches Bitfinex's book live, and accepts at the price
// shown, irrevocably, by signing the whole trade. The maker signs last and broadcasts; if the trade isn't in the mempool within 15
// seconds, the page cancels, which also returns the coins. What the taker gets, and its change, go to its own address.
//
// app.js gives this module what it shares: the WebAssembly, the network, the Esplora clients, the relays and the messaging.

const STORE = (network) => `liq2any.trade.${network}`;
const ABANDONED = (network) => `liq2any.trade-abandoned.${network}`;
const CANCEL_AFTER_MS = 15_000;
// With L-USDt, this much L-BTC goes along, so a cancel can pay its fee; the trade gives it back as change.
const CANCEL_FEE_SATS = 100n;
const BITFINEX = 'wss://api-pub.bitfinex.com/ws/2';

let ctx = null;
let feed = null;
let socket = null;
let ticking = null;
let watching = null;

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

const priceFor = (side, give, spread) => {
  const b = live();
  if (!b) return null;
  try {
    return { get: BigInt(ctx.W.trade_get(side, give.toString(), b.mid, spread)), mid: b.mid, at: b.at };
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

// Enough at the one-time address: what the taker gives, and with L-USDt the cancel's L-BTC.
async function funded(t) {
  const coins = await coinsOf(t);
  const sum = (pred) => coins.filter(pred).reduce((a, c) => a + BigInt(c.amount), 0n);
  const give = BigInt(t.give);
  const ok = t.side === 'buy' ? sum((c) => c.is_usdt) >= give && sum((c) => c.is_lbtc) >= CANCEL_FEE_SATS : sum((c) => c.is_lbtc) >= give;
  return ok ? coins.filter((c) => c.is_usdt || c.is_lbtc) : null;
}

async function prepare(t) {
  const best = bestMaker(t.side, BigInt(t.give));
  if (!best) throw new Error(`No maker offers this trade now. Try another amount later, or take your coins back.`);
  const nostr = JSON.parse(ctx.W.new_nostr_key());
  const n = { id: JSON.parse(ctx.W.new_nostr_key()).secret, nostr, maker: best.maker, onMessage: () => {} };
  ctx.negotiations.set(nostr.public, n);
  ctx.relays().subscribe(`trade-${nostr.public.slice(0, 12)}`, { kinds: [ctx.WRAP_KIND], '#p': [nostr.public], since: ctx.now() - 300 });
  await new Promise((r) => setTimeout(r, 300));
  const request = { side: t.side, give: t.give };
  const answered = ctx.waitFor(n, (g) => ['trade-ready', 'rfq-reject'].includes(g.body.type), 15_000, "the maker's firm offer");
  ctx.sendTo(n, 'trade-prepare', request);
  const got = await answered;
  if (got.body.type === 'rfq-reject') throw new Error(`The maker declined: ${got.body.body.reason}.`);
  const problem = ctx.W.check_trade_ready(JSON.stringify(request), JSON.stringify(got.body.body), BigInt(ctx.now()));
  if (problem) throw new Error(`The maker's offer isn't acceptable: ${problem}.`);
  save({ ...t, state: 'ready', maker: best.maker, spread: best.spread_bps, n: { id: n.id, nostr }, ready: got.body.body, readyRumor: got.rumor_id });
}

async function accept(t) {
  const price = priceFor(t.side, BigInt(t.give), t.spread);
  if (!price) throw new Error("The page's view of Bitfinex's book isn't live, so there's no price to accept. Nothing was sent.");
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
  const signed = { tx: built.tx, txid: built.txid, get: price.get.toString(), mid: price.mid, at: price.at, sent: Date.now() };
  save({ ...t, state: 'signed', signed, coins: coins.map((c) => ({ tx: c.hex, vout: c.vout })) });
  const n = { id: t.n.id, nostr: t.n.nostr, maker: t.maker, onMessage: () => {} };
  ctx.negotiations.set(t.n.nostr.public, n);
  // Not the transaction, whose proofs are too big for a message: what the maker builds the same one from.
  ctx.sendTo(n, 'trade-signed', {
    ready_event: t.readyRumor, seed: built.seed, coins: built.coins, to: t.to, signatures: built.signatures, txid: built.txid,
    get: signed.get, mid: signed.mid, at: signed.at,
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

// Every coin at the one-time address back to the taker's own address. Spending what the trade would spend, it also stops it.
async function cancel(t, abandonedByMaker) {
  const coins = t.coins ?? (await funded(t))?.map((c) => ({ tx: c.hex, vout: c.vout }));
  if (!coins?.length) throw new Error('Nothing is at the one-time address to send back.');
  const built = JSON.parse(ctx.W.build_trade_cancel(JSON.stringify({ secret: t.key.secret, blinding: t.key.blinding, coins, to: t.to, genesis: ctx.NETWORK.genesis })));
  await ctx.esplora()[0].broadcast(built.tx);
  if (abandonedByMaker && t.maker) {
    const all = abandoned();
    all[t.maker] = { at: Date.now(), trade: t.signed?.txid };
    localStorage.setItem(ABANDONED(ctx.NETWORK.name), JSON.stringify(all));
  }
  save({ ...t, state: 'cancelled', cancel: built.txid, byMaker: !!abandonedByMaker });
}

// ---- The view ----

function keepWatching() {
  clearInterval(watching);
  watching = setInterval(async () => {
    const t = load();
    // The price and the book's state are live: the view is drawn again each second while it's open.
    if (!t) {
      if (location.hash === '#lbtc') ctx.render();
      return;
    }
    try {
      if (t.state === 'deposit' && (await funded(t))) save({ ...t, state: 'funded' });
      else if (t.state === 'signed') await follow(t);
      else if (location.hash === '#lbtc') ctx.render();
    } catch (e) {
      ctx.log?.('warn', `trade: ${e.message}`);
    }
  }, 1_000);
}

// The empty form, built once: what is typed stays while the view is drawn again each second.
let form = null;
function newForm(run, status) {
  const { h } = ctx;
  const side = h('select', { class: 'input', id: 'trade-side' }, h('option', { value: 'buy' }, 'Buy L-BTC with L-USDt'), h('option', { value: 'sell' }, 'Sell L-BTC for L-USDt'));
  const amount = h('input', { class: 'input', id: 'trade-amount', placeholder: 'Amount you give', inputmode: 'decimal', autocomplete: 'off' });
  const to = h('input', { class: 'input', id: 'trade-to', placeholder: 'Your Liquid address, confidential', autocomplete: 'off', spellcheck: false });
  const quote = h('p', { class: 'note', id: 'trade-quote' });
  const book = h('p', { class: 'note', id: 'trade-book' });
  const update = () => {
    const give = units(amount.value);
    const best = give && bestMaker(side.value, give);
    const p = best && priceFor(side.value, give, best.spread_bps);
    quote.textContent = !give ? `Enter what you give, in ${gives(side.value)}.` : !best ? 'No maker offers this amount now.' : !p ? 'Waiting for a live price…'
      : `Now about ${fmtGet(side.value, p.get)} (Bitfinex mid ${side.value === 'buy' ? '+' : '−'} ${best.spread_bps / 100}%). The price is fixed when you accept.`;
  };
  for (const el of [side, amount]) el.oninput = update;
  const go = h('button', { class: 'btn', id: 'trade-start', onclick: run(async () => {
    const give = units(amount.value);
    if (!give) throw new Error('Enter an amount.');
    const problem = ctx.W.address_problem(to.value.trim());
    if (problem) throw new Error(problem);
    if (!bestMaker(side.value, give)) throw new Error('No maker offers this amount now.');
    start(side.value, give, to.value.trim());
    form = null;
  }) }, 'Start: get a one-time address');
  // data-live: placed whole, never morphed into what was on screen, which would take its fields out of it.
  const card = h('div', { class: 'card trade', id: 'trade', 'data-live': '' }, h('h2', {}, 'L-BTC ↔ L-USDt'),
    h('p', { class: 'sub' }, 'One Liquid transaction, trustless: you sign first, the maker last, and it confirms whole or not at all. If the maker doesn\'t complete it within 15 seconds, the page cancels and your coins come back.'),
    book, side, amount, to, quote, go, status);
  return { card, book, update };
}

export function initTrade(shared) {
  ctx = shared;
}

export function tradeView() {
  connect();
  if (!watching) keepWatching();
  const { h } = ctx;
  const t = load();
  const b = live();
  const card = (...children) => h('div', { class: 'card trade', id: 'trade' }, h('h2', {}, 'L-BTC ↔ L-USDt'), ...children);
  const book = h('p', { class: 'note', id: 'trade-book' }, b ? `Bitfinex BTC/USDt mid ${usd(BigInt(b.mid))}, bid ${usd(BigInt(b.bid))}, ask ${usd(BigInt(b.ask))}` : 'Connecting to Bitfinex\'s book… No trade without a live price.');
  const status = h('p', { class: 'status', id: 'trade-status' });
  const run = (f) => async (e) => {
    e.currentTarget.disabled = true;
    status.textContent = '';
    try { await f(); } catch (err) { status.textContent = err.message; }
  };
  const giveBack = t && ['funded', 'ready'].includes(t.state) && h('button', { class: 'btn quiet', id: 'trade-return', onclick: run(() => cancel(t, false)) }, 'Return my coins to my address');

  if (!t) {
    // Built once and kept, so what is typed stays and focus isn't lost when the view is drawn again each second; only the book's
    // line and the price change.
    form ??= newForm(run, status);
    form.book.textContent = book.textContent;
    form.update();
    return form.card;
  }

  const head = h('p', { class: 'note' }, `${t.side === 'buy' ? 'Buying L-BTC' : 'Selling L-BTC'}: ${fmt(t.side, t.give)} → your address ${t.to.slice(0, 10)}…${t.to.slice(-6)}`);
  if (t.state === 'deposit') {
    const extra = t.side === 'buy' ? ` and ${CANCEL_FEE_SATS} sats of L-BTC (for a cancel's fee; it comes back with the trade)` : '';
    return card(head, h('p', {}, `Send exactly ${fmt(t.side, t.give)}${extra} to this one-time address, from any Liquid wallet:`),
      h('p', { class: 'mono', id: 'trade-address' }, t.key.address), ctx.qr?.(t.key.address), h('p', { class: 'status spin' }, 'Waiting for your coins…'),
      h('button', { class: 'btn quiet', onclick: () => forget() }, 'Cancel (only if you sent nothing)'), status);
  }
  if (t.state === 'funded') {
    return card(head, book, h('p', { class: 'good' }, 'Your coins arrived.'),
      h('button', { class: 'btn', id: 'trade-prepare', disabled: !b, onclick: run(() => prepare(t)) }, "Get a maker's firm offer"), giveBack, status);
  }
  if (t.state === 'ready') {
    const left = t.ready.valid_until - ctx.now();
    const p = priceFor(t.side, BigInt(t.give), t.spread);
    if (left <= 0) {
      return card(head, h('p', { class: 'warn' }, "The maker's firm offer ran out."),
        h('button', { class: 'btn', onclick: run(() => prepare({ ...t, state: 'funded' })) }, 'Ask again'), giveBack, status);
    }
    return card(head, book,
      h('p', { class: 'note' }, `The maker holds its coins for you for ${left} more seconds. Its spread: ${t.spread / 100}% to Bitfinex's mid.`),
      h('p', { class: 'big', id: 'trade-price' }, p ? `You get ${fmtGet(t.side, p.get)}` : 'No live price: accepting is off until the book is back.'),
      h('button', { class: 'btn', id: 'trade-accept', disabled: !p, onclick: run(() => accept(t)) }, p ? `Accept: ${fmt(t.side, t.give)} for ${fmtGet(t.side, p.get)}` : 'No live price'),
      h('p', { class: 'note' }, 'Accepting signs the trade: it can\'t be taken back. The maker must then complete it within 15 seconds, or the page cancels it.'),
      giveBack, status);
  }
  if (t.state === 'signed') {
    const waited = Math.floor((Date.now() - t.signed.sent) / 1000);
    return card(head, h('p', { class: 'status spin' }, `Signed at ${fmtGet(t.side, t.signed.get)}. Waiting for the maker to complete it… ${waited}s of 15.`), status);
  }
  if (t.state === 'done') {
    return card(head, h('p', { class: 'good', id: 'trade-done' }, `Done: ${fmtGet(t.side, t.signed.get)} paid to your address, in transaction ${t.signed.txid.slice(0, 12)}…`),
      h('button', { class: 'btn', onclick: () => forget() }, 'New trade'));
  }
  return card(head, h('p', { class: t.byMaker ? 'warn' : 'note', id: 'trade-cancelled' },
    t.byMaker ? `The maker didn't complete it in time, so the page cancelled it: your coins went back to your address (transaction ${t.cancel.slice(0, 12)}…). This maker is skipped from now on.`
      : `Your coins went back to your address (transaction ${t.cancel.slice(0, 12)}…).`),
  h('button', { class: 'btn', onclick: () => forget() }, 'New trade'));
}
