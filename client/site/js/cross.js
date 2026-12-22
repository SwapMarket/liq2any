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

// ---- Straight through CCTP (design section 6.8): USDC burned on the source chain, Circle's forwarding minting it to the recipient on
// the target's. From USDT or USDT0, swapped for USDC first on that chain's Uniswap v3 0.01% pool. Checked 2026-12-10: SwapRouter02 and
// CCTP's TokenMessengerV2 have code at these addresses on each chain, and each pool quoted about 999.5 USDC for 1,000. Optimism's
// USDT0/USDC pool is nearly empty (0.0098 for 1,000), so USDT0 there isn't offered; its USDC is.
const UNI = { router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', fee: 100 };
const UNI_AVALANCHE = { router: '0xbb00FF08d01D300023C629E8fFfFcb65A5a578cE', quoter: '0xbe0F5544EC67e9B3b2D979aaA43f18Fd87E6257F', fee: 100 };
const CCTP_FROM = {
  'usdc-eth': { chain: R.ETHEREUM },
  'usdc-arb': { chain: R.ARBITRUM },
  'usdc-op': { chain: R.OPTIMISM },
  'usdc-base': { chain: R.BASE },
  'usdc-avax': { chain: R.AVALANCHE },
  // Tether's USDT refuses to change an allowance that isn't zero, so a smaller one left is cleared first.
  'usdt-eth': { chain: R.ETHEREUM, token: '0xdAC17F958D2ee523a2206206994597C13D831ec7', dex: UNI, clearFirst: true },
  'usdt0-arb': { chain: R.ARBITRUM, token: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', dex: UNI },
  'usdt-avax': { chain: R.AVALANCHE, token: '0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7', dex: UNI_AVALANCHE },
};
// EURC, which CCTP doesn't carry (its burn limit is 0 on Base, Ethereum and Avalanche, 2026-12-10): sold for USDC first, through a
// gasless CoW order on its chain, as the way in sells it.
for (const [id, chain] of [['eurc-base', R.BASE], ['eurc-avax', R.AVALANCHE], ['eurc-eth', R.ETHEREUM]]) CCTP_FROM[id] = { chain, token: chain.eurc, sell: true };
for (const t of R.SOURCES) if (CCTP_FROM[t.id]) t.cctpFrom = CCTP_FROM[t.id];
// The domain Circle mints on for a target: USDC's own chain, or the EURC chain, where the taker's wallet then buys EURC.
const cctpTo = (t) => (t.token === 'USDC' ? t.cctp : t.eurc?.domain);

const word0 = (hex) => BigInt(`0x${String(hex).replace(/^0x/, '').slice(0, 64) || '0'}`);
// Whether the pair can go straight through CCTP: a source the wallet burns from, a target Circle forwards to, on another chain.
export const cctpStraight = (src, t) => !!src.cctpFrom && cctpTo(t) !== undefined && cctpTo(t) !== src.cctpFrom.chain.domain;

// ---- A swap on one chain (design section 6.8): one CoW order from the taker's wallet, paid to the recipient, where both tokens
// are on a chain CoW runs on. USDC and EURC are sold with a permit in the order's pre-hook, so with no gas; USDT and USDT0 have no
// permit there, so the wallet approves CoW's vault relayer on chain first. Live quotes for 1,000, 2026-12-10: USDT to EURC on
// Ethereum 921.42, USDT0 to USDC on Arbitrum 999.61, USDT to EURC on Avalanche 921.26, USDC to EURC on Base 922.18.
const tokenOn = (id) => CCTP_FROM[id] && { chain: CCTP_FROM[id].chain, token: CCTP_FROM[id].token ?? CCTP_FROM[id].chain.usdc };
// The permit's domain name for a token, or undefined where it has none the page uses.
export const permitName = (chain, token) => (token === chain.usdc ? 'USD Coin' : token === chain.eurc ? chain.eurcPermitName : undefined);
export function sameChain(src, t) {
  const a = tokenOn(src.id);
  const b = tokenOn(t.id);
  if (!a || !b || a.chain !== b.chain || a.token === b.token || !a.chain.cowApi) return null;
  return { chain: a.chain, sell: a.token, buy: b.token, permit: permitName(a.chain, a.token), clearFirst: !!src.cctpFrom.clearFirst };
}

export async function quoteSameChain(src, t, amount, deps, { owner, recipient } = {}) {
  const s = sameChain(src, t);
  if (!s) throw new Error('Not a swap on one chain');
  const appData = s.permit ? R.quoteAppData(s.chain, s.sell) : R.plainAppData;
  const q = await (deps.quoteCow ?? R.quoteCow)(s.chain, owner, recipient, BigInt(amount), appData, s.sell, s.buy);
  const gas = s.chain.chainParams.nativeCurrency.symbol;
  return {
    route: 'cow-same', out: BigInt(q.quote.buyAmount), decimals: 6, secs: s.permit ? 60 : 90, permit: !!s.permit,
    feeText: s.permit ? `gasless on ${s.chain.name}` : `an approval first, in ${gas}`,
  };
}

// Circle's fee to burn `amount` from domain `from` to `to`, fast, with forwarding: its basis points, rounded up, and the forwarding
// service's "high" tier.
export async function cctpFee(amount, from, to, fetcher = fetch) {
  const res = await fetcher(`${R.CCTP.iris}/v2/burn/USDC/fees/${from}/${to}?forward=true`);
  if (!res.ok) throw new Error(`Circle's fees: HTTP ${res.status}`);
  const f = (await res.json()).find((x) => x.finalityThreshold === R.CCTP.finality);
  if (!f?.forwardFee) throw new Error('Circle gave no forwarding fee');
  return (BigInt(amount) * BigInt(Math.ceil(f.minimumFee * 100)) + 999999n) / 1000000n + BigInt(f.forwardFee.high);
}

// What the source's swap gives in USDC on its chain, or the amount itself from USDC. EURC's CoW quote needs the wallet that sells.
export async function swapQuote(src, amount, deps, owner) {
  const c = src.cctpFrom;
  if (c.sell) return BigInt((await (deps.quoteCow ?? R.quoteCow)(c.chain, owner, owner, amount, R.quoteAppData(c.chain, c.token), c.token, c.chain.usdc)).quote.buyAmount);
  if (!c.dex) return BigInt(amount);
  return word0(await deps.reader(c.chain).call(c.dex.quoter, deps.W.build_uni_quote_call(c.token, c.chain.usdc, amount.toString(), c.dex.fee)));
}

// `owner` is the taker's wallet: it sells EURC, and receives the USDC on an EURC chain to buy EURC there for `recipient`.
export async function quoteCctpStraight(src, t, amount, deps, { owner, recipient } = {}) {
  if (!cctpStraight(src, t)) throw new Error('No route straight through CCTP');
  const usdc = await swapQuote(src, amount, deps, owner);
  const fee = await cctpFee(usdc, src.cctpFrom.chain.domain, cctpTo(t), deps.fetch);
  if (usdc <= fee) throw new Error(`Too little for Circle's fee to ${t.name}, ${(Number(fee) / 1e6).toFixed(2)} USDC`);
  const minted = usdc - fee;
  const o = { route: 'cctp-straight', out: minted, decimals: 6, secs: (src.cctpFrom.dex ? 90 : 60) + (src.cctpFrom.sell ? 60 : 0), usdc, cctpFee: fee, sell: !!src.cctpFrom.sell };
  if (t.eurc) {
    // As the EURC route from Polygon: Aerodrome with the wallet's own gas on Base, otherwise a gasless CoW order.
    const dest = t.eurc;
    const gasless = !dest.aero || (await (deps.baseGasShort ?? R.baseGasShort)(deps.reader(dest), owner));
    o.out = gasless ? BigInt((await (deps.quoteCow ?? R.quoteCow)(dest, owner, recipient, minted, R.quoteAppData(dest))).quote.buyAmount) : (await R.quoteAero(deps.reader(dest), deps.W, minted)).out;
    Object.assign(o, { minted, gasless, dest: dest.name, secs: o.secs + (gasless ? 60 : 30) });
  } else if (src.token !== 'EURC' && BigInt(amount) > minted) {
    o.kept = { units: BigInt(amount) - minted, token: src.token };
  }
  return o;
}

// NEAR Intents from the source chain to the target: one deposit, custodial.
export async function quoteOneclickCross(src, t, amount, recipient, refundTo, { oneclick }) {
  if (!src.oneclick || !t.oneclick) throw new Error('NEAR Intents doesn\'t take this pair');
  const req = oneclick.request({ origin: src.oneclick.id, destination: t.oneclick.id, amount: amount.toString(), recipient, refundTo, dry: true });
  const { quote } = await oneclick.quote(req).catch((e) => { throw R.readable(e, src.oneclick.decimals, src.token); });
  return { route: 'oneclick-cross', out: BigInt(quote.amountOut), decimals: t.oneclick.decimals, secs: Number(quote.timeEstimate) || null };
}

// Two legs through the taker's Polygon wallet: the way in without custody that delivers most, or Relay where it is the only way in
// (Base's bridged USDT), then the best way out on what it delivers. Custodial if either leg is.
export async function quoteTwo(src, t, amount, owner, recipient, deps) {
  if (!owner) throw new Error('Connect your Polygon wallet: two legs pass through it');
  const into = await (deps.quoteInbound ?? R.quoteInbound)(src, amount.toString(), owner, null, { ...deps, oneclickUsable: false });
  const first = into.options.find((o) => !R.CUSTODIAL.has(o.route)) ?? (R.nonCustodialSource(src) ? null : into.options.find((o) => o.route === 'relay-in'));
  if (!first) throw new Error(into.errors[0] ?? `No way in from ${R.label(src)} without custody`);
  const out = await (deps.quoteLeg ?? R.quoteLeg)(t, first.out, recipient, owner, deps);
  const then = out.options[0];
  if (!then) throw new Error(out.errors[0] ?? `No way on to ${R.label(t)}`);
  return { route: 'two', out: then.out, decimals: then.decimals ?? 6, secs: (first.secs ?? 0) + (then.secs ?? 0) || null, first, then, custodial: R.CUSTODIAL.has(first.route) || R.CUSTODIAL.has(then.route) };
}

// What a route costs in dollars beyond the amount, where known: for two legs, the way in's own (TRX for the mesh, say) and the way
// out's POL, at `polUsd`.
const feeUsd = (o, polUsd) => (o.route !== 'two' ? 0
  : (o.first.feeUsd ?? 0) + (o.then.feeWei > 0n && polUsd ? (Number(o.then.feeWei) / 1e18) * polUsd : 0));
const STRAIGHT = new Set(['cow-same', 'straight', 'cctp-straight']);
export const isCustodial = (o) => o.route === 'oneclick-cross' || !!o.custodial;

// Straight, then two legs, then custodial (the user's decision, 2026-12-10). A route without custody whose fee, where known, is more
// than what arrives ranks with the custodial ones. Within a rank, the most arriving less that fee.
export function rankCross(options, polUsd) {
  const worth = (o) => Number(o.out) / 10 ** (o.decimals ?? 6) - feeUsd(o, polUsd);
  const rank = (o) => (isCustodial(o) || feeUsd(o, polUsd) > Number(o.out) / 10 ** (o.decimals ?? 6) ? 2 : STRAIGHT.has(o.route) ? 0 : 1);
  return [...options].sort((a, b) => rank(a) - rank(b) || worth(b) - worth(a));
}

// Which routes this pair has, before any amount: straight where both are USDT0 chains (whether the OFTs are joined is read when
// quoting), two legs where a way in without custody exists, NEAR Intents where it takes the source and pays the target.
export function crossRoutes(src, t, { oneclickUsable, oneclickBad = [] }) {
  return [
    sameChain(src, t) && 'cow-same',
    src.oftIn && t.eid && src.id !== t.id && 'straight',
    cctpStraight(src, t) && 'cctp-straight',
    (R.nonCustodialSource(src) || R.relayInFrom(src)) && 'two',
    src.oneclick && t.oneclick && oneclickUsable && !oneclickBad.includes(src.id) && !R.ONECLICK_PAYS_ONLY.has(src.id) && 'oneclick-cross',
  ].filter(Boolean);
}

// Every route's quote for `amount` of `src` (its own units) to `recipient` on `t`. `owner` is the Polygon wallet, `refundTo` an
// address on src's chain for NEAR Intents.
export async function quoteCross(src, t, amount, { owner, recipient, refundTo }, deps) {
  const tries = [];
  if (src.oftIn && t.eid && src.id !== t.id) tries.push(quoteStraight(src, t, amount, recipient, deps));
  if (sameChain(src, t)) tries.push(quoteSameChain(src, t, amount, deps, { owner, recipient }));
  if (cctpStraight(src, t)) tries.push(quoteCctpStraight(src, t, amount, deps, { owner, recipient }));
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
R.ROUTE_NAMES['cctp-straight'] = 'Circle\'s CCTP, straight';
R.TRUST['cctp-straight'] = 'Without custody: your wallet swaps it for USDC on this chain if it isn\'t USDC already, with a minimum (on Uniswap, or for EURC a gasless CoW order), then burns the USDC with Circle\'s CCTP, and Circle mints it on the other chain, keeping a fee: to the recipient, or for EURC to your own wallet there, which then swaps it for EURC with at most 0.5% slippage. Nobody holds your funds; CCTP trusts Circle\'s attestation. Nothing passes through Polygon, and the maker isn\'t involved.';
R.ROUTE_NAMES['cow-same'] = 'CoW Protocol, on one chain';
R.TRUST['cow-same'] = 'Without custody: your wallet signs one CoW Protocol order on this chain, for at least the amount shown less 0.5%, paid to the recipient. Its solvers compete to fill it, and its settlement contract pays the order in full or not at all; an order not filled within half an hour expires, and the tokens never leave your wallet. USDC and EURC need no gas: a permit you sign lets CoW take this amount only. USDT and USDT0 first need an approval sent from your wallet, which pays its gas. Nothing passes through Polygon, and the maker isn\'t involved.';
R.ROUTE_NAMES.two = 'Two legs through your Polygon wallet';
R.TRUST.straight = 'Without custody: your wallet sends it through USDT0\'s own bridge straight to the recipient on the other chain, paying LayerZero in this chain\'s gas. It trusts Tether\'s USDT0 contracts and the three verifiers that approve every transfer, and takes about 15 to 20 minutes. Nothing passes through Polygon, and the maker isn\'t involved.';
R.TRUST['oneclick-cross'] = 'Custodial: NEAR Intents holds your funds in flight. You pay a one-time deposit address on this chain, and its solvers pay the recipient on the other. Its quote is a promise, not enforced on chain; if it isn\'t filled by the deadline, the deposit goes back to your refund address. The maker isn\'t involved.';
