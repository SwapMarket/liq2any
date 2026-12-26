// Any to any, with no Liquid step (design section 6.8, decision P16): a token on one chain to a token on another, neither of them
// L-USDt or USDT0 on Polygon. These kinds of route, each quoted, ranked cheapest first:
// - straight: the taker's wallet sends USDT0 from its chain straight to the target's through USDT0's own OFTs, one transaction;
// - two: a way in to the taker's own Polygon wallet, then a way out of it, as two legs: every pair of them that quotes;
// - base-bridge: Base's own bridge, from Ethereum's USDT to Base's bridged USDT, one deposit from the taker's wallet;
// - base-withdraw: the same bridge back, a burn on Base, then a proof and a release on Ethereum, from the taker's wallet;
// - relay-cross: Relay from the source chain to the target in one deposit from the taker's EVM wallet, custodial;
// - oneclick-cross: NEAR Intents from the source chain to the target, custodial.
// Every route that quotes is offered (the user's decision, 2026-12-22), less those another beats on every count (dropBeaten); the
// ranking picks the one shown first.

import * as R from './routes.js';
import { WITHDRAW, SEL } from './basewithdraw.js';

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
  return { route: 'straight', out: BigInt(amount), decimals: 6, secs: 1200, nativeFee: fee, feeUsd: R.gasFeeUsd(fee, src.oftIn.symbol, deps.gasUsd), feeText: `${(Number(fee) / 1e18).toLocaleString('en-US', { maximumSignificantDigits: 3 })} ${src.oftIn.symbol}${R.usdText(R.gasFeeUsd(fee, src.oftIn.symbol, deps.gasUsd))} for the bridge` };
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

// ---- Minting it yourself (as eth2base does): when Circle has attested a burn but its forwarding hasn't minted it, anyone may call
// MessageTransmitterV2.receiveMessage(message, attestation) on the destination chain; destinationCaller is zero. The contract checks
// Circle's signatures and refuses a nonce already used. Checked 2026-12-23: TokenMessengerV2's localMessageTransmitter() is this
// address on Ethereum, Base, Arbitrum, Optimism, Avalanche and Polygon, and receiveMessage(bytes,bytes) is 0x57ecfd28.
export const MESSAGE_TRANSMITTER = '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64';
export const MINT_GRACE_SECS = 10 * 60;
export const CCTP_CHAINS = [R.ETHEREUM, R.AVALANCHE, R.OPTIMISM, R.ARBITRUM, R.BASE];
// Polygon, where the page's own reader and the wallet's default chain send: no chain object, only this marker.
export const POLYGON_MINT = { name: 'Polygon', domain: R.CCTP.polygonDomain, polygon: true, gas: 'POL' };
export const mintChain = (domain) => (domain === POLYGON_MINT.domain ? POLYGON_MINT : CCTP_CHAINS.find((c) => c.domain === domain));
export const mintGas = (chain) => (chain.polygon ? chain.gas : chain.chainParams.nativeCurrency.symbol);
// Circle attested, not minted: the time it was first seen so, then, ten minutes on, the offer to mint it yourself. The fields to
// save on the record, or null when nothing changes.
export function attestedFields(rec, m, nowSecs) {
  if (m?.forwardTxHash || m?.status !== 'complete' || !m.attestation || m.attestation === 'PENDING') return null;
  if (!rec.attested_at) return { attested_at: nowSecs };
  if (!rec.mint_offered && nowSecs - rec.attested_at > MINT_GRACE_SECS) return { mint_offered: true };
  return null;
}
const hexOf = (x) => String(x ?? '').replace(/^0x/, '');
const pad32 = (n) => n.toString(16).padStart(64, '0');
const bytesArg = (hex) => `${pad32(hex.length / 2)}${hex}${'0'.repeat((64 - (hex.length % 64)) % 64)}`;
export function receiveMessageData(message, attestation) {
  const m = hexOf(message);
  const a = hexOf(attestation);
  if (!/^([0-9a-f]{2})+$/i.test(m) || !/^([0-9a-f]{2})+$/i.test(a)) throw new Error('Circle gave no message to mint');
  const head = 64 + bytesArg(m).length / 2;
  return `0x57ecfd28${pad32(64)}${pad32(head)}${bytesArg(m)}${bytesArg(a)}`;
}
// The fields of a CCTP v2 message that say where it mints: a 148-byte header (version, source and destination domains, nonce,
// sender, recipient, destinationCaller, two finality thresholds), then the burn message (version, burnToken, mintRecipient,
// amount, ...).
export function readCctpMessage(message) {
  const m = hexOf(message);
  if (!/^[0-9a-f]*$/i.test(m) || m.length < 2 * (148 + 100)) throw new Error('Circle\'s message is too short');
  const at = (byte, len) => m.slice(2 * byte, 2 * (byte + len));
  return {
    sourceDomain: parseInt(at(4, 4), 16), destinationDomain: parseInt(at(8, 4), 16), nonce: `0x${at(12, 32)}`,
    destinationCaller: `0x${at(108, 32)}`, mintRecipient: `0x${at(148 + 36 + 12, 20)}`, amount: BigInt(`0x${at(148 + 68, 32)}`),
  };
}
// Throws unless the message mints from `from` on domain `to` to `recipient`, callable by anyone. Returns the chain to mint on.
export function checkMintMessage(message, { from, to, recipient }) {
  const r = readCctpMessage(message);
  if (r.sourceDomain !== from || r.destinationDomain !== to) throw new Error('Circle\'s message is for another route. Nothing was sent.');
  if (r.mintRecipient.toLowerCase() !== String(recipient).toLowerCase()) throw new Error('Circle\'s message mints to someone else. Nothing was sent.');
  if (!/^0x0{64}$/.test(r.destinationCaller)) throw new Error('Only another caller may mint this message.');
  const chain = mintChain(to);
  if (!chain) throw new Error('This page can\'t send on that chain; Circle\'s forwarding has to mint it.');
  return chain;
}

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

