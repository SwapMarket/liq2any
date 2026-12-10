// Any to any, with no Liquid step (design section 6.8, decision P16): a token on one chain to a token on another, neither of them
// L-USDt or USDT0 on Polygon. Three kinds of route, each quoted, ranked straight first, then two legs, then custodial:
// - straight: the taker's wallet sends USDT0 from its chain straight to the target's through USDT0's own OFTs, one transaction;
// - two: the existing way in to the taker's own Polygon wallet, then the existing way out of it, as two legs;
// - oneclick-cross: NEAR Intents from the source chain to the target, custodial.

import * as R from './routes.js';

// `peers(uint32)`: the OFT a USDT0 OFT sends to on another chain, zero where it has none.
const PEERS = '0xbb0b6a53';
export const peersCall = (eid) => `${PEERS}${eid.toString(16).padStart(64, '0')}`;

// Whether the source's OFT has a peer on the target's chain. Read on the source chain, before each quote.
export async function hasPeer(src, t, reader) {
  const word = await reader(src.oftIn).call(src.oftIn.oft, peersCall(t.eid));
  return /[1-9a-f]/i.test(String(word).replace(/^0x/, ''));
}

// Straight between two USDT0 chains: the LayerZero fee in the source chain's gas, nothing taken from the amount.
export async function quoteStraight(src, t, amount, recipient, deps) {
  if (!src.oftIn || !t.eid || src.id === t.id) throw new Error('No straight route');
  if (!(await hasPeer(src, t, deps.reader))) throw new Error(`USDT0 on ${src.name} has no route straight to ${t.name}`);
  const r = await deps.reader(src.oftIn).call(src.oftIn.oft, deps.W.build_oft_quote_call(t.eid, recipient, amount.toString()));
  const fee = BigInt(`0x${String(r).replace(/^0x/, '').slice(0, 64) || '0'}`);
  return { route: 'straight', out: BigInt(amount), decimals: 6, secs: 1200, nativeFee: fee, feeText: `${(Number(fee) / 1e18).toLocaleString('en-US', { maximumSignificantDigits: 3 })} ${src.oftIn.symbol} for the bridge` };
}

// NEAR Intents from the source chain to the target: one deposit, custodial.
export async function quoteOneclickCross(src, t, amount, recipient, refundTo, { oneclick }) {
  if (!src.oneclick || !t.oneclick) throw new Error('NEAR Intents doesn\'t take this pair');
  const req = oneclick.request({ origin: src.oneclick.id, destination: t.oneclick.id, amount: amount.toString(), recipient, refundTo, dry: true });
  const { quote } = await oneclick.quote(req).catch((e) => { throw R.readable(e, src.oneclick.decimals, src.token); });
  return { route: 'oneclick-cross', out: BigInt(quote.amountOut), decimals: t.oneclick.decimals, secs: Number(quote.timeEstimate) || null };
}

// Two legs through the taker's Polygon wallet: the way in without custody that delivers most, then the best way out on what it
// delivers. Custodial if the way out is.
export async function quoteTwo(src, t, amount, owner, recipient, deps) {
  if (!owner) throw new Error('Connect your Polygon wallet: two legs pass through it');
  const into = await (deps.quoteInbound ?? R.quoteInbound)(src, amount.toString(), owner, null, { ...deps, oneclickUsable: false });
  const first = into.options.find((o) => !R.CUSTODIAL.has(o.route));
  if (!first) throw new Error(into.errors[0] ?? `No way in from ${R.label(src)} without custody`);
  const out = await (deps.quoteLeg ?? R.quoteLeg)(t, first.out, recipient, owner, deps);
  const then = out.options[0];
  if (!then) throw new Error(out.errors[0] ?? `No way on to ${R.label(t)}`);
  return { route: 'two', out: then.out, decimals: then.decimals ?? 6, secs: (first.secs ?? 0) + (then.secs ?? 0) || null, first, then, custodial: R.CUSTODIAL.has(then.route) };
}

