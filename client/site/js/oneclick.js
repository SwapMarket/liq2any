// NEAR Intents 1Click, from sol2tron's oneclick.js (AGPL-3.0, docs/copied.md), for any pinned asset: a quote gives a one-time deposit
// address; the sender pays it, solvers fill, and the token arrives on the other chain, or the deposit returns to `refundTo` by the
// deadline. API: https://1click.chaindefuser.com, OpenAPI at /docs/v0/openapi.yaml. No API key: unauthenticated quotes pay an extra
// 0.25% (sol2tron). The quote is the operator's promise, not enforced on chain, so the page checks it says exactly what was asked
// (checkQuote) and keeps the whole signed response, which the API says to keep for disputes.

export const API = 'https://1click.chaindefuser.com/v0';
export const SLIPPAGE_BPS = 50;
export const MIN_DEADLINE_MS = 20 * 60_000;

async function call(path, init = {}) {
  const res = await fetch(API + path, init);
  const j = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(`NEAR Intents: ${j?.message ?? `HTTP ${res.status}`}`), { status: res.status });
  return j;
}

export const tokens = () => call('/tokens');

// An exact-input request: `amount` of `origin` in, to `recipient` as `destination`, with anything unfilled back to `refundTo`.
export function request({ origin, destination, amount, recipient, refundTo, dry, now = Date.now() }) {
  return {
    dry, swapType: 'EXACT_INPUT', slippageTolerance: SLIPPAGE_BPS,
    originAsset: origin, depositType: 'ORIGIN_CHAIN', destinationAsset: destination, amount: String(amount),
    refundTo, refundType: 'ORIGIN_CHAIN', recipient, recipientType: 'DESTINATION_CHAIN',
    deadline: new Date(now + 60 * 60_000).toISOString(), referral: 'swapmarket',
  };
}

export const quote = (req) => call('/quote', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) });

// Throws unless a real (not dry) quote is exactly what `req` asked for, with at least `minOut` to arrive, a deposit address that isn't
// one of ours, and time left. `depositOk` checks the deposit address's form on the origin chain. Returns the quote.
export function checkQuote(resp, req, { minOut, ours, depositOk, now = Date.now() }) {
  const q = resp?.quote, r = resp?.quoteRequest;
  const bad = (what) => { throw new Error(`NEAR Intents' quote doesn't match the request (${what}). Nothing was sent.`); };
  if (!q || !r) bad('no quote');
  for (const k of ['swapType', 'originAsset', 'destinationAsset', 'amount', 'recipient', 'refundTo', 'depositType', 'refundType', 'recipientType']) {
    if (String(r[k]) !== String(req[k])) bad(k);
  }
  if (r.dry) bad('dry run');
  if (!resp.signature) bad('no signature');
  if (q.amountIn !== req.amount) bad('amount in');
  if (BigInt(q.minAmountOut) < minOut) bad('minimum out');
  if (BigInt(q.amountOut) < BigInt(q.minAmountOut)) bad('amount out');
  if (q.depositMemo) bad('memo');
  if (!depositOk(q.depositAddress)) bad('deposit address');
  if (ours.map((a) => a.toLowerCase()).includes(String(q.depositAddress).toLowerCase())) bad('deposit address is your own');
  if (!(Date.parse(q.deadline) >= now + MIN_DEADLINE_MS)) bad('deadline too near');
  return q;
}

export const submitDeposit = (txHash, depositAddress) =>
  call('/deposit/submit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash, depositAddress }) });

export async function status(depositAddress) {
  try {
    return await call(`/status?depositAddress=${encodeURIComponent(depositAddress)}`);
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

// What a status says, for the page: { state: 'waiting' | 'processing' | 'delivered' | 'refunded' | 'problem', text, destTx }.
export function statusState(s, show) {
  const d = s?.swapDetails ?? {};
  switch (s?.status) {
    case undefined: case null: case 'PENDING_DEPOSIT': return { state: 'waiting', text: 'Waiting for NEAR Intents to see the deposit…' };
    case 'KNOWN_DEPOSIT_TX': case 'PROCESSING': return { state: 'processing', text: 'Deposit received; NEAR Intents is filling it…' };
    case 'INCOMPLETE_DEPOSIT': return { state: 'problem', text: `NEAR Intents received ${show(d.depositedAmount)}, less than the quote needs. It goes back to your Polygon wallet after the deadline.` };
    case 'SUCCESS': return { state: 'delivered', text: `Delivered ${show(d.amountOut)}.`, destTx: d.destinationChainTxHashes?.[0]?.hash, amountOut: d.amountOut };
    case 'REFUNDED': return { state: 'refunded', text: `Refunded ${show(d.refundedAmount)} to your Polygon wallet${d.refundReason ? ` (${d.refundReason})` : ''}.` };
    case 'FAILED': return { state: 'problem', text: 'NEAR Intents reports the swap FAILED.' };
    default: return { state: 'processing', text: `NEAR Intents: ${s.status}.` };
  }
}
