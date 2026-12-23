// Relay (relay.link), custodial, for a leg the taker's EVM wallet pays: a quote gives two transactions, an approval of exactly the
// amount to Relay's depository and the deposit into it, tagged with the order; Relay's solver then pays on the other chain. It is
// used only where the wallet sends on an EVM chain: out of Polygon, and in from an EVM chain.
// API: https://docs.relay.link (POST /quote/v3 with a key; POST /quote without one, deprecated, retired 2027-02-23; GET
// /intents/status/v3).
// Trust (docs.relay.link/references/protocol/components/depository, 2026-12-22): only Relay's allocator can release what the
// depository holds, so a refund of an unfilled order is Relay's to make, not enforced on chain. The page checks every call it is
// asked to send against what it asked for (checkQuote).

export const API = 'https://api.relay.link';
// SwapMarket's key, which Relay accepts only from pages at https://swapmarket.github.io (tested 2026-12-22: 401 from any other
// Origin). It is public by design: a browser can't hide it, and the origin check is what limits it. A copy of the page served
// anywhere else falls back to the keyless /quote.
export const API_KEY = '41aace81-9c47-4909-9a06-c1453e405303';
// RelayDepository, the same code at the same address on Polygon, Ethereum, Base and Arbitrum (read 2026-12-22): the only contract
// the page lets a quote approve or call.
export const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
export const SLIPPAGE_BPS = 50;
// An order must give the solver at least this long, or the page doesn't send it.
export const MIN_DEADLINE_SECS = 10 * 60;

// Relay's chain ids, for the page's chain keys (GET /chains, 2026-12-22). Only these are quoted.
export const CHAIN_IDS = {
  pol: 137, eth: 1, base: 8453, arb: 42161, op: 10, avax: 43114, bsc: 56, plasma: 9745, bera: 80094, monad: 143, xlayer: 196,
  mantle: 5000, ink: 57073, unichain: 130, hyperevm: 999, morph: 2818, megaeth: 4326, linea: 59144, sonic: 146, worldchain: 480,
  plume: 98866, stable: 988, tempo: 4217, tron: 728126428, sol: 792703809,
};

async function call(path, init = {}) {
  const res = await fetch(API + path, init);
  const j = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(`Relay: ${j?.message ?? `HTTP ${res.status}`}`), { status: res.status });
  return j;
}