// Circle's fee to burn `amount` from domain `from` to `to` with forwarding, fast (finality 1000) unless another is given: its basis
// points, rounded up, and the forwarding service's "high" tier.
export async function cctpFee(amount, from, to, fetcher = fetch, finality = R.CCTP.finality) {
  const res = await fetcher(`${R.CCTP.iris}/v2/burn/USDC/fees/${from}/${to}?forward=true`);
  if (!res.ok) throw new Error(`Circle's fees: HTTP ${res.status}`);
  const f = (await res.json()).find((x) => x.finalityThreshold === finality);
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

// Standard transfer (developers.circle.com/cctp/concepts/finality-and-block-confirmations, read 2026-12-23): Circle attests once the
// burn is final, "~15-19 minutes" from Ethereum and the chains that settle on it, "~8 seconds" from Avalanche and Polygon. Its fee
// table gives no basis points for it (minimumFee 0, Ethereum to Base and to Polygon, 2026-12-23), only the forwarding fee, and the
// forwarding service runs on standard transfers too ("will execute as a Standard Transfer with the Forwarding Service",
// .../forwarding-service). Offered to USDC only; where it saves nothing it is slower, and dropBeaten leaves it out.
export const CCTP_STANDARD = 2000;
const STANDARD_SECS = { 1: 10, 7: 10 };
const standardSecs = (domain) => STANDARD_SECS[domain] ?? 19 * 60;
export const cctpStandard = (src, t) => cctpStraight(src, t) && t.token === 'USDC';

// `owner` is the taker's wallet: it sells EURC, and receives the USDC on an EURC chain to buy EURC there for `recipient`. `finality`:
// fast unless CCTP_STANDARD, then to USDC only.
export async function quoteCctpStraight(src, t, amount, deps, { owner, recipient, finality = R.CCTP.finality } = {}) {
  const standard = finality === CCTP_STANDARD;
  if (standard ? !cctpStandard(src, t) : !cctpStraight(src, t)) throw new Error('No route straight through CCTP');
  const usdc = await swapQuote(src, amount, deps, owner);
  const fee = await cctpFee(usdc, src.cctpFrom.chain.domain, cctpTo(t), deps.fetch, finality);
  if (usdc <= fee) throw new Error(`Too little for Circle's fee to ${t.name}, ${(Number(fee) / 1e6).toFixed(2)} USDC`);
  const minted = usdc - fee;
  const steps = (src.cctpFrom.dex ? 30 : 0) + (src.cctpFrom.sell ? 60 : 0);
  const o = {
    route: standard ? 'cctp-standard' : 'cctp-straight', out: minted, decimals: 6, secs: (standard ? standardSecs(src.cctpFrom.chain.domain) : 60) + steps,
    usdc, cctpFee: fee, sell: !!src.cctpFrom.sell, finality,
  };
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

// Two legs through the taker's Polygon wallet: each way in the wallet sends (not NEAR Intents' deposit address), each with every way
// out on what it delivers. Custodial if either leg is.
export async function quoteTwo(src, t, amount, owner, recipient, deps) {
  if (!owner) throw new Error('Connect your Polygon wallet: two legs pass through it');
  const into = await (deps.quoteInbound ?? R.quoteInbound)(src, amount.toString(), owner, null, { ...deps, oneclickUsable: false, oneclickDown: false });
  const firsts = into.options.filter((o) => o.route !== 'oneclick');
  if (!firsts.length) throw new Error(into.errors[0] ?? `No way in from ${R.label(src)} that your wallet sends`);
  const outs = await Promise.allSettled(firsts.map((first) => (deps.quoteLeg ?? R.quoteLeg)(t, first.out, recipient, owner, deps)));
  const twos = firsts.flatMap((first, i) => (outs[i].status === 'fulfilled' ? outs[i].value.options : []).map((then) => ({
    route: 'two', out: then.out, decimals: then.decimals ?? 6, secs: (first.secs ?? 0) + (then.secs ?? 0) || null, first, then,
    custodial: R.CUSTODIAL.has(first.route) || R.CUSTODIAL.has(then.route),
  })));
  if (!twos.length) {
    const why = outs.map((r) => (r.status === 'fulfilled' ? r.value.errors[0] : r.reason?.message)).find(Boolean);
    throw new Error(why ?? `No way on to ${R.label(t)}`);
  }
  return twos;
}

// Relay from the source chain straight to the target: one deposit from the taker's wallet there, paid out by Relay's solver.
export async function quoteRelayCross(src, t, amount, owner, recipient, { relay }) {
  const from = R.relayInFrom(src);
  if (!from || !t.relay || !relay || src.id === t.id) throw new Error('Relay doesn\'t take this pair');
  const req = relay.request({ originChainId: src.relay.chainId, originCurrency: from.token, destinationChainId: t.relay.chainId, destinationCurrency: t.relay.currency, amount, user: owner || R.STAND_IN.evm, recipient });
  return { route: 'relay-cross', ...relay.estimate(await relay.quote(req)), decimals: t.relay.decimals, custodial: true };
}

// ---- Base's own bridge (the L1StandardBridge, OP Stack): Ethereum's USDT locked in it, and the same amount of Base's bridged USDT
// minted to the recipient by Base's L2StandardBridge. Read 2026-12-22: version 2.8.0, not paused, its otherBridge 0x42…10, holding
// 25,831,694.81 USDT for this pair (deposits(USDT, Base USDT)), with Base's USDT's l1Token() Ethereum's USDT and l2Bridge() 0x42…10;
// about 15 deposits of it in the last 10,000 Ethereum blocks, one of them (Relay's solver, Ethereum block 26688821) minted on Base 173
// seconds after its block. No fee beyond gas on Ethereum. Going back is base-withdraw, below (basewithdraw.js).
export const BASE_BRIDGE = {
  l1: '0x3154Cf16ccdb4C6d922629664174b904d80F2C35',
  l2: '0x4200000000000000000000000000000000000010',
  l1Token: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
  l2Token: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2',
  // The least gas Base gives the mint, paid for on Ethereum. Relay's solver's deposit above asked 22,000 and was minted; 200,000 leaves
  // room, since a mint that runs out of gas waits on Base to be relayed again by hand.
  minGas: 200000,
  // DepositFinalized(address indexed l1Token, address indexed l2Token, address indexed from, address to, uint256 amount, bytes),
  // emitted by the L2StandardBridge on Base for each deposit it mints.
  finalized: '0xb0444523268717a02698be47d0803aa7468c00acbed2f8bd93a0459cde61dd89',
};
export const baseBridge = (src, t) => src.id === 'usdt-eth' && t.id === 'usdt-base';
const w32 = (hex) => String(hex).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const u32 = (v) => BigInt(v).toString(16).padStart(64, '0');
// depositERC20To(l1Token, l2Token, to, amount, minGasLimit, extraData = 0x).
export const baseDepositData = (to, amount) => `0x838b2520${w32(BASE_BRIDGE.l1Token)}${w32(BASE_BRIDGE.l2Token)}${w32(to)}${u32(amount)}${u32(BASE_BRIDGE.minGas)}${u32(0xc0)}${u32(0)}`;
// paused(): the bridge refuses deposits while it is.
const PAUSED = '0x5c975abb';

// The way back (basewithdraw.js): a burn on Base, a proof on Ethereum about an hour later, and the release about 5 days after that,
// all from the taker's wallet. Nothing is taken but gas: the two Ethereum transactions' gas, at today's price, as they used in a real
// withdrawal, is the fee shown.
export const baseWithdraw = (src, t) => src.id === 'usdt-base' && t.id === 'usdt-eth';
export async function quoteBaseWithdraw(src, t, amount, deps) {
  if (!baseWithdraw(src, t)) throw new Error('Not Base\'s way back');
  const eth = deps.reader(R.ETHEREUM);
  const [paused, price] = await Promise.all([eth.call(WITHDRAW.portal, SEL.paused), eth.rpc('eth_gasPrice')]);
  if (/[1-9a-f]/i.test(String(paused).replace(/^0x/, ''))) throw new Error('Base\'s withdrawals are paused');
  const wei = (WITHDRAW.proveGas + WITHDRAW.finalizeGas) * BigInt(price);
  return {
    route: 'base-withdraw', out: BigInt(amount), decimals: 6, secs: WITHDRAW.secs, feeWeiEth: wei, feeUsd: R.gasFeeUsd(wei, 'ETH', deps.gasUsd),
    feeText: `about ${(Number(wei) / 1e18).toLocaleString('en-US', { maximumSignificantDigits: 2 })} ETH${R.usdText(R.gasFeeUsd(wei, 'ETH', deps.gasUsd))} of gas on Ethereum, for two transactions`,
  };
}

export async function quoteBaseBridge(src, t, amount, deps) {
  if (!baseBridge(src, t)) throw new Error('Not Base\'s bridge');
  if (/[1-9a-f]/i.test(String(await deps.reader(R.ETHEREUM).call(BASE_BRIDGE.l1, PAUSED)).replace(/^0x/, ''))) throw new Error('Base\'s bridge is paused');
  return { route: 'base-bridge', out: BigInt(amount), decimals: 6, secs: 180, feeText: 'gas on Ethereum only' };
}

// The deposit's mint among DepositFinalized logs on Base: from `owner`, to `recipient`, of `amount`. Null if none is.
export function findBaseMint(logs, owner, recipient, amount) {
  return logs.find((l) => l.topics?.[0] === BASE_BRIDGE.finalized && l.topics[1] === `0x${w32(BASE_BRIDGE.l1Token)}` && l.topics[2] === `0x${w32(BASE_BRIDGE.l2Token)}`
    && l.topics[3] === `0x${w32(owner)}` && String(l.data).toLowerCase().slice(2, 66) === w32(recipient) && BigInt(`0x${String(l.data).slice(66, 130)}`) === BigInt(amount)) ?? null;
}

// Relay from Tron or Solana in one hop, through a single-use deposit address (relayapi.js), custodial.
export async function quoteRelayDepCross(src, t, amount, recipient, refundTo, { relay }) {
  const from = R.relayDepositFrom(src);
  if (!from || !t.relay || !relay || src.id === t.id) throw new Error('Relay doesn\'t take this pair');
  const user = refundTo || R.STAND_IN[src.format];
  const req = relay.depositRequest({ originChainId: from.chainId, originCurrency: from.currency, destinationChainId: t.relay.chainId, destinationCurrency: t.relay.currency, amount, user, recipient, refundTo: user });
  return { route: 'relay-dep-cross', ...relay.estimate(await relay.quoteDeposit(req)), decimals: t.relay.decimals, custodial: true };
}

// One name per route a pair offers, for choosing it: two legs are named by both.
export const routeId = (o) => (o.route === 'two' ? `two:${o.first.route}:${o.then.route}` : o.route);

// What a route costs in dollars beyond the amount, where known: its own fee (USDT0's bridge fee in the source chain's gas, say), and
// for two legs the way in's (TRX for the mesh, ETH for USDT0's bridge) and the way out's POL, at `polUsd`.
const feeUsd = (o, polUsd) => (o.srcGas?.usd ?? 0) + (o.route !== 'two' ? (o.feeUsd ?? 0)
  : (o.first.feeUsd ?? 0) + (o.then.feeUsd ?? 0) + (o.then.feeWei > 0n && polUsd ? (Number(o.then.feeWei) / 1e18) * polUsd : 0));

// Gas the wallet's own transactions take on the source chain, with room (the same figures the page checks the wallet's gas
// against): the USDT0 bridge's send (and Ethereum's approval); CCTP's approval and burn, with Uniswap's approval and swap before
// it where the source isn't USDC; Relay's approval and deposit; Base's bridge's approval and deposit, or the withdrawal's burn on
// Base; a CoW order's approval where there is no permit; a token transfer to a deposit address. Upper bounds, so a route shows
// "up to"; every route from the same chain is counted alike, so the ranking compares like with like.
export const SOURCE_GAS = {
  'relay-in': 200000n, 'relay-cross': 200000n, 'base-bridge': 650000n, 'base-withdraw': 200000n, 'cow-same': 120000n, 'cctp-straight': 500000n,
  'cctp-standard': 500000n, 'usdt0-in': 350000n, 'cctp-in': 250000n, 'uniswap-in': 250000n, transfer: 80000n,
};
export function sourceGasUnits(o) {
  const first = o.route === 'two' ? o.first : o;
  if (first.route === 'cow-same' && first.permit) return 0n;
  if (first.route === 'straight') return SOURCE_GAS['usdt0-in'];
  if (['relay-dep-cross', 'oneclick-cross', 'oneclick', 'relay-dep-in'].includes(first.route)) return SOURCE_GAS.transfer;
  return SOURCE_GAS[first.route] ?? null;
}
// Adds to each option what that gas costs at `g` ({ price in wei, symbol, name, usd per coin or null }) as `srcGas`.
export function addSourceGas(options, g) {
  if (!g) return options;
  for (const o of options) {
    const units = sourceGasUnits(o);
    if (units === null) continue;
    const wei = units * g.price;
    o.srcGas = { wei, symbol: g.symbol, name: g.name, usd: g.usd ? (Number(wei) / 1e18) * g.usd : null };
  }
  return options;
}
export const isCustodial = (o) => o.route === 'oneclick-cross' || !!o.custodial;

// Cheapest first (the user's decision, 2026-12-23, replacing straight, then two legs, then custodial): the most arriving less the
// fees known in dollars. Where equal, one without custody first, then one leg before two.
export function rankCross(options, polUsd) {
  const worth = (o) => Number(o.out) / 10 ** (o.decimals ?? 6) - feeUsd(o, polUsd);
  const tie = (o) => Number(isCustodial(o)) * 2 + (o.route === 'two' ? 1 : 0);
  return [...options].sort((a, b) => worth(b) - worth(a) || tie(a) - tie(b));
}

// Leaves out a route another beats on every count (the user's decision, 2026-12-22): one paying at least as much, less any fee
// known in dollars, with no more custody, no more legs and, where both times are known, no slower, as Relay in one hop beats two legs
// that end in Relay for less. A faster route stays, as Relay's beside Base's own bridge. `options` ranked; the first of equals stays.
export function dropBeaten(options, polUsd) {
  const worth = (o) => Number(o.out) / 10 ** (o.decimals ?? 6) - feeUsd(o, polUsd);
  const legs = (o) => (o.route === 'two' ? 2 : 1);
  const kept = [];
  for (const o of options) {
    const slower = (p) => p.secs != null && o.secs != null && p.secs > o.secs;
    if (!kept.some((p) => worth(p) >= worth(o) && Number(isCustodial(p)) <= Number(isCustodial(o)) && legs(p) <= legs(o) && !slower(p))) kept.push(o);
  }
  return kept;
}

// Which routes this pair has, before any amount: straight where both are USDT0 chains (whether the OFTs are joined is read when
// quoting), two legs where the wallet has a way in, Relay and NEAR Intents where each takes the source and pays the target.
export function crossRoutes(src, t, { oneclickUsable, oneclickBad = [] }) {
  return [
    sameChain(src, t) && 'cow-same',
    baseBridge(src, t) && 'base-bridge',
    baseWithdraw(src, t) && 'base-withdraw',
    src.oftIn && t.eid && src.id !== t.id && 'straight',
    cctpStraight(src, t) && 'cctp-straight',
    cctpStandard(src, t) && 'cctp-standard',
    (R.nonCustodialSource(src) || R.relayInFrom(src)) && 'two',
    R.relayInFrom(src) && t.relay && src.id !== t.id && 'relay-cross',
    R.relayDepositFrom(src) && t.relay && src.id !== t.id && 'relay-dep-cross',
    src.oneclick && t.oneclick && oneclickUsable && !oneclickBad.includes(src.id) && !R.ONECLICK_PAYS_ONLY.has(src.id) && 'oneclick-cross',
  ].filter(Boolean);
}

// Every route's quote for `amount` of `src` (its own units) to `recipient` on `t`. `owner` is the Polygon wallet, `refundTo` an
// address on src's chain for NEAR Intents.
export async function quoteCross(src, t, amount, { owner, recipient, refundTo }, deps) {
  const tries = [];
  if (src.oftIn && t.eid && src.id !== t.id) tries.push(quoteStraight(src, t, amount, recipient, deps));
  if (sameChain(src, t)) tries.push(quoteSameChain(src, t, amount, deps, { owner, recipient }));
  if (baseBridge(src, t)) tries.push(quoteBaseBridge(src, t, amount, deps));
  if (baseWithdraw(src, t)) tries.push(quoteBaseWithdraw(src, t, amount, deps));
  if (cctpStraight(src, t)) tries.push(quoteCctpStraight(src, t, amount, deps, { owner, recipient }));
  if (cctpStandard(src, t)) tries.push(quoteCctpStraight(src, t, amount, deps, { owner, recipient, finality: CCTP_STANDARD }));
  tries.push(quoteTwo(src, t, amount, owner, recipient, deps));
  if (R.relayInFrom(src) && t.relay && deps.relay && src.id !== t.id) tries.push(quoteRelayCross(src, t, amount, owner, recipient, deps));
  if (R.relayDepositFrom(src) && t.relay && deps.relay && src.id !== t.id) tries.push(quoteRelayDepCross(src, t, amount, recipient, refundTo, deps));
  if (src.oneclick && t.oneclick && deps.oneclickDown && !R.ONECLICK_PAYS_ONLY.has(src.id)) tries.push(Promise.reject(new Error(R.ONECLICK_DOWN)));
  if (src.oneclick && t.oneclick && refundTo && deps.oneclickUsable && !deps.oneclickBad?.includes(src.id) && !R.ONECLICK_PAYS_ONLY.has(src.id)) {
    tries.push(quoteOneclickCross(src, t, amount, recipient, refundTo, deps));
  }
  const gas = deps.sourceGas ? deps.sourceGas(src).catch(() => null) : null;
  const settled = await Promise.allSettled(tries);
  const quoted = addSourceGas(settled.filter((r) => r.status === 'fulfilled').flatMap((r) => r.value), await gas);
  const options = dropBeaten(rankCross(quoted, deps.polUsd), deps.polUsd);
  for (const o of options) o.id = routeId(o);
  const errors = settled.filter((r) => r.status === 'rejected').map((r) => r.reason?.message ?? String(r.reason));
  return { options, errors };
}

R.ROUTE_NAMES.straight = 'USDT0 bridge, straight';
R.ROUTE_NAMES['oneclick-cross'] = 'NEAR Intents';
R.ROUTE_NAMES['relay-cross'] = 'Relay';
R.ROUTE_NAMES['relay-dep-cross'] = 'Relay';
R.TRUST['relay-dep-cross'] = 'Custodial: Relay holds your funds in flight. You pay a single-use deposit address Relay gives for this order, from your wallet or any other, and Relay\'s solver pays the recipient on the other chain, at the rate when your deposit arrives. Its quote is a promise, not enforced on chain; if it isn\'t filled, Relay refunds the deposit to your refund address, less the refund\'s gas. Send only this token on this chain: anything else may be lost. Nothing passes through Polygon, and the maker isn\'t involved.';
R.ROUTE_NAMES['base-bridge'] = 'Base\'s own bridge';
R.TRUST['base-bridge'] = 'Without custody: your wallet locks the USDT in Base\'s own bridge on Ethereum, and Base mints the same amount of its bridged USDT to the recipient, in about three minutes. Nobody holds it in flight and nothing is taken but gas on Ethereum; Base must include a deposit made on Ethereum. It trusts Base\'s bridge contracts, which Base\'s governance can upgrade, and the bridged token is redeemable for Ethereum\'s USDT only through the same bridge, a withdrawal of about five days that this page also does. Nothing passes through Polygon, and the maker isn\'t involved.';
R.ROUTE_NAMES['base-withdraw'] = 'Base\'s own bridge, back';
R.TRUST['base-withdraw'] = 'Without custody, and slow: about five days. Your wallet sends three transactions. First it burns the USDT on Base. About an hour later, once Base has posted a claim of its state to Ethereum that includes the burn, it proves the withdrawal on Ethereum. Then, once that claim is settled, five days after Base posted it, it releases the same amount of Ethereum\'s USDT from Base\'s bridge to the recipient. Nobody holds it in flight and nothing is taken but gas, mostly on Ethereum; the page must stay open, or be opened again, for the second and third steps. It trusts Base\'s bridge contracts, which Base\'s governance can upgrade or pause. Nothing passes through Polygon, and the maker isn\'t involved.';
R.TRUST['relay-cross'] = 'Custodial: Relay holds your funds in flight. Your wallet on this chain approves exactly the amount to Relay\'s depository and deposits it for this order, and Relay\'s solver pays the recipient on the other chain. Only Relay can release what its depository holds, so its quote, and a refund to your wallet if it isn\'t filled, are Relay\'s promise, not enforced on chain. Nothing passes through Polygon, and the maker isn\'t involved.';
R.ROUTE_NAMES['cctp-straight'] = 'Circle\'s CCTP, straight';
R.ROUTE_NAMES['cctp-standard'] = 'Circle\'s CCTP, standard';
R.TRUST['cctp-straight'] = 'Without custody: your wallet swaps it for USDC on this chain if it isn\'t USDC already, with a minimum (on Uniswap, or for EURC a gasless CoW order), then burns the USDC with Circle\'s CCTP, and Circle mints it on the other chain, keeping a fee: to the recipient, or for EURC to your own wallet there, which then swaps it for EURC with at most 0.5% slippage. Nobody holds your funds; CCTP trusts Circle\'s attestation. Nothing passes through Polygon, and the maker isn\'t involved.';
R.TRUST['cctp-standard'] = 'Without custody, and slower: your wallet swaps it for USDC on this chain if it isn\'t USDC already, with a minimum (on Uniswap, or for EURC a gasless CoW order), then burns the USDC with Circle\'s CCTP as a standard transfer. Circle mints it to the recipient once the burn is final on this chain, about 15 to 19 minutes from Ethereum and the chains that settle on it, and keeps only its fee for delivering it. Nobody holds your funds; CCTP trusts Circle\'s attestation. Nothing passes through Polygon, and the maker isn\'t involved.';
R.ROUTE_NAMES['cow-same'] = 'CoW Protocol, on one chain';
R.TRUST['cow-same'] = 'Without custody: your wallet signs one CoW Protocol order on this chain, for at least the amount shown less 0.5%, paid to the recipient. Its solvers compete to fill it, and its settlement contract pays the order in full or not at all; an order not filled within half an hour expires, and the tokens never leave your wallet. USDC and EURC need no gas: a permit you sign lets CoW take this amount only. USDT and USDT0 first need an approval sent from your wallet, which pays its gas. Nothing passes through Polygon, and the maker isn\'t involved.';
R.ROUTE_NAMES.two = 'Two legs through your Polygon wallet';
R.TRUST.straight = 'Without custody: your wallet sends it through USDT0\'s own bridge straight to the recipient on the other chain, paying LayerZero in this chain\'s gas. It trusts Tether\'s USDT0 contracts and the three verifiers that approve every transfer, and takes about 15 to 20 minutes. Nothing passes through Polygon, and the maker isn\'t involved.';
R.TRUST['oneclick-cross'] = 'Custodial: NEAR Intents holds your funds in flight. You pay a one-time deposit address on this chain, and its solvers pay the recipient on the other. Its quote is a promise, not enforced on chain; if it isn\'t filled by the deadline, the deposit goes back to your refund address. The maker isn\'t involved.';