// What a route costs in dollars beyond the amount, where known: for two legs, the way in's own (TRX for the mesh, say) and the way
// out's POL, at `polUsd`.
const feeUsd = (o, polUsd) => (o.route !== 'two' ? 0
  : (o.first.feeUsd ?? 0) + (o.then.feeWei > 0n && polUsd ? (Number(o.then.feeWei) / 1e18) * polUsd : 0));
export const isCustodial = (o) => o.route === 'oneclick-cross' || !!o.custodial;

// Straight, then two legs, then custodial (the user's decision, 2026-12-10). A route without custody whose fee, where known, is more
// than what arrives ranks with the custodial ones. Within a rank, the most arriving less that fee.
export function rankCross(options, polUsd) {
  const worth = (o) => Number(o.out) / 10 ** (o.decimals ?? 6) - feeUsd(o, polUsd);
  const rank = (o) => (isCustodial(o) || feeUsd(o, polUsd) > Number(o.out) / 10 ** (o.decimals ?? 6) ? 2 : o.route === 'straight' ? 0 : 1);
  return [...options].sort((a, b) => rank(a) - rank(b) || worth(b) - worth(a));
}

// Which routes this pair has, before any amount: straight where both are USDT0 chains (whether the OFTs are joined is read when
// quoting), two legs where a way in without custody exists, NEAR Intents where it takes the source and pays the target.
export function crossRoutes(src, t, { oneclickUsable, oneclickBad = [] }) {
  return [
    src.oftIn && t.eid && src.id !== t.id && 'straight',
    R.nonCustodialSource(src) && 'two',
    src.oneclick && t.oneclick && oneclickUsable && !oneclickBad.includes(src.id) && !R.ONECLICK_PAYS_ONLY.has(src.id) && 'oneclick-cross',
  ].filter(Boolean);
}

// Every route's quote for `amount` of `src` (its own units) to `recipient` on `t`. `owner` is the Polygon wallet, `refundTo` an
// address on src's chain for NEAR Intents.
export async function quoteCross(src, t, amount, { owner, recipient, refundTo }, deps) {
  const tries = [];
  if (src.oftIn && t.eid && src.id !== t.id) tries.push(quoteStraight(src, t, amount, recipient, deps));
  tries.push(quoteTwo(src, t, amount, owner, recipient, deps));
  if (src.oneclick && t.oneclick && refundTo && deps.oneclickUsable && !deps.oneclickBad?.includes(src.id) && !R.ONECLICK_PAYS_ONLY.has(src.id)) {
    tries.push(quoteOneclickCross(src, t, amount, recipient, refundTo, deps));
  }
  const settled = await Promise.allSettled(tries);
  const options = rankCross(settled.filter((r) => r.status === 'fulfilled').map((r) => r.value), deps.polUsd);
  const errors = settled.filter((r) => r.status === 'rejected').map((r) => r.reason?.message ?? String(r.reason));
  return { options, errors };
}

R.ROUTE_NAMES.straight = 'USDT0 bridge, straight';
R.ROUTE_NAMES['oneclick-cross'] = 'NEAR Intents';
R.ROUTE_NAMES.two = 'Two legs through your Polygon wallet';
R.TRUST.straight = 'Without custody: your wallet sends it through USDT0\'s own bridge straight to the recipient on the other chain, paying LayerZero in this chain\'s gas. It trusts Tether\'s USDT0 contracts and the three verifiers that approve every transfer, and takes about 15 to 20 minutes. Nothing passes through Polygon, and the maker isn\'t involved.';
R.TRUST['oneclick-cross'] = 'Custodial: NEAR Intents holds your funds in flight. You pay a one-time deposit address on this chain, and its solvers pay the recipient on the other. Its quote is a promise, not enforced on chain; if it isn\'t filled by the deadline, the deposit goes back to your refund address. The maker isn\'t involved.';