// The dollar price of a token, `address` on Relay's `chainId` (its zero address for the chain's own coin), from Relay's
// /currencies/token/price/v2, keyless and open to any origin (read 2026-12-23): a backup for NEAR Intents' list.
export async function price(chainId, address) {
  const j = await call(`/currencies/token/price/v2?address=${encodeURIComponent(address)}&chainId=${chainId}`);
  const v = Number(j?.price);
  if (!(v > 0)) throw new Error('Relay: no price');
  return v;
}
// Each gas coin the page prices, as Relay names it: its chain, and the address it gives the coin.
export const GAS_COINS = {
  ETH: [1, '0x0000000000000000000000000000000000000000'], AVAX: [43114, '0x0000000000000000000000000000000000000000'],
  POL: [137, '0x0000000000000000000000000000000000000000'], TRX: [728126428, 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb'],
  SOL: [792703809, '11111111111111111111111111111111'],
};

// An exact-input request: `amount` of `originCurrency` on `originChainId` from `user` (who also gets any refund), to `recipient` as
// `destinationCurrency` on `destinationChainId`.
export function request({ originChainId, originCurrency, destinationChainId, destinationCurrency, amount, user, recipient }) {
  return {
    user, recipient, originChainId, destinationChainId, originCurrency, destinationCurrency,
    amount: String(amount), tradeType: 'EXACT_INPUT', slippageTolerance: String(SLIPPAGE_BPS),
  };
}

// /quote/v3 with the key, or the keyless /quote: for the rest of the page's life once Relay refuses the key here (another origin),
// and for this quote alone when the key's shared limit is spent (anyone outside a browser can claim the origin). Both give the same
// order; checkQuote reads either.
// Once the keyless /quote is throttled too (429, a limit per IP since 2026-12-11), nothing more is asked of it for BUSY_MS: each
// quote in that time fails at once with BUSY, as asking again would only extend the limit.
let keyRefused = false;
let busyUntil = 0;
export const BUSY = 'Relay: busy';
export const BUSY_MS = 60_000;
export async function quote(req, now = Date.now) {
  const body = JSON.stringify(req);
  const json = { 'content-type': 'application/json' };
  if (!keyRefused) {
    try {
      return await call('/quote/v3', { method: 'POST', headers: { ...json, 'x-api-key': API_KEY }, body });
    } catch (e) {
      if (e.status !== 401 && e.status !== 429) throw e;
      if (e.status === 401) keyRefused = true;
    }
  }
  if (now() < busyUntil) throw Object.assign(new Error(BUSY), { status: 429 });
  try {
    return await call('/quote', { method: 'POST', headers: json, body });
  } catch (e) {
    if (e.status !== 429) throw e;
    busyUntil = now() + BUSY_MS;
    throw Object.assign(new Error(BUSY), { status: 429 });
  }
}

const word = (hex) => hex.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const uint = (v) => BigInt(v).toString(16).padStart(64, '0');
// approve(spender, amount) and depositErc20(depositor, token, amount, id), as the page expects them byte for byte.
export const approveData = (spender, amount) => `0x095ea7b3${word(spender)}${uint(amount)}`;
export const depositData = (depositor, token, amount, id) => `0xe8017952${word(depositor)}${word(token)}${uint(amount)}${word(id)}`;

const same = (a, b) => (/^0x[0-9a-f]{40}$/i.test(String(a)) ? String(a).toLowerCase() === String(b).toLowerCase() : String(a) === String(b));

// Throws unless a quote is exactly what `req` asked for: the calls only an exact approval to the depository and the deposit of the
// amount for this order, from this wallet, on the origin chain, with nothing sent along; the order paying only `req.recipient`, in
// the asked token, at least `minOut`; refunds only to the sender or the recipient; and time left. Returns what the page sends and
// shows: { calls: [{ to, data }], requestId, out, minOut, deadline, secs }.
export function checkQuote(resp, req, { minOut, now = Date.now() }) {
  const bad = (what) => { throw new Error(`Relay's quote doesn't match the request (${what}). Nothing was sent.`); };
  const steps = resp?.steps;
  if (!Array.isArray(steps) || !steps.length) bad('no steps');
  const order = resp?.protocol?.v2;
  const data = order?.orderData;
  const pay = order?.paymentDetails;
  if (!order?.orderId || !data || !pay) bad('no order');
  const deposit = steps[steps.length - 1];
  const approve = steps.length === 2 ? steps[0] : null;
  if (steps.length > 2 || deposit.id !== 'deposit' || (approve && approve.id !== 'approve')) bad('steps');
  const calls = [];
  for (const s of [approve, deposit].filter(Boolean)) {
    // /quote puts the transaction in items[0].data, /quote/v3 in data.
    if (s.kind !== 'transaction' || (s.items ? s.items.length !== 1 || s.data : !s.data)) bad(`${s.id} step`);
    const d = (s.items ? s.items[0].data : s.data) ?? {};
    if (Number(d.chainId) !== req.originChainId) bad(`${s.id} chain`);
    if (d.value && BigInt(d.value) !== 0n) bad(`${s.id} sends coins`);
    if (d.from && !same(d.from, req.user)) bad(`${s.id} sender`);
    calls.push({ to: String(d.to).toLowerCase(), data: String(d.data).toLowerCase(), requestId: s.requestId });
  }
  if (approve && (calls[0].to !== req.originCurrency.toLowerCase() || calls[0].data !== approveData(DEPOSITORY, req.amount))) bad('approval');
  const last = calls[calls.length - 1];
  if (last.to !== DEPOSITORY || last.data !== depositData(req.user, req.originCurrency, req.amount, order.orderId)) bad('deposit');
  if (!same(pay.depository, DEPOSITORY) || !same(pay.currency, req.originCurrency) || String(pay.amount) !== req.amount) bad('payment');
  const outs = data.output?.payments ?? [];
  if (outs.length !== 1 || (data.output.calls ?? []).length) bad('output');
  const [out] = outs;
  if (!same(out.recipient, req.recipient)) bad('recipient');
  if (!same(out.currency, req.destinationCurrency)) bad('token');
  if (BigInt(out.minimumAmount) < minOut) bad('minimum out');
  if (BigInt(out.expectedAmount) < BigInt(out.minimumAmount)) bad('amount out');
  for (const input of data.inputs ?? []) {
    for (const r of input.refunds ?? []) if (!same(r.recipient, req.user) && !same(r.recipient, req.recipient)) bad('refund address');
  }
  const deadline = Number(data.output.deadline);
  if (!(deadline >= now / 1000 + MIN_DEADLINE_SECS)) bad('deadline too near');
  // /quote names the request on its steps, /quote/v3 on the quote; where both do, they must agree.
  const requestId = deposit.requestId ?? resp.requestId;
  if (!/^0x[0-9a-f]{64}$/i.test(String(requestId))) bad('request id');
  if (deposit.requestId && resp.requestId && deposit.requestId !== resp.requestId) bad('request id');
  return {
    calls: calls.map(({ to, data: d }) => ({ to, data: d })), requestId, out: BigInt(out.expectedAmount), minOut: BigInt(out.minimumAmount), deadline,
    secs: Number(resp.details?.timeEstimate) || null,
  };
}

// An estimate only, for ranking: what arrives and how long, with nothing checked or kept.
export function estimate(resp) {
  const out = resp?.details?.currencyOut?.amount;
  if (out === undefined) throw new Error('Relay gave no amount');
  return { out: BigInt(out), secs: Number(resp.details?.timeEstimate) || null };
}

export const status = (requestId) => call(`/intents/status/v3?requestId=${encodeURIComponent(requestId)}`);

// What a status says, for the page: { state: 'waiting' | 'processing' | 'delivered' | 'refunded' | 'problem', text, destTx }.
export function statusState(s) {
  switch (s?.status) {
    case undefined: case null: case 'waiting': return { state: 'waiting', text: 'Waiting for Relay to see the deposit…' };
    case 'depositing': case 'pending': case 'submitted': return { state: 'processing', text: 'Deposit received; Relay is filling it…' };
    case 'success': return { state: 'delivered', text: 'Delivered.', destTx: s.txHashes?.[s.txHashes.length - 1] };
    case 'refund': return { state: 'refunded', text: 'Relay refunded the deposit to the wallet that sent it.' };
    case 'failure': return s.refundFailReason
      ? { state: 'problem', text: `Relay couldn't fill it, and won't refund it by itself (${s.refundFailReason}). Ask Relay's support, with the request id.` }
      : { state: 'processing', text: 'Relay\'s fill failed; it retries or refunds…' };
    default: return { state: 'processing', text: `Relay: ${s.status}.` };
  }
}

// ---- Deposit addresses (https://docs.relay.link/features/deposit-addresses, read 2026-12-23): Relay gives a single-use address
// (strict) on the origin chain; whatever arrives there first is filled at the rate then (EXACT_INPUT), any later deposit refunded to
// refundTo, which Tron needs explicit. Only /quote/v3 with the key gives them, so only where Relay accepts the key's origin.
export const NO_DEPOSIT = 'Relay: from Tron and Solana only on swapmarket.github.io, where its key works';
export const depositRequest = (r) => ({ ...request(r), useDepositAddress: true, strict: true, refundTo: r.refundTo });
export async function quoteDeposit(req) {
  if (keyRefused) throw new Error(NO_DEPOSIT);
  try {
    return await call('/quote/v3', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': API_KEY }, body: JSON.stringify(req) });
  } catch (e) {
    if (e.status === 401) {
      keyRefused = true;
      throw new Error(NO_DEPOSIT);
    }
    if (e.status === 429) throw Object.assign(new Error(BUSY), { status: 429 });
    throw e;
  }
}

// Throws unless a deposit-address quote is exactly what `req` asked for: one deposit step, its address strict and one `addressOk`
// accepts; the order taking `req.amount` of `req.originCurrency`, refunding only to `req.refundTo`, and paying only `req.recipient`,
// in the asked token, at least `minOut`, with time left. The page sends to the address itself, so Relay's own transaction isn't
// used. Returns { deposit, requestId, out, minOut, deadline (seconds), secs }.
export function checkDepositQuote(resp, req, { minOut, addressOk, now = Date.now() }) {
  const bad = (what) => { throw new Error(`Relay's quote doesn't match the request (${what}). Nothing was sent.`); };
  const steps = resp?.steps;
  if (!Array.isArray(steps) || steps.length !== 1 || steps[0].id !== 'deposit') bad('steps');
  const addr = steps[0].depositAddress;
  if (addr?.type !== 'strict') bad('deposit address not single-use');
  if (!addr.address || !addressOk(addr.address)) bad('deposit address');
  const data = resp?.protocol?.v2?.orderData;
  if (!data) bad('no order');
  const inputs = data.inputs ?? [];
  if (inputs.length !== 1) bad('inputs');
  const pay = inputs[0].payment ?? {};
  if (!same(pay.currency, req.originCurrency) || String(pay.amount) !== String(req.amount)) bad('payment');
  const refunds = inputs[0].refunds ?? [];
  if (!refunds.length || refunds.some((r) => !same(r.recipient, req.refundTo))) bad('refund address');
  const outs = data.output?.payments ?? [];
  if (outs.length !== 1 || (data.output.calls ?? []).length) bad('output');
  const [out] = outs;
  if (!same(out.recipient, req.recipient)) bad('recipient');
  if (!same(out.currency, req.destinationCurrency)) bad('token');
  if (BigInt(out.minimumAmount) < minOut) bad('minimum out');
  if (BigInt(out.expectedAmount) < BigInt(out.minimumAmount)) bad('amount out');
  const deadline = Number(data.output.deadline);
  if (!(deadline >= now / 1000 + MIN_DEADLINE_SECS)) bad('deadline too near');
  const requestId = resp.requestId;
  if (!/^0x[0-9a-f]{64}$/i.test(String(requestId))) bad('request id');
  return { deposit: addr.address, requestId, out: BigInt(out.expectedAmount), minOut: BigInt(out.minimumAmount), deadline, secs: Number(resp.details?.timeEstimate) || null };
}

// ---- Following a deposit-address order (the same page, read 2026-12-23). GET /requests/v3?depositAddress= is "the canonical way
// to monitor a deposit-address order": every request that fills from the address carries it. The quote's requestId "is not always
// the request that fills", and /intents/status/v3 "can keep returning waiting" for it after the new one succeeds. That read needs
// the key, so where Relay refuses it the status by the quote's id is all there is. The items' fields (id, status, depositAddress,
// data.outTxs, data.refundFailReason) are from the API reference of GET /requests/v3; only an empty answer has been seen, so the
// shape of a filled one is UNVERIFIED, and anything that doesn't fit falls back to the status by id.
const RANK = { success: 4, depositing: 3, pending: 3, submitted: 3, failure: 3, refund: 2, waiting: 1 };
const rank = (r) => RANK[r.status] ?? 3;

// Of the requests Relay lists for `address`, the one that says most: a fill over one in progress, over a refund (a strict address
// refunds any later deposit), over waiting; the quote's own on a tie. Items for another address are ignored. Returns a status as
// statusState reads it, with the request's id, or null when none is usable.
export function depositStatus(requests, address, requestId) {
  const list = (Array.isArray(requests) ? requests : [])
    .filter((r) => typeof r?.status === 'string' && /^0x[0-9a-f]{64}$/i.test(String(r.id)) && same(r.depositAddress?.address, address));
  if (!list.length) return null;
  const best = list.reduce((a, b) => (rank(b) > rank(a) || (rank(b) === rank(a) && b.id === requestId) ? b : a));
  const outs = Array.isArray(best.data?.outTxs) ? best.data.outTxs : [];
  return { status: best.status, requestId: best.id, txHashes: outs.map((t) => t?.txHash).filter(Boolean), refundFailReason: best.data?.refundFailReason ?? null };
}

// The status of a deposit-address order: by its address with the key, else (key refused, nothing listed, or the read failed) by
// the quote's request id.
export async function trackDeposit(address, requestId) {
  if (!keyRefused) {
    try {
      const j = await call(`/requests/v3?depositAddress=${encodeURIComponent(address)}&sortBy=updatedAt&sortDirection=desc&limit=20`, { headers: { 'x-api-key': API_KEY } });
      const s = depositStatus(j?.requests, address, requestId);
      if (s) return s;
    } catch (e) {
      if (e.status === 401) keyRefused = true;
    }
  }
  return { ...(await status(requestId)), requestId };
}

export const explorer = (requestId) => `https://relay.link/transaction/${requestId}`;
