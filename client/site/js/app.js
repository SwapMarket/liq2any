// The page. It shows state and takes decisions from the user. js/swap.js and the WASM do the protocol.
import init, * as W from '../wasm/liq2any_client_wasm.js';
import { NETWORK, checkGenesis, chooseNetwork, confirmationsFor, mainnetAvailable } from './config.js';
import { Esplora, Polygon } from './chain.js';
import { bpsAt, effectivePrice, largestFor, planOrder, sendLimits } from './plan.js';
import * as R from './routes.js';
import * as X from './cross.js';
import * as BW from './basewithdraw.js';
import * as OC from './oneclick.js';
import * as RL from './relayapi.js';
import * as NE from './nonevm.js';
import * as SM from './solmesh.js';
import { Relays } from './relay.js';
import { addressIn, canScan, scanQr } from './scan.js';
import { initTrade, restoreTrade, resumeTrade, startTrade, tradeHistoryItems, tradeActive, tradeAmountText, tradeBook, tradeForm, tradeView } from './trade.js';
import { CANCELLABLE, CLAIM_GAS_FOR_QUOTE, Engine, FINISHED, deriveSwap, payBy, phase, rulesJson } from './swap.js';
import { forgetDirect, forgetInbound, loadDirect, loadInbound, loadOnward, loadSettings, loadSwaps, removeSwap, saveDirect, saveInbound, saveOnward, saveSettings, saveSwap, withSwap } from './store.js';
import { captureConsole, clearLogs, log, logsCount, logsText } from './logs.js';
import { makeRecovery, makeTradeRecovery, offerDownload, readRecovery, readRecoveryBody, readRecoveryFiles, readRecoveryFilesBody, recoveryCodes } from './recovery.js';
import { nsiteGateway, nsiteUrl, siteUrl } from './sites.js';
import { anyVetted, vettedMaker } from './vetted.js';
import { connectExtension, connectWalletConnect, extensionWallets, restoreWalletConnect } from './wallet.js';

const OFFER_KIND = 38401;
const WRAP_KIND = 21059;
const $ = (id) => document.getElementById(id);
const now = () => Math.floor(Date.now() / 1000);

let settings = loadSettings();
let wallet = null;
let relays = null;
let engine = null;
let esplora = [];
let polygon = null;
const offers = new Map();
// Makers' offers to trade L-BTC against L-USDt (docs/lbtc.md), by maker: their own events, apart from swap offers.
const tradeOffers = new Map();
// Fills being negotiated, by the throwaway Nostr key each one uses.
const negotiations = new Map();
const ui = { cross: null, direction: 'L2P', amount: '', to: '', selected: null, openOrder: null, quote: null, target: 'here', recipient: '', route: null, source: 'here', refund: '', inbound: null, inRoute: null, inboundFrom: null, polygonTo: '' };

// ---- Small DOM helper. Text always goes in as text, so nothing from a relay can become markup. ----
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const units = (text) => {
  const m = /^(\d*)(?:\.(\d{0,6}))?$/.exec(text.trim());
  if (!m || (!m[1] && !m[2])) return null;
  return BigInt(m[1] || '0') * 1000000n + BigInt((m[2] || '').padEnd(6, '0'));
};
const show = (u) => {
  const v = BigInt(u);
  const frac = (v % 1000000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${(v / 1000000n).toLocaleString('en-US')}${frac ? `.${frac}` : ''}`;
};
// The book's sizes, to two places, rounded the cautious way: a minimum up, and a maximum or what's available down.
const STEP = 10000n;
const sizeUp = (u) => (((BigInt(u) + STEP - 1n) / STEP) * STEP);
const sizeDown = (u) => ((BigInt(u) / STEP) * STEP);
// A limit as 1,000.00, or exactly, if rounding it to cents wouldn't fill.
const limitText = (u) => (BigInt(u) % STEP === 0n ? size(u) : show(u));
const size = (u) => {
  const v = BigInt(u);
  return `${(v / 1000000n).toLocaleString('en-US')}.${((v % 1000000n) / STEP).toString().padStart(2, '0')}`;
};
// What the taker pays per unit received, to four places, so a worse price is a higher number. Quotes and payments stay exact: a coin
// must match to the last unit.
const price = (bpsValue) => (10000 / (10000 - bpsValue)).toFixed(4);
const liquidUnits = (u) => {
  const v = BigInt(u);
  return `${v / 100000000n}.${(v % 100000000n).toString().padStart(8, '0')}`;
};
const short = (s) => `${s.slice(0, 8)}…${s.slice(-6)}`;
const names = { L2P: ['L-USDt', NETWORK.tokenName], P2L: [NETWORK.tokenName, 'L-USDt'] };

function coinPill(name) {
  const liquid = name.startsWith('L');
  return h('span', { class: 'pill' }, h('img', { class: 'coin', src: liquid ? 'liquid.svg' : 'polygon.svg', alt: '', width: 26, height: 26 }), name);
}

// ---- Onward legs, beyond Polygon (design section 6.7): mainnet only, since USDT0 and NEAR Intents exist only there ----
const onward = { ready: NETWORK.name === 'mainnet', oneclickUsable: false, oneclickBad: [], gasUsd: {}, polUsd: null, trxUsd: null, solUsd: null, leg: null, pending: null, timer: null };
// The last choice, if it is still on the list.
if (onward.ready && settings.target && R.target(settings.target).id === settings.target) ui.target = settings.target;
if (onward.ready && settings.source && R.SOURCES.some((t) => t.id === settings.source)) ui.source = settings.source;
if (onward.ready && settings.cross && ui.source === settings.source && R.TARGETS.some((t) => t.id === settings.cross)) ui.cross = settings.cross;
// The direction last chosen, kept with the settings, so a reload comes back to it.
if (settings.direction === 'P2L' || settings.direction === 'L2P') ui.direction = settings.direction;

// NEAR Intents' token list, checked against what routes.js pins. Without it, NEAR Intents isn't offered and the forms say it isn't
// answering; it is asked again every 2 minutes until it loads (the user's decision, 2026-12-23). Prices it lacks come from Relay.
const ONECLICK_RETRY_MS = 120_000;
async function loadOneclick() {
  if (!onward.ready) return;
  try {
    const list = await OC.tokens();
    const checked = R.checkOneclickList(list);
    Object.assign(onward, { oneclickUsable: checked.usable, oneclickBad: checked.bad, gasUsd: { ETH: list.find((x) => x.assetId === 'nep141:eth.omft.near')?.price, AVAX: list.find((x) => x.assetId === 'nep141:avax.omdep.near')?.price }, polUsd: list.find((x) => x.assetId === 'nep141:pol.omdep.near')?.price ?? null, trxUsd: list.find((x) => x.assetId === 'nep141:tron.omft.near')?.price ?? null, solUsd: list.find((x) => x.assetId === 'nep141:sol.omft.near')?.price ?? null });
    onward.oneclickDown = false;
    if (checked.bad.length) log('warn', `NEAR Intents' list no longer matches for ${checked.bad.join(', ')}, so those aren't offered through it`);
  } catch (e) {
    log('warn', `NEAR Intents' list: ${e.message}`);
    onward.oneclickDown = true;
    setTimeout(loadOneclick, ONECLICK_RETRY_MS);
  }
  await pricesFromRelay();
  // Quotes made without NEAR Intents, or without prices, are made again.
  onward.cross = null;
  onward.leg = null;
  // Not one a two-leg route is starting from.
  if (onward.inbound?.key !== 'cross') onward.inbound = null;
  if (form.el.isConnected) updateForm();
}

// Gas coins' prices NEAR Intents' list didn't give, from Relay; any it can't give stay unknown, and their fees show without dollars.
async function pricesFromRelay() {
  const have = { ETH: onward.gasUsd.ETH, AVAX: onward.gasUsd.AVAX, POL: onward.polUsd, TRX: onward.trxUsd, SOL: onward.solUsd };
  const missing = Object.keys(RL.GAS_COINS).filter((k) => !have[k]);
  const got = await Promise.all(missing.map((k) => RL.price(...RL.GAS_COINS[k]).catch(() => null)));
  missing.forEach((k, i) => { have[k] = got[i] ?? have[k]; });
  Object.assign(onward, { gasUsd: { ...onward.gasUsd, ETH: have.ETH, AVAX: have.AVAX }, polUsd: have.POL ?? null, trxUsd: have.TRX ?? null, solUsd: have.SOL ?? null });
}

const tokenIcon = (t) => (t === R.HERE ? 'polygon.svg' : t.token === 'USDC' ? 'usdc.svg' : t.token === 'EURC' ? 'eurc.svg' : 'tether.svg');
// Reachable now: a route without custody always, NEAR Intents once its list checked out.
const reachable = (t) => t === R.HERE || R.nonCustodialRoute(t) || (t.oneclick && onward.oneclickUsable && !onward.oneclickBad.includes(t.id))
  || !!t.eurc || !!t.relay;
// Readers for the chains EURC is swapped on, one each, made when first needed.
const destReaders = new Map();
const readerFor = (dest) => {
  if (!destReaders.has(dest.name)) destReaders.set(dest.name, new Polygon(dest.rpc));
  return destReaders.get(dest.name);
};
// The gas price on a source's EVM chain, and its coin's price in dollars where known, for what the wallet's own transactions cost.
async function sourceGas(src) {
  const c = src.format === 'evm' && sourceChain(src);
  if (!c) return null;
  const price = BigInt(await (c.ride.chain ? readerFor(c.ride.chain) : polygon).rpc('eth_gasPrice'));
  return { price, symbol: c.symbol, name: c.name, usd: coinUsd(c.symbol) ?? null };
}
const legDeps = () => ({ polygon, reader: readerFor, W, oneclick: OC, relay: RL, sourceGas, oneclickUsable: onward.oneclickUsable, oneclickDown: !!onward.oneclickDown, oneclickBad: onward.oneclickBad, polUsd: onward.polUsd, trxUsd: onward.trxUsd, solUsd: onward.solUsd, gasUsd: onward.gasUsd });

// ---- The two sides as tokens: 'liquid' (L-USDt), 'here' (USDT0 on Polygon), or a route's id ----
// One side is always Liquid or Polygon, where the swap and every leg start or end: Liquid to anything is the atomic swap and a leg on;
// anything to Liquid a leg in and the swap; Polygon to or from anything else is that leg alone, with no Liquid step.
const isHub = (x) => x === 'liquid' || x === 'here';
// L-BTC against L-USDt, in one Liquid transaction (docs/lbtc.md), where this network has it: `ui.trade` is the taker's side, 'buy'
// (L-USDt for L-BTC) or 'sell'. Either way the other side is L-USDt.
const trades = !!NETWORK.trades;
if (trades && (settings.trade === 'buy' || settings.trade === 'sell')) ui.trade = settings.trade;
// The menus open where there is more than L-USDt and USDT0 to choose from.
const picks = () => onward.ready || trades;
// Any to any (design section 6.8): neither side L-USDt nor USDT0 on Polygon. `ui.cross` is the target's id, the source is `ui.source`.
const crossing = () => onward.ready && !ui.trade && ui.direction === 'P2L' && !!ui.cross && !!settings.noLiquid;
function currentPair() {
  if (crossing()) return { from: ui.source, to: ui.cross };
  if (ui.trade) return ui.trade === 'buy' ? { from: 'liquid', to: 'lbtc' } : { from: 'lbtc', to: 'liquid' };
  if (ui.direction === 'L2P') return { from: settings.noLiquid && onward.ready ? 'here' : 'liquid', to: ui.target };
  return { from: ui.source, to: settings.noLiquid && onward.ready ? 'here' : 'liquid' };
}

function setPair(from, to) {
  // An amount of L-BTC isn't one of a dollar token, nor the other way: it is cleared when L-BTC starts or stops being what is sent.
  if ((currentPair().from === 'lbtc') !== (from === 'lbtc')) {
    ui.amount = '';
    amountInput.value = '';
  }
  ui.trade = from === 'lbtc' ? 'sell' : to === 'lbtc' ? 'buy' : null;
  settings.trade = ui.trade;
  onward.cross = null;
  if (ui.trade) {
    saveSettings(settings);
    updateForm();
    return;
  }
  ui.cross = !isHub(from) && !isHub(to) ? to : null;
  if (from === 'liquid' || (from === 'here' && to !== 'liquid')) Object.assign(ui, { direction: 'L2P', target: to });
  else Object.assign(ui, { direction: 'P2L', source: from });
  settings.noLiquid = from !== 'liquid' && to !== 'liquid';
  Object.assign(settings, { direction: ui.direction, target: ui.target, source: ui.source, cross: ui.cross });
  saveSettings(settings);
  // A route picked by hand is for its pair: a new pair starts from the cheapest.
  Object.assign(ui, { route: null, inRoute: null, crossRoute: null, inboundFrom: null, selected: null });
  onward.leg = null;
  onward.inbound = null;
  updateForm();
}

// A token picked on one side. What is already on the other side changes places with it. If neither side is then Liquid or Polygon,
// the other side becomes Liquid; and a side that can't be that token (some can only be received) becomes Liquid or Polygon.
function pickToken(side, id) {
  if (id === currentPair()[side]) return;
  // L-BTC is traded for L-USDt only, so the other side becomes L-USDt.
  if (id === 'lbtc') return side === 'from' ? setPair('lbtc', 'liquid') : setPair('liquid', 'lbtc');
  let { from, to } = currentPair();
  // Leaving an L-BTC pair: its L-BTC side is L-USDt again, and the rules below place the new choice.
  if (from === 'lbtc') from = 'liquid';
  if (to === 'lbtc') to = 'liquid';
  if (from === to) {
    if (side === 'from') from = id; else to = id;
    if (from === to) to = from === 'liquid' ? 'here' : 'liquid';
    return setPair(from, to);
  }
  if (side === 'from') {
    if (id === to) to = from;
    from = id;
  } else {
    if (id === from) from = to;
    to = id;
  }
  // Both off the hubs is any to any, where the source can be sent from and the target reached; otherwise the other side is Liquid.
  if (!isHub(from) && !isHub(to) && !(R.SOURCES.some((t) => t.id === from) && R.TARGETS.some((t) => t.id === to))) {
    if (side === 'from') to = 'liquid';
    else from = 'liquid';
  }
  if (!isHub(from) && !R.SOURCES.some((t) => t.id === from)) from = to === 'liquid' ? 'here' : 'liquid';
  if (!isHub(to) && !R.TARGETS.some((t) => t.id === to)) to = from === 'liquid' ? 'here' : 'liquid';
  if (from === to) to = from === 'liquid' ? 'here' : 'liquid';
  setPair(from, to);
}

const tokenName = (x) => (x === 'liquid' ? 'L-USDt' : x === 'lbtc' ? 'L-BTC' : x === 'here' ? NETWORK.tokenName : R.label(R.TARGETS.find((t) => t.id === x)));
const tokenImage = (x) => (x === 'liquid' ? 'liquid.svg' : x === 'lbtc' ? 'lbtc.svg' : x === 'here' ? 'polygon.svg' : tokenIcon(R.TARGETS.find((t) => t.id === x)));

// The button on each side, which opens that side's full list.
function tokenButton(side) {
  const x = currentPair()[side];
  return h('button', { class: 'pill pick', id: side === 'from' ? 'pick-source' : 'pick-target', type: 'button', title: side === 'from' ? 'Choose what you send' : 'Choose what you receive', onclick: side === 'from' ? pickSource : pickTarget },
    h('img', { class: 'coin', src: tokenImage(x), alt: '', width: 26, height: 26 }),
    tokenName(x), h('span', { class: 'chevron', 'aria-hidden': 'true' }, '▾'));
}

// Each list's first entries: L-USDt on Liquid and USDT0 on Polygon.
function hubGroups(side, close) {
  const current = currentPair()[side];
  const item = (x, name, note) => h('button', { class: `pick-item${current === x ? ' on' : ''}`, type: 'button', [side === 'from' ? 'data-source' : 'data-target']: x, onclick: () => { close(); pickToken(side, x); } },
    h('img', { class: 'coin', src: tokenImage(x), alt: '', width: 22, height: 22 }),
    h('span', { class: 'pick-name' }, name, x === 'here' && side === 'from' && heldLine(R.HERE)),
    h('small', {}, note));
  return [
    h('h4', {}, 'On Liquid'), h('div', { class: 'pick-list' }, item('liquid', 'L-USDt · Liquid', h('span', { class: 'good-text' }, 'Atomic swap')),
      trades && item('lbtc', 'L-BTC · Liquid', h('span', { class: 'good-text' }, 'Atomic swap'))),
    h('h4', {}, 'On Polygon'), h('div', { class: 'pick-list' }, item('here', `${NETWORK.tokenName} · Polygon`, h('span', { class: 'good-text' }, 'Atomic swap'))),
  ];
}

function pickTarget() {
  const dialog = h('dialog', { class: 'picker' });
  const close = () => { dialog.close(); dialog.remove(); };
  const choose = (id) => { close(); pickToken('to', id); };
  // Each route by name, a custodial one marked in red; a target only a custodial route reaches gets a red edge too. Sending from
  // another chain, the routes from there, as the form will quote them.
  const custodial = (text) => h('span', { class: 'custodial' }, text);
  const from = crossFrom();
  const via = (t) => (from && t !== R.HERE ? crossVia(from, t) : t.eurc ? [`Uniswap, CCTP and a swap on ${t.name}`]
    : [[t.eid && 'USDT0 bridge', t.mesh && 'USDT0 bridge + Legacy Mesh', t.cctp !== undefined && 'Uniswap and CCTP', t.token === 'USDC' && t.chain === 'pol' && 'Uniswap'].filter(Boolean).join(' or '),
      custodialVia(t, R.nonCustodialRoute(t), !!t.oneclick, !!t.relay)].flat().filter(Boolean));
  const ok = (t) => (from && t !== R.HERE ? crossKinds(from, t).length > 0 : reachable(t));
  const onlyCustodial = (t) => t !== R.HERE && (from ? crossKinds(from, t).every((k) => CROSS_CUSTODIAL.has(k)) : !R.nonCustodialRoute(t));
  const item = (t) => h('button', { class: `pick-item${currentPair().to === t.id ? ' on' : ''}${onlyCustodial(t) ? ' only-custodial' : ''}`, type: 'button', 'data-target': t.id, disabled: !ok(t), onclick: () => choose(t.id) },
    h('img', { class: 'coin', src: tokenIcon(t), alt: '', width: 22, height: 22 }),
    h('span', { class: 'pick-name' }, t === R.HERE ? `${NETWORK.tokenName} · Polygon` : R.label(t)),
    h('small', {}, t === R.HERE ? h('span', { class: 'good-text' }, 'Atomic swap') : ok(t) ? via(t) : 'Not reachable now'));
  // In each group, targets a route without custody reaches come first; the order is otherwise kept. Not the token sent itself.
  const group = (title, list) => (list = list.filter((t) => t.id !== from?.id)).length && [h('h4', {}, title), h('div', { class: 'pick-list' },
    [...list].sort((a, b) => Number(onlyCustodial(a)) - Number(onlyCustodial(b))).map(item))];
  dialog.append(...(!onward.ready ? [h('h3', {}, 'You receive'), hubGroups('to', close), h('button', { class: 'btn quiet', type: 'button', onclick: close }, 'Close')] : [
    h('h3', {}, 'You receive'),
    h('p', { class: 'note' }, 'The swap between L-USDt on Liquid and USDT0 in your Polygon wallet is atomic. Anything else is a second step from that wallet, through a bridge you trust instead.'),
    h('p', { class: 'note' }, 'Routes in ', h('span', { class: 'custodial' }, 'red'), ' are custodial: an operator holds your funds while they are in flight.'),
    hubGroups('to', close),
    group('USDT, issued by Tether', R.TARGETS.filter((t) => t.token === 'USDT' && !t.bridged)),
    group('USDT0 on other chains', R.TARGETS.filter((t) => t.token === 'USDT0')),
    group('USDC, issued by Circle', R.TARGETS.filter((t) => t.token === 'USDC')),
    group('EURC, issued by Circle', R.TARGETS.filter((t) => t.token === 'EURC')),
    group('USDT bridged by others', R.TARGETS.filter((t) => t.token === 'USDT' && t.bridged)),
    h('button', { class: 'btn quiet', type: 'button', onclick: close }, 'Close'),
  ]).flat().filter(Boolean));
  // A click outside the list closes it, choosing nothing. Clicks on the dialog's own padding land on it too, so the box decides.
  dialog.addEventListener('click', (e) => {
    const r = dialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close();
  });
  document.body.append(dialog);
  dialog.showModal();
}

// Across chains (no Polygon or Liquid on either side): the token sent from, while the target picker is open, or null.
function crossFrom() {
  if (!onward.ready || ui.trade || !settings.noLiquid) return null;
  const from = currentPair().from;
  return ['here', 'liquid', 'lbtc'].includes(from) ? null : R.SOURCES.find((x) => x.id === from) ?? null;
}
const CROSS_CUSTODIAL = new Set(['relay-cross', 'oneclick-cross', 'relay-dep-cross']);
// Routes paid to a deposit address, from the wallet or by hand, with a refund address on the source's chain.
const DEPOSIT_ROUTES = new Set(['oneclick', 'relay-dep-in', 'oneclick-cross', 'relay-dep-cross']);
// Who a deposit record pays, as its card names it.
const viaOf = (rec) => (rec.provider === 'relay' ? 'Relay' : 'NEAR Intents');
const viaOwn = (rec) => (rec.provider === 'relay' ? 'Relay\'s' : 'NEAR Intents\'');
const crossKinds = (src, t) => X.crossRoutes(src, t, onward);
// The routes across chains a pair has, by name, as the form lists them: custodial ones in red, after those without custody. Two
// legs aren't named where one hop without custody exists: they take longer and seldom pay more, so the form mostly leaves them out.
function crossVia(src, t) {
  const all = crossKinds(src, t);
  const kinds = all.some((k) => k !== 'two' && !CROSS_CUSTODIAL.has(k)) ? all.filter((k) => k !== 'two') : all;
  const name = (k) => (k === 'two' ? 'two legs through Polygon' : R.ROUTE_NAMES[k]);
  const own = kinds.filter((k) => !CROSS_CUSTODIAL.has(k)).map(name).join(', ');
  const red = kinds.filter((k) => CROSS_CUSTODIAL.has(k)).map(name).join(' or ');
  return [own, red && (own ? [' ', h('span', { class: 'or-alt' }, 'or ', h('span', { class: 'custodial' }, red))] : h('span', { class: 'custodial' }, red))].flat().filter(Boolean);
}

// A picker's custodial routes, in red: after the routes without custody as an alternative, or alone.
function custodialVia(t, after, near, relay) {
  const names = [near && 'NEAR Intents', relay && 'Relay'].filter(Boolean).join(' or ');
  if (!names) return null;
  const red = h('span', { class: 'custodial' }, names);
  return after ? [' ', h('span', { class: 'or-alt' }, 'or ', red)] : red;
}

// ---- Into Polygon before a P→L swap: what is sent, and from where ----
const sourceOf = () => (onward.ready && ui.direction === 'P2L' ? R.SOURCES.find((t) => t.id === ui.source) ?? R.HERE : R.HERE);
const sourceReachable = (t) => t === R.HERE || R.nonCustodialSource(t) || (t.oneclick && onward.oneclickUsable && !onward.oneclickBad.includes(t.id)) || !!R.relayInFrom(t);

function pickSource() {
  const dialog = h('dialog', { class: 'picker' });
  const close = () => { dialog.close(); dialog.remove(); };
  const choose = (id) => { close(); pickToken('from', id); };
  const own = (t) => (t.cctpIn ? (t.token === 'EURC' ? 'CoW, CCTP and Uniswap' : 'CCTP and Uniswap') : t.oftIn ? 'USDT0 bridge' : t.meshIn ? 'Legacy Mesh + USDT0 bridge' : t.uniIn ? 'Uniswap' : null);
  // Sending across chains, the routes from each to the token received, as the form will quote them; a source with none to it says so.
  const to = crossing() ? R.target(ui.cross) : null;
  const kinds = (t) => (to && t !== R.HERE ? crossKinds(t, to) : null);
  // The alternative kept whole, so it wraps to a line of its own rather than splitting.
  const via = (t) => (kinds(t) ? (kinds(t).length ? crossVia(t, to) : `No route to ${R.label(to)}`)
    : [own(t), custodialVia(t, !!own(t), !!t.oneclick && !R.ONECLICK_PAYS_ONLY.has(t.id), !!R.relayInFrom(t))].flat().filter(Boolean));
  const onlyCustodial = (t) => t !== R.HERE && (kinds(t) ? kinds(t).every((k) => CROSS_CUSTODIAL.has(k)) : !R.nonCustodialSource(t));
  const item = (t) => h('button', { class: `pick-item${currentPair().from === t.id ? ' on' : ''}${onlyCustodial(t) ? ' only-custodial' : ''}`, type: 'button', 'data-source': t.id, disabled: !sourceReachable(t), onclick: () => choose(t.id) },
    h('img', { class: 'coin', src: tokenIcon(t), alt: '', width: 22, height: 22 }),
    h('span', { class: 'pick-name' }, t === R.HERE ? `${NETWORK.tokenName} · Polygon` : R.label(t), heldLine(t)),
    h('small', {}, t === R.HERE ? h('span', { class: 'good-text' }, 'Atomic swap') : sourceReachable(t) ? via(t) : 'Not reachable now'));
  // Sources a route without custody brings in come first in each group.
  const group = (title, list) => (list = list.filter((t) => t.id !== to?.id)).length && [h('h4', {}, title), h('div', { class: 'pick-list' },
    [...list].sort((a, b) => Number(onlyCustodial(a)) - Number(onlyCustodial(b))).map(item))];
  dialog.append(...(!onward.ready ? [h('h3', {}, 'You send'), hubGroups('from', close), h('button', { class: 'btn quiet', type: 'button', onclick: close }, 'Close')] : [
    h('h3', {}, 'You send'),
    h('p', { class: 'note' }, 'The swap between L-USDt on Liquid and USDT0 in your Polygon wallet is atomic. From anything else, the USDT0 first arrives in that wallet: sent by your wallet through USDT0\'s own bridge, Tether\'s Legacy Mesh or Circle\'s CCTP, or paid to a one-time deposit address from any wallet.'),
    h('p', { class: 'note' }, 'Routes in ', h('span', { class: 'custodial' }, 'red'), ' are custodial: an operator holds your funds while they are in flight.'),
    hubGroups('from', close),
    group('USDT, issued by Tether', R.SOURCES.filter((t) => t.token === 'USDT' && !t.bridged)),
    group('USDT0 on other chains', R.SOURCES.filter((t) => t.token === 'USDT0')),
    group('USDC, issued by Circle', R.SOURCES.filter((t) => t.token === 'USDC')),
    group('EURC, issued by Circle', R.SOURCES.filter((t) => t.token === 'EURC')),
    group('USDT bridged by others', R.SOURCES.filter((t) => t.token === 'USDT' && t.bridged)),
    h('button', { class: 'btn quiet', type: 'button', onclick: close }, 'Close'),
  ]).flat().filter(Boolean));
  dialog.addEventListener('click', (e) => {
    const r = dialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close();
  });
  document.body.append(dialog);
  dialog.showModal();
}

// What the connected wallet holds of a source, where the page can read it: on Polygon, and on the EVM chains a route without custody
// sends from. Elsewhere (Solana, Tron and the like) the wallet is another one, so there is nothing to show.
function heldAt(t) {
  if (t === R.HERE) return { reader: polygon, token: NETWORK.token };
  if (t.oftIn) return { reader: readerFor(t.oftIn), token: t.oftIn.token };
  if (t.cctpIn) return { reader: readerFor(t.cctpIn), token: t.token === 'EURC' ? t.cctpIn.eurc : t.cctpIn.usdc };
  if (t.uniIn) return { reader: polygon, token: R.POLYGON_DEX.usdc };
  if (t.cctpFrom) return { reader: readerFor(t.cctpFrom.chain), token: t.cctpFrom.token ?? t.cctpFrom.chain.usdc };
  if (t.relayFrom) return { reader: readerFor(t.relayFrom), token: t.relay.currency };
  // Solana and Tron: when the WalletConnect session shared an account there (wallet.js), read at that address.
  const owner = ownAddressOn(t);
  if (owner && t.format === 'solana') return { owner, reader: { tokenBalance: (mint, who) => NE.solanaTokenBalance(mint, who) }, token: t.oneclick.contract };
  if (owner && t.format === 'tron') return { owner, reader: { tokenBalance: (contract, who) => NE.tronTokenBalance(contract, who) }, token: t.oneclick.contract };
  return null;
}

// The connected wallet's own address on a source's chain: its EVM address, or the Solana or Tron account its session shared.
function ownAddressOn(t) {
  if (!wallet) return '';
  if (t === R.HERE || t.format === 'evm') return wallet.address;
  return wallet.accounts?.[t.format] ?? '';
}
const heldCache = new Map();

// The chain a source's token is sent on by the wallet: its own (`ride`, for wallet.send) and its gas coin's symbol. Polygon itself
// needs no ride. Null where the page knows no EVM chain for it.
function sourceChain(t) {
  if (t === R.HERE || t.uniIn) return { ride: {}, symbol: 'POL', name: 'Polygon' };
  const c = t.oftIn ?? t.cctpIn ?? t.cctpFrom?.chain ?? t.relayFrom;
  return c ? { ride: { chain: c }, symbol: c.chainParams.nativeCurrency.symbol, name: c.name } : null;
}

// The wallet's gas coin on a source's chain, and the gas price there, from a read at most 20 seconds old, or undefined while it is
// read; `then` runs when a new one arrives.
const gasCache = new Map();
function gasOf(t, then) {
  const at = heldAt(t);
  if (!wallet || !at || !at.reader.balance) return undefined;
  const key = `${t.id}|${wallet.address}`;
  const c = gasCache.get(key);
  if (!c || (!c.reading && Date.now() - c.at > 20_000)) {
    const entry = { value: c?.value, at: Date.now(), reading: true };
    gasCache.set(key, entry);
    Promise.all([at.reader.balance(wallet.address), at.reader.rpc('eth_gasPrice').then(BigInt)])
      .then(([wei, price]) => { Object.assign(entry, { value: { wei, price }, reading: false, at: Date.now() }); then?.(); })
      .catch(() => { entry.reading = false; });
  }
  return gasCache.get(key).value;
}

// Gas a route the wallet sends needs on the source's chain, with room (X.SOURCE_GAS), plus LayerZero's fee where there is one.
const GAS_UNITS = X.SOURCE_GAS;
const gasNeeded = (route, g, extra = 0n) => GAS_UNITS[route] * ((g.price * 3n) / 2n) + extra;
// A gas amount in its coin, with dollars in brackets where its price is known (ETH and AVAX from NEAR Intents' list, POL).
const coinUsd = (symbol) => (symbol === 'POL' ? onward.polUsd : onward.gasUsd?.[symbol]);
const nativeText = (wei, symbol) => `${(Number(wei) / 1e18).toPrecision(2)} ${symbol}${coinUsd(symbol) ? R.usdText((Number(wei) / 1e18) * coinUsd(symbol)) : ''}`;

// The wallet's balance of `t`, from a read at most 20 seconds old, or undefined while it is read; `then` runs when a new one arrives.
function heldOf(t, then) {
  const at = heldAt(t);
  if (!wallet || !at) return undefined;
  const key = `${t.id}|${at.owner ?? wallet.address}`;
  const c = heldCache.get(key);
  if (!c || (!c.reading && Date.now() - c.at > 20_000)) {
    const entry = { units: c?.units, at: Date.now(), reading: true };
    heldCache.set(key, entry);
    at.reader.tokenBalance(at.token, at.owner ?? wallet.address)
      .then((units) => { Object.assign(entry, { units, reading: false, at: Date.now() }); then?.(units); })
      .catch(() => { entry.reading = false; });
  }
  return heldCache.get(key).units;
}

// The picker's line under a source: what this wallet holds of it, filled in when read, and only if it holds some.
function heldLine(t) {
  const el = h('small', { class: 'pick-held' });
  const put = (units) => { el.textContent = units === undefined || units === 0n ? '' : `${R.cents(units, 6)} in this wallet`; };
  put(heldOf(t, put));
  return el;
}

// An amount in a token's own decimals, as typed.
function unitsIn(text, decimals) {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(text.trim());
  if (!m || (!m[1] && !m[2]) || (m[2] ?? '').length > decimals) return null;
  return BigInt(m[1] || '0') * 10n ** BigInt(decimals) + BigInt((m[2] || '').padEnd(decimals, '0'));
}

// The inbound leg's dry quote: what arrives as USDT0 on Polygon, a moment after the form settles.
function quoteInboundSoon(src, amount, refundTo) {
  // Before a wallet is connected, a stand-in is the Polygon recipient: the quote is only an estimate, and creates nothing.
  const to = wallet?.address ?? R.STAND_IN.evm;
  const key = `${src.id}|${amount}|${refundTo}|${to}`;
  if (onward.inbound?.key === key || onward.inPending === key) return;
  clearTimeout(onward.inTimer);
  onward.inTimer = setTimeout(async () => {
    onward.inPending = key;
    try {
      onward.inbound = { key, ...(await R.quoteInbound(src, amount.toString(), to, refundTo, legDeps())) };
    } catch (e) {
      onward.inbound = { key, options: [], errors: [e.message] };
    } finally {
      onward.inPending = null;
    }
    if (form.el.isConnected) updateForm();
  }, 700);
}

// A token amount in its own decimals, trailing zeros dropped.
function unitsText(u, decimals) {
  const v = BigInt(u);
  const scale = 10n ** BigInt(decimals);
  const frac = (v % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${(v / scale).toLocaleString('en-US')}${frac ? `.${frac}` : ''}`;
}

// A real 1Click quote for the form's inbound leg, checked against what the form showed, and stored before anything else.
async function startInbound() {
  const src = sourceOf();
  const best = onward.inbound?.options.find((o) => o.route === ui.inRoute) ?? onward.inbound?.options[0];
  if (best?.route === 'cctp-in') {
    const rec = {
      id: JSON.parse(W.new_nostr_key()).secret.slice(0, 16), route: 'cctp-in', source: src.id, amount: unitsIn(ui.amount, 6).toString(),
      owner: wallet.address, to: ui.to.trim(), direct: !!form.direct, expected: best.out.toString(), cctp_fee: best.cctpFee.toString(), created_at: now(), state: 'start',
      text: src.token === 'EURC' ? 'Ready: first, sell the EURC for USDC.' : 'Ready: first, send the USDC to Polygon.',
    };
    saveInbound(rec);
    ui.inbound = rec.id;
    render();
    return;
  }
  // USDC already on Polygon: the last step of the CCTP way in alone, as if Circle had just minted it.
  if (best?.route === 'uniswap-in') {
    const amount = unitsIn(ui.amount, 6).toString();
    const rec = {
      id: JSON.parse(W.new_nostr_key()).secret.slice(0, 16), route: 'cctp-in', here: true, source: src.id, amount, minted: amount,
      owner: wallet.address, to: ui.to.trim(), direct: !!form.direct, expected: best.out.toString(), created_at: now(), state: 'start', text: 'Ready: swap the USDC to USDT0 on Uniswap.',
    };
    saveInbound(rec);
    ui.inbound = rec.id;
    render();
    return;
  }
  if (best?.route === 'mesh-in') {
    const rec = {
      id: JSON.parse(W.new_nostr_key()).secret.slice(0, 16), route: 'mesh-in', source: src.id, amount: unitsIn(ui.amount, 6).toString(),
      owner: wallet.address, to: ui.to.trim(), direct: !!form.direct, expected: best.out.toString(), fee: best.nativeFee.toString(), created_at: now(), state: 'start',
      text: `Ready: send it from your wallet on ${src.name} to your Polygon wallet, through the Legacy Mesh and USDT0's bridge.`,
    };
    saveInbound(rec);
    ui.inbound = rec.id;
    render();
    return;
  }
  if (best?.route === 'relay-in') {
    const rec = {
      id: JSON.parse(W.new_nostr_key()).secret.slice(0, 16), route: 'relay-in', source: src.id, amount: unitsIn(ui.amount, 6).toString(),
      owner: wallet.address, to: ui.to.trim(), direct: !!form.direct, expected: best.out.toString(), created_at: now(), state: 'start',
      text: `Ready: deposit it with Relay from your wallet on ${src.name}, for USDT0 in your Polygon wallet.`,
    };
    saveInbound(rec);
    ui.inbound = rec.id;
    render();
    return;
  }
  if (best?.route === 'usdt0-in') {
    const rec = {
      id: JSON.parse(W.new_nostr_key()).secret.slice(0, 16), route: 'usdt0-in', source: src.id, amount: unitsIn(ui.amount, 6).toString(),
      owner: wallet.address, to: ui.to.trim(), direct: !!form.direct, expected: best.out.toString(), fee: best.nativeFee.toString(), created_at: now(), state: 'start',
      text: `Ready: send it to your Polygon wallet through USDT0's bridge.`,
    };
    saveInbound(rec);
    ui.inbound = rec.id;
    render();
    return;
  }
  const amount = unitsIn(ui.amount, src.oneclick.decimals);
  const refundTo = ui.refund.trim() || ownAddressOn(src);
  const to = ui.to.trim();
  const shown = onward.inbound?.out ?? 0n;
  if (best?.route === 'relay-dep-in') {
    try {
      const req = RL.depositRequest({ originChainId: src.relay.chainId, originCurrency: src.relay.currency, destinationChainId: RL.CHAIN_IDS.pol, destinationCurrency: R.USDT0, amount: amount.toString(), user: refundTo, recipient: wallet.address, refundTo });
      // At most 1% under what the form showed, or nothing is shown to pay.
      const q = RL.checkDepositQuote(await RL.quoteDeposit(req), req, { minOut: shown - shown / 100n, addressOk: (a) => !R.addressProblem(src, a, W.polygon_address_problem) && ![wallet.address, refundTo, to].includes(a) });
      const rec = {
        id: JSON.parse(W.new_nostr_key()).secret.slice(0, 16), route: 'relay-dep-in', provider: 'relay', request_id: q.requestId, source: src.id, amount: amount.toString(), deposit: q.deposit,
        deadline: new Date(q.deadline * 1000).toISOString(), expected: q.out.toString(), min_out: q.minOut.toString(), refund_to: refundTo, owner: wallet.address, to, direct: !!form.direct,
        created_at: now(), state: 'waiting', text: 'Waiting for your deposit…', auto_send: !!form.walletPays, by_wallet: !!form.walletPays,
      };
      saveInbound(rec);
      ui.inbound = rec.id;
      render();
    } catch (e) {
      fail(e);
    }
    return;
  }
  try {
    const req = OC.request({ origin: src.oneclick.id, destination: R.POLYGON_USDT0_ONECLICK, amount: amount.toString(), recipient: wallet.address, refundTo, dry: false });
    const resp = await OC.quote(req);
    // At most 1% under what the form showed, or nothing is shown to pay.
    const q = OC.checkQuote(resp, req, { minOut: shown - shown / 100n, ours: [wallet.address, refundTo, to], depositOk: (a) => !!a && !R.addressProblem(src, a, W.polygon_address_problem) });
    const rec = {
      id: JSON.parse(W.new_nostr_key()).secret.slice(0, 16), source: src.id, amount: amount.toString(), deposit: q.depositAddress, deadline: q.deadline,
      expected: q.amountOut, min_out: q.minAmountOut, refund_to: refundTo, owner: wallet.address, to, direct: !!form.direct, response: resp, created_at: now(),
      state: 'waiting', text: 'Waiting for your deposit…', auto_send: !!form.walletPays, by_wallet: !!form.walletPays,
    };
    saveInbound(rec);
    ui.inbound = rec.id;
    render();
  } catch (e) {
    fail(e);
  }
}

const inboundFollowing = new Set();

function followInbound(id) {
  if (inboundFollowing.has(id)) return;
  inboundFollowing.add(id);
  const step = async () => {
    let rec = loadInbound()[id];
    const onSolana = R.SOURCES.find((t) => t.id === rec.source)?.format === 'solana';
    // A deposit sent from this wallet on Solana: once it lands, NEAR Intents can see it; if it expires first, nothing was sent, and
    // the card offers the send again.
    if (onSolana && rec.sent_hash && !rec.sent_landed && rec.state === 'waiting') {
      try {
        const [status] = (await NE.solanaRpc('getSignatureStatuses', [[rec.sent_hash], { searchTransactionHistory: true }])).value;
        if (status && !status.err && ['confirmed', 'finalized'].includes(status.confirmationStatus)) {
          saveInbound({ ...rec, sent_landed: true });
        } else if (status?.err) {
          saveInbound({ ...rec, sent_hash: null, sent_blockhash: null, by_wallet: true, sent_note: `Your transaction failed on Solana (${JSON.stringify(status.err)}), so nothing was sent. Send again, or pay from another wallet.` });
          if (ui.inbound === id) render();
        } else if (!status && (rec.sent_blockhash ? !(await NE.solanaRpc('isBlockhashValid', [rec.sent_blockhash, { commitment: 'confirmed' }])).value : now() - rec.created_at > 300)) {
          saveInbound({ ...rec, sent_hash: null, sent_blockhash: null, by_wallet: true, sent_note: 'Your transaction expired before it landed on Solana, so nothing was sent. Send again.' });
          if (ui.inbound === id) render();
        }
      } catch (e) {
        log('warn', `following the Solana deposit: ${e.message}`);
      }
      rec = loadInbound()[id];
    }
    try {
      // To another chain (design section 6.8), in the target's token and decimals.
      const dest = rec.dest && R.target(rec.dest.target);
      const outText = (v) => (dest ? `${R.cents(BigInt(v ?? 0), rec.dest.decimals ?? 6)} ${dest.token}` : `${R.cents(BigInt(v ?? 0), 6)} USDT0`);
      const st = rec.provider === 'relay' ? relayDepositState(await RL.trackDeposit(rec.deposit, rec.request_id), rec) : OC.statusState(await OC.status(rec.deposit), outText);
      if (st.state === 'delivered') st.text = `Delivered ${outText(st.amountOut)} ${dest ? `to ${short(rec.dest.recipient)} on ${dest.name}` : 'to your Polygon wallet'}.`;
      if (st.state !== rec.state || st.text !== rec.text || (st.fillId && st.fillId !== rec.fill_id)) {
        saveInbound({ ...rec, state: st.state, text: st.text, amount_out: st.amountOut ?? rec.amount_out ?? null, dest_tx: st.destTx ?? rec.dest_tx ?? null, fill_id: st.fillId ?? rec.fill_id ?? null });
        if (ui.inbound === id) render();
      }
      if (['delivered', 'refunded'].includes(st.state)) {
        inboundFollowing.delete(id);
        return;
      }
    } catch (e) {
      log('warn', `following the deposit: ${e.message}`);
    }
    setTimeout(step, 8000);
  };
  step();
}

// Relay's status of a deposit-address order, as the deposit card shows it: what arrives is the quote's, as Relay reports no amount.
// The request that fills may not be the quote's (RL.trackDeposit); the card links to the one that does.
function relayDepositState(s, rec) {
  const st = RL.statusState(s);
  if (s?.requestId && s.requestId !== rec.request_id) st.fillId = s.requestId;
  if (st.state === 'delivered') st.amountOut = rec.expected;
  if (st.state === 'refunded') st.text = `Relay refunded the deposit to ${rec.refund_to}, less the refund's gas.`;
  if (st.state === 'waiting' && rec.sent_hash) st.text = 'Sent. Waiting for Relay to see the deposit…';
  return st;
}

// The USDT0 arrived: the P→L swap, as the form makes it, from what is in the wallet, to the Liquid address given before.
async function continueInbound(rec) {
  const held = await polygon.tokenBalance(NETWORK.token, rec.owner);
  const arrived = BigInt(rec.amount_out ?? rec.expected);
  saveInbound({ ...rec, closed: true });
  // Kept with the swap, so its history shows what it came from.
  Object.assign(ui, { cross: null, inbound: null, direction: 'P2L', source: 'here', to: rec.to, amount: show(arrived < held ? arrived : held), inboundFrom: { source: rec.source, amount: rec.amount } });
  settings.source = 'here';
  settings.direction = 'P2L';
  settings.noLiquid = false;
  saveSettings(settings);
  amountInput.value = ui.amount;
  toInput.value = ui.to;
  render();
}

function inboundCard(rec) {
  if (rec.route === 'cctp-in') return cctpInCard(rec);
  if (rec.route === 'usdt0-in') return usdt0InCard(rec);
  if (rec.route === 'relay-in') return relayInCard(rec);
  if (rec.route === 'mesh-in') return meshInCard(rec);
  if (rec.route === 'cctp-straight') return cctpStraightCard(rec);
  if (rec.route === 'cow-same') return cowSameCard(rec);
  if (rec.route === 'base-bridge') return baseBridgeCard(rec);
  if (rec.route === 'base-withdraw') return baseWithdrawCard(rec);
  const src = R.SOURCES.find((t) => t.id === rec.source);
  const relay = rec.provider === 'relay';
  const decimals = src.oneclick.decimals;
  const close = () => { saveInbound({ ...rec, closed: true }); ui.inbound = null; render(); };
  if (!['delivered', 'refunded'].includes(rec.state)) followInbound(rec.id);
  const qr = h('div', { class: 'deposit-qr', 'data-live': '' });
  qrView(rec.deposit).then((box) => qr.replaceChildren(box)).catch(() => {});
  const amountText = unitsText(rec.amount, decimals);
  const arrived = rec.state === 'delivered';
  // Paid from this wallet: the card leads with that, and keeps the address to one line; paying by hand is a tap away.
  const byWallet = (rec.by_wallet || rec.sent_hash) && !!wallet;
  setTrustClaim(true);
  // To another chain (design section 6.8), or to this wallet on Polygon.
  const dest = rec.dest && R.target(rec.dest.target);
  const pays = dest ? `about ${R.cents(BigInt(rec.expected), rec.dest.decimals ?? 6)} ${dest.token}, at least ${R.cents(BigInt(rec.min_out), rec.dest.decimals ?? 6)}, to ${short(rec.dest.recipient)} on ${dest.name}`
    : `about ${R.cents(BigInt(rec.expected), 6)} USDT0, at least ${R.cents(BigInt(rec.min_out), 6)}, to your Polygon wallet ${short(rec.owner)}`;
  const trust = relay ? (dest ? R.TRUST['relay-dep-cross'] : trustIn('relay-dep-in', rec.direct)) : dest ? R.TRUST['oneclick-cross'] : trustIn('inbound', rec.direct);
  const refundNote = relay ? `If Relay can't fill it, it refunds it to ${rec.refund_to} on ${src.name}.` : `If it isn't filled by the deadline, it goes back to ${rec.refund_to} on ${src.name}.`;
  return h('div', { class: 'card inbound', id: 'inbound' },
    h('h2', {}, arrived ? `Arrived on ${dest ? dest.name : 'Polygon'}` : `Pay ${amountText} ${src.token} on ${src.name}`),
    !arrived && rec.state !== 'refunded' && byWallet && [
      h('p', { class: 'note' }, `This wallet sends ${amountText} ${src.token} on ${src.name} to ${viaOwn(rec)} one-time deposit address ${rec.deposit.slice(0, 6)}…${rec.deposit.slice(-4)}. ${viaOf(rec)} then pays ${pays}.`),
      !rec.sent_hash && rec.sent_note && h('p', { class: 'warn deposit-note' }, rec.sent_note),
      ...[!rec.sent_hash && sendDepositView(rec, src)].flat(),
      ...(rec.sent_hash ? [h('p', { class: 'note', id: 'deposit-sent' }, `Sent from this wallet on ${src.name}, in this transaction:`), copyable('deposit-tx', rec.sent_hash, rec.sent_hash, 'Transaction')] : []),
      !rec.sent_hash && h('button', { class: 'link', id: 'deposit-by-hand', type: 'button', onclick: () => { saveInbound({ ...loadInbound()[rec.id], by_wallet: false, auto_send: false }); render(); } }, 'Pay from another wallet or exchange instead'),
      h('p', { class: 'warn custodial-box' }, trust),
      h('p', { class: 'note' }, refundNote),
    ],
    !arrived && rec.state !== 'refunded' && !byWallet && [
      h('p', { class: 'note' }, `Send exactly ${amountText} ${src.token} on ${src.name} to this address, from any wallet or exchange, ${relay ? 'once only' : `before ${new Date(rec.deadline).toLocaleString()}`}. ${viaOf(rec)} then pays ${pays}.`),
      copyable('deposit-address', rec.deposit, rec.deposit, 'Deposit address'),
      qr,
      copyable('deposit-amount', `${amountText} ${src.token}`, amountText, 'Amount'),
      !rec.sent_hash && rec.sent_note && h('p', { class: 'warn deposit-note' }, rec.sent_note),
      ...[!rec.sent_hash && sendDepositView(rec, src)].flat(),
      ...(rec.sent_hash ? [h('p', { class: 'note', id: 'deposit-sent' }, `Sent from this wallet on ${src.name}, in this transaction:`), copyable('deposit-tx', rec.sent_hash, rec.sent_hash, 'Transaction')] : []),
      h('p', { class: 'warn custodial-box' }, trust),
      h('p', { class: 'note' }, refundNote),
    ],
    h('p', { class: arrived ? 'good inbound-state' : rec.state === 'problem' || rec.state === 'refunded' ? 'warn inbound-state' : 'status spin inbound-state' }, rec.text),
    arrived && !rec.direct && [
      h('p', { class: 'note' }, `Now swap it to L-USDt, to ${short(rec.to)}. The swap is atomic: it completes or refunds by itself.`),
      h('button', { class: 'btn', id: 'inbound-continue', onclick: () => continueInbound(rec) }, 'Swap it to L-USDt'),
    ],
    // Once delivered, there is nothing to follow up or dispute.
    !arrived && (relay ? relayStatusLink(rec.fill_id ?? rec.request_id) : nearStatusLink(rec.deposit)),
    !arrived && !relay && quoteCopyButton(rec.response, rec.deposit),
    h('button', { class: 'btn quiet', id: 'inbound-close', onclick: arrived || rec.state === 'refunded' ? () => { saveInbound({ ...rec, closed: true }); backToForm(); } : close }, arrived || rec.state === 'refunded' ? 'Close' : rec.state === 'waiting' && !rec.sent_hash ? 'Cancel. Not paid yet, so nothing to undo' : 'Hide this. Paid deposits still arrive in your wallet'));
}

// The deposit, sent by the connected wallet when it holds the token on that chain, with gas for the transfer, rather than by hand.
function sendDepositView(rec, src) {
  if (src.format === 'solana' || src.format === 'tron') return nonEvmDepositView(rec, src);
  const chain = sourceChain(src);
  const at = heldAt(src);
  if (!wallet || !chain || !at || src.format !== 'evm') return null;
  const amount = BigInt(rec.amount);
  const held = heldOf(src, () => render());
  const gas = gasOf(src, () => render());
  if (held === undefined || gas === undefined) return h('p', { class: 'note' }, `Checking this wallet on ${src.name}…`);
  if (held < amount) return null;
  const need = gasNeeded('transfer', gas);
  const status = h('p', { class: 'status', id: 'deposit-status' });
  if (gas.wei < need) {
    return h('p', { class: 'warn', id: 'deposit-no-gas' }, `This wallet holds the ${src.token}, but ${gas.wei === 0n ? `no ${chain.symbol}` : `only ${nativeText(gas.wei, chain.symbol)}`} on ${src.name}, and sending it needs about ${nativeText(need, chain.symbol)} for gas. Add a little ${chain.symbol} there, or pay from another wallet or exchange.`);
  }
  const send = async (button) => {
    button.disabled = true;
    try {
      const call = { to: at.token, data: W.build_transfer_call(rec.deposit, amount.toString()), ...chain.ride };
      await at.reader.simulate({ from: wallet.address, ...call });
      status.textContent = `In ${wallet.name}, on ${src.name}: send ${unitsText(amount, 6)} ${src.token} to ${viaOwn(rec)} deposit address.`;
      const hash = await wallet.send(call, { title: `Pay ${viaOf(rec)} on ${src.name}`, detail: `${unitsText(amount, 6)} ${src.token} to its one-time deposit address ${short(rec.deposit)}.` });
      saveInbound({ ...loadInbound()[rec.id], sent_hash: hash });
      if (rec.provider !== 'relay') OC.submitDeposit(hash, rec.deposit).catch((e) => log('warn', `NEAR Intents' deposit notice: ${e.message}`));
      render();
    } catch (e) {
      status.textContent = '';
      fail(e);
      button.disabled = false;
    }
  };
  const button = h('button', { class: 'btn', id: 'deposit-send', type: 'button', onclick: (e) => send(e.currentTarget) }, `Send ${unitsText(amount, 6)} ${src.token} from this wallet`);
  sendOnceAsked(rec, () => send(button));
  return [button, status];
}

// The form's button already said it sends from this wallet: the card does so once, when it can, and never again by itself.
function sendOnceAsked(rec, send) {
  if (!rec.auto_send || rec.sent_hash) return;
  saveInbound({ ...loadInbound()[rec.id], auto_send: false });
  setTimeout(send);
}

// ---- The deposit from Solana or Tron, when the WalletConnect session shared an account there ----

// What sending costs there, and what the wallet has to pay it with, read at most every 20 seconds: { have, need, symbol, decimals }.
// Solana: the fee, and the rent of the deposit address's token account if it has none. Tron: the energy and bandwidth the transfer
// burns beyond what the account has free, at the chain's prices, with the energy as the node estimates it.
const nonEvmCosts = new Map();
async function nonEvmCost(rec, src) {
  const owner = wallet.accounts[src.format];
  const amount = BigInt(rec.amount);
  if (src.format === 'solana') {
    const { fee, to } = await NE.depositMessage({ owner, depositOwner: rec.deposit, mint: src.oneclick.contract, decimals: src.oneclick.decimals, amount, blockhash: '11111111111111111111111111111111' });
    const [lamports, existing] = await Promise.all([NE.solanaRpc('getBalance', [owner]), NE.solanaRpc('getAccountInfo', [to, { encoding: 'base64' }])]);
    return { have: BigInt(lamports.value), need: fee + (existing.value ? 0n : NE.TOKEN_ACCOUNT_RENT), symbol: 'SOL', decimals: 9 };
  }
  const data = await NE.trc20Transfer(rec.deposit, amount);
  const [est, account, resources, params] = await Promise.all([
    NE.tronApi('/wallet/triggerconstantcontract', { owner_address: owner, contract_address: src.oneclick.contract, data, visible: true }),
    NE.tronApi('/wallet/getaccount', { address: owner, visible: true }),
    NE.tronApi('/wallet/getaccountresource', { address: owner, visible: true }),
    NE.tronApi('/wallet/getchainparameters', {}),
  ]);
  if (est?.result?.result !== true) throw new Error('Tron says the transfer would fail.');
  const p = Object.fromEntries((params.chainParameter ?? []).map(({ key, value }) => [key, BigInt(value ?? 0)]));
  const n = (k) => BigInt(resources?.[k] ?? 0);
  const energy = BigInt(est.energy_used ?? 0);
  const freeEnergy = n('EnergyLimit') > n('EnergyUsed') ? n('EnergyLimit') - n('EnergyUsed') : 0n;
  const freeBandwidth = [n('NetLimit') - n('NetUsed'), n('freeNetLimit') - n('freeNetUsed')].reduce((a, b) => (b > a ? b : a), 0n);
  const bytes = 350n;
  const need = (energy > freeEnergy ? energy - freeEnergy : 0n) * p.getEnergyFee + (bytes > freeBandwidth ? bytes * p.getTransactionFee : 0n);
  return { have: BigInt(account?.balance ?? 0), need, symbol: 'TRX', decimals: 6, energy, energyFee: p.getEnergyFee, data };
}

function nonEvmDepositView(rec, src) {
  const owner = wallet?.accounts?.[src.format];
  const sign = src.format === 'solana' ? wallet?.signSolana : wallet?.signTron;
  if (!owner || !sign) return null;
  const amount = BigInt(rec.amount);
  const held = heldOf(src, () => render());
  const c = nonEvmCosts.get(rec.id);
  if (!c || (!c.reading && Date.now() - c.at > 20_000)) {
    const entry = { value: c?.value, error: null, at: Date.now(), reading: true };
    nonEvmCosts.set(rec.id, entry);
    nonEvmCost(rec, src).then((value) => Object.assign(entry, { value, reading: false, at: Date.now() }), (e) => Object.assign(entry, { error: e.message, reading: false }))
      .then(() => { if (ui.inbound === rec.id) render(); });
  }
  const cost = nonEvmCosts.get(rec.id);
  if (held === undefined || (!cost.value && !cost.error)) return h('p', { class: 'note' }, `Checking this wallet on ${src.name}…`);
  if (held < amount) return null;
  if (cost.error) return h('p', { class: 'note' }, `Couldn't check the cost of sending from this wallet on ${src.name}: ${cost.error}`);
  const { have, need, symbol, decimals } = cost.value;
  const coins = (v) => `${(Number(v) / 10 ** decimals).toPrecision(2)} ${symbol}`;
  if (have < need) {
    return h('p', { class: 'warn', id: 'deposit-no-gas' }, `This wallet holds the ${src.token}, but ${have === 0n ? `no ${symbol}` : `only ${coins(have)}`} on ${src.name}, and sending it needs about ${coins(need)}. Add a little ${symbol} there, or pay from another wallet or exchange.`);
  }
  const status = h('p', { class: 'status', id: 'deposit-status' });
  const send = async (button) => {
    button.disabled = true;
    try {
      const sent = src.format === 'solana' ? await sendSolanaDeposit(rec, src, owner, amount, status) : { id: await sendTronDeposit(rec, src, owner, amount, cost.value, status) };
      const id = sent.id;
      saveInbound({ ...loadInbound()[rec.id], sent_hash: id, sent_blockhash: sent.blockhash ?? null, sent_landed: false, sent_note: null });
      if (rec.provider !== 'relay') OC.submitDeposit(id, rec.deposit).catch((e) => log('warn', `NEAR Intents' deposit notice: ${e.message}`));
      render();
    } catch (e) {
      status.textContent = '';
      fail(e);
      button.disabled = false;
    }
  };
  const button = h('button', { class: 'btn', id: 'deposit-send', type: 'button', onclick: (e) => send(e.currentTarget) }, `Send ${unitsText(amount, src.oneclick.decimals)} ${src.token} from this wallet`);
  sendOnceAsked(rec, () => send(button));
  return [button, h('small', { class: 'note' }, `Costs about ${coins(need)} on ${src.name}.`), status];
}

// Built here, simulated, signed by the wallet, which must return exactly this message, and sent. Returns the signature.
async function sendSolanaDeposit(rec, src, owner, amount, status) {
  const { value: { blockhash } } = await NE.solanaRpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const { message } = await NE.depositMessage({ owner, depositOwner: rec.deposit, mint: src.oneclick.contract, decimals: src.oneclick.decimals, amount, blockhash });
  const unsigned = NE.withSignature(message);
  const sim = await NE.solanaRpc('simulateTransaction', [NE.b64(unsigned), { encoding: 'base64', sigVerify: false, commitment: 'confirmed' }]);
  if (sim.value?.err) throw new Error(`Solana says the transfer would fail (${JSON.stringify(sim.value.err)}). Nothing was signed.`);
  status.textContent = `In ${wallet.name}, on Solana: send ${unitsText(amount, src.oneclick.decimals)} ${src.token} to ${viaOwn(rec)} deposit address.`;
  const res = await wallet.signSolana(unsigned, { title: `Pay ${viaOf(rec)} on Solana`, detail: `${unitsText(amount, src.oneclick.decimals)} ${src.token} to its one-time deposit address ${rec.deposit.slice(0, 6)}…${rec.deposit.slice(-4)}.` });
  let signed;
  if (res?.transaction) {
    signed = NE.unb64(res.transaction);
    const back = signed.slice(signed.length - message.length);
    if (signed.length !== unsigned.length || !back.every((b, i) => b === message[i])) throw new Error('The wallet changed the transaction. Nothing was sent.');
  } else if (res?.signature) {
    signed = NE.withSignature(message, NE.base58Decode(res.signature));
  } else throw new Error('The wallet returned no signature.');
  // A transaction names a recent block and expires about a minute after it. Approving on a phone can take longer: then it would be
  // dropped without a word, so it isn't sent, and the taker is asked to sign again.
  // Asked of Solana directly: block heights differ between endpoints (one answers with the slot), so none is compared here.
  if (!(await NE.solanaRpc('isBlockhashValid', [blockhash, { commitment: 'confirmed' }])).value) {
    throw new Error('Approving took longer than Solana allows, about a minute, so that transaction expired. Nothing was sent: press Send again, and approve it promptly.');
  }
  status.textContent = 'Sending on Solana…';
  await NE.solanaSend(NE.b64(signed));
  // Its id is its signature, known here whatever an endpoint answers. Kept with the blockhash it expires with.
  return { id: NE.base58Encode(signed.slice(1, 65)), blockhash };
}

// Built by TronGrid, checked field by field before the wallet sees it, signed, and broadcast. Returns the transaction id.
async function sendTronDeposit(rec, src, owner, amount, cost, status) {
  const data = await NE.trc20Transfer(rec.deposit, amount);
  const feeLimit = [((cost.energy * 13n) / 10n) * cost.energyFee, 10_000_000n].reduce((a, b) => (b > a ? b : a));
  if (feeLimit > 100_000_000n) throw new Error('The transfer would burn more than 100 TRX of energy. Nothing was sent.');
  const built = await NE.tronApi('/wallet/triggersmartcontract', { owner_address: owner, contract_address: src.oneclick.contract, data, call_value: 0, fee_limit: Number(feeLimit), visible: true });
  if (built?.result?.result !== true) throw new Error('TronGrid refused to build the transfer.');
  const tx = built.transaction;
  await NE.checkTronTx(tx, { owner, contract: src.oneclick.contract, data, maxFeeLimit: feeLimit, now: Date.now() });
  status.textContent = `In ${wallet.name}, on Tron: send ${unitsText(amount, src.oneclick.decimals)} ${src.token} to ${viaOwn(rec)} deposit address.`;
  const signed = await wallet.signTron(tx, { title: `Pay ${viaOf(rec)} on Tron`, detail: `${unitsText(amount, src.oneclick.decimals)} ${src.token} to its one-time deposit address ${rec.deposit.slice(0, 6)}…${rec.deposit.slice(-4)}.` });
  if (signed.txID !== tx.txID || signed.raw_data_hex !== tx.raw_data_hex) throw new Error('The wallet changed the transaction. Nothing was sent.');
  status.textContent = 'Sending on Tron…';
  const sent = await NE.tronApi('/wallet/broadcasttransaction', signed);
  if (sent?.result !== true && !/DUP_TRANSACTION/.test(sent?.code ?? '')) throw new Error(`Tron refused the transaction: ${sent?.code ?? 'no reason given'}.`);
  return tx.txID;
}

// ---- In without custody: EURC sold for USDC on CoW if need be, CCTP to Polygon, Uniswap to USDT0, then the atomic swap ----

// The next step, run from the card's button: each stops after its wallet prompts, and the follower takes it on from there.
async function runCctpIn(id, say) {
  let rec = loadInbound()[id];
  const save = (fields) => { rec = { ...rec, ...fields }; saveInbound(rec); };
  const src = R.SOURCES.find((t) => t.id === rec.source);
  const dest = src.cctpIn;
  if (!wallet || wallet.address.toLowerCase() !== rec.owner.toLowerCase()) throw new Error(`Connect the wallet this started from, ${rec.owner}.`);
  const reader = dest && readerFor(dest);
  const ride = { chain: dest };
  if (src.token === 'EURC' && !rec.usdc) {
    if (rec.cow_uid) return;
    const held = await reader.tokenBalance(dest.eurc, rec.owner);
    if (held < BigInt(rec.amount)) throw new Error(`Your wallet on ${dest.name} holds ${show(held)} EURC, less than ${show(BigInt(rec.amount))}.`);
    const { uid, buyAmount } = await placeCowOrder({ dest, sellToken: dest.eurc, permitName: dest.eurcPermitName, sellSymbol: 'EURC', buyToken: dest.usdc, buySymbol: 'USDC', amountIn: BigInt(rec.amount), receiver: rec.owner, say });
    save({ cow_uid: uid, state: 'selling', text: `CoW order placed: ${show(BigInt(rec.amount))} EURC for at least ${R.cents(buyAmount, 6)} USDC. Waiting for a solver…` });
    return;
  }
  if (!rec.burn_hash && !rec.here) {
    const usdc = BigInt(rec.usdc ?? rec.amount);
    const held = await reader.tokenBalance(dest.usdc, rec.owner);
    if (held < usdc) throw new Error(`Your wallet on ${dest.name} holds ${show(held)} USDC, less than ${show(usdc)}.`);
    if ((await reader.balance(rec.owner)) === 0n) throw new Error(`Your wallet on ${dest.name} has no ${dest.chainParams.nativeCurrency.symbol} for the gas of the approval and the burn. Add a little and try again.`);
    say(`Step 1 of 2, in ${wallet.name}, on ${dest.name}: approve. It lets Circle's CCTP take ${show(usdc)} USDC. Nothing moves yet.`);
    await approveExactly(reader, dest.usdc, R.CCTP.tokenMessenger, usdc, ride, { title: `Approve on ${dest.name}`, detail: `Lets Circle's CCTP take ${show(usdc)} USDC to move it to Polygon. Nothing moves yet.` });
    const maxFee = await R.cctpInFee(usdc, dest.domain);
    if (maxFee > BigInt(rec.cctp_fee) + BigInt(rec.cctp_fee) / 5n + 10000n) throw new Error(`Circle's fee rose to ${show(maxFee)} USDC. Your USDC stays in your wallet on ${dest.name}; start again to see the new figures.`);
    const burn = { to: R.CCTP.tokenMessenger, data: W.build_cctp_burn_call(usdc.toString(), R.CCTP.polygonDomain, rec.owner, dest.usdc, maxFee.toString(), R.CCTP.finality), ...ride };
    await reader.simulate({ from: rec.owner, ...burn });
    say(`Step 2 of 2, in ${wallet.name}, on ${dest.name}: send ${show(usdc)} USDC to your wallet on Polygon through Circle's CCTP. Circle keeps at most ${show(maxFee)}.`);
    const hash = await wallet.send(burn, { title: `CCTP from ${dest.name}`, detail: `${show(usdc)} USDC to this wallet on Polygon; Circle keeps at most ${show(maxFee)} and mints the rest there.` });
    save({ burn_hash: hash, burned_at: now(), state: 'burned', text: `Burned on ${dest.name}. Waiting for Circle to mint on Polygon…` });
    return;
  }
  if (rec.minted && !rec.amount_out) {
    const minted = BigInt(rec.minted);
    say(`Step 1 of 2, in ${wallet.name}, on Polygon: approve. It lets Uniswap take ${show(minted)} USDC. Nothing moves yet.`);
    await approveExactly(polygon, R.POLYGON_DEX.usdc, R.POLYGON_DEX.uniRouter, minted, {}, { title: 'Approve USDC on Polygon', detail: `Lets Uniswap take ${show(minted)} USDC for the swap. Nothing moves yet.` });
    const quoted = await R.quoteUsdcToUsdt0(polygon, W, minted);
    const before = await polygon.tokenBalance(NETWORK.token, rec.owner);
    const call = { to: R.POLYGON_DEX.uniRouter, data: W.build_uni_swap_call(R.POLYGON_DEX.usdc, R.USDT0, R.POLYGON_DEX.fee, rec.owner, minted.toString(), R.minOut(quoted).toString()) };
    await polygon.simulate({ from: rec.owner, ...call });
    say(`Step 2 of 2, in ${wallet.name}, on Polygon: swap ${show(minted)} USDC for at least ${R.cents(R.minOut(quoted), 6)} USDT0 on Uniswap.`);
    const hash = await wallet.send(call, { title: 'Swap to USDT0', detail: `${show(minted)} USDC for about ${R.cents(quoted, 6)} USDT0, at least ${R.cents(R.minOut(quoted), 6)}.` });
    await polygonMined(hash, 'swap');
    const got = await polygon.tokenBalance(NETWORK.token, rec.owner) - before;
    save({ swap_hash: hash, amount_out: got.toString(), swapped_at: now(), state: 'delivered', text: `Arrived: ${show(got)} USDT0 in your Polygon wallet.` });
  }
}

const cctpInFollowing = new Set();

// CoW's fill, then Circle's mint on Polygon, from their own APIs.
function followCctpIn(id) {
  if (cctpInFollowing.has(id)) return;
  cctpInFollowing.add(id);
  const step = async () => {
    let rec = loadInbound()[id];
    const dest = R.SOURCES.find((t) => t.id === rec.source).cctpIn;
    const save = (fields) => { rec = { ...rec, ...fields }; saveInbound(rec); if (ui.inbound === id) render(); };
    try {
      if (rec.cow_uid && !rec.usdc) {
        const res = await fetch(`${dest.cowApi}/orders/${rec.cow_uid}`);
        const o = res.ok ? await res.json() : null;
        if (o?.status === 'fulfilled') save({ usdc: o.executedBuyAmount, sold_at: now(), state: 'sold', text: `Sold on CoW: ${R.cents(BigInt(o.executedBuyAmount), 6)} USDC in your wallet on ${dest.name}. Next, send it to Polygon.` });
        else if (o && ['expired', 'cancelled'].includes(o.status)) save({ cow_uid: null, state: 'start', text: `The CoW order ${o.status}. Your EURC is still in your wallet on ${dest.name}; try again.` });
      } else if (rec.burn_hash && !rec.minted) {
        const res = await fetch(`${R.CCTP.iris}/v2/messages/${dest.domain}?transactionHash=${rec.burn_hash}`);
        const m = res.ok ? (await res.json()).messages?.[0] : null;
        if (m?.forwardTxHash) save(cctpInMinted(rec, m, m.forwardTxHash, 'Circle'));
        else {
          const f = X.attestedFields(rec, m, now());
          if (f) save(f);
        }
      }
    } catch (e) {
      log('warn', `following the way in: ${e.message}`);
    }
    if ((rec.cow_uid && !rec.usdc) || (rec.burn_hash && !rec.minted)) setTimeout(step, 6000);
    else cctpInFollowing.delete(id);
  };
  step();
}

// What Circle's mint on Polygon gives the way in: the amount less Circle's fee, in the Polygon wallet.
function cctpInMinted(rec, m, hash, by) {
  const body = m.decodedMessage?.decodedMessageBody ?? {};
  const minted = BigInt(body.amount ?? rec.usdc ?? rec.amount) - BigInt(body.feeExecuted ?? 0);
  return { minted: minted.toString(), ...(hash ? { mint_tx: hash } : {}), minted_at: now(), state: 'minted', text: `${by} minted ${show(minted)} USDC to your Polygon wallet. Last, swap it to USDT0.` };
}

async function mintCctpInYourself(id, say) {
  const rec = loadInbound()[id];
  const from = R.SOURCES.find((t) => t.id === rec.source).cctpIn.domain;
  const { m, hash, by } = await mintAttested({ from, burnHash: rec.burn_hash, dest: R.CCTP.polygonDomain, to: rec.owner, say });
  saveInbound({ ...loadInbound()[id], ...cctpInMinted(rec, m, hash, by) });
}

function cctpInCard(rec) {
  const src = R.SOURCES.find((t) => t.id === rec.source);
  const dest = src.cctpIn;
  followCctpIn(rec.id);
  const status = h('p', { class: 'status', id: 'inbound-status' });
  const next = rec.state === 'delivered' ? null
    : src.token === 'EURC' && !rec.usdc ? (rec.cow_uid ? null : `Sell ${show(BigInt(rec.amount))} EURC for USDC (2 signatures, no gas)`)
      : rec.minted ? 'Swap the USDC to USDT0 on Polygon'
        : !rec.burn_hash ? `Send the USDC to Polygon through CCTP (needs a little ${dest.chainParams.nativeCurrency.symbol} on ${dest.name})` : null;
  const run = async (button) => {
    button.disabled = true;
    try {
      await runCctpIn(rec.id, (text) => { status.textContent = text; });
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
    render();
  };
  return h('div', { class: 'card inbound', id: 'inbound' },
    h('h2', {}, `From ${R.label(src)}`),
    checklist(rec.created_at, [
      src.token === 'EURC' && [`Sell ${show(BigInt(rec.amount))} EURC for USDC on CoW, on ${dest.name}`, !!rec.usdc, rec.sold_at],
      !rec.here && ['Send the USDC to Polygon through Circle\'s CCTP', !!rec.burn_hash, rec.burned_at],
      !rec.here && ['Circle mints it to your Polygon wallet', !!rec.minted, rec.minted_at],
      ['Swap it to USDT0 on Uniswap', !!rec.amount_out, rec.swapped_at],
      !rec.direct && [`Swap to L-USDt, to ${short(rec.to)}`, false],
      ...thenSteps(rec),
    ].filter(Boolean)),
    h('p', { class: 'note' }, trustIn(rec.here ? 'uniswap-in' : 'cctp-in', rec.direct)),
    h('p', { class: rec.state === 'delivered' ? 'good inbound-state' : next ? 'note inbound-state' : 'status spin inbound-state' }, rec.text),
    next && [walletView(), h('button', { class: 'btn', id: 'inbound-next', disabled: !wallet, onclick: (e) => run(e.currentTarget) }, next), status].flat(),
    selfMintView({ offered: !!rec.mint_offered && !!rec.burn_hash && !rec.minted, dest: R.CCTP.polygonDomain, to: rec.owner, onMint: (say) => mintCctpInYourself(rec.id, say), withWallet: !next }),
    rec.state === 'delivered' && !rec.direct && h('button', { class: 'btn', id: 'inbound-continue', onclick: () => continueInbound(rec) }, 'Swap it to L-USDt'),
    rec.state === 'delivered' && thenButton(rec),
    inboundCloseButton(rec));
}

// ---- Straight through CCTP (design section 6.8): swap to USDC on the source chain if need be, burn it there with Circle's CCTP,
// and Circle's forwarding mints it to the recipient on the target's chain ----

// Approves exactly `amount`, clearing a smaller allowance first where the token demands it (Tether's USDT on Ethereum).
async function approveOn(c, reader, token, spender, amount, clearFirst, what) {
  const allowed = await reader.allowance(token, wallet.address, spender);
  if (allowed >= amount) return;
  const ride = { chain: c };
  if (allowed > 0n && clearFirst) {
    const h0 = await wallet.send({ to: token, data: W.build_approve_call(spender, '0'), ...ride }, { title: `Clear the approval on ${c.name}`, detail: 'Sets the allowance left to zero, as USDT requires before a new amount. Nothing moves.' });
    await destMined(c, h0, 'approval');
  }
  const h1 = await wallet.send({ to: token, data: W.build_approve_call(spender, amount.toString()), ...ride }, what);
  await destMined(c, h1, 'approval');
}

// One press does what can be done now, in order: sell EURC through CoW (then wait for the fill), or swap on Uniswap; burn with CCTP
// (then wait for Circle); for EURC, buy it on its chain once the USDC is there.
async function runCctpStraight(id, say) {
  let rec = loadInbound()[id];
  const save = (fields) => { rec = { ...rec, ...fields }; saveInbound(rec); };
  const src = R.SOURCES.find((t) => t.id === rec.source);
  const t = R.target(rec.dest.target);
  const { chain: c, dex, sell, token, clearFirst } = src.cctpFrom;
  if (!wallet || wallet.address.toLowerCase() !== rec.owner.toLowerCase()) throw new Error(`Connect the wallet this started from, ${rec.owner}.`);
  const reader = readerFor(c);
  // The last step, on the EURC chain.
  if (t.eurc && rec.minted) {
    if (rec.buy) return;
    const buy = await buyEurc({ dest: t.eurc, owner: rec.owner, minted: BigInt(rec.minted), recipient: rec.dest.recipient, say, onSent: (b) => save({ buy: b }) });
    save({ buy: buy, ...(buy.state === 'done' ? { state: 'delivered', amount_out: buy.out, delivered_at: now(), text: buy.text } : { state: 'buying', text: buy.text }) });
    return;
  }
  if (rec.burn_hash) return;
  const amount = BigInt(rec.amount);
  if (sell && !rec.usdc) {
    if (rec.cow_uid) return;
    const held = await reader.tokenBalance(token, rec.owner);
    if (held < amount) throw new Error(`Your wallet on ${c.name} holds ${show(held)} EURC, less than ${show(amount)}.`);
    const { uid, buyAmount } = await placeCowOrder({ dest: c, sellToken: token, permitName: c.eurcPermitName, sellSymbol: 'EURC', buyToken: c.usdc, buySymbol: 'USDC', amountIn: amount, receiver: rec.owner, say });
    save({ cow_uid: uid, state: 'selling', text: `CoW order placed: ${show(amount)} EURC for at least ${R.cents(buyAmount, 6)} USDC. Waiting for a solver…` });
    return;
  }
  if ((await reader.balance(rec.owner)) === 0n) throw new Error(`Your wallet on ${c.name} has no ${c.chainParams.nativeCurrency.symbol} for gas. Add a little and try again.`);
  const n = dex ? 4 : 2;
  if (dex && !rec.usdc) {
    const held = await reader.tokenBalance(token, rec.owner);
    if (held < amount) throw new Error(`Your wallet on ${c.name} holds ${show(held)} ${src.token}, less than ${show(amount)}. Nothing was sent.`);
    say(`Step 1 of ${n}, in ${wallet.name}, on ${c.name}: approve. It lets Uniswap take ${show(amount)} ${src.token}. Nothing moves yet.`);
    await approveOn(c, reader, token, dex.router, amount, clearFirst, { title: `Approve on ${c.name}`, detail: `Lets Uniswap take ${show(amount)} ${src.token} for the swap to USDC. Nothing moves yet.` });
    const quoted = await X.swapQuote(src, amount, { reader: readerFor, W });
    const before = await reader.tokenBalance(c.usdc, rec.owner);
    const call = { to: dex.router, data: W.build_uni_swap_call(token, c.usdc, dex.fee, rec.owner, amount.toString(), R.minOut(quoted).toString()), chain: c };
    await reader.simulate({ from: rec.owner, ...call });
    say(`Step 2 of ${n}, in ${wallet.name}, on ${c.name}: swap ${show(amount)} ${src.token} for at least ${R.cents(R.minOut(quoted), 6)} USDC on Uniswap.`);
    const hash = await wallet.send(call, { title: `Swap to USDC on ${c.name}`, detail: `${show(amount)} ${src.token} for about ${R.cents(quoted, 6)} USDC, at least ${R.cents(R.minOut(quoted), 6)}.` });
    await destMined(c, hash, 'swap');
    const got = (await reader.tokenBalance(c.usdc, rec.owner)) - before;
    save({ swap_hash: hash, usdc: got.toString(), swapped_at: now(), state: 'swapped', text: `Swapped: ${show(got)} USDC in your wallet on ${c.name}. Next, send it to ${t.name}.` });
  }
  const usdc = BigInt(rec.usdc ?? rec.amount);
  const held = await reader.tokenBalance(c.usdc, rec.owner);
  if (held < usdc) throw new Error(`Your wallet on ${c.name} holds ${show(held)} USDC, less than ${show(usdc)}.`);
  // To the recipient for USDC; for EURC, to this wallet on the EURC chain, which buys it there.
  const domain = t.eurc ? t.eurc.domain : t.cctp;
  const mintTo = t.eurc ? rec.owner : rec.dest.recipient;
  const where = t.eurc ? `your wallet on ${t.eurc.name}` : `${short(mintTo)} on ${t.name}`;
  const finality = rec.finality ?? R.CCTP.finality;
  const maxFee = await X.cctpFee(usdc, c.domain, domain, fetch, finality);
  if (maxFee > BigInt(rec.cctp_fee) + BigInt(rec.cctp_fee) / 5n + 10000n) throw new Error(`Circle's fee rose to ${show(maxFee)} USDC. Your USDC stays in your wallet on ${c.name}; start again to see the new figures.`);
  const m = dex ? n - 1 : 1;
  say(`Step ${m} of ${dex ? n : 2}, in ${wallet.name}, on ${c.name}: approve. It lets Circle's CCTP take ${show(usdc)} USDC. Nothing moves yet.`);
  await approveOn(c, reader, c.usdc, R.CCTP.tokenMessenger, usdc, false, { title: `Approve on ${c.name}`, detail: `Lets Circle's CCTP take ${show(usdc)} USDC to move it to ${t.eurc ? t.eurc.name : t.name}. Nothing moves yet.` });
  const burn = { to: R.CCTP.tokenMessenger, data: W.build_cctp_burn_call(usdc.toString(), domain, mintTo, c.usdc, maxFee.toString(), finality), chain: c };
  await reader.simulate({ from: rec.owner, ...burn });
  say(`Step ${m + 1} of ${dex ? n : 2}, in ${wallet.name}, on ${c.name}: send ${show(usdc)} USDC to ${where} through Circle's CCTP. Circle keeps at most ${show(maxFee)}.`);
  const hash = await wallet.send(burn, { title: `CCTP from ${c.name}`, detail: `${show(usdc)} USDC to ${where}; Circle keeps at most ${show(maxFee)} and mints the rest there.` });
  const wait = finality === X.CCTP_STANDARD ? `, once the burn is final on ${c.name}, ${c.domain === 1 ? 'in seconds' : 'usually 15 to 20 minutes'}` : '';
  save({ burn_hash: hash, burned_at: now(), state: 'burned', text: `Burned on ${c.name}. Waiting for Circle to mint on ${t.eurc ? t.eurc.name : t.name}${wait}…` });
}

const cctpStraightFollowing = new Set();

// CoW's fill of the EURC sold, Circle's mint, and CoW's fill of the EURC bought, each from its own API.
function followCctpStraight(id) {
  if (cctpStraightFollowing.has(id)) return;
  cctpStraightFollowing.add(id);
  const step = async () => {
    let rec = loadInbound()[id];
    const c = R.SOURCES.find((x) => x.id === rec.source).cctpFrom.chain;
    const t = R.target(rec.dest.target);
    const waiting = (rec.cow_uid && !rec.usdc) || (rec.burn_hash && !rec.minted && rec.state !== 'delivered') || (rec.buy && rec.buy.state === 'sent');
    if (!waiting) {
      cctpStraightFollowing.delete(id);
      return;
    }
    const save = (fields) => { rec = { ...rec, ...fields }; saveInbound(rec); if (ui.inbound === id) render(); };
    const cow = async (chain, uid) => { const res = await fetch(`${chain.cowApi}/orders/${uid}`); return res.ok ? res.json() : null; };
    try {
      if (rec.cow_uid && !rec.usdc) {
        const o = await cow(c, rec.cow_uid);
        if (o?.status === 'fulfilled') save({ usdc: o.executedBuyAmount, sold_at: now(), state: 'sold', text: `Sold on CoW: ${R.cents(BigInt(o.executedBuyAmount), 6)} USDC in your wallet on ${c.name}. Next, send it on through Circle's CCTP.` });
        else if (o && ['expired', 'cancelled'].includes(o.status)) save({ cow_uid: null, state: 'start', text: `The CoW order ${o.status}. Your EURC is still in your wallet on ${c.name}; try again.` });
      } else if (rec.burn_hash && !rec.minted) {
        const res = await fetch(`${R.CCTP.iris}/v2/messages/${c.domain}?transactionHash=${rec.burn_hash}`);
        const m = res.ok ? (await res.json()).messages?.[0] : null;
        if (m?.forwardTxHash) save(cctpMinted(rec, m, m.forwardTxHash, 'Circle'));
        else {
          // Attested but not forwarded: after a while, the wallet may mint it itself (eth2base's fallback).
          const f = X.attestedFields(rec, m, now());
          if (f) save(f);
        }
      } else if (rec.buy?.hash) {
        // An Aerodrome swap sent before the page closed.
        const r = await readerFor(t.eurc).receipt(rec.buy.hash).catch(() => null);
        if (r?.success) save({ buy: { ...rec.buy, state: 'done' }, delivered_at: now(), state: 'delivered', text: `Swapped on Aerodrome: EURC paid to ${short(rec.dest.recipient)}.` });
        else if (r) save({ buy: null, state: 'minted', text: `The swap on Aerodrome failed. Your USDC is still in your wallet on ${t.eurc.name}; swap it again.` });
      } else if (rec.buy?.uid) {
        const o = await cow(t.eurc, rec.buy.uid);
        if (o?.status === 'fulfilled') save({ buy: { ...rec.buy, state: 'done' }, amount_out: o.executedBuyAmount, delivered_at: now(), state: 'delivered', text: `Swapped on CoW: ${R.cents(BigInt(o.executedBuyAmount), 6)} EURC paid to ${short(rec.dest.recipient)}.` });
        else if (o && ['expired', 'cancelled'].includes(o.status)) save({ buy: null, state: 'minted', text: `The CoW order ${o.status}. Your USDC is still in your wallet on ${t.eurc.name}; swap it again.` });
      }
    } catch (e) {
      log('warn', `following the transfer: ${e.message}`);
    }
    setTimeout(step, 8000);
  };
  step();
}

// What a mint of the burn's message gives, as the record keeps it: the amount less Circle's fee, to the wallet for EURC, otherwise
// delivered to the recipient. `m` is Circle's message, `hash` the mint (null when unknown), `by` who minted.
function cctpMinted(rec, m, hash, by) {
  const t = R.target(rec.dest.target);
  const body = m.decodedMessage?.decodedMessageBody ?? {};
  const minted = BigInt(body.amount ?? rec.usdc ?? rec.amount) - BigInt(body.feeExecuted ?? 0);
  const tx = hash ? { mint_tx: hash } : {};
  if (t.eurc) return { minted: minted.toString(), ...tx, minted_at: now(), state: 'minted', text: `${by} minted ${show(minted)} USDC to your wallet on ${t.eurc.name}. Last, swap it for EURC.` };
  return { minted: minted.toString(), amount_out: minted.toString(), ...tx, delivered_at: now(), state: 'delivered', text: `Arrived: ${show(minted)} USDC to ${short(rec.dest.recipient)} on ${t.name}.` };
}

// Circle attested a burn on domain `from` but hasn't minted it: the wallet calls receiveMessage on domain `dest`, paying the gas
// there. The message is read again and must mint from `from` to `to` on `dest`. Returns { m, hash, by }: hash null where someone
// already minted it; by 'Circle' unless this wallet did.
async function mintAttested({ from, burnHash, dest, to, say }) {
  const res = await fetch(`${R.CCTP.iris}/v2/messages/${from}?transactionHash=${burnHash}`);
  const m = res.ok ? (await res.json()).messages?.[0] : null;
  if (m?.forwardTxHash) return { m, hash: m.forwardTxHash, by: 'Circle' };
  if (m?.status !== 'complete' || !m.attestation || m.attestation === 'PENDING') throw new Error('Circle hasn\'t attested the burn yet. Wait a little.');
  const chain = X.checkMintMessage(m.message, { from, to: dest, recipient: to });
  const reader = chain.polygon ? polygon : readerFor(chain);
  const call = { to: X.MESSAGE_TRANSMITTER, data: X.receiveMessageData(m.message, m.attestation), ...(chain.polygon ? {} : { chain }) };
  try {
    await reader.simulate({ from: wallet.address, ...call });
  } catch (e) {
    if (/Nonce already used/i.test(e.message)) return { m, hash: null, by: 'Circle' };
    throw e;
  }
  if ((await reader.balance(wallet.address)) === 0n) throw new Error(`Your wallet has no ${X.mintGas(chain)} on ${chain.name} for gas. Add a little, or keep waiting for Circle.`);
  say(`In ${wallet.name}, on ${chain.name}: mint the USDC Circle attested, to ${short(to)}.`);
  const hash = await wallet.send(call, { title: `Mint on ${chain.name}`, detail: `Circle's attested message: USDC minted to ${short(to)}. You pay only the gas.` });
  await (chain.polygon ? polygonMined(hash, 'mint') : destMined(chain, hash, 'mint'));
  return { m, hash, by: 'You' };
}

// The offer to mint it yourself, once Circle has left an attested burn unminted for ten minutes: `onMint(say)` mints.
function selfMintView({ offered, dest, to, onMint, withWallet }) {
  if (!offered) return null;
  const chain = X.mintChain(dest);
  if (!chain) return null;
  const status = h('p', { class: 'status', id: 'self-mint-status' });
  const mint = async (button) => {
    button.disabled = true;
    try {
      await onMint((text) => { status.textContent = text; });
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
    render();
  };
  return [
    h('p', { class: 'note', id: 'self-mint-note' }, `Circle attested the burn more than ten minutes ago but hasn't minted it on ${chain.name}. You can keep waiting, or mint it yourself: anyone may, and it still goes to ${short(to)}. It needs a little ${X.mintGas(chain)} on ${chain.name} for gas.`),
    ...(withWallet ? [walletView(chain.polygon ? {} : { evm: true })].flat() : []),
    h('button', { class: 'btn quiet', id: 'self-mint', disabled: !wallet, onclick: (e) => mint(e.currentTarget) }, `Mint it yourself on ${chain.name}`),
    status,
  ].filter(Boolean);
}

async function mintCctpYourself(id, say) {
  const rec = loadInbound()[id];
  const t = R.target(rec.dest.target);
  const from = R.SOURCES.find((x) => x.id === rec.source).cctpFrom.chain.domain;
  const { m, hash, by } = await mintAttested({ from, burnHash: rec.burn_hash, dest: t.eurc ? t.eurc.domain : t.cctp, to: t.eurc ? rec.owner : rec.dest.recipient, say });
  saveInbound({ ...loadInbound()[id], ...cctpMinted(rec, m, hash, by) });
}

function cctpStraightCard(rec) {
  const src = R.SOURCES.find((x) => x.id === rec.source);
  const { chain: c, dex, sell } = src.cctpFrom;
  const t = R.target(rec.dest.target);
  const gas = c.chainParams.nativeCurrency.symbol;
  followCctpStraight(rec.id);
  const status = h('p', { class: 'status', id: 'inbound-status' });
  const delivered = rec.state === 'delivered';
  const next = sell && !rec.usdc ? !rec.cow_uid && 'Sell the EURC for USDC through CoW (two signatures, no gas)'
    : dex && !rec.usdc ? `Swap to USDC on ${c.name}, then send it (needs a little ${gas} for gas)`
      : !rec.burn_hash ? `Send it through Circle's CCTP (needs a little ${gas} for gas)`
        : t.eurc && rec.minted && !rec.buy ? `Swap the USDC for EURC on ${t.eurc.name}` : null;
  const run = async (button) => {
    button.disabled = true;
    try {
      await runCctpStraight(rec.id, (text) => { status.textContent = text; });
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
    render();
  };
  return h('div', { class: 'card inbound', id: 'inbound' },
    h('h2', {}, `From ${R.label(src)} to ${R.label(t)}`),
    checklist(rec.created_at, [
      sell && [`Sell ${show(BigInt(rec.amount))} EURC for USDC through CoW on ${c.name}`, !!rec.usdc, rec.sold_at],
      dex && [`Swap ${show(BigInt(rec.amount))} ${src.token} for USDC on Uniswap on ${c.name}`, !!rec.usdc, rec.swapped_at],
      [`Burn the USDC on ${c.name} with Circle's CCTP`, !!rec.burn_hash, rec.burned_at],
      t.eurc ? [`Circle mints it to your wallet on ${t.eurc.name}`, !!rec.minted, rec.minted_at] : [`Circle mints it to ${short(rec.dest.recipient)} on ${t.name}`, delivered, rec.delivered_at],
      t.eurc && [`Swap it for EURC, paid to ${short(rec.dest.recipient)}`, delivered, rec.delivered_at],
    ].filter(Boolean)),
    h('p', { class: 'note' }, R.TRUST[rec.finality === X.CCTP_STANDARD ? 'cctp-standard' : 'cctp-straight']),
    h('p', { class: delivered ? 'good inbound-state' : next ? 'note inbound-state' : 'status spin inbound-state' }, rec.text),
    next && [walletView({ evm: true }), h('button', { class: 'btn', id: 'inbound-next', disabled: !wallet, onclick: (e) => run(e.currentTarget) }, next), status].flat(),
    selfMintView({ offered: !!rec.mint_offered && !!rec.burn_hash && !rec.minted, dest: t.eurc ? t.eurc.domain : t.cctp, to: t.eurc ? rec.owner : rec.dest.recipient, onMint: (say) => mintCctpYourself(rec.id, say), withWallet: !next }),
    inboundCloseButton(rec));
}

// ---- A swap on one chain (design section 6.8): one CoW order, paid to the recipient; for USDT, an approval first ----

async function runCowSame(id, say) {
  let rec = loadInbound()[id];
  const save = (fields) => { rec = { ...rec, ...fields }; saveInbound(rec); };
  const src = R.SOURCES.find((t) => t.id === rec.source);
  const t = R.target(rec.dest.target);
  const s = X.sameChain(src, t);
  if (!wallet || wallet.address.toLowerCase() !== rec.owner.toLowerCase()) throw new Error(`Connect the wallet this started from, ${rec.owner}.`);
  if (rec.cow_uid) return;
  const amount = BigInt(rec.amount);
  const reader = readerFor(s.chain);
  const held = await reader.tokenBalance(s.sell, rec.owner);
  if (held < amount) throw new Error(`Your wallet on ${s.chain.name} holds ${show(held)} ${src.token}, less than ${show(amount)}. Nothing was sent.`);
  if (!s.permit) {
    const gas = s.chain.chainParams.nativeCurrency.symbol;
    if ((await reader.allowance(s.sell, rec.owner, R.COW.vaultRelayer)) < amount && (await reader.balance(rec.owner)) === 0n) {
      throw new Error(`Your wallet on ${s.chain.name} has no ${gas} for the approval's gas. Add a little and try again.`);
    }
    say(`In ${wallet.name}, on ${s.chain.name}: approve, if needed. It lets CoW Protocol take ${show(amount)} ${src.token}. Nothing moves yet.`);
    await approveOn(s.chain, reader, s.sell, R.COW.vaultRelayer, amount, s.clearFirst, { title: `Approve on ${s.chain.name}`, detail: `Lets CoW Protocol take ${show(amount)} ${src.token} for this swap. Nothing moves yet.` });
  }
  const { uid, buyAmount } = await placeCowOrder({ dest: s.chain, sellToken: s.sell, permitName: s.permit, sellSymbol: src.token, buyToken: s.buy, buySymbol: t.token, amountIn: amount, receiver: rec.dest.recipient, say });
  save({ cow_uid: uid, placed_at: now(), min_out: buyAmount.toString(), state: 'sent', text: `CoW order placed: ${show(amount)} ${src.token} for at least ${R.cents(buyAmount, 6)} ${t.token}. Waiting for a solver…` });
}

const cowSameFollowing = new Set();
// The order's fill, from CoW's API.
function followCowSame(id) {
  if (cowSameFollowing.has(id)) return;
  cowSameFollowing.add(id);
  const step = async () => {
    let rec = loadInbound()[id];
    if (!rec?.cow_uid || rec.state === 'delivered') {
      cowSameFollowing.delete(id);
      return;
    }
    const s = X.sameChain(R.SOURCES.find((x) => x.id === rec.source), R.target(rec.dest.target));
    const t = R.target(rec.dest.target);
    const save = (fields) => { rec = { ...rec, ...fields }; saveInbound(rec); if (ui.inbound === id) render(); };
    try {
      const res = await fetch(`${s.chain.cowApi}/orders/${rec.cow_uid}`);
      const o = res.ok ? await res.json() : null;
      if (o?.status === 'fulfilled') save({ amount_out: o.executedBuyAmount, delivered_at: now(), state: 'delivered', text: `Swapped on CoW: ${R.cents(BigInt(o.executedBuyAmount), 6)} ${t.token} paid to ${short(rec.dest.recipient)}.` });
      else if (o && ['expired', 'cancelled'].includes(o.status)) save({ cow_uid: null, state: 'start', text: `The CoW order ${o.status}. Your ${R.SOURCES.find((x) => x.id === rec.source).token} is still in your wallet on ${s.chain.name}; try again.` });
    } catch (e) {
      log('warn', `following the CoW order: ${e.message}`);
    }
    setTimeout(step, 8000);
  };
  step();
}

function cowSameCard(rec) {
  const src = R.SOURCES.find((x) => x.id === rec.source);
  const t = R.target(rec.dest.target);
  const s = X.sameChain(src, t);
  followCowSame(rec.id);
  const status = h('p', { class: 'status', id: 'inbound-status' });
  const delivered = rec.state === 'delivered';
  const next = !rec.cow_uid && !delivered && (s.permit ? `Swap on CoW (two signatures, no gas)` : `Approve, then swap on CoW (the approval needs a little ${s.chain.chainParams.nativeCurrency.symbol})`);
  const run = async (button) => {
    button.disabled = true;
    try {
      await runCowSame(rec.id, (text) => { status.textContent = text; });
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
    render();
  };
  return h('div', { class: 'card inbound', id: 'inbound' },
    h('h2', {}, `From ${R.label(src)} to ${R.label(t)}`),
    checklist(rec.created_at, [
      [`Sign a CoW order on ${s.chain.name}: ${show(BigInt(rec.amount))} ${src.token} for ${t.token}`, !!rec.cow_uid || delivered, rec.placed_at],
      [`A solver fills it, paying ${short(rec.dest.recipient)}`, delivered, rec.delivered_at],
    ]),
    h('p', { class: 'note' }, R.TRUST['cow-same']),
    h('p', { class: delivered ? 'good inbound-state' : next ? 'note inbound-state' : 'status spin inbound-state' }, rec.text),
    next && [walletView({ evm: true }), h('button', { class: 'btn', id: 'inbound-next', disabled: !wallet, onclick: (e) => run(e.currentTarget) }, next), status].flat(),
    inboundCloseButton(rec));
}

// ---- Base's own bridge (design section 6.8): Ethereum's USDT locked in it, Base's bridged USDT minted to the recipient ----

async function runBaseBridge(id, say) {
  let rec = loadInbound()[id];
  const save = (fields) => { rec = { ...rec, ...fields }; saveInbound(rec); };
  const B = X.BASE_BRIDGE;
  if (!wallet || wallet.address.toLowerCase() !== rec.owner.toLowerCase()) throw new Error(`Connect the wallet this started from, ${rec.owner}.`);
  if (rec.hash) return;
  const amount = BigInt(rec.amount);
  const reader = readerFor(R.ETHEREUM);
  const held = await reader.tokenBalance(B.l1Token, rec.owner);
  if (held < amount) throw new Error(`Your wallet on Ethereum holds ${show(held)} USDT, less than ${show(amount)}. Nothing was sent.`);
  if ((await reader.balance(rec.owner)) === 0n) throw new Error('Your wallet on Ethereum has no ETH for gas. Add a little and try again.');
  say(`Step 1 of 2, in ${wallet.name}, on Ethereum: approve, if needed. It lets Base's bridge take ${show(amount)} USDT. Nothing moves yet.`);
  await approveOn(R.ETHEREUM, reader, B.l1Token, B.l1, amount, true, { title: 'Step 1 of 2: approve on Ethereum', detail: `Lets Base's bridge take ${show(amount)} USDT. Nothing moves yet.` });
  // Where on Base to look for the mint from: its head now, a little before, since nothing minted for this deposit can be older.
  const from = Number(await readerFor(R.BASE).rpc('eth_blockNumber')) - 30;
  const call = { to: B.l1, data: X.baseDepositData(rec.dest.recipient, amount), chain: R.ETHEREUM };
  await reader.simulate({ from: rec.owner, to: call.to, data: call.data });
  say(`Step 2 of 2, in ${wallet.name}, on Ethereum: lock ${show(amount)} USDT in Base's bridge, for ${short(rec.dest.recipient)} on Base.`);
  const hash = await wallet.send(call, { title: 'Step 2 of 2: Base\'s bridge on Ethereum', detail: `Locks ${show(amount)} USDT in Base's own bridge; Base mints the same amount of its bridged USDT to ${short(rec.dest.recipient)}.` });
  save({ hash, sent_at: now(), base_from: from, state: 'sent', text: 'Sent. Waiting for Ethereum to include it…' });
}

const baseBridgeFollowing = new Set();
// The deposit on Ethereum, then its mint on Base, found among the bridge's DepositFinalized logs a span of blocks at a time (Base
// makes five a second, and public endpoints limit a span).
function followBaseBridge(id) {
  if (baseBridgeFollowing.has(id)) return;
  baseBridgeFollowing.add(id);
  const B = X.BASE_BRIDGE;
  const pad = (a) => `0x${a.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
  const step = async () => {
    let rec = loadInbound()[id];
    if (!rec?.hash || rec.state === 'delivered') {
      baseBridgeFollowing.delete(id);
      return;
    }
    const save = (fields) => { rec = { ...rec, ...fields }; saveInbound(rec); if (ui.inbound === id) render(); };
    try {
      if (!rec.l1_mined) {
        const r = await readerFor(R.ETHEREUM).receipt(rec.hash);
        if (r && !r.success) {
          save({ hash: null, state: 'start', text: 'The deposit failed on Ethereum, so nothing was locked. Try again.' });
          baseBridgeFollowing.delete(id);
          return;
        }
        if (r) save({ l1_mined: true, text: 'Locked on Ethereum. Base mints it in about three minutes…' });
      }
      if (rec.l1_mined) {
        const base = readerFor(R.BASE);
        const head = Number(await base.rpc('eth_blockNumber'));
        const from = rec.base_from;
        const to = Math.min(head, from + 1999);
        if (to >= from) {
          const logs = await base.rpc('eth_getLogs', [{ address: B.l2, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`, topics: [B.finalized, pad(B.l1Token), pad(B.l2Token), pad(rec.owner)] }]);
          const mint = X.findBaseMint(logs, rec.owner, rec.dest.recipient, rec.amount);
          if (mint) save({ dest_tx: mint.transactionHash, delivered_at: now(), state: 'delivered', text: `Arrived: ${show(BigInt(rec.amount))} USDT to ${short(rec.dest.recipient)} on Base.` });
          else save({ base_from: to + 1 });
          if (to < head && !mint) return step();
        }
      }
    } catch (e) {
      log('warn', `following Base's bridge: ${e.message}`);
    }
    setTimeout(step, 10000);
  };
  step();
}

function baseBridgeCard(rec) {
  followBaseBridge(rec.id);
  const status = h('p', { class: 'status', id: 'inbound-status' });
  const delivered = rec.state === 'delivered';
  const next = !rec.hash && 'Approve, then lock it in Base\'s bridge (needs a little ETH on Ethereum)';
  const run = async (button) => {
    button.disabled = true;
    try {
      await runBaseBridge(rec.id, (text) => { status.textContent = text; });
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
    render();
  };
  const link = (chain, hash) => h('a', { href: chain.explorer(hash), target: '_blank', rel: 'noopener noreferrer' }, chain.explorerName);
  return h('div', { class: 'card inbound', id: 'inbound' },
    h('h2', {}, 'From USDT · Ethereum to USDT · Base'),
    checklist(rec.created_at, [
      [`Approve, then lock ${show(BigInt(rec.amount))} USDT in Base's bridge on Ethereum`, !!rec.l1_mined || delivered, rec.sent_at],
      [`Base mints ${show(BigInt(rec.amount))} USDT to ${short(rec.dest.recipient)}`, delivered, rec.delivered_at],
    ]),
    h('p', { class: 'note' }, R.TRUST['base-bridge']),
    h('p', { class: delivered ? 'good inbound-state' : next ? 'note inbound-state' : 'status spin inbound-state' }, rec.text,
      rec.hash && [' ', link(R.ETHEREUM, rec.hash)], rec.dest_tx && [' · ', link(R.BASE, rec.dest_tx)]),
    next && [walletView({ evm: true }), h('button', { class: 'btn', id: 'inbound-next', disabled: !wallet, onclick: (e) => run(e.currentTarget) }, next), status].flat(),
    inboundCloseButton(rec));
}

// ---- Base's own bridge, back (basewithdraw.js): a burn on Base, a proof on Ethereum about an hour later, then the release about
// five days after it, each sent from the taker's wallet ----

const proofReaders = () => BW.WITHDRAW.proofRpc.map((url) => readerFor({ name: `Base proofs ${url}`, rpc: [url] }));
const dateText = (secs) => new Date(secs * 1000).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

// One press does the step that's due: the burn, the proof once a game covers it, or the release once it's due.
async function runBaseWithdraw(id, say) {
  let rec = loadInbound()[id];
  const save = (fields) => { rec = { ...rec, ...fields }; saveInbound(rec); };
  const B = BW.WITHDRAW;
  if (!wallet || wallet.address.toLowerCase() !== rec.owner.toLowerCase()) throw new Error(`Connect the wallet this started from, ${rec.owner}.`);
  const amount = BigInt(rec.amount);
  const eth = readerFor(R.ETHEREUM);
  if (!rec.hash) {
    const base = readerFor(R.BASE);
    const held = await base.tokenBalance(B.l2Token, rec.owner);
    if (held < amount) throw new Error(`Your wallet on Base holds ${show(held)} USDT, less than ${show(amount)}. Nothing was sent.`);
    if ((await base.balance(rec.owner)) === 0n) throw new Error('Your wallet on Base has no ETH for gas. Add a little and try again.');
    const call = { to: B.l2Bridge, data: BW.withdrawToData(rec.dest.recipient, amount), chain: R.BASE };
    await base.simulate({ from: rec.owner, to: call.to, data: call.data });
    if (rec.burn_asked_at && !rec.burn_confirmed) {
      save({ burn_confirmed: true });
      throw new Error(`A burn was asked of your wallet at ${dateText(rec.burn_asked_at)}, and this page didn't learn whether it was sent. Look at your wallet on Basescan first; press again only if no burn of ${show(amount)} USDT was sent then.`);
    }
    save({ burn_asked_at: now(), burn_confirmed: false });
    say(`Step 1 of 3, in ${wallet.name}, on Base: burn ${show(amount)} USDT in Base's bridge, for ${short(rec.dest.recipient)} on Ethereum.`);
    let hash;
    try {
      hash = await wallet.send(call, { title: 'Step 1 of 3: burn on Base', detail: `Burns ${show(amount)} of Base's bridged USDT; about five days later, after two more steps, Base's bridge on Ethereum releases the same amount to ${short(rec.dest.recipient)}.` });
    } catch (e) {
      // Refused or failed in the wallet: nothing was sent, so no warning next time.
      save({ burn_asked_at: null });
      throw e;
    }
    save({ hash, sent_at: now(), state: 'sent', text: 'Sent. Waiting for Base to include it…' });
    return;
  }
  const need = (gas, what) => eth.rpc('eth_gasPrice').then(BigInt).then(async (price) => {
    const wei = gas * ((price * 3n) / 2n);
    if ((await eth.balance(rec.owner)) < wei) throw new Error(`Your wallet on Ethereum needs about ${nativeText(wei, 'ETH')} for ${what}. Add some and try again.`);
  });
  if (rec.state === 'burned') {
    const tx = rec.withdrawal;
    const held = BW.readProven(await eth.call(B.portal, BW.provenCall(tx.withdrawalHash, rec.owner)));
    if (held.at && !(await provenGameLost(eth, held.game))) {
      save(await provenFields(eth, held));
      throw new Error('This wallet has proven it already, so nothing was sent: proving again would restart the day\'s wait.');
    }
    const game = await BW.findGame(eth, rec.burn_block);
    if (!game) throw new Error('Base hasn\'t yet posted a claim to Ethereum that includes the burn. One comes about an hour after it; nothing was sent.');
    say('Reading the proof from Base and checking it against the claim…');
    const { root, nodes } = await BW.buildProof(tx, game, readerFor(R.BASE), proofReaders());
    await need(B.proveGas, 'the proof');
    const call = { to: B.portal, data: BW.proveData(tx, game.index, root, nodes), chain: R.ETHEREUM };
    await eth.simulate({ from: rec.owner, to: call.to, data: call.data });
    say(`Step 2 of 3, in ${wallet.name}, on Ethereum: prove the withdrawal to Base's bridge.`);
    const hash = await wallet.send(call, { title: 'Step 2 of 3: prove on Ethereum', detail: `Proves to Base's bridge on Ethereum that ${show(amount)} USDT was burned on Base for ${short(rec.dest.recipient)}. Nothing moves yet.` });
    save({ prove_hash: hash, prove_sent_at: now(), state: 'proving', text: 'Proof sent. Waiting for Ethereum to include it…' });
    return;
  }
  if (rec.state === 'proven') {
    const call = { to: B.portal, data: BW.finalizeData(rec.withdrawal), chain: R.ETHEREUM };
    try {
      await eth.simulate({ from: rec.owner, to: call.to, data: call.data });
    } catch {
      throw new Error(`Base's bridge won't release it yet${rec.release_at ? `; it should from ${dateText(rec.release_at)}` : ''}. Nothing was sent.`);
    }
    await need(B.finalizeGas, 'the release');
    say(`Step 3 of 3, in ${wallet.name}, on Ethereum: release ${show(amount)} USDT to ${short(rec.dest.recipient)}.`);
    const hash = await wallet.send(call, { title: 'Step 3 of 3: release on Ethereum', detail: `Base's bridge on Ethereum releases ${show(amount)} USDT to ${short(rec.dest.recipient)}.` });
    save({ release_hash: hash, release_sent_at: now(), state: 'releasing', text: 'Release sent. Waiting for Ethereum to include it…' });
  }
}

// The record's fields once the portal holds a proof from this wallet, `p` as readProven gives it.
async function provenFields(eth, p) {
  const resolves = Number(BW.readUint(await eth.call(p.game, BW.SEL.expectedResolution)));
  const at = BW.releaseAt(p.at, resolves);
  return { proven_at: p.at, proven_game: p.game, release_at: at, state: 'proven', reprove: false, text: `Proven. Base's bridge releases it from about ${dateText(at)}; come back then to release it.` };
}

// Whether the game a proof used can no longer release it: lost to a challenger, or resolved for the proposer but refused by the
// AnchorStateRegistry (set aside by Base's guardian, or retired by a change of game type), as the portal's checkWithdrawal reads it.
async function provenGameLost(eth, game) {
  const status = Number(BW.readUint(await eth.call(game, BW.SEL.status)));
  if (status === BW.GAME.challengerWins) return true;
  if (status !== BW.GAME.defenderWins) return false;
  return BW.readUint(await eth.call(BW.WITHDRAW.anchorRegistry, BW.claimValidCall(game))) === 0n;
}

const baseWithdrawFollowing = new Set();
// The burn's receipt and its withdrawal; then a game that covers it; then the proof's receipt and when the release is due (a day
// after the proof, and once the game resolves); then the release's receipt. Slow steps are read every few minutes.
function followBaseWithdraw(id) {
  if (baseWithdrawFollowing.has(id)) return;
  baseWithdrawFollowing.add(id);
  const B = BW.WITHDRAW;
  const step = async () => {
    let rec = loadInbound()[id];
    if (!rec?.hash || rec.state === 'delivered') {
      baseWithdrawFollowing.delete(id);
      return;
    }
    const save = (fields) => { rec = { ...rec, ...fields }; saveInbound(rec); if (ui.inbound === id) render(); };
    let wait = 10000;
    try {
      const eth = readerFor(R.ETHEREUM);
      if (rec.state === 'sent') {
        const r = await readerFor(R.BASE).rpc('eth_getTransactionReceipt', [rec.hash]);
        if (r && r.status !== '0x1') save({ hash: null, state: 'start', text: 'The burn failed on Base, so nothing was burned. Try again.' });
        else if (r) {
          const found = r.logs.find((l) => l.address.toLowerCase() === B.messagePasser.toLowerCase() && l.topics[0] === B.messagePassed);
          if (!found) throw new Error('the burn logged no withdrawal');
          const tx = BW.parseMessagePassed(found);
          if (tx.sender.toLowerCase() !== B.l2Messenger.toLowerCase() || tx.target.toLowerCase() !== B.l1Messenger.toLowerCase()) throw new Error('the withdrawal isn\'t between Base\'s messengers');
          save({ withdrawal: tx, burn_block: Number(r.blockNumber), burned_at: now(), state: 'burned', text: 'Burned on Base. Base posts a claim of its state that includes it to Ethereum in about an hour; then prove it there.' });
        }
      } else if (rec.state === 'burned' || rec.state === 'proven') {
        wait = rec.state === 'burned' && rec.game_ready ? 60000 : 300000;
        const hash = rec.withdrawal.withdrawalHash;
        const p = BW.readProven(await eth.call(B.portal, BW.provenCall(hash, rec.owner)));
        if (BW.readUint(await eth.call(B.portal, BW.finalizedCall(hash))) !== 0n) {
          save({ delivered_at: now(), state: 'delivered', text: `Arrived: ${show(BigInt(rec.amount))} USDT to ${short(rec.dest.recipient)} on Ethereum.` });
        } else if (rec.state === 'burned' && p.at && !rec.reprove) {
          save(await provenFields(eth, p));
        } else if (rec.state === 'burned') {
          if (!rec.game_ready && await BW.findGame(eth, rec.burn_block)) save({ game_ready: true, game_at: now(), text: rec.reprove ? 'Prove it again on Ethereum, against a newer claim from Base.' : 'Base has posted a claim that includes the burn. Prove it on Ethereum now; the release comes about five days later.' });
        } else if (await provenGameLost(eth, rec.proven_game)) {
          save({ state: 'burned', reprove: true, game_ready: false, prove_hash: null, text: 'The claim it was proven against can no longer release it (it lost its dispute, or Base set it aside). Prove it again against a newer one; nothing was lost.' });
        } else {
          const resolves = Number(BW.readUint(await eth.call(rec.proven_game, BW.SEL.expectedResolution)));
          const at = BW.releaseAt(rec.proven_at, resolves);
          const due = now() >= at;
          const text = due ? 'Due: release it on Ethereum.' : `Proven. Base's bridge releases it from about ${dateText(at)}; come back then to release it.`;
          if (at !== rec.release_at || text !== rec.text) save({ release_at: at, text });
          if (due) wait = 60000;
        }
      } else if (rec.state === 'proving') {
        const r = await eth.receipt(rec.prove_hash);
        if (r && !r.success) save({ prove_hash: null, state: 'burned', text: 'The proof failed on Ethereum. Try again.' });
        else if (r) {
          const p = BW.readProven(await eth.call(B.portal, BW.provenCall(rec.withdrawal.withdrawalHash, rec.owner)));
          if (!p.at) throw new Error('the portal has no proof from this wallet');
          save(await provenFields(eth, p));
        }
      } else if (rec.state === 'releasing') {
        const r = await eth.receipt(rec.release_hash);
        if (r && !r.success) save({ release_hash: null, state: 'proven', text: 'The release failed on Ethereum. Try again.' });
        else if (r && BW.readUint(await eth.call(B.portal, BW.finalizedCall(rec.withdrawal.withdrawalHash))) !== 0n) {
          save({ dest_tx: rec.release_hash, delivered_at: now(), state: 'delivered', text: `Arrived: ${show(BigInt(rec.amount))} USDT to ${short(rec.dest.recipient)} on Ethereum.` });
        }
      }
    } catch (e) {
      log('warn', `following Base's way back: ${e.message}`);
    }
    setTimeout(step, wait);
  };
  step();
}

function baseWithdrawCard(rec) {
  followBaseWithdraw(rec.id);
  const status = h('p', { class: 'status', id: 'inbound-status' });
  const delivered = rec.state === 'delivered';
  const amount = show(BigInt(rec.amount));
  const next = !rec.hash ? 'Burn it on Base (needs a little ETH on Base)'
    : rec.state === 'burned' && rec.game_ready ? 'Prove it on Ethereum (needs ETH on Ethereum for gas)'
      : rec.state === 'proven' && now() >= (rec.release_at ?? Infinity) ? 'Release it on Ethereum (needs ETH on Ethereum for gas)' : null;
  const run = async (button) => {
    button.disabled = true;
    try {
      await runBaseWithdraw(rec.id, (text) => { status.textContent = text; });
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
    render();
  };
  const link = (chain, hash) => h('a', { href: chain.explorer(hash), target: '_blank', rel: 'noopener noreferrer' }, chain.explorerName);
  const released = rec.state === 'releasing' || delivered;
  return h('div', { class: 'card inbound', id: 'inbound' },
    h('h2', {}, 'From USDT · Base to USDT · Ethereum'),
    checklist(rec.created_at, [
      [`Burn ${amount} USDT on Base`, !!rec.burn_block, rec.burned_at],
      ['Base posts a claim that includes it to Ethereum, in about an hour', !!rec.game_ready || !!rec.proven_at, rec.game_at],
      ['Prove it on Ethereum', !!rec.proven_at, rec.proven_at],
      [`The claim settles, about five days after Base posted it${rec.release_at && !released ? `: from about ${dateText(rec.release_at)}` : ''}`, released || (!!rec.release_at && now() >= rec.release_at), rec.release_sent_at],
      [`Base's bridge releases ${amount} USDT to ${short(rec.dest.recipient)} on Ethereum`, delivered, rec.delivered_at],
    ]),
    h('p', { class: 'note' }, R.TRUST['base-withdraw']),
    h('p', { class: delivered ? 'good inbound-state' : next ? 'note inbound-state' : 'status spin inbound-state' }, rec.text,
      rec.hash && [' ', link(R.BASE, rec.hash)], rec.prove_hash && [' · ', link(R.ETHEREUM, rec.prove_hash)], rec.release_hash && [' · ', link(R.ETHEREUM, rec.release_hash)]),
    next && [walletView({ evm: true }), h('button', { class: 'btn', id: 'inbound-next', disabled: !wallet, onclick: (e) => run(e.currentTarget) }, next), status].flat(),
    inboundCloseButton(rec));
}

// ---- In without custody through USDT0's bridge: the wallet sends on its chain to itself on Polygon, then the atomic swap ----

// Approve if it must (only Ethereum's adapter, of USDT), then send. The follower takes it on from there.
async function runUsdt0In(id, say) {
  let rec = loadInbound()[id];
  const save = (fields) => { rec = { ...rec, ...fields }; saveInbound(rec); };
  const src = R.SOURCES.find((t) => t.id === rec.source);
  const c = src.oftIn;
  if (!wallet || wallet.address.toLowerCase() !== rec.owner.toLowerCase()) throw new Error(`Connect the wallet this started from, ${rec.owner}.`);
  if (rec.hash) return;
  const reader = readerFor(c);
  const ride = { chain: c };
  const amount = BigInt(rec.amount);
  const held = await reader.tokenBalance(c.token, rec.owner);
  if (held < amount) throw new Error(`Your wallet on ${c.name} holds ${show(held)} ${src.token}, less than ${show(amount)}. Nothing was sent.`);
  say('Checking the bridge fee…');
  // Straight to another chain (design section 6.8), or to this wallet on Polygon.
  const dest = rec.dest && R.target(rec.dest.target);
  const fresh = dest ? await X.quoteStraight(src, dest, amount, rec.dest.recipient, { reader: readerFor, W }) : await R.quoteUsdt0In(src, amount, rec.owner, { reader: readerFor, W });
  if (fresh.nativeFee > BigInt(rec.fee) + BigInt(rec.fee) / 5n) throw new Error(`The bridge fee rose to ${fresh.feeText.replace(/ for the bridge$/, '')}. Start again to see it. Nothing was sent.`);
  if ((await reader.balance(rec.owner)) <= fresh.nativeFee) throw new Error(`Your wallet on ${c.name} needs more than ${fresh.feeText.replace(/ for the bridge$/, '')}: the bridge fee, and a little more for gas. Nothing was sent.`);
  const steps = c.approval ? 2 : 1;
  if (c.approval) {
    const allowed = await reader.allowance(c.token, rec.owner, c.oft);
    if (allowed < amount) {
      // Tether's USDT on Ethereum refuses to change an allowance that isn't zero, so a smaller one left over is set to zero first.
      if (allowed > 0n) {
        say(`In ${wallet.name}, on ${c.name}: first, clear the ${show(allowed)} USDT left approved for USDT0's adapter, as USDT requires before a new approval.`);
        const h0 = await wallet.send({ to: c.token, data: W.build_approve_call(c.oft, '0'), ...ride }, { title: `Clear the approval on ${c.name}`, detail: `Sets what USDT0's adapter may take to zero, as USDT requires before a new amount. Nothing moves.` });
        await destMined(c, h0, 'approval');
      }
      say(`Step 1 of 2, in ${wallet.name}, on ${c.name}: approve. It lets USDT0's adapter take ${show(amount)} USDT. Nothing moves yet.`);
      const h1 = await wallet.send({ to: c.token, data: W.build_approve_call(c.oft, amount.toString()), ...ride }, { title: `Approve on ${c.name}`, detail: `Lets USDT0's adapter take ${show(amount)} USDT to send it to Polygon. Nothing moves yet.` });
      await destMined(c, h1, 'approval');
    }
  }
  const where = dest ? `${short(rec.dest.recipient)} on ${dest.name}` : 'your wallet on Polygon';
  const call = { to: c.oft, data: W.build_oft_send_call(dest ? dest.eid : R.POLYGON_EID, dest ? rec.dest.recipient : rec.owner, amount.toString(), fresh.nativeFee.toString(), rec.owner), value: `0x${fresh.nativeFee.toString(16)}`, ...ride };
  await reader.simulate({ from: rec.owner, ...call });
  say(`Step ${steps} of ${steps}, in ${wallet.name}, on ${c.name}: send ${show(amount)} ${src.token} to ${where} through USDT0's bridge, with ${fresh.feeText}.`);
  const hash = await wallet.send(call, { title: `USDT0 bridge from ${c.name}`, detail: `${show(amount)} ${src.token} to ${dest ? where : 'this wallet on Polygon'}, with ${fresh.feeText}.` });
  save({ hash, sent_at: now(), state: 'sent', text: 'Sent. Waiting for LayerZero to see it…' });
}

const usdt0InFollowing = new Set();

// LayerZero Scan, by the source chain's transaction, until it is delivered on Polygon. The bridge takes nothing from the amount.
// ---- In through Relay, custodial: the taker's wallet on an EVM chain approves exactly the amount to Relay's depository there and
// deposits it for the order; Relay's solver pays USDT0 to the same wallet on Polygon; then the atomic swap ----

// An exact approval of `amount`, cleared to zero first where a smaller one is left: Tether's USDT on Ethereum refuses to change an
// allowance that isn't zero, and other tokens don't mind.
async function approveCleared(reader, token, spender, amount, chain, step, say) {
  const ride = { chain };
  const allowed = await reader.allowance(token, wallet.address, spender);
  if (allowed >= amount) return;
  if (allowed > 0n) {
    say(`In ${wallet.name}, on ${chain.name}: first, clear the ${show(allowed)} left approved for ${step.who}.`);
    const h0 = await wallet.send({ to: token, data: W.build_approve_call(spender, '0'), ...ride }, { title: `Clear the approval on ${chain.name}`, detail: `Sets what ${step.who} may take to zero first. Nothing moves.` });
    await destMined(chain, h0, 'approval');
  }
  say(step.say);
  const h1 = await wallet.send({ to: token, data: W.build_approve_call(spender, amount.toString()), ...ride }, { title: step.title, detail: step.detail });
  await destMined(chain, h1, 'approval');
}

async function runRelayIn(id, say) {
  let rec = loadInbound()[id];
  const save = (fields) => { rec = { ...rec, ...fields }; saveInbound(rec); };
  const src = R.SOURCES.find((t) => t.id === rec.source);
  const from = R.relayInFrom(src);
  if (!wallet || wallet.address.toLowerCase() !== rec.owner.toLowerCase()) throw new Error(`Connect the wallet this started from, ${rec.owner}.`);
  if (rec.hash) return;
  const reader = readerFor(from.chain);
  const amount = BigInt(rec.amount);
  const held = await reader.tokenBalance(from.token, rec.owner);
  if (held < amount) throw new Error(`Your wallet on ${src.name} holds ${show(held)} ${src.token}, less than ${show(amount)}. Nothing was sent.`);
  say('Asking Relay for its order…');
  // To this wallet on Polygon, or straight to the recipient on the target's chain.
  const dest = rec.dest && R.target(rec.dest.target);
  const req = RL.request({
    originChainId: src.relay.chainId, originCurrency: from.token, amount, user: rec.owner,
    ...(dest ? { destinationChainId: dest.relay.chainId, destinationCurrency: dest.relay.currency, recipient: rec.dest.recipient }
      : { destinationChainId: RL.CHAIN_IDS.pol, destinationCurrency: R.USDT0, recipient: rec.owner }),
  });
  // At most 1% under what the form showed, or nothing is sent.
  const q = RL.checkQuote(await RL.quote(req), req, { minOut: BigInt(rec.expected) - BigInt(rec.expected) / 100n });
  save({ request_id: q.requestId, expected: q.out.toString(), min_out: q.minOut.toString() });
  await approveCleared(reader, from.token, RL.DEPOSITORY, amount, from.chain, {
    who: 'Relay\'s depository', say: `Step 1 of 2, in ${wallet.name}, on ${src.name}: approve. It lets Relay's depository take ${show(amount)} ${src.token}. Nothing moves yet.`,
    title: `Step 1 of 2: approve on ${src.name}`, detail: `Lets Relay's depository take ${show(amount)} ${src.token} for this order. Nothing moves yet.`,
  }, say);
  const call = q.calls[q.calls.length - 1];
  await reader.simulate({ from: rec.owner, ...call });
  say(`Step 2 of 2, in ${wallet.name}, on ${src.name}: deposit ${show(amount)} ${src.token} with Relay.`);
  const gets = dest ? `${R.label(dest)} to ${short(rec.dest.recipient)}` : 'USDT0 in your Polygon wallet';
  const d = dest ? dest.relay.decimals : 6;
  const hash = await wallet.send({ ...call, chain: from.chain }, { title: `Step 2 of 2: deposit with Relay on ${src.name}`, detail: `${show(amount)} ${src.token} into Relay's depository, for about ${R.cents(q.out, d)} ${gets}, at least ${R.cents(q.minOut, d)}.` });
  save({ hash, sent_at: now(), state: 'sent', text: 'Sent. Waiting for Relay to see the deposit…' });
}

const relayInFollowing = new Set();
function followRelayIn(id) {
  if (relayInFollowing.has(id)) return;
  relayInFollowing.add(id);
  const step = async () => {
    const rec = loadInbound()[id];
    if (!rec.hash || ['delivered', 'refunded'].includes(rec.state)) {
      relayInFollowing.delete(id);
      return;
    }
    try {
      const st = RL.statusState(await RL.status(rec.request_id));
      const dest = rec.dest && R.target(rec.dest.target);
      const text = st.state === 'delivered' ? (dest ? `Arrived: ${R.label(dest)} to ${short(rec.dest.recipient)}.` : 'Arrived in your Polygon wallet.') : st.text;
      if (st.state !== rec.state || text !== rec.text) {
        saveInbound({ ...rec, state: st.state, text, dest_tx: st.destTx ?? rec.dest_tx ?? null, ...(st.state === 'delivered' ? { delivered_at: now() } : {}) });
        if (ui.inbound === id) render();
      }
      if (['delivered', 'refunded'].includes(st.state)) {
        relayInFollowing.delete(id);
        return;
      }
    } catch (e) {
      log('warn', `following Relay: ${e.message}`);
    }
    setTimeout(step, 8000);
  };
  step();
}

function relayInCard(rec) {
  const src = R.SOURCES.find((t) => t.id === rec.source);
  const dest = rec.dest && R.target(rec.dest.target);
  followRelayIn(rec.id);
  const status = h('p', { class: 'status', id: 'inbound-status' });
  const delivered = rec.state === 'delivered';
  const next = !rec.hash && `Deposit with Relay (needs a little ${sourceChain(src)?.symbol ?? 'gas'} on ${src.name})`;
  const run = async (button) => {
    button.disabled = true;
    try {
      await runRelayIn(rec.id, (text) => { status.textContent = text; });
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
    render();
  };
  setTrustClaim(true);
  return h('div', { class: 'card inbound', id: 'inbound' },
    h('h2', {}, dest ? `From ${R.label(src)} to ${R.label(dest)}` : `From ${R.label(src)}`),
    checklist(rec.created_at, [
      [`Approve, then deposit ${show(BigInt(rec.amount))} ${src.token} with Relay on ${src.name}`, !!rec.hash, rec.sent_at],
      [dest ? `Relay pays ${R.label(dest)} to ${short(rec.dest.recipient)}` : 'Relay pays USDT0 to your Polygon wallet', delivered, rec.delivered_at],
      ...thenSteps(rec),
    ].filter(Boolean)),
    h('p', { class: 'warn custodial-box' }, dest ? R.TRUST['relay-cross'] : trustIn('relay-in', rec.direct)),
    h('p', { class: delivered ? 'good inbound-state' : next ? 'note inbound-state' : ['problem', 'refunded'].includes(rec.state) ? 'warn inbound-state' : 'status spin inbound-state' }, rec.text),
    rec.hash && relayStatusLink(rec.request_id),
    next && [walletView(), h('button', { class: 'btn', id: 'inbound-next', disabled: !wallet, onclick: (e) => run(e.currentTarget) }, next), status].flat(),
    delivered && !rec.direct && h('button', { class: 'btn', id: 'inbound-continue', onclick: () => continueInbound(rec) }, 'Swap it to L-USDt'),
    delivered && thenButton(rec),
    inboundCloseButton(rec));
}

function followUsdt0In(id) {
  if (usdt0InFollowing.has(id)) return;
  usdt0InFollowing.add(id);
  const step = async () => {
    const rec = loadInbound()[id];
    if (!rec.hash || rec.state === 'delivered') {
      usdt0InFollowing.delete(id);
      return;
    }
    try {
      const m = await R.scanMessage(rec.hash);
      const st = R.scanState(m);
      const dest = rec.dest && R.target(rec.dest.target);
      const text = st.state === 'delivered' ? (dest ? `Arrived: ${show(BigInt(rec.amount))} ${dest.token} to ${short(rec.dest.recipient)} on ${dest.name}.` : `Arrived: ${show(BigInt(rec.amount))} USDT0 in your Polygon wallet.`) : st.text;
      // Verified but not delivered: noted when first seen, so the card can offer to deliver it once the executor has had its time.
      // Read on the chain it goes to, where the page knows one.
      const destReader = !dest ? polygon : dest.oftIn ? readerFor(dest.oftIn) : null;
      const stalled = st.state === 'verifying' && !!destReader && !!(await R.undeliveredCall(m, destReader, W).catch(() => null));
      const stalledAt = stalled ? rec.stalled_at ?? now() : null;
      if (st.state !== rec.state || text !== rec.text || stalledAt !== (rec.stalled_at ?? null)) {
        saveInbound({ ...rec, state: st.state, text, stalled_at: stalledAt, dest_tx: st.destTx ?? rec.dest_tx ?? null, ...(st.state === 'delivered' ? { amount_out: rec.amount, delivered_at: now() } : {}) });
        if (ui.inbound === id) render();
      }
      if (st.state === 'delivered') {
        usdt0InFollowing.delete(id);
        return;
      }
    } catch (e) {
      log('warn', `following the bridge: ${e.message}`);
    }
    setTimeout(step, 8000);
  };
  step();
}

// A one-hop message verified for five minutes and still not delivered: LayerZero's executor normally delivers within a minute, so
// the card offers to deliver it from the connected wallet, which pays only the gas, on `where`. `chain` is the destination's config
// when it isn't Polygon. Rechecked at the press: if the executor got there first, nothing is sent.
const STALL_SECS = 300;
function deliverView({ stalledAt, hash, reader, chain, where, onSent }) {
  if (!stalledAt || now() - stalledAt < STALL_SECS) return null;
  const status = h('p', { class: 'status', id: 'deliver-status' });
  const go = async (button) => {
    button.disabled = true;
    try {
      if (!wallet) throw new Error(`Connect a wallet with a little gas on ${where}. Any wallet can do this.`);
      status.textContent = 'Checking the message…';
      const call = await R.undeliveredCall(await R.scanMessage(hash), reader, W);
      if (!call) throw new Error('It has been delivered already, or is no longer waiting. Nothing was sent.');
      await reader.simulate({ from: wallet.address, ...call });
      status.textContent = `Waiting for ${wallet.name}, on ${where}…`;
      const sent = await wallet.send({ ...call, ...(chain ? { chain } : {}) }, { title: `Deliver it on ${where}`, detail: `Asks LayerZero's endpoint on ${where} to deliver this verified transfer now. It moves nothing of yours; you pay only the gas.` });
      onSent(sent);
      status.textContent = 'Sent. Waiting for it to show as delivered…';
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
  };
  return h('div', { class: 'deliver' },
    h('p', { class: 'warn' }, `LayerZero's verifiers have approved this transfer, and it has waited at least ${duration(now() - stalledAt)} since without its executor delivering it. Anyone may: you can deliver it yourself on ${where}, paying only the gas.`),
    h('button', { class: 'btn', id: 'deliver-now', type: 'button', onclick: (e) => go(e.currentTarget) }, `Deliver it on ${where} now`),
    status);
}

// A way in the taker's own wallet sends: before anything is sent, Cancel forgets it; once sent, it can be hidden and History keeps it;
// once there or back, Close.
function inboundCloseButton(rec) {
  const done = ['delivered', 'refunded'].includes(rec.state);
  const started = rec.state !== 'start' || !!(rec.hash || rec.burn_hash || rec.cow_uid || rec.swap_hash);
  const onclick = done ? () => { saveInbound({ ...rec, closed: true }); backToForm(); }
    : !started ? () => { forgetInbound(rec.id); backToForm(); }
      : () => { saveInbound({ ...rec, closed: true }); ui.inbound = null; render(); };
  return h('button', { class: 'btn quiet', id: 'inbound-close', onclick }, done ? 'Close' : !started ? 'Cancel' : 'Hide this. It stays in History');
}

function usdt0InCard(rec) {
  const src = R.SOURCES.find((t) => t.id === rec.source);
  const c = src.oftIn;
  followUsdt0In(rec.id);
  const status = h('p', { class: 'status', id: 'inbound-status' });
  const delivered = rec.state === 'delivered';
  const next = !rec.hash && `Send through the USDT0 bridge (needs a little ${c.symbol} on ${c.name} for the fee)`;
  const run = async (button) => {
    button.disabled = true;
    try {
      await runUsdt0In(rec.id, (text) => { status.textContent = text; });
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
    render();
  };
  const dest = rec.dest && R.target(rec.dest.target);
  return h('div', { class: 'card inbound', id: 'inbound' },
    h('h2', {}, dest ? `From ${R.label(src)} to ${R.label(dest)}` : `From ${R.label(src)}`),
    checklist(rec.created_at, [
      [`Send ${show(BigInt(rec.amount))} ${src.token} on ${c.name} through USDT0's bridge${c.approval ? ', after an approval' : ''}`, !!rec.hash, rec.sent_at],
      dest ? [`LayerZero delivers it to ${short(rec.dest.recipient)} on ${dest.name} as ${dest.token}`, delivered, rec.delivered_at] : ['LayerZero delivers it to your Polygon wallet as USDT0', delivered, rec.delivered_at],
      ...thenSteps(rec),
    ].filter(Boolean)),
    h('p', { class: 'note' }, dest ? R.TRUST.straight : trustIn('usdt0-in', rec.direct)),
    h('p', { class: delivered ? 'good inbound-state' : next ? 'note inbound-state' : rec.state === 'problem' ? 'warn inbound-state' : 'status spin inbound-state' }, rec.text),
    rec.hash && h('p', { class: 'note' }, 'Follow it on ', scanTx(rec.hash), '.'),
    !delivered && (!dest || dest.oftIn) && deliverView({ stalledAt: rec.stalled_at, hash: rec.hash, reader: dest ? readerFor(dest.oftIn) : polygon, ...(dest ? { chain: dest.oftIn } : {}), where: dest ? dest.name : 'Polygon', onSent: (tx) => saveInbound({ ...loadInbound()[rec.id], deliver_tx: tx }) }),
    next && [walletView(), h('button', { class: 'btn', id: 'inbound-next', disabled: !wallet, onclick: (e) => run(e.currentTarget) }, next), status].flat(),
    delivered && !rec.direct && h('button', { class: 'btn', id: 'inbound-continue', onclick: () => continueInbound(rec) }, 'Swap it to L-USDt'),
    delivered && thenButton(rec),
    inboundCloseButton(rec));
}

// ---- In without custody through the Legacy Mesh: the taker's wallet on Tron sends to USDT0's composer on Arbitrum, which sends
// on to its Polygon wallet; then the atomic swap ----

// The TRX a Tron call burns beyond the account's free energy and bandwidth, at the chain's prices, and what the account holds.
async function tronResources(owner) {
  const [account, resources, params] = await Promise.all([
    NE.tronApi('/wallet/getaccount', { address: owner, visible: true }),
    NE.tronApi('/wallet/getaccountresource', { address: owner, visible: true }),
    NE.tronApi('/wallet/getchainparameters', {}),
  ]);
  const p = Object.fromEntries((params.chainParameter ?? []).map(({ key, value }) => [key, BigInt(value ?? 0)]));
  const n = (k) => BigInt(resources?.[k] ?? 0);
  const freeEnergy = n('EnergyLimit') > n('EnergyUsed') ? n('EnergyLimit') - n('EnergyUsed') : 0n;
  const freeBandwidth = [n('NetLimit') - n('NetUsed'), n('freeNetLimit') - n('freeNetUsed')].reduce((a, b) => (b > a ? b : a), 0n);
  const burn = (energy, bytes, free = true) => ((free && energy <= freeEnergy) ? 0n : (free ? energy - freeEnergy : energy) * p.getEnergyFee) + (free && bytes <= freeBandwidth ? 0n : bytes * p.getTransactionFee);
  return { trx: BigInt(account?.balance ?? 0), energyFee: p.getEnergyFee, burn };
}

// Builds a Tron call, checks it field by field before the wallet sees it, has it signed, broadcasts it and waits for it to confirm.
// Returns its id. As sol2tron's: the fee limit is the node's energy estimate and a third more, at most 150 TRX.
async function tronSend({ owner, contract, data, callValue = 0n, energyFee, title, detail, say }) {
  const est = await NE.tronConstant(contract, data, owner, callValue);
  const feeLimit = [((est.energy * 13n) / 10n) * energyFee, 10_000_000n].reduce((a, b) => (b > a ? b : a));
  if (feeLimit > 150_000_000n) throw new Error(`This would burn more than 150 TRX of energy on Tron. Nothing was sent.`);
  const built = await NE.tronApi('/wallet/triggersmartcontract', { owner_address: owner, contract_address: contract, data: data.replace(/^0x/, ''), call_value: Number(callValue), fee_limit: Number(feeLimit), visible: true });
  if (built?.result?.result !== true) throw new Error('The Tron node refused to build the transaction. Nothing was sent.');
  const tx = built.transaction;
  await NE.checkTronTx(tx, { owner, contract, data: data.replace(/^0x/, ''), callValue, maxFeeLimit: feeLimit, now: Date.now() });
  say(`In ${wallet.name}, on Tron: ${detail}`);
  const signed = await wallet.signTron(tx, { title, detail });
  if (signed.txID !== tx.txID || signed.raw_data_hex !== tx.raw_data_hex) throw new Error('The wallet changed the transaction. Nothing was sent.');
  say('Sending on Tron…');
  const sent = await NE.tronApi('/wallet/broadcasttransaction', signed);
  if (sent?.result !== true && !/DUP_TRANSACTION/.test(sent?.code ?? '')) throw new Error(`Tron refused the transaction: ${sent?.code ?? 'no reason given'}.`);
  const expires = tx.raw_data.expiration;
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    const info = await NE.tronApi('/wallet/gettransactioninfobyid', { value: tx.txID }).catch(() => null);
    if (info?.receipt) {
      if (info.receipt.result && info.receipt.result !== 'SUCCESS') throw new Error(`It failed on Tron (${info.receipt.result}). The USDT didn't move; the energy it burned is spent.`);
      return tx.txID;
    }
    if (Date.now() > expires + 90_000) throw new Error('It expired before Tron confirmed it, so nothing was spent. Try again.');
  }
}

// The send from the source chain's wallet, by chain. The follower takes it on from there.
// Any connected wallet that shares the source chain's account may send: what arrives goes to the Polygon wallet stored in the record,
// whichever wallet signs on Tron or Solana.
async function runMeshIn(id, say) {
  const rec = loadInbound()[id];
  const src = R.SOURCES.find((t) => t.id === rec.source);
  if (!wallet) throw new Error(`Connect a wallet that holds the USDT on ${src.name}.`);
  if (rec.hash) return;
  return src.meshIn.chain === 'sol' ? runMeshInSolana(rec, src, say) : runMeshInTron(rec, src, say);
}

// From Solana: one transaction, built here (solmesh.js), simulated, signed by the wallet, which must return exactly this message, and
// sent, as the NEAR Intents deposit from Solana is. It expires about a minute after its blockhash; the follower forgets one that
// never landed, so the card offers the send again.
async function runMeshInSolana(rec, src, say) {
  const save = (fields) => saveInbound({ ...loadInbound()[rec.id], ...fields });
  const owner = wallet.accounts?.solana;
  if (!owner || !wallet.signSolana) throw new Error('Connect a wallet that holds the USDT on Solana, through WalletConnect, with its Solana account shared.');
  const amount = BigInt(rec.amount);
  const held = await NE.solanaTokenBalance(SM.USDT_MINT, owner);
  if (held < amount) throw new Error(`Your wallet on Solana holds ${show(held)} USDT, less than ${show(amount)}. Nothing was sent.`);
  say('Checking the fees…');
  const fresh = await R.quoteMeshIn(src, amount, rec.owner, legDeps());
  if (fresh.nativeFee > BigInt(rec.fee) + BigInt(rec.fee) / 5n) throw new Error(`The fee rose to ${(Number(fresh.nativeFee) / 1e9).toFixed(4)} SOL. Start again to see it. Nothing was sent.`);
  if (fresh.min < BigInt(rec.expected)) throw new Error(`Now ${show(fresh.min)} would arrive, less than ${show(BigInt(rec.expected))}. Start again to see it. Nothing was sent.`);
  // The fee, the send's own fees, and what keeps the account above Solana's rent-exempt minimum.
  const lamports = BigInt((await NE.solanaRpc('getBalance', [owner, { commitment: 'confirmed' }])).value);
  const need = fresh.nativeFee + R.SOLANA_SEND_FEE + 1_000_000n;
  if (lamports < need) throw new Error(`Your wallet on Solana has ${(Number(lamports) / 1e9).toFixed(4)} SOL. Sending needs about ${(Number(need) / 1e9).toFixed(4)}: the LayerZero fee, the transaction's fees, and a little left in the account. Nothing was sent.`);
  const route = await SM.loadRoute();
  const parts = JSON.parse(W.mesh_in_parts(rec.owner, amount.toString(), fresh.min.toString(), fresh.hop2Fee.toString(), false));
  const { value: { blockhash } } = await NE.solanaRpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const ixs = [...SM.computeBudget(R.SOLANA_SEND_CU, R.SOLANA_SEND_PRIORITY), await SM.sendIx(route, owner, parts, amount, fresh.min, fresh.nativeFee)];
  const message = SM.compileV0(owner, ixs, blockhash, route.lookupTables);
  const unsigned = NE.withSignature(message);
  const sim = await NE.solanaRpc('simulateTransaction', [NE.b64(unsigned), { encoding: 'base64', sigVerify: false, commitment: 'confirmed' }]);
  if (sim.value?.err) throw new Error(`Solana says the send would fail (${JSON.stringify(sim.value.err)}). Nothing was signed.`);
  const detail = `${show(amount)} USDT to your Polygon wallet ${short(rec.owner)}, through the Legacy Mesh and USDT0's bridge, with ${(Number(fresh.nativeFee) / 1e9).toFixed(4)} SOL for both hops.`;
  say(`In ${wallet.name}, on Solana: send ${detail}`);
  const res = await wallet.signSolana(unsigned, { title: 'Legacy Mesh from Solana', detail });
  let signed;
  if (res?.transaction) {
    signed = NE.unb64(res.transaction);
    const back = signed.slice(signed.length - message.length);
    if (signed.length !== unsigned.length || !back.every((b, i) => b === message[i])) throw new Error('The wallet changed the transaction. Nothing was sent.');
  } else if (res?.signature) {
    signed = NE.withSignature(message, NE.base58Decode(res.signature));
  } else throw new Error('The wallet returned no signature.');
  if (!(await NE.solanaRpc('isBlockhashValid', [blockhash, { commitment: 'confirmed' }])).value) {
    throw new Error('Approving took longer than Solana allows, about a minute, so that transaction expired. Nothing was sent: press Send again, and approve it promptly.');
  }
  say('Sending on Solana…');
  await NE.solanaSend(NE.b64(signed));
  const signature = NE.base58Encode(signed.slice(1, 65));
  const word = `0x${Array.from(NE.base58Decode(owner), (b) => b.toString(16).padStart(2, '0')).join('')}`;
  save({ hash: signature, sent_blockhash: blockhash, sent_landed: false, from: owner, from_word: word, min: fresh.min.toString(), sent_at: now(), state: 'sent', text: 'Sent. Waiting for Solana and LayerZero to see it…' });
}

// From Tron: approve exactly the amount if the mesh may not take it yet, then send.
async function runMeshInTron(rec, src, say) {
  const save = (fields) => saveInbound({ ...loadInbound()[rec.id], ...fields });
  const owner = wallet.accounts?.tron;
  if (!owner || !wallet.signTron) throw new Error('Connect a wallet that holds the USDT on Tron, through WalletConnect, with its Tron account shared.');
  const amount = BigInt(rec.amount);
  const held = await NE.tronTokenBalance(R.TRON_USDT_B58, owner);
  if (held < amount) throw new Error(`Your wallet on Tron holds ${show(held)} USDT, less than ${show(amount)}. Nothing was sent.`);
  say('Checking the fees…');
  const fresh = await R.quoteMeshIn(src, amount, rec.owner, legDeps());
  if (fresh.nativeFee > BigInt(rec.fee) + BigInt(rec.fee) / 5n) throw new Error(`The fee rose to ${(Number(fresh.nativeFee) / 1e6).toFixed(2)} TRX. Start again to see it. Nothing was sent.`);
  if (fresh.min < BigInt(rec.expected)) throw new Error(`Now ${show(fresh.min)} would arrive, less than ${show(BigInt(rec.expected))}. Start again to see it. Nothing was sent.`);
  const spender = hexOfTron(R.TRON_MESH_OFT);
  const allowance = BigInt(`0x${(await NE.tronConstant(R.TRON_USDT_B58, `0xdd62ed3e${hexOfTron(await NE.tronBody(owner))}${spender}`, owner)).out.slice(0, 64) || '0'}`);
  const res = await tronResources(owner);
  const approving = allowance < amount;
  const need = fresh.nativeFee + (approving ? res.burn(R.TRON_ENERGY.approve, 350n) : 0n) + res.burn(R.TRON_ENERGY.send, 800n, !approving);
  if (res.trx < need) throw new Error(`Your wallet on Tron has ${(Number(res.trx) / 1e6).toFixed(2)} TRX. Sending needs about ${(Number(need) / 1e6).toFixed(2)}: the LayerZero fee and the energy${approving ? ' of an approval and the send' : ''}. Nothing was sent.`);
  const steps = approving ? 2 : 1;
  if (approving) {
    const approve = (v) => W.build_approve_call(`0x${spender.slice(24)}`, v.toString());
    // Tether's USDT on Tron refuses to change an allowance that isn't zero, as on Ethereum: then it is set to zero first.
    if (allowance > 0n && await NE.tronConstant(R.TRON_USDT_B58, approve(amount), owner).then(() => false, () => true)) {
      await tronSend({ owner, contract: R.TRON_USDT_B58, data: approve(0n), energyFee: res.energyFee, say, title: 'Clear the approval on Tron', detail: `first, clear the ${show(allowance)} USDT left approved for the Legacy Mesh.` });
    }
    await tronSend({ owner, contract: R.TRON_USDT_B58, data: approve(amount), energyFee: res.energyFee, say, title: 'Approve on Tron', detail: `step 1 of 2, approve: it lets the Legacy Mesh take ${show(amount)} USDT. Nothing moves yet.` });
  }
  const data = W.build_mesh_in_send_call(rec.owner, amount.toString(), fresh.min.toString(), fresh.hop2Fee.toString(), fresh.nativeFee.toString(), `0x${hexOfTron(await NE.tronBody(owner)).slice(24)}`);
  const txid = await tronSend({
    owner, contract: R.TRON_MESH_OFT_B58, data, callValue: fresh.nativeFee, energyFee: res.energyFee, say, title: 'Legacy Mesh from Tron',
    detail: `step ${steps} of ${steps}, send ${show(amount)} USDT to your Polygon wallet ${short(rec.owner)}, through the Legacy Mesh and USDT0's bridge, with ${(Number(fresh.nativeFee) / 1e6).toFixed(2)} TRX for both hops.`,
  });
  save({ hash: `0x${txid}`, from: owner, from_word: `0x${hexOfTron(await NE.tronBody(owner))}`, min: fresh.min.toString(), sent_at: now(), state: 'sent', text: 'Sent. Waiting for LayerZero to see it…' });
}

// 20 bytes as a 32-byte word's hex, no 0x; or a hex address with Tron's 41 prefix, likewise.
function hexOfTron(x) {
  const h = typeof x === 'string' ? x.replace(/^41/, '') : Array.from(x, (b) => b.toString(16).padStart(2, '0')).join('');
  return h.padStart(64, '0');
}

const meshInFollowing = new Set();

// Hop 1 on Scan by the Tron transaction, the composer, then hop 2 to Polygon; a stuck one is asked again every 20 seconds.
function followMeshIn(id) {
  if (meshInFollowing.has(id)) return;
  meshInFollowing.add(id);
  const step = async () => {
    let rec = loadInbound()[id];
    if (!rec.hash || ['delivered', 'refunded'].includes(rec.state)) {
      meshInFollowing.delete(id);
      return;
    }
    try {
      const src = R.SOURCES.find((t) => t.id === rec.source);
      // A Solana send that never landed before its blockhash expired sent nothing: it is forgotten, and the card offers it again.
      if (src.meshIn.chain === 'sol' && !rec.sent_landed) {
        const [status] = (await NE.solanaRpc('getSignatureStatuses', [[rec.hash], { searchTransactionHistory: true }])).value;
        if (status && !status.err && ['confirmed', 'finalized'].includes(status.confirmationStatus)) {
          rec = { ...rec, sent_landed: true };
          saveInbound(rec);
        }
        else if (status?.err || (!status && !(await NE.solanaRpc('isBlockhashValid', [rec.sent_blockhash, { commitment: 'confirmed' }])).value)) {
          saveInbound({ ...rec, hash: null, sent_blockhash: null, state: 'start', text: status?.err ? `Your transaction failed on Solana (${JSON.stringify(status.err)}), so nothing was sent. Send again.` : 'Your transaction expired before it landed on Solana, so nothing was sent. Send again.' });
          meshInFollowing.delete(id);
          if (ui.inbound === id) render();
          return;
        }
      }
      const st = await R.meshInState(rec, src, legDeps());
      const text = st.state === 'delivered' ? `Arrived: ${show(BigInt(rec.min ?? rec.expected))} USDT0 in your Polygon wallet.` : st.text;
      if (st.state !== rec.state || text !== rec.text || (st.guid && st.guid !== rec.guid)) {
        saveInbound({ ...rec, state: st.state, text, guid: st.guid ?? rec.guid ?? null, stuck: st.stuck ?? null, dest_tx: st.destTx ?? rec.dest_tx ?? null, ...(st.hop1 && !rec.hop1_at ? { hop1_at: now() } : {}), ...(st.state === 'delivered' ? { amount_out: rec.min ?? rec.expected, delivered_at: now() } : {}) });
        if (ui.inbound === id) render();
      }
      if (['delivered', 'refunded'].includes(st.state)) {
        meshInFollowing.delete(id);
        return;
      }
    } catch (e) {
      log('warn', `following the Legacy Mesh: ${e.message}`);
    }
    setTimeout(step, rec.state === 'stuck' ? 20000 : 10000);
  };
  step();
}

// A held way in: back to the sender on Tron, or hop 2 to Polygon again, from the connected wallet on Arbitrum.
function meshInRescue(rec, src) {
  const status = h('p', { class: 'status', id: 'mesh-rescue-status' });
  const go = async (kind, button) => {
    button.disabled = true;
    try {
      if (!wallet) throw new Error('Connect a wallet first. Any wallet with a little ETH on Arbitrum can do this.');
      status.textContent = 'Checking what the composer holds…';
      const call = await R.meshInRescueCall(kind, rec, src, legDeps());
      const arb = readerFor(R.ARBITRUM);
      const eth = await arb.balance(wallet.address);
      if (eth <= call.extra) throw new Error(`Your wallet has ${(Number(eth) / 1e18).toFixed(6)} ETH on Arbitrum. It needs a little more than ${(Number(call.extra) / 1e18).toFixed(6)} for this and its gas.`);
      await arb.simulate({ from: wallet.address, ...call });
      status.textContent = `Waiting for ${wallet.name}, on Arbitrum…`;
      const what = kind === 'refund' ? { title: `Return it to ${src.name}`, detail: `Asks USDT0's composer on Arbitrum to send the USDT back through the Legacy Mesh to ${rec.from} on ${src.name}.` }
        : { title: 'Try hop 2 to Polygon again', detail: `Asks USDT0's composer on Arbitrum to send it on through USDT0's bridge to ${short(rec.owner)} on Polygon.` };
      const hash = await wallet.send(call, what);
      saveInbound({ ...loadInbound()[rec.id], [`${kind}_hash`]: hash, state: kind === 'refund' ? 'refunding' : 'verifying', text: kind === 'refund' ? `Going back to ${src.name}. Waiting for LayerZero to see it…` : 'Hop 2 sent again. Waiting for LayerZero to see it…' });
      followMeshIn(rec.id);
      status.textContent = '';
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
    render();
  };
  return h('div', { class: 'mesh-rescue' },
    h('button', { class: 'btn', id: 'mesh-refund', onclick: (e) => go('refund', e.currentTarget) }, `Return it to my wallet on ${src.name}`),
    rec.stuck?.retryable && h('button', { class: 'btn quiet', id: 'mesh-retry', onclick: (e) => go('retry', e.currentTarget) }, 'Try hop 2 to Polygon again'),
    status);
}

function meshInCard(rec) {
  const src = R.SOURCES.find((t) => t.id === rec.source);
  if (rec.hash) followMeshIn(rec.id);
  const status = h('p', { class: 'status', id: 'inbound-status' });
  const delivered = rec.state === 'delivered';
  const onSolana = src.meshIn.chain === 'sol';
  const canSign = onSolana ? !!wallet?.signSolana && !!wallet?.accounts?.solana : !!wallet?.signTron && !!wallet?.accounts?.tron;
  const needs = onSolana ? `about ${(Number(BigInt(rec.fee) + R.SOLANA_SEND_FEE + 1_000_000n) / 1e9).toFixed(3)} SOL for fees` : `about ${(Number(BigInt(rec.fee)) / 1e6 + 35).toFixed(0)} TRX for fees and energy`;
  const next = !rec.hash && `Send from your wallet on ${src.name} (needs ${needs})`;
  const run = async (button) => {
    button.disabled = true;
    try {
      await runMeshIn(rec.id, (text) => { status.textContent = text; });
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
    render();
  };
  return h('div', { class: 'card inbound', id: 'inbound' },
    h('h2', {}, `From ${R.label(src)}`),
    checklist(rec.created_at, [
      [`Send ${show(BigInt(rec.amount))} USDT on ${src.name} through the Legacy Mesh${onSolana ? '' : ', after an approval if needed'}`, !!rec.hash, rec.sent_at],
      ['Hop 1 reaches USDT0\'s composer on Arbitrum', !!rec.hop1_at || delivered, rec.hop1_at],
      ['Hop 2 delivers it to your Polygon wallet as USDT0', delivered, rec.delivered_at],
      !rec.direct && [`Swap to L-USDt, to ${short(rec.to)}`, false],
      ...thenSteps(rec),
    ].filter(Boolean)),
    h('p', { class: 'note' }, trustIn('mesh-in', rec.direct)),
    h('p', { class: delivered || rec.state === 'refunded' ? 'good inbound-state' : next ? 'note inbound-state' : ['problem', 'stuck'].includes(rec.state) ? 'warn inbound-state' : 'status spin inbound-state' }, rec.text),
    rec.hash && h('p', { class: 'note' }, 'Follow it on ', scanTx(rec.hash), '.'),
    rec.state === 'stuck' && meshInRescue(rec, src),
    next && [wallet && walletView(), !canSign && [
      h('p', { class: 'note' }, `${wallet ? `${wallet.name} shares no ${src.name} account. ` : ''}Connect a phone wallet that holds the USDT on ${src.name}, such as Trust Wallet, with a QR code. What arrives still goes to ${short(rec.owner)} on Polygon.`),
      h('button', { class: 'btn', id: 'connect-source-wallet', type: 'button', onclick: async () => { wallet = null; rememberWallet(null); await qrConnect(); render(); } }, `Connect your ${src.name} wallet with a QR code`),
    ], h('button', { class: 'btn', id: 'inbound-next', disabled: !canSign, onclick: (e) => run(e.currentTarget) }, next), status].flat(),
    delivered && !rec.direct && h('button', { class: 'btn', id: 'inbound-continue', onclick: () => continueInbound(rec) }, 'Swap it to L-USDt'),
    delivered && thenButton(rec),
    inboundCloseButton(rec));
}

// The onward leg's quotes for what the form would deliver, fetched a moment after the form settles, so typing doesn't flood anyone.
function quoteLegSoon(t, amount, recipient) {
  // The wallet is part of it: NEAR Intents needs its address for a refund, so connecting one quotes again.
  const key = `${t.id}|${amount}|${recipient}|${wallet?.address ?? ''}`;
  if (onward.leg?.key === key || onward.pending === key) return;
  clearTimeout(onward.timer);
  onward.timer = setTimeout(async () => {
    onward.pending = key;
    try {
      // A dry quote creates nothing, so before a wallet is connected an EVM recipient, or else a stand-in, is the refund address.
      const refundTo = wallet?.address ?? (t.format === 'evm' ? recipient : R.REFUND_STAND_IN);
      const got = await R.quoteLeg(t, amount, recipient, refundTo, legDeps());
      onward.leg = { key, ...got };
    } catch (e) {
      onward.leg = { key, options: [], errors: [e.message] };
    } finally {
      onward.pending = null;
    }
    if (form.el.isConnected) updateForm();
  }, 700);
}

// POL in dollars, from NEAR Intents' price list, to a tenth of a cent when it is under a cent, as a gas drop usually is.
const usd = (wei) => (onward.polUsd ? R.usdText((Number(wei) / 1e18) * onward.polUsd) : '');
// A custodial route shows in red, which the list's own note explains, so it needs no word for it.
const legLine = (o, extra = '') => h('span', { class: R.CUSTODIAL.has(o.route) ? 'custodial' : '', title: R.CUSTODIAL.has(o.route) ? 'Custodial: an operator holds the funds in flight' : '' }, `${legText(o)}${extra}`);
// Why NEAR Intents didn't quote, in a few words, from the route errors; null if it wasn't asked or isn't offered here. Its own
// "minimum swap amount is $100" reads as its minimum now; ours, "Too little for NEAR Intents: at least 1.83 USDT", as that least.
const DOLLAR_TOKENS = new Set(['USDT', 'USDT0', 'USDC']);
// EUR/USD as this order gets it: dollars paid or received for each EURC, after everything taken from the amount (gas paid
// beside it isn't). `usd` in `usdDecimals`, `eur` in EURC's 6.
function eurRate(usd, usdDecimals, eur) {
  if (!usd || !eur || usd <= 0n || eur <= 0n) return null;
  return Number(usd) / 10 ** usdDecimals / (Number(eur) / 1e6);
}
const rateRow = (r) => r && h('div', { id: 'eur-rate' }, h('dt', {}, 'Effective rate'), h('dd', {}, `1 EURC = ${r.toFixed(4)} USD`));
// Why Relay in one hop isn't offered, from the quote's errors, or null if it wasn't asked.
const relayBusy = (q) => q.errors.includes(RL.BUSY);
function relayRefusal(errors = []) {
  if (errors.includes(RL.BUSY)) return 'busy: too many quotes from here, asking again in a minute';
  const e = errors.find((x) => /^Relay/.test(x));
  return e ? e.replace(/^Relay:\s*/, '').replace(/\.$/, '').replace(/^\w/, (c) => c.toLowerCase()) : null;
}

function nearRefusal(errors = [], token = '') {
  const e = errors.find((x) => /^(Too little for )?NEAR Intents/.test(x));
  if (!e) return null;
  const min = /minimum swap amount is \$?([\d.,]+)/i.exec(e);
  // In dollars at its own price for the token, which can be a little under $1: then the same number of a dollar token falls short.
  if (min) return `its minimum now: $${min[1]} at its own price${DOLLAR_TOKENS.has(token) ? `, so a little more than ${min[1]} ${token}` : ''}`;
  const least = /^Too little for NEAR Intents: (at least .+)$/.exec(e);
  if (least) return least[1];
  return e.replace(/^NEAR Intents:\s*/, '').replace(/\.$/, '').replace(/^\w/, (c) => c.toLowerCase());
}

// What an estimate made for a stand-in address can't know of the taker's own, only where the route's quote reads the address.
// NEAR Intents' moves whatever the address, so it says only that.
const estimateNote = (o, t) => (o.route === 'eurc' ? `Until you enter your address. The route on ${o.dest} depends on whether that wallet holds ETH there.`
  : o.route === 'mesh' && t.chain === 'sol' ? 'Until you enter your address. A wallet with no USDT account yet adds about 0.002 SOL of rent to the fee.'
    : ['oneclick', 'relay', 'relay-in', 'relay-dep-in'].includes(o.route) ? 'Quote moves with the market.' : '');
const legText = (o) => `${R.ROUTE_NAMES[o.route]}${o.secs ? `, about ${duration(o.secs)}` : ''}${o.feeWei > 0n ? `, ${pol(o.feeWei)} fee${usd(o.feeWei)}` : ''}${o.feeText ? `, ${o.feeText}` : ''}${o.kept ? (o.kept.units < 10000n ? `, keeps under 0.01 ${o.kept.token}` : `, keeps about ${R.cents(o.kept.units, 6)} ${o.kept.token}`) : o.route === 'eurc' || o.route === 'cctp' || o.route === 'cctp-in' ? `, Circle keeps up to ${show(o.cctpFee)} USDC` : ''}${o.gasless ? `, gasless on ${o.dest} through CoW` : ''}`;

function fail(e) {
  // Closing a dialog to stop is the person's own choice, not a failure.
  if (e?.closedByUser) return;
  log('error', e);
  const banner = $('banner');
  banner.textContent = (e?.message ?? String(e)).split('api-key=')[0];
  banner.hidden = false;
  clearTimeout(fail.timer);
  fail.timer = setTimeout(() => { banner.hidden = true; }, 15000);
}

// ---- Connections ----
function endpoints() {
  esplora = (settings.esplora ?? NETWORK.esplora).filter(Boolean).map((u) => new Esplora(u));
  polygon = new Polygon([settings.polygon || NETWORK.polygon[0], ...(NETWORK.polygonFallbacks ?? [])]);
}

// The second Polygon source, which a claim waits on to agree. An empty setting means none. Its fallbacks are the same, in the
// other order, and it never uses the endpoint the first is on, so the two stay independent.
let second = null;
function secondPolygon() {
  const url = settings.polygon2 ?? NETWORK.polygon[1];
  if (!url) return null;
  if (second?.urls[0] !== url) second = new Polygon([url, ...[...(NETWORK.polygonFallbacks ?? [])].reverse()], () => polygon.url);
  return second;
}

function startRelays() {
  relays?.close();
  relays = new Relays(settings.relays ?? NETWORK.relays, onEvent);
  relays.subscribe('offers', { kinds: [OFFER_KIND], since: now() - 3600 });
  for (const s of Object.values(loadSwaps())) watch(s);
  engine.relays = relays;
}

function watch(s) {
  if (FINISHED.includes(s.state)) return;
  relays.subscribe(`swap-${s.id.slice(0, 12)}`, { kinds: [WRAP_KIND], '#p': [s.nostr.public], since: now() - 300 });
}

function onEvent(event) {
  const text = JSON.stringify(event);
  if (event.kind === OFFER_KIND) {
    const got = JSON.parse(W.read_offer(text, NETWORK.name, BigInt(now())));
    if (!got) {
      const trade = JSON.parse(W.read_trade_offer(text, NETWORK.name, BigInt(now())));
      const known = trade && tradeOffers.get(trade.maker);
      if (trade && (!known || known.created_at <= trade.created_at)) tradeOffers.set(trade.maker, trade);
      return;
    }
    const known = offers.get(got.maker);
    // Checked when it arrives, and again by the book, so a maker that stops publishing drops off an open page too.
    got.expires_at = Number(event.tags.find((t) => t[0] === 'expiration')?.[1] ?? 0);
    if (!known || known.created_at <= got.created_at) offers.set(got.maker, got);
    // Messages carry the time, so a clock far from a maker's would get them refused.
    if (Math.abs(now() - got.created_at) > 3600 * 24) return;
    updateForm();
    return;
  }
  if (event.kind !== WRAP_KIND) return;
  const to = event.tags.find((t) => t[0] === 'p')?.[1];
  const talking = negotiations.get(to);
  if (talking) {
    const got = JSON.parse(W.unwrap_message(talking.nostr.secret, text, NETWORK.name, BigInt(now())));
    if (got) talking.onMessage(got);
    return;
  }
  const s = Object.values(loadSwaps()).find((x) => x.nostr.public === to && !FINISHED.includes(x.state));
  if (!s) return;
  const got = JSON.parse(W.unwrap_message(s.nostr.secret, text, NETWORK.name, BigInt(now())));
  if (got) withSwap(s.id, (fresh) => engine.onMessage(fresh, got)).catch(fail);
}

// ---- The makers book ----
const CHAINS = { L2P: ['liquid', 'polygon'], P2L: ['polygon', 'liquid'] };
const pairOf = (o, direction) => o.offer.pairs.find((p) => p.from === CHAINS[direction][0] && p.to === CHAINS[direction][1]);
// An offer for another escrow, token or chain can't be filled here: the terms would be refused, so it isn't shown either.
const ourChain = (o) => {
  const p = o.offer.chains?.polygon;
  return p && p.chain_id === NETWORK.chainId && p.escrow.toLowerCase() === NETWORK.escrow.toLowerCase() && p.token.toLowerCase() === NETWORK.token.toLowerCase();
};
const liveOffers = (direction) => [...offers.values()]
  .filter((o) => o.expires_at > now() && ourChain(o) && pairOf(o, direction)?.prices.length)
  .sort((a, b) => tiersOf(a, direction)[0].bps - tiersOf(b, direction)[0].bps);
const tiersOf = (o, direction) => pairOf(o, direction).prices.map((t) => ({ up_to: BigInt(t.up_to), bps: t.bps }));
const available = (o, direction) => BigInt(pairOf(o, direction).available);

// Saved with the settings, so they outlast this visit.
const favorites = () => new Set(settings.favorites ?? []);

function toggleFavorite(maker) {
  const set = favorites();
  if (!set.delete(maker)) set.add(maker);
  settings.favorites = [...set];
  saveSettings(settings);
  updateForm();
}

function setOnlyFavorites(on) {
  settings.onlyFavorites = on;
  saveSettings(settings);
  updateForm();
}

// On unless the taker turned it off, because a new visitor has no favorites and fake offers cost nothing to publish. With nobody
// vetted on this network yet, it would hide every offer, so it is off until someone is.
const onlyVetted = () => anyVetted(NETWORK.name) && settings.onlyVetted !== false;

function setOnlyVetted(on) {
  settings.onlyVetted = on;
  saveSettings(settings);
  updateForm();
}

// The makers an order can use. Hidden ones aren't offered anything.
const shownOffers = (direction) => {
  const fav = favorites();
  const list = liveOffers(direction);
  return list
    .filter((o) => (!settings.onlyFavorites || fav.has(o.maker)) && (!onlyVetted() || vettedMaker(NETWORK.name, o.maker)))
    .sort((a, b) => Number(fav.has(b.maker)) - Number(fav.has(a.maker)));
};

// Mainnet's cap on one swap. An order can still be split across makers, each within it.
const capped = (units) => (NETWORK.maxSwapUnits && units > NETWORK.maxSwapUnits ? NETWORK.maxSwapUnits : units);

const overCap = (terms) => !!NETWORK.maxSwapUnits && (BigInt(terms.polygon_amount) > NETWORK.maxSwapUnits || BigInt(terms.liquid_amount) > NETWORK.maxSwapUnits * 100n);

const planMakers = () => shownOffers(ui.direction).map((o) => ({
  maker: o.maker, tiers: tiersOf(o, ui.direction), min: BigInt(pairOf(o, ui.direction).min), max: capped(BigInt(pairOf(o, ui.direction).max)), available: available(o, ui.direction),
}));

function currentPlan(send) {
  return planOrder(send ?? 0n, planMakers(), ui.selected, settings.maxSpreadBps ?? NETWORK.maxSpreadBps, favorites());
}

// The smallest and largest orders the shown makers can fill, at two places when that still fills, or else exact.
// `ownWallet`: P→L from Polygon is also capped at the USDT0 the connected wallet holds there. From another chain it isn't: what
// arrives there comes from elsewhere.
function currentLimits(ownWallet = true) {
  const limits = sendLimits(planMakers(), ui.selected, settings.maxSpreadBps ?? NETWORK.maxSpreadBps, favorites());
  if (!limits) return null;
  const whole = (send) => {
    const plan = currentPlan(send);
    return plan.fills.length > 0 && plan.unfilled === 0n;
  };
  const min = sizeUp(limits.min);
  const max = sizeDown(limits.max);
  const out = { min: whole(min) ? min : limits.min, max: whole(max) ? max : limits.max };
  // P→L can't send more than the connected wallet holds.
  const holds = ownWallet && ui.direction === 'P2L' && wallet && walletUsdt.address === wallet.address ? walletUsdt.units : null;
  if (holds !== null && holds < out.max) {
    // In whole cents too, so it reads like the rest: the most the wallet holds that still fills.
    const cents = sizeDown(holds);
    return { ...out, max: cents >= out.min && whole(cents) ? cents : holds, capped: true };
  }
  return out;
}

// The connected wallet's USDT0 and POL, read now and then for the P→L form's largest amount.
const walletUsdt = { address: null, units: null, wei: null, at: 0 };

function refreshWalletUsdt() {
  if (!wallet || (walletUsdt.address === wallet.address && Date.now() - walletUsdt.at < 15_000)) return;
  const address = wallet.address;
  walletUsdt.at = Date.now();
  Promise.all([polygon.tokenBalance(NETWORK.token, address), polygon.balance(address)]).then(([units, wei]) => {
    const changed = walletUsdt.address !== address || walletUsdt.units !== units || walletUsdt.wei !== wei;
    Object.assign(walletUsdt, { address, units, wei });
    if (!changed || wallet?.address !== address) return;
    for (const el of document.querySelectorAll('.wallet-balances')) el.textContent = balancesText();
    updateForm();
  }).catch(() => {});
}

const pol = (wei) => `${(Number(wei) / 1e18).toFixed(4)} POL`;
// A POL fee or gas cost, with dollars in brackets where POL's price is known; `pol` alone for balances.
const polFee = (wei) => `${pol(wei)}${usd(wei)}`;
// What a leg's send needs in POL beyond the bridge's fee, for its own gas and an approval: checked before the swap and again at the send.
const LEG_GAS_WEI = 200000000000000000n;

// The connected wallet's USDT0 and POL, once read.
function balancesText() {
  if (!wallet || walletUsdt.address !== wallet.address || walletUsdt.units === null) return '';
  return ` · ${show(walletUsdt.units)} ${NETWORK.tokenName} · ${pol(walletUsdt.wei)}`;
}

function setAmount(send) {
  ui.amount = ui.trade ? tradeAmountText(ui.trade, send) : show(send).replaceAll(',', '');
  amountInput.value = ui.amount;
  updateForm();
}

// Change what's on screen only if it differs, so a selection, a hover or a tap in progress isn't disturbed.
function setText(el, text, title) {
  if (el.textContent !== text) el.textContent = text;
  if (title !== undefined && el.title !== title) el.title = title;
}

// Rebuild a part of the form only when what it shows has changed.
function slot(el, key, build) {
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  el.replaceChildren(...[build()].flat().filter(Boolean));
}

// The sizes this maker takes now: from its minimum up to the most it can pay for, which can be below its limit per swap.
function sizeRange(o, direction, tiers) {
  const pair = pairOf(o, direction);
  const largest = largestFor({ maker: o.maker, tiers, min: BigInt(pair.min), max: capped(BigInt(pair.max)), available: available(o, direction) });
  if (largest === null) return 'none now';
  return `≥${size(sizeUp(pair.min))}\n≤${size(sizeDown(largest))}`;
}

// What to show for one maker: with an order typed in, the price and size of that order, and otherwise what the maker quotes.
function bookCells(o, direction, send, fills) {
  // The maker's own offer: its tiers up to the largest swap it can pay now (its limit and its funds), whatever the taker's wallet
  // holds (the user's decision, 2026-11-30). The taker's balance caps the form's Max and the order, not the book.
  const all = tiersOf(o, direction);
  const pair = pairOf(o, direction);
  const most = largestFor({ maker: o.maker, tiers: all, min: BigInt(pair.min), max: capped(BigInt(pair.max)), available: available(o, direction) });
  const tiers = most === null ? all : all.filter((t, i) => i === 0 || all[i - 1].up_to < most);
  const ladder = tiers.map((t) => `up to ${size(sizeDown(t.up_to))}: ${price(t.bps)}`).join('\n');
  const max = BigInt(pairOf(o, direction).max);
  if (fills.length) {
    // Down to cents, as every amount the page promises: the fill can be a quoted amount, not one typed in whole cents. A fill under a
    // cent shows as one, not as nothing.
    const sent = fills.reduce((sum, f) => sum + f.send, 0n);
    return { rate: effectivePrice(fills).toFixed(4), ladder, size: size(sizeDown(sent) > 0n ? sizeDown(sent) : sizeUp(sent)) };
  }
  if (send && send > 0n) {
    // No more than the maker takes. (The amount given here is already what the wallet can pay: updateForm plans no more.)
    const reach = send < max ? send : max;
    return { rate: price(bpsAt(tiers, reach) ?? tiers[0].bps), ladder, size: '–' };
  }
  return {
    rate: tiers.length > 1 ? tiers.map((t, i) => (i ? `>${size(sizeDown(tiers[i - 1].up_to))}` : `≤${size(sizeDown(t.up_to))}`) + `: ${price(t.bps)}`).join('\n') : price(tiers[0].bps),
    ladder,
    size: sizeRange(o, direction, all),
  };
}

// The book stays on the page for the whole visit, and each update touches only the cells that changed.
const book = {
  rows: new Map(),
  title: h('h3'),
  headers: ['Maker', 'Price', 'Size'].map((t) => h('th', {}, t)),
  body: h('tbody'),
  empty: h('div', { class: 'empty' }),
  onlyVetted: h('input', { type: 'checkbox', id: 'only-vetted', onchange: (e) => setOnlyVetted(e.target.checked) }),
  onlyFavorites: h('input', { type: 'checkbox', id: 'only-favorites', onchange: (e) => setOnlyFavorites(e.target.checked) }),
  warning: h('p', { class: 'note', id: 'unvetted-warning' },
    'Anyone can publish an offer. A maker who never follows through can\'t take your funds, but it can hold them until the refund, for about 8 hours or more.'),
};
book.table = h('table', {}, h('thead', {}, h('tr', {}, book.headers)), book.body);
book.el = h('div', { class: 'book' }, book.title,
  h('div', { class: 'scroll' }, book.table, book.empty),
  h('div', { class: 'book-filters' },
    // Nobody is vetted on this network yet, so there is nothing to filter for.
    anyVetted(NETWORK.name) && h('label', { class: 'check' }, book.onlyVetted, 'Only vetted by SwapMarket'),
    h('label', { class: 'check' }, book.onlyFavorites, 'Only my favorites')),
  book.warning);

// The makers' book for an L-BTC pair, beside the swap makers' book and shown instead of it: the makers offering trades, their price
// now from Bitfinex's mid and their spread, and their limits.
const tradeBookEl = h('div', { class: 'book', id: 'trade-makers', hidden: true });
// A small balloon with `text` beside `el`: on hover, on keyboard focus, and on a tap, where there is no hover. Drawn over the
// page, so a scrolling table doesn't clip it. The same words are the element's label for screen readers.
function withBalloon(el, text) {
  let shown = null;
  let watch = null;
  const hide = () => { shown?.remove(); shown = null; clearInterval(watch); };
  const show = () => {
    if (shown) return;
    shown = h('div', { class: 'balloon', role: 'tooltip' }, text);
    document.body.append(shown);
    // The book is drawn again as the price moves, which takes the element away without a mouseleave: the balloon goes with it.
    watch = setInterval(() => { if (!el.isConnected) hide(); }, 300);
    const r = el.getBoundingClientRect();
    const w = shown.offsetWidth;
    shown.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2))}px`;
    shown.style.top = `${r.top - shown.offsetHeight - 8}px`;
  };
  el.tabIndex = 0;
  el.setAttribute('aria-label', text);
  el.addEventListener('mouseenter', show);
  el.addEventListener('mouseleave', hide);
  el.addEventListener('focus', show);
  el.addEventListener('blur', hide);
  el.addEventListener('click', (e) => { e.stopPropagation(); if (shown) hide(); else show(); });
  return el;
}

// Whether a maker is shown, and can be traded with: the taker's switches, as for swaps' makers.
const shownMaker = (maker) => (!settings.onlyFavorites || favorites().has(maker)) && (!onlyVetted() || vettedMaker(NETWORK.name, maker));

function updateTradeBook(side) {
  const all = tradeBook(side, ui.amount);
  const fav = favorites();
  // Favorites first, then the best price, as the swap book lists them.
  const rows = all.filter((r) => shownMaker(r.maker)).sort((a, b) => Number(fav.has(b.maker)) - Number(fav.has(a.maker)));
  const [gives, gets] = side === 'buy' ? ['L-USDt', 'L-BTC'] : ['L-BTC', 'L-USDt'];
  const amount = (u) => tradeAmountText(side, u);
  const usdt = (u) => `${(u / 100_000_000n).toLocaleString('en-US')}.${((u % 100_000_000n) / 1_000_000n).toString().padStart(2, '0')}`;
  const key = JSON.stringify([rows, [...fav], settings.onlyFavorites, onlyVetted()], (k, v) => (typeof v === 'bigint' ? v.toString() : v));
  if (tradeBookEl.dataset.key === key) return;
  tradeBookEl.dataset.key = key;
  tradeBookEl.replaceChildren(
    h('h3', {}, `Makers book: ${gives} → ${gets}`),
    rows.length ? h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {},
        h('th', { title: 'The maker\'s Nostr key' }, 'Maker'),
        h('th', { title: `L-USDt per BTC now, for ${ui.amount ? 'this amount' : 'the maker\'s smallest trade'}: Bitfinex's ${side === 'buy' ? 'ask' : 'bid'} walked for the size, ${side === 'buy' ? 'plus' : 'less'} the maker's spread, fixed when you accept` }, 'Price'),
        h('th', { title: `The smallest and largest trade, in ${gives}` }, 'Size'))),
      h('tbody', {}, rows.map((r) => h('tr', { class: r.chosen ? 'on' : '' },
        h('td', { class: 'mono', title: r.maker }, h('div', { class: 'maker-cell' },
          h('button', {
            class: `star${fav.has(r.maker) ? ' on' : ''}`, type: 'button', 'aria-pressed': String(fav.has(r.maker)),
            title: fav.has(r.maker) ? 'Remove from favorites' : 'Add to favorites', 'aria-label': `${fav.has(r.maker) ? 'Remove' : 'Add'} ${short(r.maker)} ${fav.has(r.maker) ? 'from' : 'to'} favorites`,
            onclick: (e) => { e.stopPropagation(); toggleFavorite(r.maker); },
          }, fav.has(r.maker) ? '★' : '☆'),
          h('span', {}, short(r.maker)),
          vettedMaker(NETWORK.name, r.maker) && h('span', { class: 'vetted', title: 'Vetted by SwapMarket', 'aria-label': 'Vetted by SwapMarket' }, '✓'),
          // Shown, not acted on: the taker decides, with its favorites (the user's decision, 2026-12-02).
          r.abandoned && withBalloon(h('span', { class: 'abandoned-note', role: 'img' }, '⚠'), `Didn't complete a trade of yours, on ${new Date(r.abandoned.at).toLocaleString()}`))),
        h('td', { class: 'rate', title: `${r.spread / 100}% ${side === 'buy' ? 'above Bitfinex\'s ask' : 'below Bitfinex\'s bid'}, walked for the size` }, r.price === null ? '…' : usdt(r.price)),
        h('td', { class: 'size' }, `${amount(r.min)} – ${amount(r.max)}`))))))
      : h('div', { class: 'empty' }, all.length ? 'The makers offering this are hidden by the switches below.' : 'No maker offers L-BTC trades now.'),
    // The same switches as the swap book's, and the same settings.
    h('div', { class: 'book-filters' },
      anyVetted(NETWORK.name) && h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'trade-only-vetted', checked: onlyVetted(), onchange: (e) => setOnlyVetted(e.target.checked) }), 'Only vetted by SwapMarket'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'trade-only-favorites', checked: !!settings.onlyFavorites, onchange: (e) => setOnlyFavorites(e.target.checked) }), 'Only my favorites')));
}

function newBookRow(maker) {
  const star = h('button', { class: 'star', onclick: (e) => { e.stopPropagation(); toggleFavorite(maker); } });
  const vetted = vettedMaker(NETWORK.name, maker);
  const row = { star, rate: h('td', { class: 'rate' }), size: h('td', { class: 'size' }) };
  row.el = h('tr', { onclick: () => { ui.selected = ui.selected === maker ? null : maker; updateForm(); } },
    h('td', { class: 'mono', title: maker },
      h('div', { class: 'maker-cell' }, star, h('span', {}, short(maker)),
        vetted && h('span', { class: 'vetted', title: 'Vetted by SwapMarket', 'aria-label': 'Vetted by SwapMarket' }, '✓'))),
    row.rate, row.size);
  return row;
}

const pageStarted = Date.now();
const LOOK_FOR_OFFERS_MS = 15000;

function updateBook(send) {
  const direction = ui.direction;
  const [from, to] = names[direction];
  const list = shownOffers(direction);
  const plan = currentPlan(send);
  const fav = favorites();
  const ordered = send && send > 0n;

  setText(book.title, `Makers book: ${from} → ${to}`);
  setText(book.headers[0], 'Maker', 'The maker\'s Nostr key');
  setText(book.headers[1], 'Price', ordered
    ? `What you pay per ${to} on this order, in ${from}`
    : `${from} you pay for each ${to} you receive`);
  setText(book.headers[2], ordered ? 'Your fill' : 'Size', ordered
    ? `How much of your order goes to this maker, in ${from}`
    : `The smallest and largest single swap, in ${from} and ${to} alike`);

  const seen = new Set();
  list.forEach((o, at) => {
    seen.add(o.maker);
    const row = book.rows.get(o.maker) ?? newBookRow(o.maker);
    book.rows.set(o.maker, row);
    const mine = plan.fills.filter((f) => f.maker === o.maker);
    const cells = bookCells(o, direction, send, mine);
    setText(row.rate, cells.rate, cells.ladder);
    setText(row.size, cells.size);
    row.el.classList.toggle('on', mine.length > 0);
    const on = fav.has(o.maker);
    setText(row.star, on ? '★' : '☆', on ? 'Remove from favorites' : 'Add to favorites');
    row.star.classList.toggle('on', on);
    row.star.setAttribute('aria-pressed', String(on));
    row.star.setAttribute('aria-label', `${on ? 'Remove' : 'Add'} ${short(o.maker)} ${on ? 'from' : 'to'} favorites`);
    if (book.body.children[at] !== row.el) book.body.insertBefore(row.el, book.body.children[at] ?? null);
  });
  for (const [maker, row] of book.rows) {
    if (!seen.has(maker)) {
      row.el.remove();
      book.rows.delete(maker);
    }
  }

  book.table.hidden = !list.length;
  book.empty.hidden = !!list.length;
  if (!list.length) {
    const hidden = liveOffers(direction).length;
    // Offers take a moment to arrive, so don't say there are none until they have had time to.
    const looking = !hidden && (!relays?.connected() || Date.now() - pageStarted < LOOK_FOR_OFFERS_MS);
    book.empty.classList.toggle('spin', looking);
    setText(book.empty, hidden
      ? `No maker you chose to see is offering this direction right now. ${hidden} hidden by the switches below.`
      : looking ? (relays?.connected() ? 'Looking for makers…' : 'Connecting to Nostr relays…') : 'No maker is offering this direction right now.');
  }
  book.onlyVetted.checked = onlyVetted();
  book.onlyFavorites.checked = !!settings.onlyFavorites;
  book.warning.hidden = onlyVetted();
}

// ---- Wallet ----
// With a wallet in this browser, the main button connects it. A wallet on a phone is then one more button away: WalletConnect's
// QR code. A phone gets its own list of wallets instead, since it can't scan its own screen.
const offerQr = () => !wallet && extensionWallets().length > 0 && !matchMedia('(pointer: coarse)').matches;

async function qrConnect() {
  if (connecting) return;
  connecting = true;
  try {
    useWallet(await walletConnect(), { kind: 'walletconnect' });
  } catch (e) {
    fail(e);
  } finally {
    connecting = false;
  }
}

const qrButton = () => offerQr() && h('button', { class: 'btn quiet walletconnect-qr', type: 'button', onclick: () => qrConnect() }, 'Or connect a phone wallet with a QR code');

// `evm`: for a route that never touches Polygon, the wallet named as what it is there.
function walletView({ evm = false } = {}) {
  if (wallet) {
    refreshWalletUsdt();
    return h('p', { class: 'note' }, `${evm ? 'Wallet' : 'Polygon'}: ${wallet.name} ${short(wallet.address)}`, h('span', { class: 'wallet-balances' }, balancesText()), ' ',
      h('a', { href: '#', onclick: (e) => { e.preventDefault(); wallet = null; rememberWallet(null); render(); } }, 'disconnect'));
  }
  return [h('button', { class: 'btn quiet connect-wallet', onclick: connectWallet }, evm ? 'Connect an EVM wallet' : 'Connect a Polygon wallet'), qrButton()];
}

// A wallet saying no is the person's answer, so it isn't a reason to open another one.
const refusedByUser = (e) => e?.code === 4001 || /reject|denied|declin|cancel/i.test(e?.message ?? '');

// While a wallet has a transaction to approve, the page says so plainly and stays on top: an approval waits in the wallet's own
// window or app, and with WalletConnect on another device, where it is easy to miss.
function watched(w, phone) {
  // While the wallet has something to approve, say so, and let the taker stop waiting. `what`, if given, says which prompt this is
  // and what it does: { title, detail }.
  const waiting = async (what, ask, kind) => {
    // A wallet that never answers would hold this swap's steps for ever, its checks included. An EVM wallet sends what it is
    // asked to itself, so after stopping, approving in the wallet still sends it. The page reads the chain, and carries on.
    let stop;
    const stopped = new Promise((_, reject) => { stop = () => reject(new Error(`Stopped waiting for ${w.name}. If you approve it there later, it is still ${kind === 'signature' ? 'signed' : 'sent'}, and this page will see it.`)); });
    const note = h('div', { id: 'wallet-wait', role: 'alertdialog', 'aria-live': 'assertive' },
      h('div', { class: 'spinner' }),
      h('strong', {}, what?.title ? `${what.title}, in ${w.name}` : `Approve in ${w.name}`),
      what?.detail && h('p', { class: 'wallet-what' }, what.detail),
      h('p', {}, phone
        ? `The request is waiting in ${w.name} on your phone. Open the app to approve it. Nothing happens on this page until you do.`
        : `${w.name} has a ${kind} for you to approve, in its own window. If you don't see it, open ${w.name} from the browser's toolbar.`),
      h('button', { class: 'btn quiet', id: 'wallet-stop', onclick: () => stop() }, 'Stop waiting'));
    document.body.append(note);
    // It sits over the bottom of the screen: the page gets that much room at its foot, and the line saying what this step does is
    // brought up above it.
    document.documentElement.style.setProperty('--wallet-wait', `${note.offsetHeight + 16}px`);
    // A frame later, once the room is laid out: scrolled by exactly what the overlay hides of it. (scrollIntoView ignores the room.)
    requestAnimationFrame(() => {
      const line = [...document.querySelectorAll('p.status')].filter((e) => e.textContent.trim()).at(-1);
      const hidden = line ? line.getBoundingClientRect().bottom - note.getBoundingClientRect().top + 12 : 0;
      if (hidden > 0) window.scrollBy(0, hidden);
    });
    try {
      return await Promise.race([ask(), stopped]);
    } finally {
      note.remove();
      document.documentElement.style.removeProperty('--wallet-wait');
    }
  };
  return {
    ...w,
    send: (call, what) => waiting(what, () => w.send(call), 'transaction'),
    signTypedData: (typed, chain, what) => waiting(what, () => w.signTypedData(typed, chain), 'signature'),
    signSolana: w.signSolana && ((tx, what) => waiting(what, () => w.signSolana(tx), 'transaction')),
    signTron: w.signTron && ((tx, what) => waiting(what, () => w.signTron(tx), 'transaction')),
  };
}

function useWallet(got, remember) {
  wallet = watched(got, remember?.kind === 'walletconnect');
  rememberWallet(remember);
  render();
}

// Wallets in this browser. If none is here or none will connect, WalletConnect's code, which a phone also gets as a link.
let connecting = false;

async function connectWallet() {
  if (connecting) return;
  connecting = true;
  try {
    for (const w of extensionWallets()) {
      try {
        useWallet(await connectExtension(w), { kind: 'extension', name: w.name });
        return;
      } catch (e) {
        console.warn('wallet connect', w.name, e?.message ?? e);
        if (refusedByUser(e)) {
          fail(new Error(`${w.name} declined the connection.`));
          return;
        }
      }
    }
    useWallet(await walletConnect(), { kind: 'walletconnect' });
  } catch (e) {
    fail(e);
  } finally {
    connecting = false;
  }
}

function rememberWallet(which) {
  settings.lastWallet = which;
  saveSettings(settings);
}

// Reconnect the wallet used last time, without a prompt, so reloading mid-swap doesn't ask again. If it doesn't trust this page any
// more, the buttons are still there. A wallet only ever signs when the taker presses something.
async function restoreWallet() {
  const last = settings.lastWallet;
  if (!last) return;
  try {
    let got = null;
    if (last.kind === 'walletconnect') {
      got = await restoreWalletConnect(settings.walletConnectProject || NETWORK.walletConnectProject);
    } else {
      // Extensions can register a little after the page loads.
      for (let tries = 0; tries < 30 && !got; tries++) {
        const w = extensionWallets().find((x) => x.name === last.name);
        if (w) got = await connectExtension(w, true);
        else await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (got && !wallet) {
      wallet = watched(got, last.kind === 'walletconnect');
      render();
    }
  } catch (e) {
    console.warn('reconnecting the wallet', e?.message ?? e);
  }
}

async function walletConnect() {
  // Open at once: the library is large and the relay takes a few seconds, so the code comes later.
  const title = h('h3', {}, 'Connecting to WalletConnect…');
  const box = h('div', { class: 'qr-wait', role: 'status', 'aria-label': 'Connecting to WalletConnect' }, h('div', { class: 'spinner' }));
  const dialog = h('dialog', {}, title, box,
    h('button', { class: 'btn quiet', onclick: () => dialog.close() }, 'Close'));
  document.body.append(dialog);
  dialog.showModal();
  // Closing the dialog ends this attempt. Otherwise it waited on for the phone, and every connect button, waiting for it,
  // did nothing until a reload. A phone that approves afterwards is ignored.
  const closed = new Promise((_, reject) => {
    dialog.addEventListener('close', () => reject(Object.assign(new Error('closed'), { closedByUser: true })), { once: true });
  });
  try {
    const { qrcode } = await import('../vendor/qrcode.js');
    return await Promise.race([closed, connectWalletConnect(settings.walletConnectProject || NETWORK.walletConnectProject, (uri) => {
      const qr = qrcode(0, 'L');
      qr.addData(uri);
      qr.make();
      title.textContent = 'Scan with your wallet';
      box.className = 'qr';
      box.removeAttribute('role');
      box.removeAttribute('aria-label');
      box.innerHTML = qr.createSvgTag({ cellSize: 3, margin: 2, scalable: true });
      markEnlargeable(box);
      // The same request for a wallet on this device, which can't scan its own screen.
      if (matchMedia('(pointer: coarse)').matches) {
        box.after(
          h('a', { class: 'btn quiet open-wc', href: uri }, 'Open in a wallet on this phone'),
          h('p', { class: 'note' }, 'Your phone only lists wallets that handle these links. If yours isn’t there, close this and open the page in the wallet’s own browser.'),
        );
      }
    })]);
  } finally {
    dialog.close();
    dialog.remove();
  }
}

// ---- Starting a swap ----
// The amount typed, kept for this tab only, so a reload doesn't lose it; closing the tab does.
const AMOUNT_KEY = `liq2any.amount.${NETWORK.name}`;
try { ui.amount = sessionStorage.getItem(AMOUNT_KEY) ?? ''; } catch { /* storage off: start empty */ }
function keepAmount() {
  try { if (ui.amount) sessionStorage.setItem(AMOUNT_KEY, ui.amount); else sessionStorage.removeItem(AMOUNT_KEY); } catch { /* storage off */ }
}
// These two stay the same elements across updates. New offers arrive every few seconds, and rebuilding an input could lose what
// was being typed into it at that moment.
const amountInput = h('input', {
  class: 'amount', inputMode: 'decimal', placeholder: '0', id: 'amount', autocomplete: 'off', value: ui.amount,
  oninput: (e) => { ui.amount = e.target.value; updateForm(); },
});
// Empties the amount, and shows only when there's something to empty.
const clearAmount = h('button', {
  class: 'clear-amount', id: 'clear-amount', type: 'button', title: 'Clear the amount', 'aria-label': 'Clear the amount', hidden: true,
  onclick: () => {
    ui.amount = '';
    amountInput.value = '';
    updateForm();
    amountInput.focus();
  },
}, '×');
// Your Liquid address, kept with this network's settings, so it survives a reload. It is your own address, not a secret.
ui.to = typeof settings.liquidTo === 'string' ? settings.liquidTo : '';
const toInput = h('input', {
  class: 'input', id: 'to', placeholder: NETWORK.addressHint, autocomplete: 'off', spellcheck: false, value: ui.to,
  oninput: (e) => { setLiquidTo(e.target.value); updateForm(); },
});
function setLiquidTo(value) {
  ui.to = value;
  settings.liquidTo = value.trim();
  saveSettings(settings);
}
// Where a deposit returns on its own chain, if NEAR Intents doesn't fill it.
const refundInput = h('input', {
  class: 'input', id: 'refund', autocomplete: 'off', spellcheck: false,
  oninput: (e) => { ui.refund = e.target.value; updateForm(); },
});
// L→P without a wallet: the Polygon address the USDT0 goes to (docs/design.md section 3.2.1).
const polygonToInput = h('input', {
  class: 'input', id: 'polygon-to', autocomplete: 'off', spellcheck: false, placeholder: '0x…',
  oninput: (e) => { ui.polygonTo = e.target.value; updateForm(); },
});
// Under it: while it is empty the main button connects a wallet, so the note just says so; once an address is typed that button
// quotes, and the note offers the connection instead. Changed in place, so typing in the field above is never interrupted.
const polygonToNote = h('small', { class: 'note' });
function setPolygonToNote(typed) {
  const mode = typed ? 'link' : 'text';
  if (polygonToNote.dataset.mode === mode) return;
  polygonToNote.dataset.mode = mode;
  const intro = 'No wallet needed: this page sends the claim itself, with the POL the maker sends for it. Or ';
  polygonToNote.replaceChildren(intro, typed
    ? h('a', { href: '#', id: 'connect-instead', onclick: (e) => { e.preventDefault(); connectWallet(); } }, 'connect a wallet')
    : 'connect a wallet', '.');
}
// Where an onward leg pays, on the chain picked.
const recipientInput = h('input', {
  class: 'input', id: 'recipient', autocomplete: 'off', spellcheck: false,
  oninput: (e) => { ui.recipient = e.target.value; updateForm(); },
});

// A plain down arrow, as swapmarket.github.io's direction button has.
// A camera, as the scan button's mark: a body with a lens.
function cameraIcon() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: '18', height: '18', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linejoin': 'round' })) svg.setAttribute(k, v);
  for (const [tag, attrs] of [['path', { d: 'M3 8h4l2-3h6l2 3h4v11H3z' }], ['circle', { cx: '12', cy: '13', r: '3.5' }]]) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.append(el);
  }
  return svg;
}

// The Liquid address field, with a button that fills it from a QR code where the device has a camera.
// An address field with a button that fills it from a QR code, where the device has a camera: every address the page asks for.
// The field's own input handler takes the scanned address, as if typed. Built once per field, so redraws keep it.
const scanButtons = new Map();
function withScan(input, title) {
  if (!scanButtons.has(input)) {
    scanButtons.set(input, h('button', {
      class: 'scan-btn', id: `scan-${input.id}`, type: 'button', title: 'Scan a QR code', 'aria-label': `${title} from a QR code`,
      onclick: async (e) => {
        e.preventDefault();
        const text = await scanQr(h, title);
        if (!text) return;
        input.value = addressIn(text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      },
    }, cameraIcon()));
  }
  return h('span', { class: 'with-scan' }, input, canScan() && scanButtons.get(input));
}
const toField = () => withScan(toInput, 'Scan a Liquid address');

function arrowDown() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', 'M8 15.5 15.5 8H11V.5H5V8H.5z');
  path.setAttribute('fill', 'currentColor');
  svg.append(path);
  return svg;
}

// Reversing keeps the token on the other side: what was received is now sent, and back, where that side can take it.
function flipDirection() {
  if (ui.trade) return setPair(currentPair().to, currentPair().from);
  pickToken('from', currentPair().to);
}

// The form stays on the page too, and updateForm changes only what differs.
const form = {
  title: h('h2', {}, 'Create Atomic Swap'),
  sub: h('p', { class: 'sub' }, 'Trustless and confidential. No server holds anything.'),
  receive: h('input', { class: 'amount', readOnly: true, placeholder: '0' }),
  fromCoin: h('span', { class: 'slot' }),
  toCoin: h('span', { class: 'slot' }),
  address: h('div'),
  wallet: h('div'),
  facts: h('div'),
  agree: h('div'),
  unfilled: h('div'),
  go: h('button', { class: 'btn', id: 'go', onclick: () => (ui.trade ? beginTrade() : form.connects ? connectWallet() : crossing() ? startCross() : sourceOf() !== R.HERE ? startInbound() : form.direct ? startDirect() : startQuote()) }),
  connects: true,
  qr: h('button', { class: 'btn quiet walletconnect-qr', type: 'button', hidden: true, onclick: () => qrConnect() }, 'Or connect a phone wallet with a QR code'),
  limits: null,
  sendMin: h('button', { class: 'send-limit', id: 'send-min', type: 'button', onclick: () => { if (form.limits) setAmount(form.limits.min); } }),
  sendMax: h('button', { class: 'send-limit', id: 'send-max', type: 'button', onclick: () => { if (form.limits) setAmount(form.limits.max); } }),
};
// From another chain, what the wallet holds there, and Max to send all of it.
form.held = h('div', { class: 'send-links', id: 'source-held', hidden: true });
form.minLabel = h('span', {}, 'Send Min:');
form.maxLabel = h('span', {}, 'Max:');
form.links = h('div', { class: 'send-links' }, form.minLabel, form.sendMin, form.maxLabel, form.sendMax);

// With no maker, a route's own least (routes.js legMin, inboundMin), read once per token and kept: undefined while read, null where
// none is known.
const routeMins = new Map();
function routeMinOf(key, read) {
  if (!routeMins.has(key)) {
    routeMins.set(key, undefined);
    read().then((v) => routeMins.set(key, v), () => routeMins.set(key, null)).then(() => form.el.isConnected && updateForm());
  }
  return routeMins.get(key);
}
// What one unit of a source arrives as on Polygon, from a quote of 1,000 of it, asked at most once a minute: for limits in that token
// before an amount is typed. Near the sizes Max is about, since a route's fixed fees weigh less on more. { out, in } of that quote,
// or undefined until it answers.
const sourceRates = new Map();
function sourceRateOf(src) {
  const c = sourceRates.get(src.id);
  if (!c || (!c.reading && Date.now() - c.at > 60_000)) {
    const entry = { value: c?.value, at: Date.now(), reading: true };
    sourceRates.set(src.id, entry);
    const amount = 1_000_000_000n;
    R.quoteInbound(src, amount.toString(), R.STAND_IN.evm, R.STAND_IN[src.format] ?? null, legDeps())
      .then((q) => { const best = q.options[0]; if (best) entry.value = { out: best.out, in: amount }; }, () => {})
      .finally(() => { entry.reading = false; entry.at = Date.now(); if (form.el.isConnected) updateForm(); });
  }
  return sourceRates.get(src.id).value;
}
// Settings opens over whatever is showing, from the gear on the swap form or on a swap's card.
const gear = () => h('button', { class: 'gear', type: 'button', title: 'Settings', 'aria-label': 'Settings', onclick: () => settingsDialog() }, '⚙');

form.el = h('div', { class: 'card' },
  gear(),
  form.title,
  form.sub,
  form.links, form.held,
  h('div', { class: 'row' }, form.fromCoin, amountInput, clearAmount),
  h('button', { class: 'flip', title: 'Swap direction', 'aria-label': 'Swap direction', onclick: flipDirection }, arrowDown()),
  h('div', { class: 'row to' }, form.toCoin, form.receive),
  form.address, form.wallet, form.facts, form.agree, form.unfilled, form.go, form.qr);

function updateForm() {
  keepAmount();
  if (!form.el.isConnected) return;
  const line = $('hero-line');
  if (line && line.textContent !== heroLine()) line.textContent = heroLine();
  // Only the cross form keeps a quote dimmed while estimating; the others draw theirs anew.
  if (ui.trade || !crossing()) {
    form.facts.classList.remove('stale');
    form.agree.classList.remove('stale');
    form.factsPair = null;
  }
  if (ui.trade) return updateTradeForm();
  if (crossing()) return updateCrossForm();
  // From another chain: the amount is in that token, and the swap starts from the USDT0 quoted to arrive in the Polygon wallet.
  const src = sourceOf();
  const inbound = src !== R.HERE;
  // EURC and USDC are 6 decimals; only NEAR Intents' list says otherwise for a few (Stellar's USDC, 7).
  const srcAmount = inbound ? unitsIn(ui.amount, src.oneclick?.decimals ?? 6) : null;
  const ownRefund = inbound ? ownAddressOn(src) : '';
  const refundTo = inbound ? ui.refund.trim() || ownRefund : '';
  const refundProblem = inbound && refundTo ? R.addressProblem(src, refundTo, W.polygon_address_problem) : '';
  const refundQuote = refundTo || (inbound ? R.STAND_IN[src.format] ?? '' : '');
  if (inbound && srcAmount > 0n && refundQuote && !refundProblem) quoteInboundSoon(src, srcAmount, refundQuote);
  const inQuote = inbound && onward.inbound?.key === `${src.id}|${srcAmount}|${refundQuote}|${wallet?.address ?? R.STAND_IN.evm}` ? onward.inbound : null;
  // The route in chosen from the alternatives, or the first, the cheapest.
  const inBest = inQuote?.options.find((o) => o.route === ui.inRoute) ?? inQuote?.options[0];
  // Only NEAR Intents refunds to an address on the source chain; a route without custody stays in the taker's own wallet.
  const needsRefund = inbound && !!src.oneclick && (!inBest || DEPOSIT_ROUTES.has(inBest.route));
  // A route the wallet sends needs gas on the source's chain: said before anything is asked of the wallet.
  const chainOfSrc = inbound ? sourceChain(src) : null;
  const gas = inBest && !DEPOSIT_ROUTES.has(inBest.route) && chainOfSrc ? gasOf(src, () => form.el.isConnected && updateForm()) : undefined;
  const gasNeed = gas && gasNeeded(inBest.route, gas, inBest.nativeFee ?? 0n);
  const gasShort = gas && gas.wei < gasNeed ? { need: gasNeed, have: gas.wei } : null;
  const send = inbound ? (inBest?.out ?? 0n) : units(ui.amount);
  const t = onward.ready && ui.direction === 'L2P' ? R.target(ui.target) : R.HERE;
  const onwards = t !== R.HERE;
  // No Liquid step: the way in alone, to the Polygon wallet, or the way out alone, from it. No maker, no book, no Liquid address.
  const noLiquid = onward.ready && !!settings.noLiquid;
  const direct = noLiquid && (ui.direction === 'P2L' ? inbound : onwards);
  const [from, to] = noLiquid && ui.direction === 'L2P' ? ['USDT0', R.label(t)] : noLiquid ? [R.label(src), 'USDT0']
    : onwards ? ['L-USDt', R.label(t)] : inbound ? [R.label(src), 'L-USDt'] : names[ui.direction];
  // From Polygon, the order is planned, priced and shown in the book only as far as the wallet can pay; more than that can't start.
  const fromPolygon = (!inbound && ui.direction === 'P2L') || (direct && ui.direction === 'L2P');
  const holdsPolygon = fromPolygon && wallet && walletUsdt.address === wallet.address ? walletUsdt.units : null;
  const planned = holdsPolygon !== null && send > holdsPolygon ? holdsPolygon : send;
  const plan = currentPlan(direct ? 0n : planned);
  const hasAmount = inbound ? srcAmount > 0n : send && send > 0n;
  const filled = hasAmount && (direct ? (ui.direction === 'L2P' || !!inBest) : plan.fills.length > 0);
  const legAmount = direct ? planned : plan.receive;
  const needsAddress = ui.direction === 'P2L' && !direct;
  const toProblem = needsAddress && ui.to.trim() ? W.address_problem(ui.to) : '';
  // The connected wallet's own address on the target's chain: its EVM one, or the Solana or Tron account its session shared.
  const ownDefault = onwards ? ownAddressOn(t) : '';
  const recipient = ui.recipient.trim() || ownDefault;
  const recipientProblem = onwards && recipient ? R.addressProblem(t, recipient, W.polygon_address_problem) : '';
  // With no address yet on a chain the wallet isn't on, a stand-in shows an estimate. The swap still waits for a real address.
  const standIn = onwards && !recipient ? (R.STAND_IN[t.format] ?? '') : '';
  const quoteTo = recipient || standIn;
  if (onwards && filled && quoteTo && !recipientProblem) quoteLegSoon(t, legAmount, quoteTo);
  const legKey = `${t.id}|${legAmount}|${quoteTo}|${wallet?.address ?? ''}`;
  const leg = onwards && onward.leg?.key === legKey ? onward.leg : null;
  // The route chosen from the alternatives, or the first, the cheapest.
  const best = leg?.options.find((o) => o.route === ui.route) ?? leg?.options[0];
  // The step on from Polygon is sent by this wallet, which pays the bridge's fee in POL; the maker's POL covers only the claim. So a
  // wallet short of it is told before the swap, not after (the user's decision, 2026-12-01). Routes that take their cut from the amount
  // need none.
  const legPolNeed = onwards && best?.feeWei > 0n ? best.feeWei + LEG_GAS_WEI : 0n;
  const polShort = legPolNeed && wallet && walletUsdt.address === wallet.address && walletUsdt.wei !== null && walletUsdt.wei < legPolNeed ? legPolNeed : 0n;
  const legReady = !onwards || !!best;
  // No more than the wallet holds: on Polygon for an atomic swap, or on the other chain when the wallet itself sends from there. A
  // deposit address can be paid from anywhere, so NEAR Intents' route isn't held to it.
  const heldUnits = inbound ? heldOf(src, () => form.el.isConnected && updateForm()) : undefined;
  const overHeld = inbound ? heldUnits !== undefined && srcAmount > heldUnits && inBest && !DEPOSIT_ROUTES.has(inBest.route)
    : holdsPolygon !== null && send > holdsPolygon;
  // L→P to Polygon itself needs no wallet: an address is enough, and the page sends the claim itself.
  const walletless = ui.direction === 'L2P' && !onwards && !wallet && !noLiquid;
  const polygonTo = walletless ? ui.polygonTo.trim() : '';
  const polygonToProblem = polygonTo ? W.polygon_address_problem(polygonTo) : '';
  // When no route can quote this (an amount under a route's minimum, say), saying why comes before asking for a wallet.
  const refused = (inbound && inQuote && !inBest) || (onwards && leg && !best);
  form.connects = !wallet && !polygonTo && !refused;
  form.direct = direct;
  setText(form.title, noLiquid ? (ui.direction === 'L2P' ? 'Send from Polygon' : 'Bring to Polygon') : 'Create Atomic Swap');
  // With no Liquid leg, nothing here is the atomic swap: the subtitle and the hero below the form are about that, so they step aside.
  setText(form.sub, noLiquid ? 'No swap with Liquid: a bridge leg alone, through the route shown.' : 'Trustless and confidential. No server holds anything.');
  for (const el of document.querySelectorAll('.hero')) el.hidden = noLiquid;
  // The footer's claim of no custodian holds only while no custodial route is chosen on the form.
  setTrustClaim((inBest && R.CUSTODIAL.has(inBest.route)) || (best && R.CUSTODIAL.has(best.route)));
  // NEAR Intents' deposit, when the wallet holds the token there and can sign on that chain: one press gets the address and sends.
  const walletPays = inbound && DEPOSIT_ROUTES.has(inBest?.route) && heldUnits !== undefined && srcAmount > 0n && heldUnits >= srcAmount
    && (src.format === 'evm' ? !!sourceChain(src) : !!(src.format === 'solana' ? wallet?.signSolana : src.format === 'tron' ? wallet?.signTron : null));
  form.walletPays = walletPays;
  // A custodial way in: its terms shown, and ticked, before anything starts, as the onward card asks for its own.
  const custodialIn = inbound && R.CUSTODIAL.has(inBest?.route);
  const agreeKey = custodialIn ? `${src.id}|${inBest.route}` : '';
  const agreed = !custodialIn || formAgreed.has(agreeKey);
  slot(form.agree, `${agreeKey}|${noLiquid}`, () => custodialIn && [
    h('p', { class: 'warn custodial-box' }, trustIn(inBest.route === 'relay-in' ? 'relay-in' : 'inbound', noLiquid)),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'form-agree', checked: formAgreed.has(agreeKey), onchange: (e) => { if (e.target.checked) formAgreed.add(agreeKey); else formAgreed.delete(agreeKey); updateForm(); } }), ' I have read this'),
  ]);
  book.el.hidden = noLiquid;
  tradeBookEl.hidden = true;
  setPolygonToNote(!!polygonTo);
  const ready = form.connects || (agreed && !overHeld && !gasShort && !polShort && !polygonToProblem && filled && (!noLiquid || direct) && (!needsAddress || (ui.to.trim() && !toProblem)) && (!onwards || (recipient && !recipientProblem && legReady))
    && (!inbound || (inBest && (!needsRefund || (refundTo && !refundProblem)))));
  // From another EVM chain the one wallet sends there and receives on Polygon; from elsewhere it only receives on Polygon.
  const label = form.connects ? (inbound && src.format === 'evm' && src.chain !== 'pol' ? 'Connect an EVM wallet' : 'Connect a Polygon wallet')
    : noLiquid && !direct ? (ui.direction === 'L2P' ? 'Choose what you receive' : 'Choose what you send')
    : !hasAmount ? 'Enter an amount'
    : polygonToProblem ? polygonToProblem.replace(/\.$/, '')
    // What the wallet lacks of the token itself first: without it, its gas is beside the point.
    : overHeld ? (inbound ? `This wallet holds ${R.cents(heldUnits, 6)} ${src.token} on ${src.name}` : `This wallet holds ${R.cents(holdsPolygon, 6)} ${NETWORK.tokenName}`)
    : gasShort ? `Needs about ${nativeText(gasShort.need, chainOfSrc.symbol)} on ${chainOfSrc.name} for gas`
    : polShort ? `Needs about ${(Number(polShort) / 1e18).toFixed(2)} POL in this wallet for the step to ${t.name}`
    : inbound && inQuote && !inBest ? (inQuote.errors[0] ?? 'No route can quote this now').replace(/\.$/, '') : inbound && !inQuote ? 'Quoting the route in…'
      : !direct && !plan.fills.length ? 'No maker fits this amount' : needsAddress && !ui.to.trim() ? 'Enter a Liquid address' : toProblem ? toProblem.replace(/\.$/, '')
        : needsRefund && !refundTo ? `Enter your ${src.name} address, for a refund` : needsRefund && refundProblem ? refundProblem.replace(/\.$/, '')
          : !agreed ? 'Tick that you have read this' : inbound ? (DEPOSIT_ROUTES.has(inBest.route) ? (walletPays ? `Send ${unitsText(srcAmount, src.oneclick?.decimals ?? 6)} ${src.token} from this wallet` : 'Get a deposit address') : `Start from ${R.label(src)}`)
          : onwards && !recipient ? `Enter your ${t.name} address` : recipientProblem ? recipientProblem.replace(/\.$/, '') : onwards && !leg ? 'Quoting the route…' : onwards && !best ? `No route to ${R.label(t)} now`
      : direct ? `Send to ${R.label(t)}`
      : plan.fills.length > 1 ? `Get ${plan.fills.length} firm quotes` : 'Get a firm quote';

  clearAmount.hidden = !ui.amount;
  amountInput.setAttribute('aria-label', `You send, in ${from}`);
  form.receive.setAttribute('aria-label', `You receive, in ${to}`);
  // What arrives, rounded down to cents: after the onward leg when there is one. While a route is being quoted, it says so; when
  // none can quote, it stays empty and the button says why. A way in the wallet itself sends brings only what the wallet holds.
  const estimating = hasAmount && ((inbound && !inQuote) || (onwards && filled && !leg));
  const inArrives = inBest && overHeld ? (inBest.out * (heldUnits ?? 0n)) / srcAmount : inBest?.out;
  const received = estimating ? 'Estimating…' : !filled ? '' : direct && !onwards ? R.cents(inArrives, 6) : !onwards ? R.cents(plan.receive, 6) : best ? `${standIn && estimateNote(best, t) ? '≈ ' : ''}${R.cents(best.out, best.decimals)}` : '';
  if (form.receive.value !== received) form.receive.value = received;
  form.receive.classList.toggle('estimating', estimating);
  slot(form.fromCoin, `${currentPair().from}|${picks()}`, () => (picks() ? tokenButton('from') : coinPill(from)));
  refundInput.placeholder = ownRefund ? `${short(ownRefund)} (this wallet)` : inbound ? R.addressHint(src) : '';
  slot(form.toCoin, `${currentPair().to}|${picks()}`, () => (picks() ? tokenButton('to') : coinPill(to)));
  recipientInput.placeholder = ownDefault ? `${short(ownDefault)} (this wallet)` : onwards ? R.addressHint(t) : '';
  slot(form.address, `${needsAddress}|${onwards && t.id}|${!!ownDefault}|${inbound && src.id}|${!!ownRefund}|${needsRefund}|${walletless}`, () => (walletless ? [
    h('label', { class: 'field' }, h('span', {}, 'Your Polygon address, where the USDT0 goes'), withScan(polygonToInput, 'Scan a Polygon address')),
    polygonToNote,
  ] : needsAddress ? [
    h('label', { class: 'field' }, h('span', {}, 'Your Liquid address, confidential'), toField()),
    needsRefund && h('label', { class: 'field' }, h('span', {}, ownRefund ? `Your ${src.token} address on ${src.name}, for a refund, or leave it for this wallet` : `Your ${src.token} address on ${src.name}, where a refund would go`), withScan(refundInput, 'Scan a refund address')),
  ]
    : onwards && h('label', { class: 'field' }, h('span', {}, ownDefault ? `Your ${t.token} address on ${t.name}, or leave it for this wallet` : `Your ${t.token} address on ${t.name}`), withScan(recipientInput, 'Scan an address'),
      R.RECIPIENT_NOTE[t.format] && h('small', { class: 'note' }, R.RECIPIENT_NOTE[t.format]))));
  // The main button connects, so the form only needs this once there is a wallet to show.
  slot(form.wallet, `${wallet?.name}|${wallet?.address}`, () => wallet && walletView());
  const filledBy = filled && (plan.fills.length === 1 ? short(plan.fills[0].maker) : `${plan.fills.length} separate swaps`);
  const average = filled && effectivePrice(plan.fills).toFixed(4);
  const legKeyShown = leg ? `${leg.options.map((o) => `${o.route}${o.out}${o.feeWei}`).join()}|${leg.errors.join()}` : '';
  // NEAR Intents refusing while another route quotes: said in a quiet row, so it doesn't just vanish.
  const nearOut = leg?.options.length && !leg.options.some((o) => o.route === 'oneclick') ? nearRefusal(leg.errors, 'USDT0') : null;
  const nearIn = inQuote?.options.length && !inQuote.options.some((o) => o.route === 'oneclick') ? nearRefusal(inQuote.errors, src.token) : null;
  const refusedRow = (why) => why && h('div', { class: 'leg-other leg-refused' }, h('dt', {}, 'Or'), h('dd', {}, h('span', { class: 'custodial' }, 'NEAR Intents'), ` (${why})`));
  // EURC on one side: what each EURC costs or brings in dollars, all told.
  const eurShown = onwards && t.token === 'EURC' && best ? eurRate(direct ? legAmount : send - (plan.unfilled ?? 0n), 6, best.out)
    // From EURC: only the share of it the book fills, if it can't fill all that arrives.
    : inbound && src.token === 'EURC' && filled && srcAmount > 0n && inBest ? (direct ? eurRate(inBest.out, 6, srcAmount)
      : eurRate(plan.receive, 6, (srcAmount * (planned - (plan.unfilled ?? 0n))) / (planned || 1n))) : null;
  slot(form.facts, `${eurShown?.toFixed(4)}|${direct}|${filledBy}|${average}|${onwards}|${legKeyShown}|${!!standIn}|${best?.route}|${inQuote?.options.map((o) => `${o.route}${o.out}`).join()}|${inBest?.route}|${!!refundTo}|${nearIn}`, () => filled && h('dl', { class: 'facts' },
    !direct && h('div', {}, h('dt', {}, 'Filled by'), h('dd', {}, filledBy)),
    !direct && h('div', {}, h('dt', {}, 'Average price'), h('dd', {}, average)),
    onwards && !direct && h('div', {}, h('dt', {}, 'Atomic swap pays'), h('dd', {}, `${R.cents(plan.receive, 6)} USDT0 on Polygon`)),
    inBest && h('div', { id: 'inbound-leg' }, h('dt', {}, direct ? 'Route' : 'First'), h('dd', {}, legLine({ ...inBest, feeWei: 0n }, `: ${R.cents(inBest.out, 6)} USDT0 to your Polygon wallet`))),
    inQuote?.options.filter((o) => o !== inBest).map((o) => h('div', { class: 'leg-other' }, h('dt', {}, 'Or'), h('dd', {},
      h('button', { class: 'link route-pick', type: 'button', 'data-route': o.route, title: 'Use this route instead', onclick: () => { ui.inRoute = o.route; updateForm(); } }, legLine({ ...o, feeWei: 0n }, `: ${R.cents(o.out, 6)}`))))),
    refusedRow(nearIn),
    inBest && needsRefund && !refundTo && h('div', { class: 'leg-estimate' }, h('dt', {}, 'Estimate'), h('dd', {}, 'Until you enter your refund address.')),
    best && h('div', { id: 'leg-best' }, h('dt', {}, direct ? 'Route' : 'Then'), h('dd', {}, legLine(best))),
    leg?.options.filter((o) => o !== best).map((o) => h('div', { class: 'leg-other' }, h('dt', {}, 'Or'), h('dd', {},
      h('button', { class: 'link route-pick', type: 'button', 'data-route': o.route, title: 'Use this route instead', onclick: () => { ui.route = o.route; updateForm(); } }, legLine(o, `: ${R.cents(o.out, o.decimals)}`))))),
    refusedRow(nearOut),
    leg && !best && h('div', { class: 'leg-none' }, h('dt', {}, 'Route'), h('dd', {}, leg.errors[0] ?? 'None now')),
    // Only where the address can change the quote: elsewhere a stand-in gives exactly what the taker's own would.
    best && standIn && estimateNote(best, t) && h('div', { class: 'leg-estimate' }, h('dt', {}, 'Estimate'), h('dd', {}, estimateNote(best, t))),
    rateRow(eurShown)));
  const partial = filled && plan.unfilled > 0n;
  slot(form.unfilled, partial ? `${planned}|${plan.unfilled}` : '', () => partial && h('p', { class: 'warn', id: 'unfilled' }, `The book can fill ${show(planned - plan.unfilled)} of this right now. ${show(plan.unfilled)} would stay unswapped.`));
  refreshWalletUsdt();
  form.limits = currentLimits();
  // With no maker in it, no book limits: the route's own least, and what the wallet holds of what it sends, each where known.
  if (direct) {
    const known = ui.direction === 'L2P' ? routeMinOf(`out|${t.id}`, () => R.legMin(t)) : routeMinOf(`in|${src.id}`, () => R.inboundMin(src));
    // Where every route refused the amount and one named its least (NEAR Intents' does only that way), that is the Min.
    const quoted = ui.direction === 'L2P' ? leg : inQuote;
    const named = quoted && !quoted.options.length && quoted.mins?.length ? quoted.mins.reduce((a, b) => (b < a ? b : a)) : null;
    const min = named && (!known || named > known) ? named : known;
    // The exact balance, not rounded, so Max sends all of it. Before a wallet says what it holds, no Max: the cap on one swap is the
    // escrow's, and a leg with no Liquid step never reaches the escrow.
    const max = (ui.direction === 'L2P' ? holdsPolygon : heldUnits) ?? null;
    form.limits = min || max !== null ? { min: min ?? null, max, direct: true } : null;
  }
  // A way in, then the swap: the book's limits, which are in USDT0, in the token sent. USDT, USDT0 and USDC arrive at about one for
  // one; EURC at the route's quoted rate, once there is a quote. The least the way in itself takes raises the Min; what the wallet
  // holds there, once known, caps the Max.
  if (inbound && !direct && (src.oneclick?.decimals ?? 6) === 6) {
    const book = currentLimits(false);
    // Before an amount is typed, EURC's rate comes from a quote of 1,000 EURC.
    const rate = src.token !== 'EURC' ? null : inBest && srcAmount > 0n ? { out: inBest.out, in: srcAmount } : sourceRateOf(src);
    const inSrc = (v) => (src.token !== 'EURC' ? v : rate ? (v * rate.in) / rate.out : null);
    // A rate moves a little with the amount and the market, so a converted Max stays a tenth of a percent under it: what it fills in
    // then arrives within the book rather than just over it.
    const underMax = (v) => (src.token !== 'EURC' || v === null ? v : v - v / 1000n);
    const routeMin = routeMinOf(`in|${src.id}`, () => R.inboundMin(src));
    // Converted ones to whole cents: the Min up, the Max down.
    const cent = 10000n;
    const bookMin = book ? inSrc(book.min) : null;
    const min = [bookMin === null ? null : ((bookMin + cent - 1n) / cent) * cent, routeMin].filter((v) => v !== null && v !== undefined).reduce((a, b) => (b > a ? b : a), null);
    const bookMax = book && inSrc(book.max) !== null ? (underMax(inSrc(book.max)) / cent) * cent : null;
    const capped = bookMax !== null && heldUnits !== undefined && heldUnits < bookMax;
    const max = capped ? heldUnits : bookMax;
    form.limits = min !== null || max !== null ? { min, max, inbound: true, capped } : null;
  }
  form.links.hidden = !form.limits;
  form.minLabel.hidden = form.sendMin.hidden = !form.limits?.min;
  form.maxLabel.hidden = form.sendMax.hidden = form.limits?.max === null || form.limits?.max === undefined;
  // The balance line: of the token sent from another chain, or of USDT0 sent from Polygon with no Liquid step.
  const heldSrc = inbound ? src : direct ? R.HERE : null;
  const heldShown = inbound ? heldUnits : direct ? heldOf(R.HERE, () => form.el.isConnected && updateForm()) : undefined;
  // In the Send Min / Max line instead, when there is no maker.
  form.held.hidden = heldShown === undefined || direct;
  // Max: what the wallet holds there, but no more than the book can fill once it arrives as USDT0. USDT, USDT0 and USDC arrive at
  // about one for one, a little less after fees, so the book's largest fill caps them as it is; EURC at the route's quoted rate, once
  // there is a quote. With no Liquid step there is no book, so nothing but the wallet caps it.
  const bookMax = inbound && !direct ? currentLimits(false)?.max : undefined;
  const srcMax = bookMax === undefined ? undefined : src.token !== 'EURC' ? bookMax : inBest && srcAmount > 0n ? (bookMax * srcAmount) / inBest.out : undefined;
  // Down to whole cents when capped, as the book's own Max is.
  const fill = heldShown !== undefined && srcMax !== undefined && srcMax < heldShown ? (srcMax / 10000n) * 10000n : heldShown;
  const heldName = heldSrc === R.HERE ? 'Polygon' : heldSrc?.name;
  const heldToken = heldSrc === R.HERE ? NETWORK.tokenName : heldSrc?.token;
  slot(form.held, `${heldSrc?.id ?? 'here'}|${heldShown}|${fill}`, () => heldShown !== undefined && [
    h('span', {}, `In this wallet on ${heldName}: ${R.cents(heldShown, 6)} ${heldToken}`),
    heldShown > 0n && h('button', {
      class: 'send-limit', id: 'send-held', type: 'button',
      title: fill < heldShown ? `The most the makers shown below can fill, of the ${heldToken} this wallet holds on ${heldName}` : `Send all the ${heldToken} this wallet holds on ${heldName}`,
      onclick: () => { ui.amount = unitsText(fill, 6).replaceAll(',', ''); amountInput.value = ui.amount; updateForm(); },
    }, 'Max'),
  ]);
  if (form.limits?.direct) {
    if (form.limits.min) setText(form.sendMin, limitText(form.limits.min), 'The least the routes without custody take');
    if (form.limits.max !== null) setText(form.sendMax, limitText(form.limits.max), `All the ${ui.direction === 'L2P' ? NETWORK.tokenName : src.token} this wallet holds${ui.direction === 'L2P' ? '' : ` on ${src.name}`}`);
  } else if (form.limits?.inbound) {
    if (form.limits.min !== null) setText(form.sendMin, limitText(form.limits.min), `The smallest order the makers shown below can fill, in ${src.token}, and no less than the route in takes`);
    if (form.limits.max !== null) setText(form.sendMax, limitText(form.limits.max), form.limits.capped ? `All the ${src.token} this wallet holds on ${src.name}. The makers shown below could fill more.` : `The largest order the makers shown below can fill, in ${src.token}.${wallet ? '' : ' Connect a wallet to cap it at what you hold.'}`);
  } else if (form.limits) {
    setText(form.sendMin, limitText(form.limits.min), 'The smallest order the makers shown below can fill');
    setText(form.sendMax, limitText(form.limits.max), form.limits.capped
      ? `All the ${NETWORK.tokenName} this wallet holds. The makers shown below could fill more.`
      : ui.direction === 'P2L' && wallet ? 'The largest order the makers shown below can fill. This wallet holds at least that.'
        : ui.direction === 'P2L' ? 'The largest order the makers shown below can fill. Connect a wallet to cap it at what you hold.'
          : 'The largest order the makers shown below can fill. It doesn\'t check your Liquid balance.');
  }
  setText(form.go, label);
  form.go.disabled = !ready;
  form.qr.hidden = !offerQr();
  updateBook(planned);
}


// The form for L-BTC against L-USDt: the same card, priced live from Bitfinex's book at the best maker's spread. Starting gives a
// one-time address for the taker's coins; the trade's own card then takes the form's place (trade.js).
function updateTradeForm() {
  const side = ui.trade;
  const f = tradeForm(side, ui.amount);
  const toProblem = ui.to.trim() ? W.address_problem(ui.to) : '';
  form.connects = false;
  setText(form.title, 'Create Atomic Swap');
  setText(form.sub, 'A single Liquid transaction: confirms whole or not at all.');
  for (const el of document.querySelectorAll('.hero')) el.hidden = false;
  setTrustClaim(false);
  book.el.hidden = true;
  tradeBookEl.hidden = false;
  updateTradeBook(side);
  clearAmount.hidden = !ui.amount;
  amountInput.setAttribute('aria-label', `You send, in ${side === 'buy' ? 'L-USDt' : 'L-BTC'}`);
  form.receive.setAttribute('aria-label', `You receive, in ${side === 'buy' ? 'L-BTC' : 'L-USDt'}`);
  const received = f.getText ? `≈ ${f.getText}` : '';
  if (form.receive.value !== received) form.receive.value = received;
  form.receive.classList.remove('estimating');
  slot(form.fromCoin, `${currentPair().from}|${picks()}`, () => tokenButton('from'));
  slot(form.toCoin, `${currentPair().to}|${picks()}`, () => tokenButton('to'));
  slot(form.address, `trade|${side}`, () => h('label', { class: 'field' }, h('span', {}, `Your Liquid address, confidential: the ${side === 'buy' ? 'L-BTC' : 'L-USDt'} goes there, or a refund`), toField()));
  slot(form.wallet, '', () => null);
  slot(form.agree, '', () => null);
  slot(form.unfilled, '', () => null);
  // No line about Bitfinex's book: without it live no maker offers, and the makers' table says so (the user's decision).
  slot(form.facts, 'trade', () => null);
  form.limits = f.limits;
  form.held.hidden = true;
  form.links.hidden = !f.limits;
  form.minLabel.hidden = form.sendMin.hidden = form.maxLabel.hidden = form.sendMax.hidden = !f.limits;
  if (f.limits) {
    setText(form.sendMin, tradeAmountText(side, f.limits.min), 'The smallest trade the makers offer');
    setText(form.sendMax, tradeAmountText(side, f.limits.max), 'The largest trade the makers offer');
  }
  const label = f.problem ?? (!ui.to.trim() ? 'Enter a Liquid address' : toProblem ? toProblem.replace(/\.$/, '') : 'Start swap');
  setText(form.go, label);
  form.go.disabled = !!(f.problem || !ui.to.trim() || toProblem);
  form.qr.hidden = true;
}

// ---- Any to any (design section 6.8): straight through USDT0, two legs through the Polygon wallet, or NEAR Intents ----

const crossKey = (src, t, amount, recipient, refundTo) => `${src.id}|${t.id}|${amount}|${recipient}|${refundTo}|${wallet?.address ?? ''}`;
function quoteCrossSoon(src, t, amount, recipient, refundTo) {
  const key = crossKey(src, t, amount, recipient, refundTo);
  if (onward.cross?.key === key || onward.crossPending === key) return;
  clearTimeout(onward.crossTimer);
  onward.crossTimer = setTimeout(async () => {
    onward.crossPending = key;
    // Before a wallet is connected, a stand-in is the Polygon wallet of two legs: a dry quote creates nothing.
    const owner = wallet?.address ?? R.STAND_IN.evm;
    try {
      onward.cross = { key, ...(await X.quoteCross(src, t, amount, { owner, recipient, refundTo }, legDeps())) };
    } catch (e) {
      onward.cross = { key, options: [], errors: [e.message] };
    } finally {
      onward.crossPending = null;
    }
    if (form.el.isConnected) updateForm();
  }, 700);
}

// A route of any to any, in one line: two legs say both.
// The wallet's gas on the source chain, said once: "up to $X" after a route's own words about gas there, else in full.
const crossText = (o) => {
  const text = o.route === 'two'
    ? `Two legs through your Polygon wallet: ${legText({ ...o.first, feeWei: 0n, kept: undefined })}, then ${legText(o.then)}`
    : legText(o);
  if (o.srcGas?.usd == null) return text;
  const usd = o.srcGas.usd < 0.01 ? '$0.01' : `$${o.srcGas.usd.toFixed(2)}`;
  return text.endsWith(`gas on ${o.srcGas.name} only`) ? `${text}, up to ${usd}` : `${text}, gas on ${o.srcGas.name} up to ${usd}`;
};
const crossLine = (o, extra = '') => h('span', { class: X.isCustodial(o) ? 'custodial' : '', title: X.isCustodial(o) ? 'Custodial: an operator holds the funds in flight' : '' }, `${crossText(o)}${extra}`);

function crossState() {
  const src = R.SOURCES.find((t) => t.id === ui.source);
  const t = R.target(ui.cross);
  const amount = unitsIn(ui.amount, src.oneclick?.decimals ?? 6);
  const ownRecipient = ownAddressOn(t);
  const recipient = ui.recipient.trim() || ownRecipient;
  const recipientProblem = recipient ? R.addressProblem(t, recipient, W.polygon_address_problem) : '';
  const ownRefund = ownAddressOn(src);
  const refundTo = ui.refund.trim() || ownRefund;
  const refundProblem = refundTo ? R.addressProblem(src, refundTo, W.polygon_address_problem) : '';
  // Estimates before an address is entered, for a stand-in: a dry quote creates nothing.
  const quoteTo = recipient && !recipientProblem ? recipient : R.STAND_IN[t.format] ?? '';
  const quoteRefund = refundTo && !refundProblem ? refundTo : R.STAND_IN[src.format] ?? '';
  const q = onward.cross?.key === crossKey(src, t, amount, quoteTo, quoteRefund) ? onward.cross : null;
  const best = q?.options.find((o) => o.id === ui.crossRoute) ?? q?.options[0];
  return { src, t, amount, ownRecipient, recipient, recipientProblem, ownRefund, refundTo, refundProblem, quoteTo, quoteRefund, q, best };
}

function updateCrossForm() {
  const { src, t, amount, ownRecipient, recipient, recipientProblem, ownRefund, refundTo, refundProblem, quoteTo, quoteRefund, q, best } = crossState();
  const hasAmount = amount > 0n;
  if (hasAmount && quoteTo) quoteCrossSoon(src, t, amount, quoteTo, quoteRefund);
  // Relay busy: its quote asked again once it may answer, the rest kept as they are (the user's decision, 2026-12-23).
  if (q && relayBusy(q) && !onward.relayRetry) {
    onward.relayRetry = setTimeout(() => {
      onward.relayRetry = null;
      if (onward.cross === q) onward.cross = null;
      if (form.el.isConnected) updateForm();
    }, RL.BUSY_MS + 1000);
  }
  const custodial = !!best && X.isCustodial(best);
  const needsRefund = DEPOSIT_ROUTES.has(best?.route);
  // Straight and two legs are sent by this wallet on the source chain: no more than it holds, with gas there for the fee.
  const walletSends = !!best && !DEPOSIT_ROUTES.has(best.route);
  const heldUnits = heldOf(src, () => form.el.isConnected && updateForm());
  const overHeld = walletSends && heldUnits !== undefined && amount > heldUnits;
  const first = best?.route === 'two' ? best.first : best;
  const chain = sourceChain(src);
  const gas = walletSends && chain ? gasOf(src, () => form.el.isConnected && updateForm()) : undefined;
  // A CoW order sold with a permit needs no gas; one after an approval needs it for the approval.
  const gasNeed = gas && (first.route === 'cow-same' && first.permit ? 0n : gasNeeded(first.route === 'straight' ? 'usdt0-in' : first.route, gas, first.nativeFee ?? 0n));
  const gasShort = gas && gas.wei < gasNeed ? { need: gasNeed, have: gas.wei } : null;
  // Two legs: the second is sent from the Polygon wallet, which pays its bridge fee in POL. Told before the first starts.
  const polNeed = best?.route === 'two' && best.then.feeWei > 0n ? best.then.feeWei + LEG_GAS_WEI : 0n;
  const polShort = polNeed && wallet && walletUsdt.address === wallet.address && walletUsdt.wei !== null && walletUsdt.wei < polNeed ? polNeed : 0n;
  refreshWalletUsdt();
  const agreeKey = custodial ? `${src.id}|${t.id}|${best.id}` : '';
  const agreed = !custodial || formAgreed.has(agreeKey);
  // NEAR Intents needs no wallet: its deposit can be paid from any wallet or exchange, to the addresses typed in. The others are
  // sent from the wallet.
  form.connects = hasAmount && !wallet && !(q && !best) && !DEPOSIT_ROUTES.has(best?.route);
  form.direct = true;
  setText(form.title, 'Send across chains');
  setText(form.sub, 'No swap with Liquid: from one chain to another, through the route shown.');
  for (const el of document.querySelectorAll('.hero')) el.hidden = true;
  setTrustClaim(custodial);
  book.el.hidden = true;
  tradeBookEl.hidden = true;
  clearAmount.hidden = !ui.amount;
  amountInput.setAttribute('aria-label', `You send, in ${R.label(src)}`);
  form.receive.setAttribute('aria-label', `You receive, in ${R.label(t)}`);
  const estimating = hasAmount && !q;
  const received = estimating ? 'Estimating…' : best && hasAmount ? `${!recipient || recipientProblem ? '≈ ' : ''}${R.cents(best.out, best.decimals ?? 6)}` : '';
  if (form.receive.value !== received) form.receive.value = received;
  form.receive.classList.toggle('estimating', estimating);
  slot(form.fromCoin, `${currentPair().from}|${picks()}`, () => tokenButton('from'));
  slot(form.toCoin, `${currentPair().to}|${picks()}`, () => tokenButton('to'));
  recipientInput.placeholder = ownRecipient ? `${short(ownRecipient)} (this wallet)` : R.addressHint(t);
  refundInput.placeholder = ownRefund ? `${short(ownRefund)} (this wallet)` : R.addressHint(src);
  slot(form.address, `cross|${t.id}|${!!ownRecipient}|${src.id}|${!!ownRefund}|${needsRefund}`, () => [
    h('label', { class: 'field' }, h('span', {}, ownRecipient ? `Your ${t.token} address on ${t.name}, or leave it for this wallet` : `Your ${t.token} address on ${t.name}`), withScan(recipientInput, 'Scan an address'),
      R.RECIPIENT_NOTE[t.format] && h('small', { class: 'note' }, R.RECIPIENT_NOTE[t.format])),
    needsRefund && h('label', { class: 'field' }, h('span', {}, ownRefund ? `Your ${src.token} address on ${src.name}, for a refund, or leave it for this wallet` : `Your ${src.token} address on ${src.name}, where a refund would go`), withScan(refundInput, 'Scan a refund address')),
  ]);
  slot(form.wallet, `${wallet?.name}|${wallet?.address}`, () => wallet && walletView());
  // While a new amount is estimated, the last quote for this pair stays, dimmed, rather than the form shrinking and growing back;
  // the button waits for the new one.
  const stale = hasAmount && !q && form.factsPair === `${src.id}|${t.id}`;
  form.facts.classList.toggle('stale', stale);
  form.agree.classList.toggle('stale', stale);
  if (!stale) slot(form.agree, agreeKey, () => custodial && [
    h('p', { class: 'warn custodial-box' }, best.route === 'two' ? [best.first, best.then].filter((o) => R.CUSTODIAL.has(o.route)).map((o) => trustIn(o.route, true)).join(' ') : R.TRUST[best.route]),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'form-agree', checked: formAgreed.has(agreeKey), onchange: (e) => { if (e.target.checked) formAgreed.add(agreeKey); else formAgreed.delete(agreeKey); updateForm(); } }), ' I have read this'),
  ]);
  slot(form.unfilled, '', () => null);
  const near = q?.options.length && !q.options.some((o) => o.route === 'oneclick-cross') ? nearRefusal(q.errors, src.token) : null;
  // Before an amount, the routes this pair has, by name, a custodial one in red; the figures come with the amount.
  const kinds = X.crossRoutes(src, t, onward);
  const eurShown = !best || !hasAmount || (src.token === 'EURC') === (t.token === 'EURC') ? null
    : src.token === 'EURC' ? eurRate(best.out, best.decimals ?? 6, amount) : eurRate(amount, src.oneclick?.decimals ?? 6, best.out);
  // Only the amount entered is quoted (the user's decision, 2026-12-23): before one, the routes by name.
  const relayLine = q && !q.options.some((o) => o.route === 'relay-cross') && kinds.includes('relay-cross') ? relayRefusal(q.errors) : null;
  if (!stale) form.factsPair = hasAmount && q ? `${src.id}|${t.id}` : null;
  if (!stale) slot(form.facts, `cross|${eurShown?.toFixed(4)}|${hasAmount}|${kinds.join()}|${q?.options.map((o) => `${o.id}${o.out}`).join()}|${best?.id}|${near}|${relayLine}|${q?.errors.join()}`, () => (!hasAmount ? h('dl', { class: 'facts', id: 'cross-routes' },
    !kinds.length ? h('div', { class: 'leg-none' }, h('dt', {}, 'Route'), h('dd', {}, `None from ${R.label(src)} to ${R.label(t)} now`))
      : h('div', { class: 'leg-other' }, h('dt', {}, 'Routes'), h('dd', {}, crossVia(src, t))))
    : q && h('dl', { class: 'facts' },
    best && h('div', { id: 'cross-best' }, h('dt', {}, 'Route'), h('dd', {}, crossLine(best))),
    // A custodial route's terms are in the box above the tick instead.
    best && ['cow-same', 'straight', 'cctp-straight', 'cctp-standard', 'base-bridge', 'base-withdraw'].includes(best.route) && h('div', { class: 'leg-trust' }, h('dt', {}, 'Trusts'), h('dd', {}, R.TRUST[best.route])),
    best?.route === 'two' && [
      h('div', { class: 'leg-trust' }, h('dt', {}, 'First'), h('dd', {}, trustIn(best.first.route, true))),
      h('div', { class: 'leg-trust' }, h('dt', {}, 'Then'), h('dd', {}, R.TRUST[best.then.route])),
    ],
    q.options.filter((o) => o !== best).map((o) => h('div', { class: 'leg-other' }, h('dt', {}, 'Or'), h('dd', {},
      h('button', { class: 'link route-pick', type: 'button', 'data-route': o.id, title: 'Use this route instead', onclick: () => { ui.crossRoute = o.id; updateForm(); } }, crossLine(o, `: ${R.cents(o.out, o.decimals ?? 6)}`))))),
    near && h('div', { class: 'leg-other leg-refused' }, h('dt', {}, 'Or'), h('dd', {}, h('span', { class: 'custodial' }, 'NEAR Intents'), ` (${near})`)),
    relayLine && h('div', { class: 'leg-other leg-refused', id: 'relay-refused' }, h('dt', {}, 'Or'), h('dd', {}, h('span', { class: 'custodial' }, 'Relay'), ` (${relayLine})`)),
    !best && h('div', { class: 'leg-none' }, h('dt', {}, 'Route'), h('dd', {}, q.errors[0] ?? 'None now')),
    rateRow(eurShown))));
  // What the wallet holds there, with Max; no book, so no other limit.
  form.limits = null;
  form.links.hidden = true;
  form.held.hidden = heldUnits === undefined;
  slot(form.held, `cross|${src.id}|${heldUnits}`, () => heldUnits !== undefined && [
    h('span', {}, `In this wallet on ${src.name}: ${R.cents(heldUnits, 6)} ${src.token}`),
    heldUnits > 0n && h('button', { class: 'send-limit', id: 'send-held', type: 'button', title: `Send all the ${src.token} this wallet holds on ${src.name}`,
      onclick: () => { ui.amount = unitsText(heldUnits, 6).replaceAll(',', ''); amountInput.value = ui.amount; updateForm(); } }, 'Max'),
  ]);
  const ready = form.connects || (hasAmount && !!best && !!recipient && !recipientProblem && (!needsRefund || (refundTo && !refundProblem)) && !overHeld && !gasShort && !polShort && agreed);
  const label = form.connects ? (src.format === 'evm' ? 'Connect an EVM wallet' : 'Connect a Polygon wallet')
    : !hasAmount ? 'Enter an amount'
    : !q ? 'Quoting the routes…'
    : !best ? (q.errors[0] ?? 'No route can quote this now').replace(/\.$/, '')
    : overHeld ? `This wallet holds ${R.cents(heldUnits, 6)} ${src.token} on ${src.name}`
    : gasShort ? `Needs about ${nativeText(gasShort.need, chain.symbol)} on ${chain.name} for gas`
    : polShort ? `Needs about ${(Number(polShort) / 1e18).toFixed(2)} POL in this wallet for the step to ${t.name}`
    : !recipient ? `Enter your ${t.name} address` : recipientProblem ? recipientProblem.replace(/\.$/, '')
    : needsRefund && !refundTo ? `Enter your ${src.name} address, for a refund` : needsRefund && refundProblem ? refundProblem.replace(/\.$/, '')
    : !agreed ? 'Tick that you have read this'
    : DEPOSIT_ROUTES.has(best.route) ? 'Get a deposit address' : `Send to ${R.label(t)}`;
  setText(form.go, label);
  form.go.disabled = !ready;
  form.qr.hidden = true;
}

const newId = () => JSON.parse(W.new_nostr_key()).secret.slice(0, 16);

async function startCross() {
  const { src, t, amount, recipient, refundTo, best } = crossState();
  if (!best || (!wallet && !DEPOSIT_ROUTES.has(best.route))) return;
  try {
    const dest = { target: t.id, recipient };
    let rec;
    if (best.route === 'straight') {
      rec = {
        id: newId(), route: 'usdt0-in', source: src.id, amount: amount.toString(), owner: wallet.address, to: '', direct: true, dest,
        expected: best.out.toString(), fee: best.nativeFee.toString(), created_at: now(), state: 'start',
        text: `Ready: send it straight to ${short(recipient)} on ${t.name} through USDT0's bridge.`,
      };
    } else if (best.route === 'cow-same') {
      rec = {
        id: newId(), route: 'cow-same', source: src.id, amount: amount.toString(), owner: wallet.address, to: '', direct: true, dest,
        expected: best.out.toString(), created_at: now(), state: 'start',
        text: `Ready: swap it on ${src.name} through CoW Protocol, paid to ${short(recipient)}.`,
      };
    } else if (best.route === 'cctp-straight' || best.route === 'cctp-standard') {
      // Standard is the same transfer with another finality, so the same card.
      rec = {
        id: newId(), route: 'cctp-straight', source: src.id, amount: amount.toString(), owner: wallet.address, to: '', direct: true, dest,
        expected: best.out.toString(), usdc_quoted: best.usdc.toString(), cctp_fee: best.cctpFee.toString(), finality: best.finality, created_at: now(), state: 'start',
        text: src.cctpFrom.sell ? `Ready: first, sell the EURC for USDC through CoW on ${src.cctpFrom.chain.name}.`
          : src.cctpFrom.dex ? `Ready: first, swap it for USDC on ${src.cctpFrom.chain.name}.` : `Ready: send it to ${short(recipient)} on ${t.name} through Circle's CCTP.`,
      };
    } else if (best.route === 'base-bridge') {
      rec = {
        id: newId(), route: 'base-bridge', source: src.id, amount: amount.toString(), owner: wallet.address, to: '', direct: true, dest,
        expected: best.out.toString(), created_at: now(), state: 'start',
        text: `Ready: lock it in Base's bridge on Ethereum, for the same amount of USDT to ${short(recipient)} on Base.`,
      };
    } else if (best.route === 'base-withdraw') {
      rec = {
        id: newId(), route: 'base-withdraw', source: src.id, amount: amount.toString(), owner: wallet.address, to: '', direct: true, dest,
        expected: best.out.toString(), created_at: now(), state: 'start',
        text: `Ready: burn it on Base, for the same amount of USDT to ${short(recipient)} on Ethereum in about five days.`,
      };
    } else if (best.route === 'relay-cross') {
      // Relay's way in, with the target as its destination: the same deposit, paid out on the other chain.
      rec = {
        id: newId(), route: 'relay-in', source: src.id, amount: amount.toString(), owner: wallet.address, to: '', direct: true, dest,
        expected: best.out.toString(), created_at: now(), state: 'start',
        text: `Ready: deposit it with Relay from your wallet on ${src.name}, for ${R.label(t)} to ${short(recipient)}.`,
      };
    } else if (best.route === 'relay-dep-cross') {
      const req = RL.depositRequest({ originChainId: src.relay.chainId, originCurrency: src.relay.currency, destinationChainId: t.relay.chainId, destinationCurrency: t.relay.currency, amount: amount.toString(), user: refundTo, recipient, refundTo });
      // At most 1% under what the form showed, or nothing is shown to pay.
      const q = RL.checkDepositQuote(await RL.quoteDeposit(req), req, { minOut: best.out - best.out / 100n, addressOk: (a) => !R.addressProblem(src, a, W.polygon_address_problem) && ![wallet?.address, refundTo, recipient].includes(a) });
      const held = heldOf(src, () => {});
      const walletPays = !!wallet && held !== undefined && held >= amount && !!(src.format === 'solana' ? wallet.signSolana : wallet.signTron);
      rec = {
        id: newId(), route: 'relay-dep-cross', provider: 'relay', request_id: q.requestId, source: src.id, amount: amount.toString(), deposit: q.deposit,
        deadline: new Date(q.deadline * 1000).toISOString(), dest: { ...dest, decimals: t.relay.decimals }, expected: q.out.toString(), min_out: q.minOut.toString(),
        refund_to: refundTo, owner: wallet?.address ?? null, to: '', direct: true, created_at: now(), state: 'waiting', text: 'Waiting for your deposit…', auto_send: walletPays, by_wallet: walletPays,
      };
    } else if (best.route === 'two') {
      // The way in, as from the form, with the way on kept for when it arrives.
      onward.inbound = { key: 'cross', options: [best.first], errors: [] };
      ui.inRoute = best.first.route;
      form.direct = true;
      await startInbound();
      const started = loadInbound()[ui.inbound];
      if (started) saveInbound({ ...started, then: { ...dest, route: best.then.route, expected: best.out.toString() } });
      render();
      return;
    } else {
      const req = OC.request({ origin: src.oneclick.id, destination: t.oneclick.id, amount: amount.toString(), recipient, refundTo, dry: false });
      const resp = await OC.quote(req);
      // At most 1% under what the form showed, or nothing is shown to pay.
      const q = OC.checkQuote(resp, req, { minOut: best.out - best.out / 100n, ours: [wallet?.address, refundTo, recipient].filter(Boolean), depositOk: (a) => !!a && !R.addressProblem(src, a, W.polygon_address_problem) });
      const held = heldOf(src, () => {});
      const walletPays = !!wallet && held !== undefined && held >= amount
        && (src.format === 'evm' ? !!sourceChain(src) : !!(src.format === 'solana' ? wallet.signSolana : src.format === 'tron' ? wallet.signTron : null));
      rec = {
        id: newId(), source: src.id, amount: amount.toString(), deposit: q.depositAddress, deadline: q.deadline, dest: { ...dest, decimals: t.oneclick.decimals },
        expected: q.amountOut, min_out: q.minAmountOut, refund_to: refundTo, owner: wallet?.address ?? null, to: '', direct: true, response: resp, created_at: now(),
        state: 'waiting', text: 'Waiting for your deposit…', auto_send: walletPays, by_wallet: walletPays,
      };
    }
    saveInbound(rec);
    ui.inbound = rec.id;
    render();
  } catch (e) {
    fail(e);
  }
}

// Two legs (design section 6.8): the way on, on the card of the way in.
const thenSteps = (rec) => (rec.then ? [[`Then send it on to ${short(rec.then.recipient)} as ${R.label(R.target(rec.then.target))}, from your Polygon wallet`, false]] : []);
const thenButton = (rec) => rec.then && [
  h('p', { class: 'note' }, `Now send it on to ${R.label(R.target(rec.then.target))}. The route is quoted again, so you see what it pays before your wallet signs.`),
  h('button', { class: 'btn', id: 'inbound-then', onclick: () => continueOnward(rec) }, `Send it on to ${R.label(R.target(rec.then.target))}`),
];

// Two legs: the first arrived in the Polygon wallet, so the form takes the second, from that wallet, quoted afresh. The taker sees
// what it pays now and sends it, or not.
async function continueOnward(rec) {
  const held = await polygon.tokenBalance(NETWORK.token, rec.owner);
  const arrived = BigInt(rec.amount_out ?? rec.expected);
  saveInbound({ ...rec, closed: true });
  Object.assign(ui, { cross: null, inbound: null, direction: 'L2P', target: rec.then.target, recipient: rec.then.recipient, route: null, amount: show(arrived < held ? arrived : held) });
  Object.assign(settings, { direction: 'L2P', target: rec.then.target, noLiquid: true, cross: null });
  saveSettings(settings);
  amountInput.value = ui.amount;
  recipientInput.value = ui.recipient;
  render();
}

function beginTrade() {
  try {
    startTrade(ui.trade, ui.amount, ui.to.trim());
  } catch (e) {
    fail(e);
  }
}

function waitFor(n, pred, ms, what) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`The maker did not answer in time, while asking for ${what}. Nothing has been sent, so you can try again.`)), ms);
    n.onMessage = (got) => {
      if (got.sender !== n.maker || got.id !== n.id) return;
      if (got.body.type === 'rfq-reject') {
        clearTimeout(timer);
        reject(new Error(`The maker declined: ${String(got.body.body.reason).slice(0, 200)}`));
      } else if (pred(got)) {
        clearTimeout(timer);
        resolve(got);
      }
    };
  });
}

function sendTo(n, type, body) {
  const wrapped = JSON.parse(W.wrap_message(n.nostr.secret, n.maker, n.id, NETWORK.name, JSON.stringify({ type, body }), BigInt(now())));
  relays.publish(wrapped.event);
  return wrapped.rumor_id;
}

const spreadLimit = () => rulesJson(settings.maxSpreadBps ?? NETWORK.maxSpreadBps);

async function quoteFill(fill, direction) {
  const nostr = JSON.parse(W.new_nostr_key());
  const n = { id: JSON.parse(W.new_nostr_key()).secret, nostr, maker: fill.maker, offer: offers.get(fill.maker), onMessage: () => {} };
  negotiations.set(nostr.public, n);
  relays.subscribe(`talk-${nostr.public.slice(0, 12)}`, { kinds: [WRAP_KIND], '#p': [nostr.public], since: now() - 300 });
  await new Promise((r) => setTimeout(r, 300));
  const [from, to] = CHAINS[direction];
  const request = { from, to, amount_side: 'send', amount: fill.send.toString() };
  const answered = waitFor(n, (g) => g.body.type === 'rfq-quote', 30000, 'a price');
  sendTo(n, 'rfq-request', request);
  const got = await answered;
  // Against the taker's own limits, and against the prices the maker's offer gave for this direction, which the plan was made from.
  const prices = (n.offer && pairOf(n.offer, direction)?.prices) ?? [];
  const problem = W.quote_problem(spreadLimit(), JSON.stringify(request), JSON.stringify(got.body.body), JSON.stringify(prices), BigInt(now()));
  if (problem === 'WorseThanOffered') throw new Error(`This maker quoted a worse price than its own offer shows, so the quote was refused. Nothing was sent. Choose another maker, or try again.`);
  if (problem) throw new Error(`This quote isn't acceptable: ${problem}.`);
  return { n, quote: got.body.body, rumor: got.rumor_id };
}

function clearQuote() {
  ui.quote = null;
  negotiations.clear();
}

async function startQuote() {
  const send = units(ui.amount);
  const plan = currentPlan(send);
  const direction = ui.direction;
  try {
    // L→P needs no POL up front when the maker's lock forwards some for the claim. That is checked once the quotes are in.
    if (direction === 'P2L') {
      const needed = send - plan.unfilled;
      const holds = await polygon.tokenBalance(NETWORK.token, wallet.address);
      if (holds < needed) throw new Error(`This wallet holds ${show(holds)} ${NETWORK.tokenName}, and this order needs ${show(needed)}. Nothing has been sent.`);
      if (await polygon.balance(wallet.address) < NETWORK.minPolWei * BigInt(plan.fills.length)) {
        throw new Error('This wallet needs a little POL to pay for each lock, or a swap could not start. Nothing has been sent.');
      }
    }
    ui.quote = { status: plan.fills.length > 1 ? `Asking ${plan.fills.length} times for a firm price…` : 'Asking the maker for a firm price…' };
    render();
    const settled = await Promise.allSettled(plan.fills.map((f) => quoteFill(f, direction)));
    const fills = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const refused = settled.filter((r) => r.status === 'rejected');
    if (!fills.length) throw refused[0].reason;
    const t = onward.ready && direction === 'L2P' ? R.target(ui.target) : R.HERE;
    const onwardPlan = t === R.HERE ? null : { target: t.id, recipient: ui.recipient.trim() || ownAddressOn(t), route: ui.route ?? null };
    // L→P pays the wallet, or without one the address typed in, and each swap's claim key sends the claim (design section 3.2.1).
    const owner = wallet?.address ?? ui.polygonTo.trim();
    const gasPrice = direction === 'L2P' ? await polygon.rpc('eth_gasPrice').then(BigInt).catch(() => null) : null;
    ui.quote = { fills, refused: refused.map((r) => r.reason.message), direction, to: ui.to.trim(), owner, claimKey: direction === 'L2P', gasPrice, wanted: send, onward: onwardPlan, inbound: direction === 'P2L' ? ui.inboundFrom : null };
    render();
  } catch (e) {
    clearQuote();
    render();
    fail(e);
  }
}

// The first of the quotes to expire. A maker refuses an accept after it.
const quoteUntil = (q) => Math.min(...q.fills.map((f) => f.quote.quote_expiry));

function quoteView() {
  const q = ui.quote;
  if (q.status) return h('div', { class: 'card' }, h('h2', {}, 'Getting a quote'), h('p', { class: 'status spin' }, q.status));
  const [from, to] = names[q.direction];
  const sum = (key) => q.fills.reduce((total, f) => total + BigInt(f.quote[key]), 0n);
  const until = quoteUntil(q);
  const left = Math.max(0, until - now());
  const many = q.fills.length > 1;
  return h('div', { class: 'card' },
    h('h2', {}, many ? `Review ${q.fills.length} quotes` : 'Review the quote'),
    h('dl', { class: 'facts' },
      h('div', {}, h('dt', {}, 'You send'), h('dd', {}, `${show(sum('send'))} ${from}`)),
      h('div', {}, h('dt', {}, 'You receive'), h('dd', {}, `${show(sum('receive'))} ${to}`)),
      many ? q.fills.map((f) => h('div', {}, h('dt', { class: 'mono' }, short(f.n.maker)), h('dd', {}, `${show(f.quote.send)} → ${show(f.quote.receive)}`)))
        : h('div', {}, h('dt', {}, 'Maker'), h('dd', { class: 'mono' }, short(q.fills[0].n.maker))),
      q.direction === 'L2P' && sum('gas_drop') > 0n && h('div', {}, h('dt', {}, 'POL for your claim'), h('dd', { id: 'gas-drop' }, `${pol(sum('gas_drop'))}${usd(sum('gas_drop'))} from the maker; what the claim leaves comes back to you`)),
      // Short of the claim at today's price: with a wallet, it sends the claim and pays the gas; without one, the swap can't go ahead.
      q.direction === 'L2P' && q.gasPrice && q.fills.some((f) => BigInt(f.quote.gas_drop) < CLAIM_GAS_FOR_QUOTE * q.gasPrice) && h('p', { class: 'warn', id: 'drop-short' },
        wallet
          ? `The maker's POL is short of the claim's cost at today's gas price, about ${polFee(CLAIM_GAS_FOR_QUOTE * q.gasPrice)}, so your connected wallet sends the claim and pays its gas. What the maker sends comes back to you.`
          : `The maker's POL is short of the claim's cost at today's gas price, about ${polFee(CLAIM_GAS_FOR_QUOTE * q.gasPrice)}. Connect a wallet to send the claim, or choose another maker.`),
      q.onward && h('div', { id: 'quote-onward' }, h('dt', {}, 'Then'), h('dd', {}, `Send on as ${R.label(R.target(q.onward.target))} to ${short(q.onward.recipient)}, once the swap is done`)),
      h('div', {}, h('dt', {}, 'If a maker never locks'), h('dd', {}, 'Refund after about 8 hours')),
      h('div', {}, h('dt', {}, 'Price holds for'), h('dd', { id: 'quote-left', 'data-until': until }, left ? `${left} s` : 'Expired'))),
    many && h('p', { class: 'warn', id: 'not-atomic' }, `These are ${q.fills.length} separate swaps. Each one either completes or refunds by itself, so some may complete while others refund. You ${q.direction === 'L2P' ? 'make one exact payment for each' : 'approve one lock for each'}.`),
    many && q.direction === 'P2L' && h('p', { class: 'note' }, 'All of them pay the same Liquid address, so anyone can see those payments went to one place, though not their amounts.'),
    q.refused.length > 0 && h('p', { class: 'warn', id: 'quote-refused' }, `${q.refused.length} of the quotes didn't come through, so this fills less than you asked for: ${q.refused[0]}`),
    q.direction === 'L2P' && h('p', { class: 'note' }, 'You will need a little L-BTC only if a refund is ever needed.'),
    left ? h('button', { class: 'btn', id: 'accept', onclick: acceptQuotes }, many ? 'Accept all' : 'Accept')
      : h('button', { class: 'btn', id: 'requote', onclick: () => { clearQuote(); startQuote(); } }, 'Get a new price'),
    h('button', { class: 'btn quiet', onclick: () => { clearQuote(); render(); } }, 'Cancel'));
}

async function acceptFill(f, q, order, tip) {
  const { n } = f;
  // The claim is sent from this wallet. Without POL from the maker, it needs its own.
  // The claim key pays the claim (CLAIM_GAS_FOR_QUOTE, swap.js) from the maker's drop: enough at today's price is enough to start. If gas rises past
  // it by the claim, a wallet sends the claim instead, or POL is added at the claim address. A drop too small even now leaves the claim
  // to the wallet, and without one the swap can't go ahead.
  const drop = BigInt(f.quote.gas_drop);
  const keyed = q.claimKey && drop >= CLAIM_GAS_FOR_QUOTE * BigInt(await polygon.rpc('eth_gasPrice'));
  if (q.claimKey && !keyed && !wallet) throw new Error(`This maker sends ${drop === 0n ? 'no' : 'too little'} POL to pay for the claim, so this swap needs a wallet. Connect one, or choose another maker. Nothing was sent for that swap.`);
  if (q.direction === 'L2P' && !keyed && drop === 0n && await polygon.balance(q.owner) < NETWORK.minPolWei) {
    throw new Error('This maker sends no POL for the claim, and this wallet has too little to pay for it, so nothing was sent for that swap.');
  }
  const secrets = JSON.parse(W.new_swap_secrets());
  if (keyed) Object.assign(secrets, JSON.parse(W.new_claim_key()));
  const answered = waitFor(n, (g) => g.body.type === 'rfq-terms', 30000, 'the final terms');
  const rumor = sendTo(n, 'rfq-accept', {
    quote_event: f.rumor, lock_point: secrets.lock_point, taker_key: secrets.taker_key, blinding_key: secrets.blinding_key, taker_polygon: q.owner,
    // L→P: the maker's lock forwards its POL to whatever sends the claim: the wallet, or this swap's claim key.
    gas_to: q.direction === 'L2P' ? (secrets.claim_address ?? q.owner) : null,
  });
  const got = await answered;
  const terms = got.body.body;
  const problem = W.terms_problem(spreadLimit(), q.direction, JSON.stringify(f.quote), rumor, JSON.stringify(terms), tip);
  if (problem) throw new Error(`A maker's terms aren't acceptable, so nothing was sent for that swap: ${problem}.`);
  // Checked on the agreed terms themselves, whatever the offer and the form allowed.
  if (overCap(terms)) throw new Error('A maker\'s terms are above this network\'s limit for one swap, so nothing was sent for that swap.');
  return deriveSwap({
    id: n.id, order, created_at: now(), direction: q.direction, maker: n.maker, nostr: n.nostr, secrets, terms,
    fee_coin_sats: n.offer?.offer.chains.liquid.fee_coin_sats, drop_short: q.direction === 'L2P' && !keyed, maker_liquid_confirmations: n.offer?.offer.chains.liquid.confirmations ?? null, taker_lock_window: f.quote.taker_lock_window, polygon_owner: q.owner, to_address: q.to, state: 'recovery', status: '', onward: q.onward ?? null, inbound: q.inbound ?? null,
  });
}

async function acceptQuotes() {
  const q = ui.quote;
  if (!q?.fills || quoteUntil(q) <= now()) return render();
  const order = JSON.parse(W.new_nostr_key()).secret.slice(0, 16);
  try {
    ui.quote = { status: 'Fixing the terms with the maker…' };
    render();
    const tip = await esplora[0].tip();
    const settled = await Promise.allSettled(q.fills.map((f) => acceptFill(f, q, order, tip)));
    const swaps = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const refused = settled.filter((r) => r.status === 'rejected');
    if (!swaps.length) throw refused[0].reason;
    for (const s of swaps) {
      saveSwap(s);
      watch(s);
    }
    clearQuote();
    ui.openOrder = order;
    render();
    if (refused.length) fail(new Error(`${refused.length} of the swaps didn't start: ${refused[0].reason.message} The others go ahead, and nothing was sent for those.`));
  } catch (e) {
    clearQuote();
    render();
    fail(e);
  }
}

// ---- A swap under way ----
const FLOW = {
  L2P: [['recovery', 'Save the recovery file'], ['fund', 'Pay the swap address'], ['confirming', 'Your payment confirms'], ['await_maker', 'The maker locks on Polygon'], ['ready_claim', 'You claim on Polygon'], ['done', 'Done']],
  P2L: [['recovery', 'Save the recovery file'], ['lock', 'You lock on Polygon'], ['await_maker', 'The maker locks on Liquid'], ['maker_confirms', 'The maker\'s lock confirms'], ['signing', 'Sign the claim together'], ['claiming', 'Publish the claim'], ['done', 'Done']],
};

// "45s", "3m 05s", "1h 02m".
function duration(secs) {
  const t = Math.max(0, Math.floor(secs));
  if (t < 60) return `${t}s`;
  if (t < 3600) return `${Math.floor(t / 60)}m ${String(t % 60).padStart(2, '0')}s`;
  if (t >= 2 * 86400) return `${Math.floor(t / 86400)}d ${Math.floor((t % 86400) / 3600)}h`;
  return `${Math.floor(t / 3600)}h ${String(Math.floor((t % 3600) / 60)).padStart(2, '0')}m`;
}

function stepsView(s) {
  const flow = FLOW[s.direction];
  let at = flow.findIndex(([k]) => k === phase(s));
  // A refund leaves this path, and a list with nothing marked would only confuse.
  if (at < 0 && s.state !== 'done') return null;
  const began = (k) => s.step_at?.[k] ?? (k === 'recovery' ? s.created_at : undefined);
  return h('ol', { class: 'steps' }, flow.map(([k, text], i) => {
    const done = i < at || s.state === 'done';
    const start = began(k);
    // A finished step shows how long it took, and the current one counts up, by itself, between redraws.
    const next = flow.slice(i + 1).map(([n]) => began(n)).find((t) => t !== undefined);
    let time = null;
    if (k !== 'done' && start !== undefined) {
      if (done && next !== undefined) time = h('span', { class: 'step-time' }, duration(next - start));
      else if (i === at) time = h('span', { class: 'step-time live', 'data-since': String(start) }, duration(now() - start));
    }
    // Polygon isn't where it ends when the USDT0 goes on: the last step names the next phase instead of Done.
    const shown = k === 'done' && s.onward ? `Next: on to ${R.label(R.target(s.onward.target))}` : text;
    return h('li', { class: done ? 'done' : i === at ? 'now' : '' }, shown, time);
  }));
}

// A card's own list of steps, drawn as a swap's is: a green tick and how long it took for each step done, and the current one counting
// up. Each step is [text, done, doneAt]; the first began at `began`, each later one when the one before it was done. Records from
// before the times were kept show the ticks without them.
function checklist(began, steps) {
  const at = steps.findIndex(([, done]) => !done);
  return h('ol', { class: 'steps' }, steps.map(([text, done, doneAt], i) => {
    const start = i === 0 ? began : steps[i - 1][2];
    let time = null;
    if (start !== undefined && start !== null) {
      if (done && doneAt) time = h('span', { class: 'step-time' }, duration(doneAt - start));
      else if (i === at) time = h('span', { class: 'step-time live', 'data-since': String(start) }, duration(now() - start));
    }
    return h('li', { class: done ? 'done' : i === at ? 'now' : '' }, text, time);
  }));
}

// Every address of a swap still under way, each linked to its explorer, so a person can watch the chains themselves.
function addressesView(s) {
  const liquid = (a) => { try { return W.plain_address(a); } catch { return a; } };
  const rows = [
    ['Swap address', s.info?.plain_address, (a) => `${NETWORK.explorer}/address/${a}`],
    ['Polygon escrow', NETWORK.escrow, (a) => NETWORK.polygonExplorer('address', a)],
    ['Your Polygon wallet', s.polygon_owner, (a) => NETWORK.polygonExplorer('address', a)],
    ['Your Liquid address', s.to_address && liquid(s.to_address), (a) => `${NETWORK.explorer}/address/${a}`],
    ["The maker's Polygon wallet", s.terms.maker_polygon, (a) => NETWORK.polygonExplorer('address', a)],
  ].filter(([, a]) => a);
  return h('dl', { class: 'facts addresses' }, rows.map(([label, a, url]) => h('div', {},
    h('dt', {}, label),
    h('dd', {}, h('a', { class: 'explorer mono', href: url(a), target: '_blank', rel: 'noopener noreferrer', title: a }, `${a.slice(0, 8)}…${a.slice(-6)}`)))));
}

// One file for a whole order, and nothing is funded until it has been read back with every swap in it.
// A box to paste recovery text into, for a browser that can't save or pick files, like a wallet's.
function pasteBox(id, label, onText) {
  const text = h('textarea', { class: 'input recovery-paste', id, rows: 3, spellcheck: false, autocomplete: 'off', placeholder: '{ "format": "liq2any-recovery", … }' });
  return h('div', { class: 'paste-box' },
    h('label', { class: 'field' }, h('span', {}, label), text),
    h('button', {
      class: 'btn quiet',
      id: `${id}-go`,
      onclick: async () => {
        try {
          await onText(text.value);
        } catch (err) {
          fail(err);
        }
      },
    }, 'Use this text'));
}

// Each order's recovery codes, once shown.
const shownCodes = new Map();

// A phone: its browser may offer only the camera and photos for a file, so recovery can go through pictures too.
const onPhone = () => matchMedia('(pointer: coarse)').matches;

// A QR code drawn in the screen's own pixels, each square a whole number of them, with the 4-square white border readers need. A
// screenshot of it is then exact on any phone; a scaled image or SVG blurred the squares' edges, and readers gave up.
function codeCanvas(qr, label) {
  const squares = qr.getModuleCount() + 8;
  const dpr = window.devicePixelRatio || 1;
  const wanted = Math.min(480, document.documentElement.clientWidth - 64) * dpr;
  const unit = Math.max(2, Math.floor(wanted / squares));
  const canvas = h('canvas', { role: 'img', 'aria-label': label });
  canvas.width = canvas.height = unit * squares;
  canvas.style.width = canvas.style.height = `${(unit * squares) / dpr}px`;
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.fillStyle = '#000';
  for (let r = 0; r < squares - 8; r++) for (let c = 0; c < squares - 8; c++) if (qr.isDark(r, c)) g.fillRect((c + 4) * unit, (r + 4) * unit, unit, unit);
  return canvas;
}

// The recovery as QR codes, one per swap, to keep as screenshots. Their bytes go in as they are, not as text.
async function recoveryCodesView(swaps) {
  const { qrcode } = await import('../vendor/qrcode.js');
  const codes = await recoveryCodes(swaps);
  const usual = qrcode.stringToBytes;
  try {
    qrcode.stringToBytes = (s) => Array.from(s, (c) => c.charCodeAt(0));
    return codes.map((bytes, i) => {
      // jsQR, which reads them back, can't decode version 23 (109 squares a side), while it reads every other version: version 24
      // instead. Measured over versions 15 to 40; phone scanners read 23 fine.
      const make = (version) => {
        const qr = qrcode(version, 'L');
        qr.addData(String.fromCharCode(...bytes), 'Byte');
        qr.make();
        return qr;
      };
      let qr = make(0);
      if (qr.getModuleCount() === 4 * 23 + 17) qr = make(24);
      const box = markEnlargeable(h('div', { class: 'recovery-code' }, codeCanvas(qr, `Recovery QR code${codes.length > 1 ? ` ${i + 1} of ${codes.length}` : ''}`)), swapLines(swaps[i]));
      return h('figure', {}, box, codes.length > 1 && h('figcaption', {}, `Swap ${i + 1} of ${codes.length}`));
    });
  } finally {
    qrcode.stringToBytes = usual;
  }
}

function recoveryView(swaps) {
  const accept = async (text) => acceptSwaps(await readRecovery(text));
  const acceptSwaps = async (read) => {
    const has = (s) => read.some((r) => r.id === s.id && r.secrets.lock_secret === s.secrets.lock_secret);
    if (!swaps.every(has)) throw new Error('That recovery file is for a different swap.');
    await Promise.all(swaps.map((s) => withSwap(s.id, (fresh) => engine.set(fresh, { state: fresh.direction === 'L2P' ? 'fund' : 'lock', recovery_saved: true }))));
    // render() leaves the page alone while a file picker or text box has focus, and using one leaves it there.
    document.activeElement?.blur();
    render();
  };
  const pick = h('input', {
    type: 'file', accept: '.json,application/json,image/*', multiple: true, class: 'input', id: 'recovery-file',
    onchange: async (e) => {
      try {
        await acceptSwaps(await readRecoveryFiles([...e.target.files]));
      } catch (err) {
        fail(err);
      }
    },
  });
  const codes = h('div', { class: 'recovery-codes', hidden: true });
  const orderKey = swaps[0].order ?? swaps[0].id;
  const showCodes = async (full = true) => {
    try {
      if (!shownCodes.has(orderKey)) shownCodes.set(orderKey, await recoveryCodesView(swaps));
      codes.replaceChildren(
        h('p', { class: 'note' }, swaps.length > 1
          ? `Take a screenshot of each of these ${swaps.length} codes, then choose them all below, to confirm they read back.`
          : 'Take a screenshot of this code, then choose it below, to confirm it reads back.'),
        h('p', { class: 'warn' }, 'A screenshot can move your funds, like the file. Phones often back up photos to the cloud, so keep it out of shared albums, and delete it once the swap is done.'),
        ...shownCodes.get(orderKey));
      codes.hidden = false;
      // Straight to full screen, ready to screenshot, one code at a time.
      const boxes = [...codes.querySelectorAll('.recovery-code')];
      if (full && boxes.length) enlarge(boxes[0], boxes.slice(1));
    } catch (err) {
      fail(err);
    }
  };
  // Shown once, they stay shown when the card is drawn again, without being made again, and without opening full screen again.
  if (shownCodes.has(orderKey)) showCodes(false);
  // Shown only if the browser won't let the page copy, so the text can be selected by hand.
  const shown = h('textarea', { class: 'input recovery-paste', id: 'recovery-text', rows: 4, readOnly: true, spellcheck: false });
  const shownBox = h('div', { hidden: true }, h('p', { class: 'note' }, 'This browser won’t let the page copy. Select all of this text, and copy it yourself:'), shown);
  const copy = async () => {
    const text = await makeRecovery(swaps);
    shown.value = text;
    try {
      await navigator.clipboard.writeText(text);
      toast('Recovery text copied. Save it now.');
    } catch {
      shownBox.hidden = false;
      shown.focus();
      shown.select();
    }
  };
  return h('div', { class: 'card', id: 'recovery-card' },
    h('h2', {}, 'Save your recovery file'),
    h('p', { class: 'warn' }, 'This file can move your funds, so treat it like money. It is the only way back if this browser loses its data. Never share it: no maker or support person ever needs it.'),
    h('button', { class: 'btn', id: 'download', onclick: async () => offerDownload(await makeRecovery(swaps), `liq2any-recovery-${swaps[0].order ?? swaps[0].id.slice(0, 8)}.json`) }, swaps.length > 1 ? `Download the recovery file for all ${swaps.length} swaps` : 'Download recovery file'),
    onPhone() && h('button', { class: 'btn quiet', id: 'show-codes', onclick: () => showCodes() }, swaps.length > 1 ? 'Or save it as pictures: show QR codes' : 'Or save it as a picture: show a QR code'),
    codes,
    h('label', { class: 'field' }, h('span', {}, onPhone()
      ? 'Then choose the file, or the screenshots, to confirm they are intact. The next step stays hidden until you do.'
      : 'Then choose the file you saved, to confirm it is intact. The next step stays hidden until you do.'), pick),
    h('h4', {}, 'Can’t download? A wallet’s browser usually can’t.'),
    h('p', { class: 'note' }, 'Copy the same thing as text, and save it somewhere private, such as a password manager. Other apps can sometimes read what you copy, so clear it from your clipboard afterwards.'),
    h('button', { class: 'btn quiet', id: 'copy-recovery', onclick: copy }, 'Copy it as text'),
    shownBox,
    pasteBox('recovery-paste', 'Then paste what you saved, to confirm it is intact.', accept));
}

function toast(text) {
  let el = $('toast');
  if (!el) {
    el = h('div', { id: 'toast', role: 'status', 'aria-live': 'polite' });
    document.body.append(el);
  }
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, 2500);
}

// A long address may only break between groups of 8, with invisible break points, so the last line is never a lone character, and
// selecting or copying it gives the address unchanged.
function addressText(text) {
  if (text.length < 24 || /\s/.test(text)) return [text];
  const groups = text.match(/.{1,8}/g);
  // A short remainder joins the group before it.
  if (groups.at(-1).length < 4) {
    const last = groups.pop();
    groups[groups.length - 1] += last;
  }
  const parts = [];
  for (const g of groups) parts.push(g, h('wbr'));
  parts.pop();
  return parts;
}

// A value to pay. It copies just the value, without the asset's name.
// The claim address as a QR code, for a phone wallet to pay. Kept from the first drawing, so the redraws every few seconds reuse it.
function claimAddressQr(address) {
  const box = h('div', { class: 'deposit-qr', 'data-live': '' });
  if (qrCache.has(address)) box.append(qrCache.get(address).cloneNode(true));
  else qrView(address).then((qr) => { qrCache.set(address, qr); box.append(qr.cloneNode(true)); }).catch(() => {});
  return box;
}

// A deposit's page on NEAR Intents' own explorer, where its status shows (explorer.near-intents.org/transactions/<deposit address>).
// With it, NEAR Intents' own contact, the Telegram its documentation links (docs.near-intents.org, 2026-11-29).
const nearStatusLink = (deposit) => deposit && h('p', { class: 'note' },
  h('a', { href: `https://explorer.near-intents.org/transactions/${encodeURIComponent(deposit)}`, target: '_blank', rel: 'noopener noreferrer', id: 'near-status' }, 'See its status on NEAR Intents\' explorer'),
  ' · ',
  h('a', { href: 'https://t.me/near_intents', target: '_blank', rel: 'noopener noreferrer', id: 'near-contact' }, 'Contact NEAR Intents'));

// NEAR Intents' signed quote, which its API says to keep for a dispute, with the deposit address it is for, as JSON to paste.
// Relay's own page for an order, by its request id, which its support asks for.
function relayStatusLink(requestId) {
  return requestId && h('p', { class: 'note' }, 'Follow it on ', h('a', { href: RL.explorer(requestId), target: '_blank', rel: 'noopener noreferrer' }, 'Relay'), `. Request id ${short(requestId)}.`);
}

function quoteCopyButton(response, deposit) {
  if (!response) return null;
  return h('button', {
    class: 'btn quiet', id: 'copy-quote', type: 'button', title: 'Their support asks for it if a deposit goes wrong: https://t.me/near_intents',
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(JSON.stringify({ deposit_address: deposit, signed_quote: response }, null, 2));
        toast('NEAR Intents\' quote copied');
      } catch {
        fail(new Error('Could not copy the quote here. It is kept in this browser with the deposit.'));
      }
    },
  }, 'Copy NEAR Intents\' signed quote, for a dispute');
}

function copyable(cls, shown, value, name) {
  return h('button', {
    class: `addr copy ${cls}`,
    type: 'button',
    title: `Copy the ${name.toLowerCase()}`,
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(value);
        toast(`${name} copied`);
      } catch (e) {
        fail(new Error(`Could not copy the ${name.toLowerCase()}, so please copy it by hand.`));
      }
    },
  }, addressText(shown));
}

// Each payment address's QR code, once made, so a redraw shows it at once.
const qrCache = new Map();

async function qrView(text) {
  const { qrcode } = await import('../vendor/qrcode.js');
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const box = h('div', { class: 'qr' });
  box.innerHTML = qr.createSvgTag({ cellSize: 3, margin: 2, scalable: true });
  return markEnlargeable(box);
}

// Any QR code fills the screen when tapped, in white, as large as fits, for a phone held at a distance or a screenshot. It opens
// as its own layer, over the dialog if it is in one, so the page redrawing underneath doesn't shrink it. A tap or Escape closes it.
// What a recovery code's screenshot says above the code, so it can be told apart from others later.
function swapLines(s) {
  const [from, to] = names[s.direction];
  const send = s.direction === 'L2P' ? BigInt(s.terms.liquid_amount) / 100n : BigInt(s.terms.polygon_amount);
  const receive = s.direction === 'L2P' ? BigInt(s.terms.polygon_amount) : BigInt(s.terms.liquid_amount) / 100n;
  return [
    `${from} → ${to} · You send ${show(send)} ${from}, you receive ${show(receive)} ${to}`,
    `Recovery for swap ${(s.order ?? s.id).slice(0, 8)} · ${new Date(s.created_at * 1000).toLocaleString()}`,
  ];
}

function markEnlargeable(box, lines = []) {
  if (lines.length) box.dataset.details = lines.join('\n');
  box.dataset.enlarge = '';
  box.title = 'Tap to enlarge';
  box.tabIndex = 0;
  return box;
}

// One code, or several in turn: a tap shows the next, so each can be screenshotted alone, and the last tap closes. Escape closes.
function enlarge(box, rest = []) {
  const all = [box, ...rest];
  let at = 0;
  const layer = h('div', { class: 'qr-full', role: 'dialog', tabIndex: 0 });
  const show = () => {
    const canvas = all[at].querySelector('canvas');
    const code = canvas ? h('img', { src: canvas.toDataURL(), alt: '' }) : all[at].querySelector('svg')?.cloneNode(true);
    const more = all.length > 1 ? `Swap ${at + 1} of ${all.length}${at + 1 < all.length ? ' · tap for the next' : ''}` : '';
    layer.setAttribute('aria-label', `QR code, enlarged${more ? `, ${more}` : ''}. Tap to ${at + 1 < all.length ? 'see the next' : 'close'}.`);
    const details = all[at].dataset.details;
    layer.replaceChildren(...[
      details && h('div', { class: 'qr-full-details' }, details.split('\n').map((line) => h('p', {}, line))),
      code,
      more && h('p', { class: 'qr-full-caption' }, more),
    ].filter(Boolean));
  };
  const close = () => { layer.remove(); box.focus(); };
  const next = () => {
    if (at + 1 < all.length) {
      at += 1;
      show();
    } else close();
  };
  layer.onclick = next;
  layer.onkeydown = (e) => {
    if (['Escape', 'Enter', ' '].includes(e.key)) {
      // Escape would otherwise also close the dialog underneath.
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') close();
      else next();
    }
  };
  show();
  (box.closest('dialog') ?? document.body).append(layer);
  layer.focus();
}

document.addEventListener('click', (e) => {
  const box = e.target.closest?.('[data-enlarge]');
  if (box) enlarge(box);
});
document.addEventListener('keydown', (e) => {
  const box = e.target.closest?.('[data-enlarge]');
  if (box && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    enlarge(box);
  }
});

// A button's action on one swap, in turn with everything else touching it.
// A button pressed for a swap, until its step ends. The step can wait behind a check already running for the swap, so the
// page says at once that it heard the press.
const pressed = new Map();

function act(id, fn, label) {
  return async () => {
    if (label) {
      if (pressed.has(id)) return;
      pressed.set(id, label);
      render();
    }
    try {
      await withSwap(id, fn);
    } catch (e) {
      fail(e);
    } finally {
      pressed.delete(id);
    }
    render();
    // A claim or lock just sent: look again soon, not at the next poll, so the swap moves on as soon as the chain shows it.
    if (label) setTimeout(() => tickAll(), 3000);
  };
}

// A step's button, or what it is doing once pressed.
// "1/2 confirmations", counting to the number a step waits for.
const confirmations = (n, s) => { const need = confirmationsFor(s); return `${Math.min(n ?? 0, need)}/${need} confirmation${need === 1 ? '' : 's'}`; };

function stepButton(s, cls, text, disabled, fn, label) {
  if (pressed.has(s.id)) return h('p', { class: `status spin pressed` }, pressed.get(s.id));
  return h('button', { class: `btn ${cls}`, disabled, onclick: act(s.id, fn, label) }, text);
}

// What was typed for each swap's refund. The page redraws every few seconds, and a new input would otherwise come back empty.
const refundTo = new Map();

function refundAddressInput(s) {
  return h('input', {
    class: 'input refund-to', placeholder: `${NETWORK.addressHint} confidential address`, value: refundTo.get(s.id) ?? '',
    oninput: (e) => refundTo.set(s.id, e.target.value),
  });
}

// Whether each swap's fee coin is confirmed, so a redraw doesn't flash its button off while it looks again.
const feeReady = new Map();
const feeText = new Map();

// Whether the fee coin has arrived. The button that needs it stays off until it is confirmed. It looks again by itself,
// because the page doesn't redraw while the refund address is being typed.
function feeCoinStatus(s, button) {
  const line = h('p', { class: `note fee-status${feeReady.get(s.id) ? ' good-text' : ''}`, 'data-live': '' }, feeText.get(s.id) ?? 'Checking for the fee coin…');
  button.disabled = !feeReady.get(s.id);
  const check = () => esplora[0].readCoins(s.info.plain_fee_address, s.info.fee_script, s.secrets.blinding_key).then((coins) => {
    const fee = coins.filter((c) => c.is_lbtc && BigInt(c.amount) >= BigInt(NETWORK.refundFeeCoinSats));
    const ready = fee.find((c) => c.confirmations >= 1);
    line.textContent = ready ? `Fee coin received: ${ready.amount} sats, confirmed. Ready.`
      : fee.length ? `Fee coin seen: ${fee[0].amount} sats. Waiting for a confirmation, about a minute.`
        : 'No fee coin yet.';
    line.classList.toggle('good-text', !!ready);
    feeReady.set(s.id, !!ready);
    feeText.set(s.id, line.textContent);
    button.disabled = !ready;
    return !!ready;
  }).catch(() => { line.textContent = 'Couldn’t check for the fee coin just now.'; return false; });
  const again = () => check().then((ready) => {
    // Until it is ready, or until a redraw replaces this line with a new one that keeps looking.
    if (!ready) setTimeout(() => { if (line.isConnected) again(); }, 5000);
  });
  again();
  return line;
}

function feeCoinParts(s, button) {
  return [
    h('p', { class: 'note' }, `This needs a fee coin. From a Liquid wallet, send at least ${NETWORK.refundFeeCoinSats} sats (${(NETWORK.refundFeeCoinSats / 1e8).toFixed(8)} L-BTC) to this address, and wait for a confirmation. Aqua won't send less than 100 sats, which works too:`),
    copyable('fee-address', s.info.fee_address, s.info.fee_address, 'Address'),
    feeCoinStatus(s, button),
  ];
}

const KNOWN_ASSETS = { [NETWORK.lbtc]: { ticker: 'L-BTC', name: 'Liquid Bitcoin', precision: 8 } };

// What the refund sends back, when it isn't the swap's own USDt. The registry's name is the issuer's to choose, so its
// domain and the asset id go with it.
// Each swap's note, kept so a redraw shows it at once instead of hiding it while it reads the coin again.
const refundNotes = new Map();

function refundCoinNote(s) {
  const known = refundNotes.get(s.id);
  const line = h('p', { class: 'warn refund-asset', hidden: !known }, known ?? '');
  const show = (text) => {
    refundNotes.set(s.id, text);
    line.textContent = text;
    line.hidden = !text;
  };
  esplora[0].readCoins(s.info.plain_address, s.info.script, s.secrets.blinding_key).then(async (coins) => {
    // The same coin the refund takes (Engine.refundCoin).
    const coin = coins.find((c) => c.is_usdt && c.amount === s.terms.liquid_amount) ?? coins[0];
    if (!coin || (coin.is_usdt && coin.amount === s.terms.liquid_amount)) {
      show('');
      return;
    }
    const meta = KNOWN_ASSETS[coin.asset] ?? (coin.is_usdt ? { ticker: 'USDt', precision: 8 } : await esplora[0].asset(coin.asset).catch(() => ({})));
    const precision = Number.isInteger(meta.precision) ? meta.precision : 0;
    const amount = precision ? (Number(coin.amount) / 10 ** precision).toFixed(precision).replace(/\.?0+$/, '') : coin.amount;
    const named = meta.ticker || meta.name
      ? `${amount} ${meta.ticker ?? ''}${meta.name ? ` (${meta.name}${meta.entity?.domain ? `, issued by ${meta.entity.domain}` : ''})` : ''}`
      : `${amount} units of an unregistered asset`;
    show(coin.is_usdt
      ? `This refunds ${named}, not the swap's ${liquidUnits(s.terms.liquid_amount)} L-USDt.`
      : `This refunds ${named}. Asset ${coin.asset}.`);
  }).catch(() => {});
  return line;
}

function refundLiquidView(s) {
  const input = refundAddressInput(s);
  const button = h('button', { class: 'btn refund', onclick: act(s.id, (fresh) => engine.refundOnLiquid(fresh, (refundTo.get(s.id) ?? '').trim())) }, 'Refund');
  return [
    refundCoinNote(s),
    ...feeCoinParts(s, button),
    h('label', { class: 'field' }, h('span', {}, 'Where to send your refund'), input),
    button,
  ];
}

function earlyRefundView(s) {
  const input = refundAddressInput(s);
  const button = h('button', { class: 'btn early-go', onclick: act(s.id, (fresh) => engine.askEarlyRefund(fresh, (refundTo.get(s.id) ?? '').trim())) }, s.maker_cancelled ? 'Get my refund' : 'Ask the maker');
  return [
    s.maker_cancelled
      ? h('p', { class: 'good maker-cancelled' }, 'The maker cancelled, and won’t lock. Your coin can come back now.')
      : h('p', { class: 'note' }, 'If the maker hasn’t locked, it can agree to refund you now, instead of after the timed refund. If it says no or doesn’t answer, nothing changes.'),
    refundCoinNote(s),
    ...feeCoinParts(s, button),
    h('label', { class: 'field' }, h('span', {}, 'Where to send your refund'), input),
    button,
    s.status && h('p', { class: 'note early-status' }, s.status),
    // Once the maker has cancelled, there is nothing to wait for.
    !s.maker_cancelled && h('button', { class: 'btn quiet', onclick: act(s.id, (fresh) => engine.set(fresh, { state: engine.waiting(fresh), status: '' })) }, 'Keep waiting for the maker'),
  ];
}

function swapBody(s) {
  const [from, to] = names[s.direction];
  switch (s.state) {
    case 'restored':
      return h('p', { class: 'status spin' }, s.status || 'Checking the chains to see how far this swap got…');
    case 'fund': {
      const box = h('div', { 'data-live': '' });
      if (qrCache.has(s.info.address)) box.append(qrCache.get(s.info.address).cloneNode(true));
      else qrView(s.info.address).then((qr) => { qrCache.set(s.info.address, qr); box.append(qr.cloneNode(true)); }).catch(() => {});
      return [
        h('p', { class: 'note' }, `Send exactly this amount of ${from}, once, from any Liquid wallet:`),
        copyable('pay-amount', `${liquidUnits(s.terms.liquid_amount)} ${from}`, liquidUnits(s.terms.liquid_amount), 'Amount'),
        copyable('pay-address', s.info.address, s.info.address, 'Address'),
        box,
        s.wrong_coin && h('p', { class: 'warn' }, 'A coin of the wrong asset or amount reached this address. Nobody will act on it. You can ask the maker to refund it now, or get it back by yourself after the lock height.'),
        s.wrong_coin && h('button', { class: 'btn quiet early-refund', onclick: act(s.id, (fresh) => engine.askCancel(fresh)) }, 'Ask for a refund now'),
        s.wrong_coin && s.status && h('p', { class: 'note early-status' }, s.status),
        h('p', { class: 'note' }, 'The amount stays hidden on-chain only if your wallet pays from blinded coins.'),
        h('p', { class: 'note pay-by' }, `Pay within about ${Math.max(0, payBy(s) - (s.tip ?? s.terms.h_accept))} minutes, by Liquid block ${payBy(s).toLocaleString('en-US')}, or the maker won't lock, and the swap expires.`),
        h('p', { class: 'status spin' }, 'Watching for your payment…'),
      ];
    }
    case 'lock':
      return [
        h('p', { class: 'note' }, `Lock ${show(s.terms.polygon_amount)} ${from}. The maker then locks ${show(BigInt(s.terms.liquid_amount) / 100n)} ${to} for you.`),
        walletView(),
        h('p', { class: 'note lock-explained' }, `${wallet?.name ?? 'Your wallet'} asks up to twice. First, approve: it lets the escrow take ${show(s.terms.polygon_amount)} ${from} from this wallet, for this swap, and moves nothing. Then, lock: it moves them into the escrow, where only this swap can use them. If the maker doesn't lock your ${to}, they come back to you.`),
        // Once pressed, one line saying which prompt the wallet shows now.
        pressed.has(s.id)
          ? h('p', { class: 'status spin pressed lock-status' }, s.status || pressed.get(s.id))
          : stepButton(s, 'lock', 'Lock on Polygon', !wallet, (fresh) => engine.lockOnPolygon(fresh), 'Checking before the lock…'),
      ];
    case 'await_maker':
      return [
        s.escrow_problem && h('p', { class: 'warn escrow-problem' }, `The maker locked, but the secret stays hidden: ${s.escrow_problem}. Your funds are safe, and can come back with a refund.`),
        // With no confirmation to wait for (test networks), a count of 0/0 would say nothing: it says what was seen instead.
        h('p', { class: 'status spin confirmations' }, s.direction === 'L2P'
          ? (confirmationsFor(s) ? `Your payment has ${confirmations(s.coin?.confirmations, s)}.` : 'Your payment is seen. Waiting for the maker to lock on Polygon.')
          : !s.maker_locked ? 'Locked. Waiting for the maker to lock on Liquid.'
            : confirmationsFor(s) ? `The maker locked on Liquid: ${confirmations(s.maker_confirmations, s)}.` : 'The maker locked on Liquid.'),
        (s.direction === 'L2P' || s.maker_locked) && s.status && h('p', { class: s.second_unreachable ? 'warn early-status' : 'note early-status' }, s.status),
        s.direction === 'P2L' && s.maker_locked && (s.second_unreachable || settings.oneLiquidSource) && oneLiquidBox(),
        s.direction === 'L2P' && s.restored && s.coin && h('p', { class: 'note restored-ask' }, 'Restored from its recovery file, which can\'t say what happened after it was saved. If you already asked this maker for a refund, in this browser or another, ask again: it gives the same answer, and won\'t lock.'),
        s.direction === 'L2P' && s.coin && h('button', {
          class: 'btn quiet early-refund', title: 'If the maker hasn’t locked, it can cancel now, and you get your coin back without waiting. If it says no, nothing changes.',
          onclick: act(s.id, (fresh) => engine.askCancel(fresh)),
        }, 'Ask for a refund now'),
        s.direction === 'P2L' && !s.maker_locked && h('button', {
          class: 'btn quiet early-refund', title: 'If the maker hasn’t locked, it can give your Polygon lock back now. If it says no, nothing changes.',
          onclick: act(s.id, (fresh) => engine.askRelease(fresh)),
        }, 'Ask for a refund now'),
      ];
    case 'early_form':
      return earlyRefundView(s);
    case 'early_asked':
    case 'release_asked':
      return h('p', { class: 'status spin' }, 'Asking the maker to cancel…');
    case 'early_signing':
      return h('p', { class: 'status spin' }, 'Asking the maker to sign the refund…');
    case 'ready_claim': {
      // With one endpoint, the claim waits for the box. The engine refuses without it too.
      const consented = () => !!secondPolygon() || !!settings.allowOneEndpoint;
      // Sent and not yet finalized: no button, or it looks as if the press didn't count. One that hasn't landed in 90 s can be sent
      // again, which is safe, since its secret is public once sent.
      const sent = s.claim_hash && now() - (s.claim_sent_at ?? 0) < 90;
      // The claim key claims by itself, so a button only where a press does what the page won't: the connected wallet sending it, when
      // the key's POL falls short or there is no key.
      const walletClaims = !!wallet && (!s.secrets.claim_key || !!s.claim_topup);
      // Short of gas: by how much, at what price, and that the page keeps trying. Under the box that says what to do about it.
      const shortfall = s.claim_topup?.need && h('p', { class: 'note', id: 'claim-shortfall' }, `The claim needs about ${polFee(BigInt(s.claim_topup.need))} at ${(Number(s.claim_topup.gas_price) / 1e9).toFixed(0)} gwei; the claim key holds ${pol(BigInt(s.claim_topup.held))}, ${polFee(BigInt(s.claim_topup.need) - BigInt(s.claim_topup.held))} short. This page tries again every 5 seconds, and claims by itself once gas falls enough.`);
      const claim = sent
        ? h('p', { class: 'status spin claim-sent' }, 'Claim sent. Waiting for Polygon to finalize it…')
        : walletClaims ? stepButton(s, 'claim', s.claim_hash ? 'Claim on Polygon again' : 'Claim on Polygon', !consented(), (fresh) => engine.claimOnPolygon(fresh), 'Checking the lock before the claim…') : null;
      return [
        h('p', { class: 'good' }, `The maker locked ${show(s.terms.polygon_amount)} ${to} for you.`),
        !secondPolygon() && h('label', { class: 'check' },
          h('input', {
            type: 'checkbox', class: 'one-endpoint', checked: !!settings.allowOneEndpoint,
            onchange: (e) => { settings.allowOneEndpoint = e.target.checked; saveSettings(settings); render(); },
          }),
          'I accept that with only one Polygon endpoint this page could be fooled into revealing the secret. (Add a second endpoint in Settings to check two.)'),
        ...(s.secrets.claim_key && !s.claim_topup ? [h('p', { class: 'note' }, `No wallet prompt: once the lock checks out, this page sends the claim by itself, paid from the POL the maker sent, and it pays ${short(s.polygon_owner)}.`)]
          : s.claim_topup && !wallet ? [
            h('p', { class: 'warn', id: 'claim-topup' }, `Gas has risen past the POL the maker sent for the claim. Send ${polFee(BigInt(s.claim_topup.more))} to this swap's claim address (the shortfall, and a quarter of the claim's cost more, for the price to move), from any wallet or exchange, and this page claims by itself once it arrives. Or connect a wallet: it can send the claim.`),
            shortfall,
            copyable('claim-address', s.secrets.claim_address, s.secrets.claim_address, 'Claim address'),
            claimAddressQr(s.secrets.claim_address),
            ...[walletView()].flat(),
          ] : s.claim_topup && wallet ? [
            h('p', { class: 'warn', id: 'claim-by-wallet' }, `Gas has risen past the POL the maker sent for the claim, so your connected wallet sends it and pays its gas: press Claim, and approve in ${wallet.name}. What the maker sent comes back to you afterwards.`),
            shortfall,
            ...[walletView()].flat(),
          ] : [walletView()].flat()),
        claim,
      ];
    }
    case 'signing':
      return h('p', { class: 'status spin' }, s.status || 'Signing the claim together with the maker…');
    case 'claiming':
      return h('p', { class: 'status spin' }, s.status || 'Publishing the claim…');
    case 'done':
      return h('p', { class: 'good done' }, s.status || 'Swap complete.');
    case 'refund_wait':
      return h('p', { class: 'status spin' }, s.direction === 'L2P'
        ? `This swap won't finish. Your refund opens at block ${s.terms.lock_height.toLocaleString('en-US')} (now ${(s.tip ?? 0).toLocaleString('en-US')}). Nobody needs to help, and nobody needs your recovery file.`
        : 'This swap won’t finish. Your refund opens once both of your lock’s Polygon deadlines have passed. Nobody needs to help, and nobody needs your recovery file.');
    case 'refund':
      return refundLiquidView(s);
    case 'refund_ready':
      return [
        h('p', { class: 'note' }, 'The deadlines have passed, so your Polygon funds can come back.'),
        walletView(),
        h('button', { class: 'btn refund', disabled: !wallet, onclick: act(s.id, (fresh) => engine.refundOnPolygon(fresh)) }, 'Refund on Polygon'),
      ];
    case 'refunding':
      return h('p', { class: 'status spin' }, s.status || 'Refund sent, waiting for a confirmation.');
    case 'refunded':
      return [h('p', { class: 'good refunded' }, 'Refunded.'), h('p', { class: 'note refund-links' }, 'See it on: ', explorerLinks(s))];
    case 'expired':
      return h('p', { class: 'note' }, s.direction === 'L2P' ? 'This swap expired before anything was paid. Don\'t pay its address now: the maker won\'t lock, and a coin sent there comes back only by refund, hours later. Start a new swap instead.' : 'This swap expired before anything was paid.');
    case 'cancelled':
      return h('p', { class: 'note' }, 'You cancelled this swap. If a payment reached it anyway, use Rescue with your recovery file.');
    default:
      return h('p', { class: 'status' }, s.status);
  }
}

function swapView(s) {
  const [from, to] = names[s.direction];
  return h('div', { class: 'card swap-card', 'data-state': s.state, 'data-id': s.id },
    gear(),
    h('h2', {}, `${from} → ${to}`),
    h('dl', { class: 'facts' },
      h('div', {}, h('dt', {}, 'You send'), h('dd', {}, s.direction === 'L2P' ? `${show(BigInt(s.terms.liquid_amount) / 100n)} ${from}` : `${show(s.terms.polygon_amount)} ${from}`)),
      h('div', {}, h('dt', {}, 'You receive'), h('dd', {}, s.direction === 'L2P' ? `${show(s.terms.polygon_amount)} ${to}` : `${show(BigInt(s.terms.liquid_amount) / 100n)} ${to}`))),
    stepsView(s),
    swapBody(s),
    !FINISHED.includes(s.state) && tickProblems.has(s.id) && h('p', { class: 'note tick-problem' }, `Can't check this swap right now, so it tries again shortly: ${tickProblems.get(s.id)}`),
    !FINISHED.includes(s.state) && addressesView(s));
}

const orderOf = (id) => {
  const swaps = Object.values(loadSwaps()).filter((s) => (s.order ?? s.id) === id).sort((a, b) => a.id.localeCompare(b.id));
  return swaps.length ? swaps : [loadDirect()[id]].filter(Boolean);
};

// USDT0 from the Polygon wallet straight to the target, with no swap before it: a record shaped as a finished swap, so the onward
// card and everything after it serve it unchanged. The form's quote goes with it.
function startDirect() {
  const t = R.target(ui.target);
  const amount = units(ui.amount);
  const id = JSON.parse(W.new_nostr_key()).secret.slice(0, 16);
  saveDirect({
    id, order: id, direct: true, created_at: now(), state: 'done', polygon_owner: wallet.address,
    onward: { target: t.id, recipient: ui.recipient.trim() || ownAddressOn(t), route: ui.route ?? null }, terms: { polygon_amount: amount.toString() },
  });
  if (onward.leg?.options?.length) onwardQuotes.set(id, onward.leg);
  ui.openOrder = id;
  render();
}

function cancelCard(shown) {
  // The swaps as they are when the button is pressed: a card that looks the same can stay on screen while they move on.
  const current = () => shown.map((s) => loadSwaps()[s.id]).filter(Boolean);
  const cancel = async (dialog) => {
    dialog?.close();
    dialog?.remove();
    const swaps = current();
    try {
      // All or none, so no part of an order is dropped while another turns out to be paid.
      const problems = await Promise.all(swaps.map((s) => engine.cancelProblem(s)));
      const problem = problems.find(Boolean);
      if (problem) throw new Error(`This can't be cancelled, because ${problem}.`);
      await Promise.all(swaps.map((s) => withSwap(s.id, (fresh) => engine.set(fresh, { state: 'cancelled', status: '' }))));
      // So each maker frees what it held for these swaps now, not at the end of its lock window.
      for (const s of swaps) engine.tellCancelled(s);
      ui.openOrder = null;
      render();
    } catch (e) {
      fail(e);
    }
  };
  const ask = () => {
    const swaps = current();
    // Until the recovery file is checked, the page hasn't shown where to pay or lock, so there is nothing to warn about.
    if (swaps.every((s) => s.state === 'recovery')) return cancel(null);
    const dialog = h('dialog', {},
      h('h3', {}, swaps.length > 1 ? `Cancel these ${swaps.length} swaps?` : 'Cancel this swap?'),
      h('p', { class: 'warn' }, 'If you have already sent the payment, don’t cancel. If one arrives afterwards, use Rescue with your recovery file to get it back.'),
      h('button', { class: 'btn', id: 'cancel-confirm', onclick: () => cancel(dialog) }, 'Cancel the swap'),
      h('button', { class: 'btn quiet', id: 'cancel-keep', onclick: () => { dialog.close(); dialog.remove(); } }, 'Keep it'));
    document.body.append(dialog);
    dialog.showModal();
  };
  return h('div', { class: 'card back' }, h('button', { class: 'btn quiet', id: 'cancel-order', onclick: ask }, 'Cancel'));
}

// ---- The onward leg, once an order's swaps are done (design section 6.7) ----
// Quotes shown on a card, by order, and the orders being followed. Nothing here holds funds: they stay in the wallet until sent.
const onwardQuotes = new Map();
// A route picked on the card itself, by order.
const onwardRoute = new Map();
const onwardFollowing = new Set();

const polygonTx = (hash) => h('a', { href: NETWORK.polygonExplorer('tx', hash), target: '_blank', rel: 'noopener noreferrer' }, 'Polygonscan');
const scanTx = (hash) => h('a', { href: `https://layerzeroscan.com/tx/${hash}`, target: '_blank', rel: 'noopener noreferrer' }, 'LayerZero Scan');

// An onward leg's steps by route, each [text, done, when], as the swap's own checklist draws them: before sending, the plan;
// after, how far it got. Times are kept from when each step was done; a leg from before they were kept shows the ticks alone.
function onwardSteps(route, leg, t, recipient) {
  const l = leg ?? {};
  const toUsdc = ['Swap USDT0 for USDC on Uniswap', !!l.usdc, l.usdc_at];
  const burn = ['Burn the USDC with Circle\'s CCTP', !!l.burn_hash, l.burn_at];
  const dest = t.eurc ?? null;
  switch (route) {
    case 'usdt0': return [['Send through USDT0\'s bridge from Polygon', !!l.hash, l.sent_at], [`LayerZero delivers it on ${t.name}`, l.state === 'delivered', l.done_at]];
    case 'mesh': return [['Send through USDT0\'s bridge from Polygon', !!l.hash, l.sent_at], ['Hop 1: LayerZero delivers it to USDT0\'s composer on Arbitrum', !!l.hop1_at, l.hop1_at],
      [`Hop 2: the Legacy Mesh pays it on ${t.name}`, l.state === 'delivered', l.done_at]];
    case 'oneclick': return [['Pay NEAR Intents\' deposit address from Polygon', !!l.hash, l.sent_at], [`NEAR Intents pays it on ${t.name}`, l.state === 'delivered', l.done_at]];
    case 'relay': return [['Approve, then deposit with Relay from Polygon', !!l.hash, l.sent_at], [`Relay pays it on ${t.name}`, l.state === 'delivered', l.done_at]];
    case 'uniswap': return [[`Swap USDT0 for USDC on Uniswap, paid to ${short(recipient)}`, !!l.usdc, l.usdc_at]];
    case 'cctp': return [toUsdc, burn, [`Circle mints it on ${t.name}, to ${short(recipient)}`, l.cctp?.state === 'minted', l.cctp?.minted_at]];
    case 'eurc': return [toUsdc, burn, [`Circle mints it to your wallet on ${dest?.name ?? t.name}`, l.cctp?.state === 'minted', l.cctp?.minted_at],
      [`Swap it for EURC on ${dest?.name ?? t.name}, paid to ${short(recipient)}`, l.base?.state === 'done', l.base?.done_at]];
    default: return [];
  }
}

const onwardAgreed = new Set();
// The form's tick for a custodial way in, by source and route, kept apart from the box, which a redraw rebuilds.
const formAgreed = new Set();

function onwardCard(swaps) {
  const order = swaps[0].order ?? swaps[0].id;
  const { recipient } = swaps[0].onward;
  const t = R.target(swaps[0].onward.target);
  const amount = swaps.reduce((n, s) => n + BigInt(s.terms.polygon_amount), 0n);
  const sent = loadOnward(order);
  const head = [h('h3', {}, swaps[0].direct ? `To ${R.label(t)}` : `Then: ${R.label(t)}`), h('p', { class: 'note mono onward-to' }, `To ${recipient}`)];
  if (['eurc', 'cctp'].includes(sent?.route) && sent.burn_hash) return eurcCard(order, sent, head, recipient);
  if (sent?.route === 'uniswap' && sent.usdc) {
    return h('div', { class: 'card onward', id: 'onward' }, head, checklist(sent.at, onwardSteps('uniswap', sent, t, recipient)), h('p', { class: 'good onward-state' }, `Swapped on Uniswap: ${show(BigInt(sent.usdc))} USDC paid to ${short(recipient)}. `, polygonTx(sent.swap_hash)));
  }
  if (sent?.hash) {
    if (!['delivered', 'refunded'].includes(sent.state)) followOnward(order, t);
    const cls = sent.state === 'delivered' ? 'good' : ['problem', 'stuck'].includes(sent.state) ? 'warn' : sent.state === 'refunded' ? 'note' : 'status spin';
    return h('div', { class: 'card onward', id: 'onward' }, head,
      checklist(sent.at, onwardSteps(sent.route, sent, t, recipient)),
      h('p', { class: `${cls} onward-state` }, sent.text ?? 'Sent. Waiting for it to be seen…'),
      h('p', { class: 'note' }, `${R.ROUTE_NAMES[sent.route]}, ${show(BigInt(sent.amount))} USDT0 sent: `, polygonTx(sent.hash), ['usdt0', 'mesh'].includes(sent.route) && [' · ', scanTx(sent.hash)]),
      sent.route === 'mesh' && sent.state === 'stuck' && meshRescue(order, sent, t),
      sent.route === 'usdt0' && sent.state !== 'delivered' && t.oftIn && deliverView({ stalledAt: sent.stalled_at, hash: sent.hash, reader: readerFor(t.oftIn), chain: t.oftIn, where: t.name, onSent: (tx) => saveOnward(order, { ...loadOnward(order), deliver_tx: tx }) }),
      sent.route === 'oneclick' && sent.state !== 'delivered' && nearStatusLink(sent.deposit),
      sent.route === 'relay' && relayStatusLink(sent.request_id),
      sent.route === 'oneclick' && sent.state !== 'delivered' && quoteCopyButton(sent.response, sent.deposit));
  }
  const quoted = onwardQuotes.get(order);
  // The route chosen on the form, unless changed here; else the first.
  const wanted = onwardRoute.get(order) ?? swaps[0].onward.route;
  const best = quoted?.options.find((o) => o.route === wanted) ?? quoted?.options[0];
  const status = h('p', { class: 'status', id: 'onward-status' });
  // Ticked for this leg and this route, and kept apart from the box itself: a redraw keeps the box on screen but builds a new one,
  // so the button reads the tick from here, and changing the route asks again.
  const agreeKey = `${order}|${best?.route}`;
  if (best && R.CUSTODIAL.has(best.route)) setTrustClaim(true);
  const agree = h('input', { type: 'checkbox', id: 'onward-agree', checked: onwardAgreed.has(agreeKey), onchange: (e) => { if (e.target.checked) onwardAgreed.add(agreeKey); else onwardAgreed.delete(agreeKey); } });
  // Only a custodial route asks for a tick: one without custody has its terms shown, and nothing to agree to.
  const needsAgree = !!best && R.CUSTODIAL.has(best.route);
  const quote = async () => {
    status.textContent = 'Quoting…';
    try {
      onwardQuotes.set(order, await R.quoteLeg(t, amount, recipient, wallet.address, legDeps()));
      if (!onwardQuotes.get(order).options.length) throw new Error(`No route to ${R.label(t)} can quote this now: ${onwardQuotes.get(order).errors[0] ?? 'none answered'}.`);
    } catch (e) {
      status.textContent = '';
      fail(e);
    }
    render();
  };
  const sendIt = async (button) => {
    if (needsAgree && !onwardAgreed.has(agreeKey)) return fail(new Error('Tick the box once you have read what this route trusts.'));
    button.disabled = true;
    try {
      await sendOnward(order, t, recipient, amount, best, (text) => { status.textContent = text; });
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
    render();
  };
  if (!best) {
    return h('div', { class: 'card onward', id: 'onward' }, head,
      h('p', { class: 'note' }, swaps[0].direct ? `Send ${show(amount)} USDT0 from your Polygon wallet.` : `The swap paid ${show(amount)} USDT0 to your Polygon wallet. Send it on now, or later, or keep it there.`),
      walletView(),
      h('button', { class: 'btn', id: 'onward-quote', disabled: !wallet, onclick: quote }, 'Quote the route'),
      status);
  }
  return h('div', { class: 'card onward', id: 'onward' }, head,
    checklist(undefined, onwardSteps(best.route, null, t, recipient)),
    h('dl', { class: 'facts' },
      h('div', {}, h('dt', {}, 'You send'), h('dd', {}, `${show(amount)} USDT0 from Polygon`)),
      h('div', {}, h('dt', {}, 'You receive'), h('dd', { id: 'onward-receive' }, `${R.cents(best.out, best.decimals)} ${R.label(t)}`)),
      h('div', {}, h('dt', {}, 'Route'), h('dd', {}, legLine(best, best.route === wanted ? ', your choice' : ''))),
      quoted.options.filter((o) => o !== best).map((o) => h('div', { class: 'leg-other' }, h('dt', {}, 'Or'), h('dd', {},
        h('button', { class: 'link route-pick', type: 'button', 'data-route': o.route, title: 'Use this route instead', onclick: () => { onwardRoute.set(order, o.route); render(); } }, legLine(o, `: ${R.cents(o.out, o.decimals)}`)))))),
    h('p', { class: `warn onward-trust${R.CUSTODIAL.has(best.route) ? ' custodial-box' : ''}` }, R.TRUST[best.route]),
    needsAgree && h('label', { class: 'check' }, agree, ' I have read this'),
    walletView(),
    h('button', { class: 'btn', id: 'onward-send', disabled: !wallet, onclick: (e) => sendIt(e.currentTarget) }, `Send through ${R.ROUTE_NAMES[best.route]}`),
    h('button', { class: 'btn quiet', id: 'onward-requote', onclick: quote }, 'Quote again'),
    status);
}

// A two-hop leg whose second hop failed: the composer holds it until someone sends it back to the Polygon wallet or tries hop 2
// again. Either is a call on Arbitrum, from any wallet with a little ETH; this page uses the connected one.
function meshRescue(order, leg, t) {
  const status = h('p', { class: 'status', id: 'mesh-rescue-status' });
  const go = async (kind, button) => {
    button.disabled = true;
    try {
      if (!wallet) throw new Error('Connect a wallet first. Any wallet with a little ETH on Arbitrum can do this.');
      status.textContent = 'Checking what the composer holds…';
      const call = await R.meshRescueCall(kind, leg, t, orderOf(order)[0].polygon_owner, legDeps());
      const arb = readerFor(R.ARBITRUM);
      const eth = await arb.balance(wallet.address);
      if (eth <= call.extra) throw new Error(`Your wallet has ${(Number(eth) / 1e18).toFixed(6)} ETH on Arbitrum. It needs a little more than ${(Number(call.extra) / 1e18).toFixed(6)} for this and its gas.`);
      await arb.simulate({ from: wallet.address, ...call });
      status.textContent = `Waiting for ${wallet.name}, on Arbitrum…`;
      const what = kind === 'refund' ? { title: 'Return it to Polygon', detail: `Asks USDT0's composer on Arbitrum to send ${show(BigInt(leg.amount))} USDT0 back to ${short(orderOf(order)[0].polygon_owner)} on Polygon.` }
        : { title: `Try hop 2 to ${t.name} again`, detail: `Asks USDT0's composer on Arbitrum to send ${show(BigInt(leg.amount))} USDT0 on through the Legacy Mesh to ${short(orderOf(order)[0].onward.recipient)}.` };
      const hash = await wallet.send(call, what);
      saveOnward(order, { ...loadOnward(order), [`${kind}_hash`]: hash, state: kind === 'refund' ? 'refunding' : 'verifying', text: kind === 'refund' ? 'Going back to Polygon. Waiting for LayerZero to see it…' : 'Hop 2 sent again. Waiting for LayerZero to see it…' });
      status.textContent = '';
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
    render();
  };
  return h('div', { class: 'mesh-rescue' },
    h('button', { class: 'btn', id: 'mesh-refund', onclick: (e) => go('refund', e.currentTarget) }, 'Return it to my Polygon wallet'),
    leg.stuck?.retryable && h('button', { class: 'btn quiet', id: 'mesh-retry', onclick: (e) => go('retry', e.currentTarget) }, `Try hop 2 to ${t.name} again`),
    status);
}

// Send the leg from the taker's wallet, as `best` quoted it, re-quoted at the last moment. For 1Click the deposit address is stored
// before anything is sent, so a page closed mid-way still knows where the funds went.
async function sendOnward(order, t, recipient, amount, best, say) {
  const s0 = orderOf(order)[0];
  if (!wallet || wallet.address.toLowerCase() !== s0.polygon_owner.toLowerCase()) throw new Error(`Connect the wallet the swap paid, ${s0.polygon_owner}.`);
  const held = await polygon.tokenBalance(NETWORK.token, wallet.address);
  if (held < amount) throw new Error(`This wallet holds ${show(held)} USDT0, less than the ${show(amount)} to send. Nothing was sent.`);
  const pols = await polygon.balance(wallet.address);
  if (best.route === 'eurc') return sendViaUsdc(order, amount, best, say, { domain: t.eurc.domain, mintTo: wallet.address, where: `your wallet on ${t.name}` });
  if (best.route === 'cctp') return sendViaUsdc(order, amount, best, say, { domain: t.cctp, mintTo: recipient, where: `${short(recipient)} on ${t.name}` });
  if (best.route === 'uniswap') return sendViaUsdc(order, amount, best, say, { payTo: recipient });
  if (best.route === 'usdt0') {
    say('Checking the bridge fee…');
    const fresh = await R.quoteBridge(t, amount, recipient, { polygon, W });
    if (fresh.feeWei > best.feeWei + best.feeWei / 5n) throw new Error(`The bridge fee rose to ${polFee(fresh.feeWei)}. Quote again to see it. Nothing was sent.`);
    // The send itself is about 515–566k gas (assumptions section 5.3): about 0.2 POL at 350 gwei.
    if (pols < fresh.feeWei + LEG_GAS_WEI) throw new Error(`This wallet needs ${polFee(fresh.feeWei + LEG_GAS_WEI)} for the bridge fee and gas. Nothing was sent.`);
    const call = { from: wallet.address, to: R.POLYGON_OFT, data: W.build_oft_send_call(t.eid, recipient, amount.toString(), fresh.feeWei.toString(), wallet.address), value: `0x${fresh.feeWei.toString(16)}` };
    await polygon.simulate(call);
    say(`Waiting for ${wallet.name}…`);
    const hash = await wallet.send(call, { title: 'Send through the USDT0 bridge', detail: `${show(amount)} USDT0 to ${R.label(t)}, with ${polFee(fresh.feeWei)} for the bridge.` });
    saveOnward(order, { route: 'usdt0', hash, amount: amount.toString(), state: 'sent', text: 'Sent. Waiting for LayerZero to see it…', at: now(), sent_at: now() });
    return;
  }
  if (best.route === 'mesh') {
    say('Checking both hops\' fees and what the Legacy Mesh can pay out…');
    const fresh = await R.quoteMesh(t, amount, recipient, legDeps());
    if (fresh.feeWei > best.feeWei + best.feeWei / 5n) throw new Error(`The bridge fee rose to ${polFee(fresh.feeWei)}. Quote again to see it. Nothing was sent.`);
    if (fresh.out < best.out) throw new Error(`Now ${R.cents(fresh.out, 6)} would arrive, less than the ${R.cents(best.out, 6)} quoted. Quote again to see it. Nothing was sent.`);
    // The send is 360–570k gas (assumptions section 5.3, and a fork run of a two-hop send): about 0.2 POL at 350 gwei.
    if (pols < fresh.feeWei + LEG_GAS_WEI) throw new Error(`This wallet needs ${polFee(fresh.feeWei + LEG_GAS_WEI)} for both hops' fees and gas. Nothing was sent.`);
    const { to, options, hop2Fee } = fresh.mesh;
    const call = { from: wallet.address, to: R.POLYGON_OFT, data: W.build_two_hop_send_call(t.mesh, to, amount.toString(), options, hop2Fee, fresh.feeWei.toString(), wallet.address), value: `0x${fresh.feeWei.toString(16)}` };
    await polygon.simulate(call);
    say(`Waiting for ${wallet.name}…`);
    const hash = await wallet.send(call, { title: 'Send through the USDT0 bridge and the Legacy Mesh', detail: `${show(amount)} USDT0 to ${R.label(t)}, in two hops through Arbitrum, with ${polFee(fresh.feeWei)} for both. About ${R.cents(fresh.out, 6)} arrives.` });
    saveOnward(order, { route: 'mesh', hash, amount: amount.toString(), mesh: fresh.mesh, state: 'sent', text: 'Sent. Waiting for LayerZero to see it…', at: now(), sent_at: now() });
    return;
  }
  if (best.route === 'relay') {
    say('Asking Relay for its order…');
    if (pols < 50000000000000000n) throw new Error('This wallet needs a little POL, about 0.05, for the approval and the deposit. Nothing was sent.');
    const req = RL.request({ originChainId: RL.CHAIN_IDS.pol, originCurrency: R.USDT0, destinationChainId: t.relay.chainId, destinationCurrency: t.relay.currency, amount, user: wallet.address, recipient });
    // At most 1% under what was shown, or it is quoted again for the taker to see.
    const q = RL.checkQuote(await RL.quote(req), req, { minOut: best.out - best.out / 100n });
    saveOnward(order, { route: 'relay', request_id: q.requestId, amount: amount.toString(), expected: q.out.toString(), min_out: q.minOut.toString(), state: 'quoted', at: now() });
    say(`Step 1 of 2, in ${wallet.name}: approve. It lets Relay's depository take ${show(amount)} USDT0 from this wallet. Nothing moves yet.`);
    await approveExactly(polygon, R.USDT0, RL.DEPOSITORY, amount, {}, { title: 'Step 1 of 2: approve USDT0', detail: `Lets Relay's depository take ${show(amount)} USDT0 for this order. Nothing moves yet.` });
    const call = { from: wallet.address, ...q.calls[q.calls.length - 1] };
    await polygon.simulate(call);
    say(`Step 2 of 2, in ${wallet.name}: deposit ${show(amount)} USDT0 with Relay.`);
    const hash = await wallet.send(call, { title: 'Step 2 of 2: deposit with Relay', detail: `${show(amount)} USDT0 into Relay's depository, for about ${R.cents(q.out, best.decimals)} ${R.label(t)}, at least ${R.cents(q.minOut, best.decimals)}.` });
    saveOnward(order, { ...loadOnward(order), hash, state: 'sent', text: 'Sent. Waiting for Relay to see the deposit…', sent_at: now() });
    return;
  }
  say('Asking NEAR Intents for a deposit address…');
  if (pols < 50000000000000000n) throw new Error('This wallet needs a little POL, about 0.05, for the transfer. Nothing was sent.');
  const req = OC.request({ origin: R.POLYGON_USDT0_ONECLICK, destination: t.oneclick.id, amount: amount.toString(), recipient, refundTo: wallet.address, dry: false });
  const resp = await OC.quote(req);
  // At most 1% under what was shown, or it is quoted again for the taker to see.
  const q = OC.checkQuote(resp, req, { minOut: best.out - best.out / 100n, ours: [wallet.address, recipient, NETWORK.token, R.POLYGON_OFT], depositOk: (a) => !W.polygon_address_problem(a) });
  saveOnward(order, { route: 'oneclick', deposit: q.depositAddress, response: resp, amount: amount.toString(), state: 'quoted', at: now() });
  const call = { from: wallet.address, to: NETWORK.token, data: W.build_transfer_call(q.depositAddress, amount.toString()) };
  await polygon.simulate(call);
  say(`Waiting for ${wallet.name}…`);
  const hash = await wallet.send(call, { title: 'Send to NEAR Intents', detail: `${show(amount)} USDT0 to its deposit address ${short(q.depositAddress)}, for ${R.cents(BigInt(q.amountOut), best.decimals)} ${R.label(t)}.` });
  saveOnward(order, { ...loadOnward(order), hash, state: 'sent', text: 'Sent. Waiting for NEAR Intents to see the deposit…', sent_at: now() });
  OC.submitDeposit(hash, q.depositAddress).catch((e) => log('warn', `NEAR Intents' deposit notice: ${e.message}`));
}

// ---- USDC and EURC without custody: Uniswap and CCTP from Polygon; for EURC then Aerodrome on Base, or a gasless CoW order ----
// Each step is stored as it is sent, so a page closed part way picks up where it was.

async function polygonMined(hash, what) {
  for (let i = 0; i < 90; i++) {
    const r = await polygon.receipt(hash).catch(() => null);
    if (r) {
      if (!r.success) throw new Error(`The ${what} failed on Polygon.`);
      return;
    }
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  throw new Error(`The ${what} hasn't been mined on Polygon after three minutes. Check your wallet.`);
}

async function destMined(dest, hash, what) {
  for (let i = 0; i < 90; i++) {
    const r = await readerFor(dest).receipt(hash).catch(() => null);
    if (r) {
      if (!r.success) throw new Error(`The ${what} failed on ${dest.name}.`);
      return;
    }
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  throw new Error(`The ${what} hasn't been mined on ${dest.name} after three minutes. Check your wallet.`);
}

// Approve exactly `amount` of `token` for `spender`, if what is approved now is less. Returns whether it asked.
async function approveExactly(chainReader, token, spender, amount, ride, what) {
  if ((await chainReader.allowance(token, wallet.address, spender)) >= amount) return false;
  const hash = await wallet.send({ to: token, data: W.build_approve_call(spender, amount.toString()), ...ride }, what);
  await (ride.chain ? destMined(ride.chain, hash, 'approval') : polygonMined(hash, 'approval'));
  return true;
}

// On Polygon: USDT0 to USDC on Uniswap, then burn it with CCTP to the recipient's chain. Up to four prompts, each labelled.
// USDT0 to USDC on Uniswap, then, unless `payTo` takes the USDC on Polygon, a CCTP burn to `mintTo` on chain `domain`.
async function sendViaUsdc(order, amount, best, say, { domain, mintTo, where, payTo }) {
  const prior = loadOnward(order)?.route === best.route ? loadOnward(order) : null;
  let leg = prior ?? { route: best.route, amount: amount.toString(), at: now() };
  const n = payTo ? 2 : 4;
  const save = (fields) => { leg = { ...leg, ...fields }; saveOnward(order, leg); };
  save({});
  if (!leg.usdc) {
    say(`Step 1 of ${n}, in ${wallet.name}: approve. It lets Uniswap take ${show(amount)} USDT0 from this wallet for the swap. Nothing moves yet.`);
    await approveExactly(polygon, R.USDT0, R.POLYGON_DEX.uniRouter, amount, {}, { title: `Step 1 of ${n}: approve USDT0`, detail: `Lets Uniswap take ${show(amount)} USDT0 for the swap. Nothing moves yet.` });
    const quoted = await R.quoteUniswap(polygon, W, amount);
    if (quoted < best.usdc - best.usdc / 100n) throw new Error(`Uniswap now gives ${show(quoted)} USDC, less than shown. Quote again. Nothing was swapped.`);
    // Paid to whoever takes the USDC on Polygon: the recipient, or this wallet for the CCTP burn that follows.
    const to = payTo ?? wallet.address;
    const before = await polygon.tokenBalance(R.POLYGON_DEX.usdc, to);
    const call = { to: R.POLYGON_DEX.uniRouter, data: W.build_uni_swap_call(R.USDT0, R.POLYGON_DEX.usdc, R.POLYGON_DEX.fee, to, amount.toString(), R.minOut(quoted).toString()) };
    await polygon.simulate({ from: wallet.address, ...call });
    say(`Step 2 of ${n}, in ${wallet.name}: swap ${show(amount)} USDT0 for at least ${R.cents(R.minOut(quoted), 6)} USDC on Uniswap${payTo ? `, paid to ${short(payTo)}` : ''}.`);
    const hash = await wallet.send(call, { title: `Step 2 of ${n}: swap to USDC`, detail: `${show(amount)} USDT0 for about ${R.cents(quoted, 6)} USDC on Uniswap, at least ${R.cents(R.minOut(quoted), 6)}${payTo ? `, paid to ${short(payTo)}` : ''}.` });
    save({ swap_hash: hash });
    await polygonMined(hash, 'swap');
    save({ usdc: (await polygon.tokenBalance(R.POLYGON_DEX.usdc, to) - before).toString(), usdc_at: now() });
  }
  if (payTo) return;
  const usdc = BigInt(leg.usdc);
  say(`Step 3 of 4, in ${wallet.name}: approve. It lets Circle's CCTP take ${show(usdc)} USDC from this wallet. Nothing moves yet.`);
  await approveExactly(polygon, R.POLYGON_DEX.usdc, R.CCTP.tokenMessenger, usdc, {}, { title: 'Step 3 of 4: approve USDC', detail: `Lets Circle's CCTP take ${show(usdc)} USDC to move it. Nothing moves yet.` });
  const maxFee = await R.cctpMaxFee(usdc, domain);
  if (maxFee > best.cctpFee + best.cctpFee / 5n + 10000n) throw new Error(`Circle's fee rose to ${show(maxFee)} USDC. Quote again. Your USDC stays in your Polygon wallet.`);
  const burn = { to: R.CCTP.tokenMessenger, data: W.build_cctp_burn_call(usdc.toString(), domain, mintTo, R.POLYGON_DEX.usdc, maxFee.toString(), R.CCTP.finality) };
  await polygon.simulate({ from: wallet.address, ...burn });
  say(`Step 4 of 4, in ${wallet.name}: send ${show(usdc)} USDC to ${where} through Circle's CCTP. Circle keeps at most ${show(maxFee)}.`);
  const hash = await wallet.send(burn, { title: 'Step 4 of 4: Circle\'s CCTP', detail: `${show(usdc)} USDC to ${where}; Circle keeps at most ${show(maxFee)} and mints the rest there.` });
  save({ burn_hash: hash, burn_at: now(), max_fee: maxFee.toString(), where, mint_to: mintTo, mint_domain: domain, cctp: { state: 'sent', text: 'Burned on Polygon. Waiting for Circle to mint…' } });
}

function eurcCard(order, leg, head, recipient) {
  followCctp(order);
  const dest = R.target(orderOf(order)[0].onward.target).eurc ?? R.BASE;
  const done = leg.base?.state === 'done';
  const status = h('p', { class: 'status', id: 'onward-status' });
  const swap = async (button) => {
    button.disabled = true;
    try {
      await swapOnBase(order, recipient, (text) => { status.textContent = text; });
    } catch (e) {
      status.textContent = '';
      fail(e);
    } finally {
      button.disabled = false;
    }
    render();
  };
  const cctp = leg.cctp ?? {};
  return h('div', { class: 'card onward', id: 'onward' }, head,
    checklist(leg.at, onwardSteps(leg.route, leg, R.target(orderOf(order)[0].onward.target), recipient)),
    h('p', { class: cctp.state === 'minted' ? 'good' : 'status spin' }, cctp.text ?? 'Waiting for Circle…', ' ', polygonTx(leg.burn_hash), cctp.mint_tx && [' · ', leg.route === 'eurc' ? h('a', { href: dest.explorer(cctp.mint_tx), target: '_blank', rel: 'noopener noreferrer' }, dest.explorerName) : h('span', { class: 'mono', title: cctp.mint_tx }, `minted in ${short(cctp.mint_tx)}`)]),
    cctp.state !== 'minted' && selfMintView({ offered: !!leg.mint_offered, ...cctpOutMint(order, leg), onMint: (say) => mintCctpOutYourself(order, say), withWallet: true }),
    leg.base?.text && h('p', { class: done ? 'good onward-state' : leg.base.state === 'problem' ? 'warn' : 'status spin onward-state' }, leg.base.text, leg.base.hash && [' ', h('a', { href: dest.explorer(leg.base.hash), target: '_blank', rel: 'noopener noreferrer' }, dest.explorerName)]),
    leg.route === 'eurc' && cctp.state === 'minted' && !leg.base?.hash && !leg.base?.uid && [
      h('p', { class: 'note' }, `The USDC is in your wallet on ${dest.name}. Swap it for EURC, paid to ${short(recipient)}. Your wallet switches to ${dest.name}: ${dest.aero ? 'with ETH there it swaps on Aerodrome; without, you' : 'you'} sign a permit and a CoW order, and solvers pay the gas.`),
      walletView(),
      h('button', { class: 'btn', id: 'eurc-swap', disabled: !wallet, onclick: (e) => swap(e.currentTarget) }, `Swap to EURC on ${dest.name}`),
      status,
    ]);
}

// What Circle's mint gives a leg out of Polygon, as its `cctp` keeps it.
function cctpOutMinted(leg, m, hash, by) {
  const body = m.decodedMessage?.decodedMessageBody ?? {};
  const minted = BigInt(body.amount ?? leg.usdc) - BigInt(body.feeExecuted ?? 0);
  return { state: 'minted', minted_at: now(), ...(hash ? { mint_tx: hash } : {}), minted: minted.toString(), text: `${by} minted ${show(minted)} USDC to ${leg.where ?? 'your wallet on Base'}.` };
}

// Where a leg out of Polygon mints: as saved at the burn, or for a leg burned before that was saved, as the route sends it (EURC to
// the Polygon wallet on the EURC chain, USDC to the recipient).
function cctpOutMint(order, leg) {
  const o = orderOf(order)[0];
  const t = R.target(o.onward.target);
  if (leg.mint_to && leg.mint_domain !== undefined) return { dest: leg.mint_domain, to: leg.mint_to };
  return leg.route === 'eurc' ? { dest: t.eurc.domain, to: o.polygon_owner } : { dest: t.cctp, to: o.onward.recipient };
}

async function mintCctpOutYourself(order, say) {
  const leg = loadOnward(order);
  const { dest, to } = cctpOutMint(order, leg);
  const { m, hash, by } = await mintAttested({ from: R.CCTP.polygonDomain, burnHash: leg.burn_hash, dest, to, say });
  saveOnward(order, { ...loadOnward(order), cctp: cctpOutMinted(leg, m, hash, by) });
}

// Circle's attestation and the forwarded mint, from its own API.
function followCctp(order) {
  if (onwardFollowing.has(order)) return;
  onwardFollowing.add(order);
  const step = async () => {
    const leg = loadOnward(order);
    try {
      if (leg.cctp?.state !== 'minted') {
        const res = await fetch(`${R.CCTP.iris}/v2/messages/${R.CCTP.polygonDomain}?transactionHash=${leg.burn_hash}`);
        const m = res.ok ? (await res.json()).messages?.[0] : null;
        if (m?.forwardTxHash) {
          saveOnward(order, { ...leg, cctp: cctpOutMinted(leg, m, m.forwardTxHash, 'Circle') });
          if (ui.openOrder === order) render();
        } else if (m?.status) {
          const text = m.status === 'complete' ? 'Attested. Waiting for Circle to mint…' : 'Burned on Polygon. Waiting for Circle\'s attestation…';
          const f = X.attestedFields(leg, m, now());
          if (text !== leg.cctp?.text || f) {
            saveOnward(order, { ...leg, ...f, cctp: { ...leg.cctp, state: 'sent', text } });
            if (ui.openOrder === order) render();
          }
        }
      } else if (leg.base?.uid && leg.base.state !== 'done') {
        const res = await fetch(`${(R.target(orderOf(order)[0].onward.target).eurc ?? R.BASE).cowApi}/orders/${leg.base.uid}`);
        const o = res.ok ? await res.json() : null;
        if (o?.status === 'fulfilled') {
          saveOnward(order, { ...leg, base: { ...leg.base, state: 'done', done_at: now(), text: `Swapped on CoW: ${R.cents(BigInt(o.executedBuyAmount), 6)} EURC paid to ${short(orderOf(order)[0].onward.recipient)}.` } });
          if (ui.openOrder === order) render();
        } else if (o && ['expired', 'cancelled'].includes(o.status)) {
          saveOnward(order, { ...leg, base: { state: 'problem', text: `The CoW order ${o.status}. Your USDC is still in your wallet there; swap it again.` } });
          if (ui.openOrder === order) render();
        }
      }
    } catch (e) {
      log('warn', `following EURC: ${e.message}`);
    }
    const now2 = loadOnward(order);
    if (now2.cctp?.state === 'minted' && (!now2.base?.uid || now2.base.state === 'done' || now2.base.state === 'problem')) onwardFollowing.delete(order);
    else setTimeout(step, 6000);
  };
  step();
}

// The swap on the EURC chain, from the taker's wallet: on Aerodrome with its own gas (Base only), or a gasless CoW order with a permit
// as its pre-hook.
async function swapOnBase(order, recipient, say) {
  const leg = loadOnward(order);
  const dest = R.target(orderOf(order)[0].onward.target).eurc;
  const owner = orderOf(order)[0].polygon_owner;
  if (!wallet || wallet.address.toLowerCase() !== owner.toLowerCase()) throw new Error(`Connect the wallet the USDC went to, ${owner}.`);
  const put = (base) => { saveOnward(order, { ...loadOnward(order), base }); render(); };
  const base = await buyEurc({ dest, owner, minted: BigInt(leg.cctp.minted), recipient, say, onSent: put });
  put(base);
  if (base.uid) onwardFollowing.delete(order);
}

// USDC minted to the taker's own wallet on an EURC chain, swapped for EURC paid to `recipient`: on Base on Aerodrome when the wallet
// has ETH for it, otherwise through a gasless CoW order. Returns the step's record: done for Aerodrome (`onSent` sees it sent), sent
// for CoW, whose fill its follower reads.
async function buyEurc({ dest, owner, minted, recipient, say, onSent }) {
  const reader = readerFor(dest);
  const held = await reader.tokenBalance(dest.usdc, owner);
  // What arrived for this transfer, or what the wallet holds if less: never more than either.
  const amountIn = minted < held ? minted : held;
  if (amountIn === 0n) throw new Error(`No USDC is in your wallet on ${dest.name}.`);
  const ride = { chain: dest };
  if (dest.aero && !(await R.baseGasShort(reader, owner))) {
    say(`In ${wallet.name}, on Base: approve, if needed, then swap on Aerodrome.`);
    await approveExactly(reader, dest.usdc, dest.aero.router, amountIn, ride, { title: 'Approve on Base', detail: `Lets Aerodrome take ${show(amountIn)} USDC for the swap. Nothing moves yet.` });
    const { out, tickSpacing } = await R.quoteAero(reader, W, amountIn);
    const call = { to: dest.aero.router, data: W.build_aero_swap_call(dest.usdc, dest.eurc, tickSpacing, recipient, BigInt(now() + 1200), amountIn.toString(), R.minOut(out).toString()), ...ride };
    await reader.simulate({ from: owner, ...call });
    const hash = await wallet.send(call, { title: 'Swap to EURC on Base', detail: `${show(amountIn)} USDC for about ${R.cents(out, 6)} EURC, at least ${R.cents(R.minOut(out), 6)}, paid to ${short(recipient)}.` });
    onSent({ hash, state: 'sent', text: `Swapping ${show(amountIn)} USDC for about ${R.cents(out, 6)} EURC…` });
    await destMined(dest, hash, 'swap');
    return { hash, state: 'done', done_at: now(), out: out.toString(), text: `Swapped on Aerodrome: about ${R.cents(out, 6)} EURC paid to ${short(recipient)}.` };
  }
  // Gasless: a permit and a CoW order, two signatures, which solvers settle.
  const { uid, buyAmount } = await placeCowOrder({ dest, sellToken: dest.usdc, permitName: 'USD Coin', sellSymbol: 'USDC', buyToken: dest.eurc, buySymbol: 'EURC', amountIn, receiver: recipient, say });
  return { uid, state: 'sent', text: `CoW order placed: ${show(amountIn)} USDC for at least ${R.cents(buyAmount, 6)} EURC. Waiting for a solver…` };
}

// A gasless CoW Protocol order on `dest`, from the taker's wallet: a permit for CoW's vault relayer, which the solver runs as the
// order's pre-hook, and the order itself. Two signatures, no gas. Returns its uid and the least it will buy.
// With no `permitName`, the wallet has approved CoW's vault relayer on chain already: no hook, and one signature, the order's.
async function placeCowOrder({ dest, sellToken, permitName, sellSymbol, buyToken, buySymbol, amountIn, receiver, say }) {
  const owner = wallet.address;
  const domainType = [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }];
  let appData = R.plainAppData;
  if (permitName) {
    const deadline = BigInt(now() + 3600);
    const nonce = BigInt(await readerFor(dest).call(sellToken, `0x7ecebe00${owner.slice(2).toLowerCase().padStart(64, '0')}`));
    const permit = {
      types: { EIP712Domain: domainType, Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'Permit',
      domain: { name: permitName, version: '2', chainId: dest.chainId, verifyingContract: sellToken },
      message: { owner, spender: R.COW.vaultRelayer, value: amountIn.toString(), nonce: nonce.toString(), deadline: deadline.toString() },
    };
    say(`Signature 1 of 2, in ${wallet.name}: a permit. It lets CoW Protocol take ${show(amountIn)} ${sellSymbol} for this swap only. It moves nothing, and costs no gas.`);
    const permitSig = await wallet.signTypedData(permit, dest, { title: 'Signature 1 of 2: permit', detail: `Lets CoW Protocol take ${show(amountIn)} ${sellSymbol} for this swap. No gas, nothing moves yet.` });
    appData = R.cowAppData(dest, W.build_permit_call(owner, R.COW.vaultRelayer, amountIn.toString(), deadline, permitSig), sellToken);
  }
  const which = permitName ? 'Signature 2 of 2' : 'Signature';
  const q = await R.quoteCow(dest, owner, receiver, amountIn, appData, sellToken, buyToken);
  const buyAmount = R.minOut(BigInt(q.quote.buyAmount));
  const orderMsg = {
    sellToken, buyToken, receiver, sellAmount: amountIn.toString(), buyAmount: buyAmount.toString(),
    validTo: Math.min(q.quote.validTo, now() + 1800), appData: W.keccak_text(appData), feeAmount: '0', kind: 'sell', partiallyFillable: false, sellTokenBalance: 'erc20', buyTokenBalance: 'erc20',
  };
  const typed = {
    types: {
      EIP712Domain: domainType,
      Order: [{ name: 'sellToken', type: 'address' }, { name: 'buyToken', type: 'address' }, { name: 'receiver', type: 'address' }, { name: 'sellAmount', type: 'uint256' }, { name: 'buyAmount', type: 'uint256' }, { name: 'validTo', type: 'uint32' }, { name: 'appData', type: 'bytes32' }, { name: 'feeAmount', type: 'uint256' }, { name: 'kind', type: 'string' }, { name: 'partiallyFillable', type: 'bool' }, { name: 'sellTokenBalance', type: 'string' }, { name: 'buyTokenBalance', type: 'string' }],
    },
    primaryType: 'Order',
    domain: { name: 'Gnosis Protocol', version: 'v2', chainId: dest.chainId, verifyingContract: R.COW.settlement },
    message: orderMsg,
  };
  say(`${which}, in ${wallet.name}: the order. ${show(amountIn)} ${sellSymbol} for at least ${R.cents(buyAmount, 6)} ${buySymbol}, paid to ${short(receiver)}. Solvers settle it and pay the gas.`);
  const signature = await wallet.signTypedData(typed, dest, { title: `${which}: CoW order`, detail: `${show(amountIn)} ${sellSymbol} for at least ${R.cents(buyAmount, 6)} ${buySymbol}, paid to ${short(receiver)}. No gas.` });
  const res = await fetch(`${dest.cowApi}/orders`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...orderMsg, signingScheme: 'eip712', signature, from: owner, quoteId: q.id, appData, appDataHash: orderMsg.appData }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`CoW refused the order: ${body?.description ?? body?.errorType ?? `HTTP ${res.status}`}. Your ${sellSymbol} is still in your wallet on ${dest.name}.`);
  return { uid: body, buyAmount };
}

// Follow a sent leg until it is delivered or refunded, every few seconds, whatever is on screen.
function followOnward(order, t) {
  if (onwardFollowing.has(order)) return;
  onwardFollowing.add(order);
  const step = async () => {
    const leg = loadOnward(order);
    let st;
    let stalled = false;
    try {
      if (leg.route === 'usdt0') {
        const m = await R.scanMessage(leg.hash);
        st = R.scanState(m);
        // Verified there but not delivered, where the page can read that chain (USDT0's chains it also brings in from).
        if (st.state === 'verifying' && t.oftIn) stalled = !!(await R.undeliveredCall(m, readerFor(t.oftIn), W).catch(() => null));
      } else {
        st = leg.route === 'mesh' ? await R.meshState(leg, t, legDeps())
          : leg.route === 'relay' ? RL.statusState(await RL.status(leg.request_id))
          : OC.statusState(await OC.status(leg.deposit), (v) => `${R.cents(BigInt(v ?? 0), t.oneclick.decimals)} ${t.token}`);
      }
    } catch (e) {
      log('warn', `following the onward leg: ${e.message}`);
    }
    const stalledAt = stalled ? leg.stalled_at ?? now() : null;
    if (leg.route === 'usdt0' && st && stalledAt !== (leg.stalled_at ?? null)) {
      saveOnward(order, { ...loadOnward(order), stalled_at: stalledAt });
      if (ui.openOrder === order) render();
    }
    // A two-hop leg also keeps its first message's guid, which a rescue names, and when hop 1 arrived.
    const hop1 = st?.hop1 && !leg.hop1_at ? { hop1_at: now() } : {};
    if (st && (st.state !== leg.state || st.text !== leg.text || (st.guid && st.guid !== leg.guid) || hop1.hop1_at)) {
      saveOnward(order, { ...loadOnward(order), state: st.state, text: st.text, dest_tx: st.destTx ?? leg.dest_tx ?? null, ...(st.guid ? { guid: st.guid } : {}), ...(st.stuck ? { stuck: st.stuck } : {}), ...hop1,
        ...(st.state === 'delivered' && !leg.done_at ? { done_at: now() } : {}) });
      if (ui.openOrder === order) render();
    }
    if (st && ['delivered', 'refunded'].includes(st.state)) onwardFollowing.delete(order);
    else setTimeout(step, st?.state === 'stuck' ? 20000 : 6000);
  };
  step();
}

// Whether a sent leg has nothing left to happen: delivered or back, by route. Unsent legs are not finished, nor started.
function legFinished(leg) {
  if (!leg) return false;
  if (leg.route === 'uniswap') return !!leg.usdc;
  if (leg.route === 'cctp') return leg.cctp?.state === 'minted';
  if (leg.route === 'eurc') return leg.base?.state === 'done';
  return ['delivered', 'refunded'].includes(leg.state);
}
const legSent = (leg) => !!(leg?.hash || leg?.burn_hash || leg?.usdc);
const inboundFinished = (rec) => ['delivered', 'refunded'].includes(rec.state) || !!rec.amount_out && ['cctp-in', 'cctp-straight', 'cow-same'].includes(rec.route);

// A finished swap or leg closed: back to the swap form, empty, ready for the next one.
function backToForm() {
  Object.assign(ui, { openOrder: null, inbound: null, amount: '' });
  amountInput.value = '';
  if (location.hash && location.hash !== '#swap') location.hash = '#swap';
  render();
}

function orderView(swaps) {
  if (swaps[0]?.direct) {
    const sent = loadOnward(swaps[0].id);
    const went = sent?.hash || sent?.burn_hash || sent?.usdc;
    return [onwardCard(swaps), h('div', { class: 'card back' }, h('button', { class: 'btn quiet', id: 'order-back', onclick: () => { if (went) backToForm(); else { ui.openOrder = null; render(); } } }, went ? 'OK' : 'Cancel. Nothing was sent'))];
  }
  const waiting = swaps.filter((s) => s.state === 'recovery');
  const finished = swaps.every((s) => FINISHED.includes(s.state));
  const back = h('div', { class: 'card back' }, h('button', { class: 'btn quiet', id: 'order-back', onclick: () => { if (finished) backToForm(); else { ui.openOrder = null; render(); } } }, finished ? 'OK' : 'Back'));
  // Back would leave it open in the history for ever, with nothing to do but wait.
  const end = swaps.every((s) => CANCELLABLE.includes(s.state)) ? cancelCard(swaps) : back;
  if (waiting.length) return [recoveryView(waiting), end];
  const header = swaps.length > 1 && h('p', { class: 'sub order-summary' }, `${swaps.filter((s) => s.state === 'done').length} of ${swaps.length} swaps complete. Each one finishes or refunds by itself.`);
  const leg = swaps[0].onward && swaps.every((s) => s.state === 'done') && onwardCard(swaps);
  return [header, swaps.map(swapView), leg, end];
}

// An L-BTC trade's recovery file, saved and read back before its one-time address shows, as a swap's is. `saved` runs once it reads
// back intact and holds this trade's key. Built once per trade and kept, so a file picked or text pasted stays while the trade's
// card is drawn again each second.
const tradeRecoveryCards = new Map();
function tradeRecoveryView(t, saved) {
  if (!tradeRecoveryCards.has(t.id)) tradeRecoveryCards.set(t.id, newTradeRecoveryView(t, saved));
  return tradeRecoveryCards.get(t.id);
}
function newTradeRecoveryView(t, saved) {
  const check = (got) => {
    if (!got.trades.some((r) => r.id === t.id && r.key?.secret === t.key.secret)) throw new Error('That recovery file is for a different trade.');
    document.activeElement?.blur();
    saved();
  };
  const pick = h('input', {
    type: 'file', accept: '.json,application/json', class: 'input', id: 'recovery-file',
    onchange: async (e) => {
      try {
        check(await readRecoveryFilesBody([...e.target.files]));
      } catch (err) {
        fail(err);
      }
    },
  });
  const shown = h('textarea', { class: 'input recovery-paste', id: 'recovery-text', rows: 4, readOnly: true, spellcheck: false });
  const shownBox = h('div', { hidden: true }, h('p', { class: 'note' }, 'This browser won’t let the page copy. Select all of this text, and copy it yourself:'), shown);
  const copy = async () => {
    const text = await makeTradeRecovery(t);
    shown.value = text;
    try {
      await navigator.clipboard.writeText(text);
      toast('Recovery text copied. Save it now.');
    } catch {
      shownBox.hidden = false;
      shown.focus();
      shown.select();
    }
  };
  return h('div', { id: 'recovery-card' },
    h('h3', {}, 'Save your recovery file'),
    h('p', { class: 'warn' }, 'It holds the key to the one-time address your coins go to, so treat it like money. It is the only way back if this browser loses its data. Never share it: no maker or support person ever needs it.'),
    h('button', { class: 'btn', id: 'download', onclick: async () => offerDownload(await makeTradeRecovery(t), `liq2any-recovery-trade-${t.id.slice(0, 8)}.json`) }, 'Download recovery file'),
    h('label', { class: 'field' }, h('span', {}, 'Then choose the file you saved, to confirm it is intact. The address to send to stays hidden until you do.'), pick),
    h('h4', {}, 'Can’t download? A wallet’s browser usually can’t.'),
    h('p', { class: 'note' }, 'Copy the same thing as text, and save it somewhere private, such as a password manager. Other apps can sometimes read what you copy, so clear it from your clipboard afterwards.'),
    h('button', { class: 'btn quiet', id: 'copy-recovery', onclick: copy }, 'Copy it as text'),
    shownBox,
    pasteBox('recovery-paste', 'Then paste what you saved, to confirm it is intact.', async (text) => check(await readRecoveryBody(text))));
}

// ---- Rescue and history ----
function rescueView() {
  const restore = async (text) => restoreAll(await readRecoveryBody(text));
  // An L-BTC trade's file puts the trade back, and its card goes on from where its coins are.
  const restoreAll = async ({ swaps, trades }) => {
    for (const t of trades) restoreTrade(t);
    if (swaps.length) return restoreSwaps(swaps);
    location.hash = '#swap';
    document.activeElement?.blur();
    render();
  };
  const restoreSwaps = async (swaps) => {
    const known = loadSwaps();
    for (const raw of swaps) {
      ui.openOrder = raw.order ?? raw.id;
      // This browser's own record knows more than the file, which was saved before the swap began. Unless it was cancelled:
      // then the file is here because a payment may have arrived after all, so ask the chains. The same goes for an expired one.
      if (known[raw.id] && !['cancelled', 'expired'].includes(known[raw.id].state)) continue;
      const s = deriveSwap(raw);
      s.state = 'restored';
      // The file can't say what was asked of the maker since it was saved, such as a refund: the card says so.
      s.restored = true;
      saveSwap(s);
      watch(s);
    }
    location.hash = '#swap';
    document.activeElement?.blur();
    render();
  };
  const pick = h('input', {
    type: 'file', accept: '.json,application/json,image/*', multiple: true, class: 'input', id: 'rescue-file',
    onchange: async (e) => {
      try {
        await restoreAll(await readRecoveryFilesBody([...e.target.files]));
      } catch (err) {
        fail(err);
      }
    },
  });
  return h('div', { class: 'card' },
    h('h2', {}, 'Rescue'),
    h('p', { class: 'sub' }, 'Pick up a swap or an L-BTC trade on any device, with its recovery file. No maker, relay or server is needed for a refund.'),
    h('label', { class: 'field' }, h('span', {}, 'Your recovery file, or screenshots of its QR codes'), pick),
    pasteBox('rescue-paste', 'Or paste its text', restore));
}

// What this swap's agreed amounts come to per unit received. Liquid amounts have two more decimals than Polygon's.
function swapPrice(s) {
  const liquid = BigInt(s.terms.liquid_amount);
  const other = BigInt(s.terms.polygon_amount) * 100n;
  return effectivePrice([s.direction === 'L2P' ? { send: liquid, receive: other } : { send: other, receive: liquid }]).toFixed(4);
}

// Links with the swap's blinders in the part of the address a browser doesn't send, so the explorer page shows the amounts.
// Whoever gets such a link can read them. Filled in afterwards, because the coin's transaction has to be fetched.
function explorerLinks(s) {
  const link = (cls, href, text) => h('a', { class: `explorer ${cls}`, href, target: '_blank', rel: 'noopener noreferrer', title: 'Opens the explorer with this swap’s amounts unblinded. Anyone you share this link with can read them.' }, text);
  // The Polygon side, by the transactions this page sent. A lock is in the escrow's own storage, with no address of its own.
  const tx = (hash, text) => hash && link('explorer-polygon', NETWORK.polygonExplorer('tx', hash), text);
  const box = h('span', { class: 'explorer-links', 'data-live': '' },
    tx(s.lock_hash, 'Polygon lock'), tx(s.claim_hash, 'Polygon claim'), tx(s.refund_hash, 'Polygon refund'));
  // A refund of a coin this page never read, such as a wrong one, still gets its link, without amounts.
  if (!s.coin?.txid && s.refund_txid) box.prepend(link('explorer-spend', `${NETWORK.explorer}/tx/${s.refund_txid}`, 'Liquid refund'));
  if (s.coin?.txid) {
    const add = (blinded) => {
      const spend = s.refund_txid ?? s.claim_txid;
      box.prepend(link('explorer-coin', `${NETWORK.explorer}/tx/${s.coin.txid}${blinded}`, 'Liquid lock'),
        ...(spend ? [link('explorer-spend', `${NETWORK.explorer}/tx/${spend}${blinded}`, s.refund_txid ? 'Liquid refund' : 'Liquid claim')] : []));
    };
    // Fetched once per coin, so the history page redrawing itself doesn't make the links blink.
    const key = `${s.coin.txid}:${s.coin.vout}`;
    if (blinderCache.has(key)) add(blinderCache.get(key));
    else {
      esplora[0].txHex(s.coin.txid).then((hex) => {
        const blinded = `#blinded=${W.explorer_blinders(hex, s.coin.vout, s.secrets.blinding_key)}`;
        blinderCache.set(key, blinded);
        add(blinded);
      }).catch((e) => console.warn('explorer link', e?.message ?? e));
    }
  }
  return box;
}
const blinderCache = new Map();

// Which history rows are open, so the page refreshing itself doesn't close them.
const expanded = new Set();

function historyView() {
  const all = Object.values(loadSwaps()).sort((a, b) => b.created_at - a.created_at);
  // L-BTC trades too, once ended (trade.js).
  const legs = [...legRows(all), ...tradeHistoryItems(expanded)];
  if (!all.length && !legs.length) return h('div', { class: 'card' }, h('h2', {}, 'History'), h('p', { class: 'sub' }, 'Swaps from this browser appear here.'));
  const fact = (name, value) => h('div', {}, h('dt', {}, name), h('dd', {}, value));
  const items = all.map((s) => {
    const [from, to] = names[s.direction];
    const vetted = vettedMaker(NETWORK.name, s.maker);
    // Where it really began and ended: the token brought in before a P→L swap, or sent on after an L→P one.
    const src = s.inbound && R.SOURCES.find((t) => t.id === s.inbound.source);
    const dest = s.onward && R.target(s.onward.target);
    const leg = dest && loadOnward(s.order ?? s.id);
    const details = h('dl', { class: 'facts history-details', hidden: !expanded.has(s.id) },
      fact('Created', new Date(s.created_at * 1000).toLocaleString()),
      src && fact('First', `${unitsText(s.inbound.amount, 6)} ${R.label(src)}, brought in to your Polygon wallet`),
      dest && fact('Then', [`${R.label(dest)} to ${short(s.onward.recipient)}`, leg?.text ? ` · ${leg.text}` : leg ? '' : ' · not sent yet']),
      fact('Price', h('span', { class: 'history-price', title: `${from} paid for each ${to} received` }, swapPrice(s))),
      fact('Maker', h('span', { class: 'mono history-maker', title: s.maker }, short(s.maker),
        vetted && h('span', { class: 'vetted', title: 'Vetted by SwapMarket', 'aria-label': 'Vetted by SwapMarket' }, ' ✓'))),
      fact('Explorers', explorerLinks(s)),
      h('div', { class: 'history-actions' },
        h('button', { class: 'btn quiet', onclick: () => { ui.openOrder = s.order ?? s.id; location.hash = '#swap'; render(); } }, 'Open'),
        FINISHED.includes(s.state) && h('button', { class: 'btn quiet', onclick: () => { removeSwap(s.id); expanded.delete(s.id); render(); } }, 'Forget')));
    const summary = h('button', {
      class: 'history-row', type: 'button', 'aria-expanded': String(!details.hidden),
      onclick: () => {
        details.hidden = !details.hidden;
        if (details.hidden) expanded.delete(s.id);
        else expanded.add(s.id);
        summary.setAttribute('aria-expanded', String(!details.hidden));
      },
    },
    h('span', { class: 'history-swap' },
      src && [h('span', { class: 'nowrap' }, `${R.label(src)} →`), ' '],
      h('span', { class: 'nowrap' }, `${show(s.direction === 'L2P' ? BigInt(s.terms.liquid_amount) / 100n : s.terms.polygon_amount)} ${from}`), ' ',
      h('span', { class: 'nowrap' }, `→ ${to}`),
      dest && [' ', h('span', { class: 'nowrap' }, `→ ${R.label(dest)}`)]),
    h('span', { class: 'mono history-state' }, s.state),
    h('span', { class: 'history-date' }, new Date(s.created_at * 1000).toLocaleDateString(undefined, { dateStyle: 'short' })));
    return { at: s.created_at, el: h('div', { class: 'history-item' }, summary, details) };
  });
  return [h('div', { class: 'list history' },
    h('div', { class: 'history-head' }, ['Swap', 'Status', 'Date'].map((t) => h('span', {}, t))),
    [...items, ...legs].sort((a, b) => b.at - a.at).map((x) => x.el))];
}

// History's rows for bridge legs with no swap: sent from the Polygon wallet, and ways in to it, the latter only where no swap
// followed (a swap's row already says what came in first). Unsent legs are left out: nothing happened.
function legRows(swaps) {
  const fact = (name, value) => h('div', {}, h('dt', {}, name), h('dd', {}, value));
  const row = (id, at, from, to, state, facts, open, forget) => {
    const details = h('dl', { class: 'facts history-details', hidden: !expanded.has(id) }, fact('Created', new Date(at * 1000).toLocaleString()), ...facts,
      h('div', { class: 'history-actions' }, h('button', { class: 'btn quiet', onclick: () => { open(); location.hash = '#swap'; render(); } }, 'Open'),
        forget && h('button', { class: 'btn quiet', onclick: () => { forget(); expanded.delete(id); render(); } }, 'Forget')));
    const summary = h('button', {
      class: 'history-row', type: 'button', 'aria-expanded': String(!details.hidden),
      onclick: () => {
        details.hidden = !details.hidden;
        if (details.hidden) expanded.delete(id);
        else expanded.add(id);
        summary.setAttribute('aria-expanded', String(!details.hidden));
      },
    }, h('span', { class: 'history-swap' }, h('span', { class: 'nowrap' }, from), ' ', h('span', { class: 'nowrap' }, `→ ${to}`)),
    h('span', { class: 'mono history-state' }, state),
    h('span', { class: 'history-date' }, new Date(at * 1000).toLocaleDateString(undefined, { dateStyle: 'short' })));
    return { at, el: h('div', { class: 'history-item history-leg' }, summary, details) };
  };
  const out = [];
  for (const d of Object.values(loadDirect())) {
    const leg = loadOnward(d.id);
    if (!legSent(leg)) continue;
    const t = R.target(d.onward.target);
    const links = [leg.hash && polygonTx(leg.hash), ['usdt0', 'mesh'].includes(leg.route) && leg.hash && scanTx(leg.hash)].filter(Boolean);
    out.push(row(d.id, d.created_at, `${show(BigInt(d.terms.polygon_amount))} ${NETWORK.tokenName}`, R.label(t), leg.state ?? (legFinished(leg) ? 'delivered' : 'sent'), [
      fact('Route', R.ROUTE_NAMES[leg.route] ?? leg.route),
      fact('To', h('span', { class: 'mono' }, short(d.onward.recipient))),
      leg.text && fact('Status', leg.text),
      links.length && fact('Explorers', links.flatMap((a, i) => (i ? [' · ', a] : [a]))),
    ], () => { ui.openOrder = d.id; }, legFinished(leg) && (() => forgetDirect(d.id))));
  }
  for (const rec of Object.values(loadInbound())) {
    const src = R.SOURCES.find((t) => t.id === rec.source);
    if (!src || (!rec.direct && swaps.some((s) => s.inbound?.source === rec.source && s.inbound?.amount === rec.amount))) continue;
    if (!rec.sent_hash && !rec.burn_hash && !rec.hash && !rec.minted && ['waiting', 'start'].includes(rec.state)) continue;
    const decimals = src.oneclick?.decimals ?? 6;
    // To another chain (design section 6.8): straight or through NEAR Intents to `dest`, or two legs with `then` after Polygon.
    const dest = rec.dest && R.target(rec.dest.target);
    const route = dest ? ({ 'usdt0-in': 'straight', 'relay-in': 'relay-cross' }[rec.route] ?? rec.route ?? 'oneclick-cross') : rec.route ?? 'oneclick';
    out.push(row(rec.id, rec.created_at, `${unitsText(rec.amount, decimals)} ${R.label(src)}`, dest ? R.label(dest) : NETWORK.tokenName, rec.state, [
      fact('Route', R.ROUTE_NAMES[route] ?? route),
      dest && fact('To', h('span', { class: 'mono' }, short(rec.dest.recipient))),
      rec.then && fact('Then', `On to ${R.label(R.target(rec.then.target))}, from your Polygon wallet`),
      rec.text && fact('Status', rec.text),
    ], () => { ui.inbound = rec.id; }, inboundFinished(rec) && (() => forgetInbound(rec.id))));
  }
  return out;
}

// Support material, Boltz-style: copy it, save it, or clear it. It only leaves this browser if the user sends it.
function logsRow() {
  const note = h('p', { class: 'note', id: 'logs-note' }, `${logsCount()} lines. Secrets are removed, and these stay in this browser until you share them.`);
  const copy = h('button', {
    class: 'icon-btn', id: 'logs-copy', title: 'Copy logs', 'aria-label': 'Copy logs',
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(logsText());
        note.textContent = 'Copied.';
      } catch (e) {
        note.textContent = `Couldn't copy: ${e.message}`;
      }
    },
  }, '⧉');
  const save = h('button', {
    class: 'icon-btn', id: 'logs-download', title: 'Download logs', 'aria-label': 'Download logs',
    onclick: () => offerDownload(logsText(), `liq2any-logs-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`),
  }, '⤓');
  const del = h('button', {
    class: 'icon-btn danger', id: 'logs-delete', title: 'Delete logs', 'aria-label': 'Delete logs',
    onclick: () => { clearLogs(); note.textContent = 'Logs deleted.'; },
  }, '🗑');
  return [h('div', { class: 'setting-row' }, h('span', {}, 'Logs'), h('span', { class: 'icon-btns' }, copy, save, del)), note];
}

// The switch between test networks and mainnet. Each keeps its own swaps and settings, and switching reloads the page. A swap
// in progress needs this page to keep watching it, so the switch waits until none is.
function networkRow() {
  const other = NETWORK.name === 'mainnet' ? 'testnet' : 'mainnet';
  const unfinished = Object.values(loadSwaps()).filter((s) => !FINISHED.includes(s.state)).length;
  const why = other === 'mainnet' && !mainnetAvailable() ? 'Mainnet is not available yet.'
    : unfinished ? `Finish or cancel your ${unfinished === 1 ? 'swap' : `${unfinished} swaps`} in progress first: this page has to keep watching ${unfinished === 1 ? 'it' : 'them'}.`
      : other === 'mainnet' ? 'Mainnet uses real funds, up to 1000 USDT0 a swap. Your test swaps and settings stay here for when you switch back.'
        : 'Your mainnet swaps and settings stay here for when you switch back.';
  const go = h('button', {
    class: 'btn quiet', id: 'switch-network', disabled: (other === 'mainnet' && !mainnetAvailable()) || unfinished > 0,
    onclick: () => chooseNetwork(other),
  }, other === 'mainnet' ? 'Switch to mainnet' : 'Switch to test networks');
  return [
    h('h4', {}, 'Network'),
    h('div', { class: 'setting-row' }, h('span', { id: 'network-now' }, NETWORK.label), go),
    h('p', { class: 'note', id: 'network-note' }, why),
  ];
}

// A Liquid source: one of this network's, by its host, or another typed in.
function sourcePick(label, id, current) {
  const known = NETWORK.esplora;
  const custom = !known.includes(current);
  const other = h('input', { class: 'input', id: `${id}-other`, value: custom ? current : '', placeholder: 'https://…/api', hidden: !custom });
  const select = h('select', { class: 'input', id, onchange: (e) => { other.hidden = e.target.value !== 'other'; } },
    ...known.map((u) => h('option', { value: u, selected: u === current }, new URL(u).host)),
    h('option', { value: 'other', selected: custom }, 'Other…'));
  return h('label', { class: 'field' }, h('span', {}, label), select, other);
}
const sourceChosen = (id) => ($(id).value === 'other' ? $(`${id}-other`).value.trim() : $(id).value);

// With only one Liquid source, a claim goes on from what that one says the maker locked. Here and on a swap's card, where no second
// source can be reached.
const oneLiquidBox = () => h('label', { class: 'check' },
  h('input', {
    type: 'checkbox', class: 'one-liquid', checked: !!settings.oneLiquidSource,
    onchange: (e) => { settings.oneLiquidSource = e.target.checked; saveSettings(settings); render(); },
  }),
  'Check the maker’s Liquid lock with one source only. I accept that if that source lied about it, this page could reveal the swap’s secret for coins that aren’t there, and the maker could take my lock on Polygon.');

function settingsDialog() {
  const field = (label, id, value, placeholder = '') => h('label', { class: 'field' }, h('span', {}, label), h('input', { class: 'input', id, value: value ?? '', placeholder }));
  const sources = settings.esplora ?? NETWORK.esplora;
  const dialog = h('dialog', {},
    h('h3', {}, 'Settings'),
    sourcePick('First Liquid source, which reads everything', 's-e1', sources[0]),
    sourcePick('Second Liquid source, which a claim checks the maker’s lock with. The others are tried if it can’t be reached.', 's-e2', sources[1]),
    oneLiquidBox(),
    field('First Polygon RPC', 's-p1', settings.polygon, NETWORK.polygon[0]),
    field('Second Polygon RPC, from another provider. A claim waits until both agree.', 's-p2', settings.polygon2, NETWORK.polygon[1]),
    field('Nostr relays, separated by spaces', 's-relays', settings.relays?.join(' '), NETWORK.relays.join(' ')),
    // Kept in basis points; shown and typed as a percentage.
    field('Most a maker may keep of what you send, in %. A quote above it is refused.', 's-spread', settings.maxSpreadBps === undefined ? '' : String(settings.maxSpreadBps / 100), String(NETWORK.maxSpreadBps / 100)),
    ...networkRow(),
    h('h4', {}, 'Support'),
    logsRow(),
    h('button', {
      class: 'btn',
      onclick: () => {
        const v = (id) => $(id).value.trim();
        // The two chosen first, then the network's others, so a second that can't be reached still has stand-ins.
        const first = sourceChosen('s-e1') || NETWORK.esplora[0];
        const second = sourceChosen('s-e2') || NETWORK.esplora[1];
        const list = [first, second, ...NETWORK.esplora.filter((u) => u !== first && u !== second)].filter((u, i, all) => all.indexOf(u) === i);
        settings.esplora = list.join() === NETWORK.esplora.join() ? undefined : list;
        settings.polygon = v('s-p1') || undefined;
        settings.polygon2 = v('s-p2') || undefined;
        settings.relays = v('s-relays') ? v('s-relays').split(/\s+/) : undefined;
        const percent = Number(v('s-spread').replace(',', '.').replace('%', ''));
        settings.maxSpreadBps = v('s-spread') && Number.isFinite(percent) && percent >= 0 && percent <= 100 ? Math.round(percent * 100) : undefined;
        saveSettings(settings);
        dialog.close();
        dialog.remove();
        endpoints();
        engine.esplora = esplora;
        engine.polygon = polygon;
        startRelays();
        render();
      },
    }, 'Save'),
    h('button', { class: 'btn quiet', onclick: () => { dialog.close(); dialog.remove(); } }, 'Cancel'));
  // A click outside closes it as Cancel does, nothing saved. Only one that both starts and ends outside: a drag that selects text
  // in a field and is let go outside isn't one. Escape closes it too, and either way it leaves the page.
  const outside = (e) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e); });
  dialog.addEventListener('click', (e) => { if (pressedOutside && outside(e)) dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

// ---- Render and run ----
// ---- The faucet, on test networks only ----
// Made once, so what is typed survives redraws. A wallet such as Phantom doesn't list the stand-in token on a test network, so
// it can't send it; this sends it from the connected wallet, to a maker's address for instance.
const sendToInput = h('input', { class: 'input', id: 'send-to', placeholder: '0x… Polygon address', autocomplete: 'off', spellcheck: 'false' });
const sendAmountInput = h('input', { class: 'input', id: 'send-amount', placeholder: 'Amount', inputmode: 'decimal', autocomplete: 'off' });

function faucetView() {
  const f = NETWORK.faucet;
  const status = h('p', { class: 'note', id: 'faucet-status', role: 'status', 'data-live': '' });
  const balance = h('p', { class: 'note', id: 'faucet-balance', 'data-live': '' });
  const showBalance = async () => {
    if (!wallet) return;
    const [units, wei] = await Promise.all([polygon.tokenBalance(NETWORK.token, wallet.address), polygon.balance(wallet.address)]);
    balance.textContent = `This wallet holds ${show(units)} ${NETWORK.tokenName} and ${pol(wei)}.`;
    // The wallet's line above reads its balance on its own clock: after a drip or a send, now.
    walletUsdt.at = 0;
    refreshWalletUsdt();
  };
  showBalance().catch(() => {});
  const button = h('button', { class: 'btn', id: 'drip', onclick: () => claim() }, `Get ${f.drip} ${NETWORK.tokenName}`);
  const claim = async () => {
    button.disabled = true;
    try {
      if (await polygon.balance(wallet.address) < NETWORK.minPolWei) throw new Error('This wallet needs a little test POL first. Get some from the link above.');
      const before = await polygon.tokenBalance(NETWORK.token, wallet.address);
      const call = { from: wallet.address, to: NETWORK.token, data: W.build_faucet_call((BigInt(f.drip) * 1000000n).toString()) };
      await polygon.simulate(call);
      status.textContent = `Waiting for ${wallet.name}…`;
      await wallet.send(call);
      status.textContent = `${f.drip} ${NETWORK.tokenName} are on the way.`;
      for (let i = 0; i < 30 && (await polygon.tokenBalance(NETWORK.token, wallet.address)) === before; i++) await new Promise((r) => setTimeout(r, 1500));
      await showBalance();
    } catch (err) {
      status.textContent = '';
      fail(err);
    } finally {
      button.disabled = false;
    }
  };
  const sendStatus = h('p', { class: 'note', id: 'send-status', role: 'status', 'data-live': '' });
  const sendButton = h('button', { class: 'btn', id: 'send', onclick: () => send() }, `Send ${NETWORK.tokenName}`);
  const send = async () => {
    sendButton.disabled = true;
    try {
      const problem = W.polygon_address_problem(sendToInput.value);
      if (problem) throw new Error(problem);
      const to = W.checksummed(sendToInput.value);
      if (to.toLowerCase() === wallet.address.toLowerCase()) throw new Error('That is this wallet’s own address.');
      if (to.toLowerCase() === NETWORK.token.toLowerCase() || to.toLowerCase() === NETWORK.escrow.toLowerCase()) {
        throw new Error('That is a contract’s address: anything sent there is lost.');
      }
      const amount = units(sendAmountInput.value);
      if (!amount) throw new Error(`Enter an amount of ${NETWORK.tokenName}, such as 50.`);
      const held = await polygon.tokenBalance(NETWORK.token, wallet.address);
      if (amount > held) throw new Error(`This wallet holds only ${show(held)} ${NETWORK.tokenName}.`);
      if (await polygon.balance(wallet.address) < NETWORK.minPolWei) throw new Error('This wallet needs a little test POL first. Get some from the link above.');
      const call = { from: wallet.address, to: NETWORK.token, data: W.build_transfer_call(to, amount.toString()) };
      await polygon.simulate(call);
      sendStatus.textContent = `Waiting for ${wallet.name}…`;
      await wallet.send(call);
      sendStatus.textContent = `${show(amount)} ${NETWORK.tokenName} are on the way to ${to}.`;
      for (let i = 0; i < 30 && (await polygon.tokenBalance(NETWORK.token, wallet.address)) === held; i++) await new Promise((r) => setTimeout(r, 1500));
      await showBalance();
    } catch (err) {
      sendStatus.textContent = '';
      fail(err);
    } finally {
      sendButton.disabled = false;
    }
  };
  const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
  return h('div', { class: 'card faucet' },
    h('h2', {}, 'Try a swap'),
    h('p', { class: 'sub' }, `Everything here is on test networks, and has no value. ${NETWORK.tokenName} stands in for USDT0, which has no testnet.`),
    h('ol', { class: 'faucet-steps' },
      h('li', {}, `Connect a wallet. It is asked to add ${NETWORK.chainParams.chainName} if it doesn't know it.`),
      h('li', {}, 'Get a little test POL for fees from ', link(f.pol, 'the Polygon faucet'), '.'),
      // The button shows only with a wallet connected: until then, the one below connects it.
      h('li', {}, wallet ? `Press “Get ${f.drip} ${NETWORK.tokenName}” below.` : `Press “Get ${f.drip} ${NETWORK.tokenName}”, which appears below once a wallet is connected.`),
      h('li', {}, `Swap ${NETWORK.tokenName} → L-USDt. You only need a Liquid address, because the maker provides the fee coin for your claim.`),
      h('li', {}, 'To swap back, and to try Liquid BTC ⇄ USDt swaps, your wallet needs L-BTC from ', link(f.liquid, 'the Liquid testnet faucet'), '.')),
    wallet ? walletView() : null,
    balance,
    wallet
      ? button
      : [h('button', { class: 'btn', id: 'faucet-connect', onclick: connectWallet }, 'Connect a Polygon wallet'), qrButton()],
    status,
    wallet
      ? h('div', { class: 'faucet-send' },
        h('h3', {}, `Send ${NETWORK.tokenName} on`),
        h('p', { class: 'note' }, `For a wallet that doesn’t show ${NETWORK.tokenName}, or to fund a maker. Its contract, for a wallet that can add tokens:`),
        h('div', { class: 'addr', id: 'token-address' }, NETWORK.token),
        h('label', { class: 'field' }, h('span', {}, 'To'), sendToInput),
        h('label', { class: 'field' }, h('span', {}, `Amount of ${NETWORK.tokenName}`), sendAmountInput),
        sendButton,
        sendStatus)
      : null,
    h('p', { class: 'note', id: 'sideswap-note' }, 'To get testnet USDt on Liquid, swap L-BTC for it in the SideSwap wallet. It’s the same asset as here:'),
    h('div', { class: 'addr' }, NETWORK.usdt));
}

// The footer's promise, or, while a custodial route is chosen, what that route changes about it.
// What a way in trusts, as routes.js says it, but for its last sentence where there is no Liquid step after it.
const trustIn = (route, direct) => (direct ? R.TRUST[route].replace(/ Then the swap to Liquid is atomic, as always\.$/, '') : R.TRUST[route]);

function setTrustClaim(custodial) {
  const el = document.getElementById('trust-claim');
  if (!el) return;
  setText(el, custodial
    ? 'The custodial route chosen holds your funds while they are in flight.'
    : 'No server and no custodian: your funds stay under keys only you and the chains control.');
  el.classList.toggle('custodial', !!custodial);
}

// The hero's line, by what the form is doing: trading L-BTC, or swapping USDt. Set again on every form update, as the pair changes.
const heroLine = () => (ui.trade
  ? 'Trade Liquid BTC/USDt with any wallet while staying in full control.'
  : 'Swap USDt across chains while staying in full control. Nobody can link the two sides.');
const HERO = () => h('div', { class: 'hero', hidden: onward.ready && !!settings.noLiquid }, h('h1', {}, 'Liquid Atomic Swaps'), h('p', { id: 'hero-line' }, heroLine()));

// The trade view's share of the page (client/site/js/trade.js).
initTrade({
  W, NETWORK, h, now, log, render, negotiations, sendTo, waitFor, WRAP_KIND, tradeOffers, trading: () => !!ui.trade && form.el.isConnected, shownMaker,
  tradeRecovery: tradeRecoveryView,
  esplora: () => esplora, relays: () => relays,
  copyable,
  // As a swap's pay address shows its code: kept once made, so the redraw each second neither loses nor remakes it.
  qr: (text) => {
    const box = h('div', { 'data-live': '' });
    if (qrCache.has(text)) box.append(qrCache.get(text).cloneNode(true));
    else qrView(text).then((q) => { qrCache.set(text, q); box.append(q.cloneNode(true)); }).catch(() => {});
    return box;
  },
});

function render() {
  const tab = (location.hash.replace('#', '') || 'swap');
  document.querySelectorAll('.tab[data-tab]').forEach((a) => a.classList.toggle('on', a.dataset.tab === tab));
  const view = $('view');
  const below = $('below');
  const showForm = tab !== 'rescue' && tab !== 'history' && tab !== 'faucet' && !tradeActive() && !(ui.openOrder && orderOf(ui.openOrder).length) && !ui.quote && !ui.inbound;
  // A swap's own card says what its route trusts; the footer goes back to the promise everywhere but the form.
  if (!showForm) setTrustClaim(false);
  // A file picker or a half-typed address shouldn't vanish when the chain is polled. Going back to the form isn't a poll, so it goes ahead.
  const active = document.activeElement;
  if (!showForm && active && (active.classList?.contains('refund-to') || active.type === 'file' || active.tagName === 'TEXTAREA') && view.contains(active)) return;
  if (showForm) {
    if (!form.el.isConnected) {
      view.replaceChildren(form.el);
      view.dataset.view = 'form';
      below.replaceChildren(book.el, tradeBookEl, HERO());
    }
    updateForm();
    return;
  }
  below.replaceChildren();
  // In place only within one view. Switching starts afresh: patching the form's own card into a swap's had left the form element
  // on the page in disguise, so Back, finding it there, never brought the form back.
  const which = tab === 'rescue' || tab === 'history' || (tab === 'faucet' && NETWORK.faucet) ? tab : tradeActive() ? 'trade' : ui.openOrder ? `order:${ui.openOrder}` : ui.inbound ? `inbound:${ui.inbound}` : 'quote';
  if (view.dataset.view !== which || form.el.isConnected) {
    view.replaceChildren();
    view.dataset.view = which;
  }
  if (tab === 'rescue') {
    patch(view, [rescueView()]);
  } else if (tab === 'history') {
    patch(view, [historyView()].flat());
  } else if (tradeActive()) {
    patch(view, [tradeView()]);
  } else if (tab === 'faucet' && NETWORK.faucet) {
    patch(view, [faucetView()]);
  } else if (ui.openOrder && orderOf(ui.openOrder).length) {
    patch(view, orderView(orderOf(ui.openOrder)).flat().filter(Boolean));
  } else if (ui.inbound && loadInbound()[ui.inbound]) {
    patch(view, [inboundCard(loadInbound()[ui.inbound])].flat().filter(Boolean));
  } else {
    patch(view, [quoteView()]);
  }
}

// Puts the new view in place, keeping each part that looks exactly the same as what is shown. A swap's page is drawn again on every
// check, and History every few seconds, and replacing it all made the page blink. A kept part keeps its old handlers, which act on
// a swap by its id, or on what can't change any more.
function patch(parent, nodes) {
  const old = [...parent.childNodes];
  nodes.forEach((node, i) => {
    if (!old[i]) parent.append(node);
    else if (!morph(old[i], node)) parent.replaceChild(node, old[i]);
  });
  for (const extra of old.slice(nodes.length)) extra.remove();
}

// Makes `old` look like `node` in place, down to the text, and says whether it could. Something a person acts on (a button, link
// or field) is kept only if it is exactly the same, so its handler is never one for something else. So is anything marked
// data-live, which fills itself in after it is drawn: editing the one on screen would undo that, while the new one's filling went
// to a copy nobody sees. Each starts from what it last showed, so a redraw usually finds it the same.
const ACTED_ON = new Set(['BUTTON', 'A', 'INPUT', 'TEXTAREA', 'SELECT', 'CANVAS', 'DIALOG']);
function morph(old, node) {
  if (old.isEqualNode(node)) return true;
  if (old.nodeType !== node.nodeType || old.nodeName !== node.nodeName) return false;
  if (old.nodeType === Node.TEXT_NODE) {
    old.nodeValue = node.nodeValue;
    return true;
  }
  // A data-live element coming in is kept whole too: morphing would move its children out of it, and it may be drawn again.
  // A control marked data-morph is changed in place too, handler and all: one whose handler reads everything at the click, and whose
  // text changes each second. Replaced instead, a press spanning a redraw would land on two elements and be lost.
  // Only while it is the same thing (data-morph names it): for another, it is replaced as usual, with its own handler.
  const morphable = ACTED_ON.has(old.nodeName) && 'morph' in node.dataset && old.id && old.id === node.id && old.dataset.morph === node.dataset.morph;
  if (old.nodeType !== Node.ELEMENT_NODE || (ACTED_ON.has(old.nodeName) && !morphable) || 'live' in old.dataset || 'live' in node.dataset) return false;
  for (const { name } of [...old.attributes]) if (!node.hasAttribute(name)) old.removeAttribute(name);
  for (const { name, value } of [...node.attributes]) if (old.getAttribute(name) !== value) old.setAttribute(name, value);
  patch(old, [...node.childNodes]);
  return true;
}

// A swap waiting on a slow wallet holds up only itself, and ticks don't pile up behind it.
const ticking = new Set();

// Why a swap couldn't be checked last time, shown on its card until a check works again.
const tickProblems = new Map();

function tickAll() {
  for (const s of Object.values(loadSwaps())) {
    // An expired L→P swap gets one look per visit, in case a coin reached it after all (Engine.tick).
    const recheck = s.state === 'expired' && s.direction === 'L2P' && !engine.recheckedExpired.has(s.id);
    if ((FINISHED.includes(s.state) && !recheck) || ticking.has(s.id)) continue;
    ticking.add(s.id);
    withSwap(s.id, (fresh) => engine.tick(fresh))
      .then(() => { if (tickProblems.delete(s.id)) render(); })
      .catch((e) => {
        console.warn('tick', e.message);
        tickProblems.set(s.id, e.message.slice(0, 160));
        render();
      })
      .finally(() => ticking.delete(s.id));
  }
}

function navMenu() {
  // The logo always opens a new swap, even from a swap's page, where the address doesn't change.
  document.querySelector('a.logo').addEventListener('click', (e) => {
    e.preventDefault();
    ui.openOrder = null;
    if (ui.quote) clearQuote();
    if (location.hash !== '#swap') location.hash = '#swap';
    render();
  });
  const burger = $('burger');
  const menu = $('collapse');
  const set = (open) => {
    menu.classList.toggle('open', open);
    burger.classList.toggle('active', open);
    document.body.classList.toggle('menu-open', open);
    burger.setAttribute('aria-expanded', String(open));
  };
  burger.addEventListener('click', () => set(!menu.classList.contains('open')));
  menu.addEventListener('click', (e) => { if (e.target.closest('a')) set(false); });
  // BTC Swaps opens in this tab, as part of one site. While a swap is unfinished they open in a new one, as the link
  // says without this, so this tab stays and keeps the swap going.
  for (const a of document.querySelectorAll('a[data-site]')) a.href = siteUrl(a.dataset.site);
  for (const a of document.querySelectorAll('a[data-nsite]')) a.href = nsiteUrl(a.dataset.nsite);
  if (nsiteGateway()) for (const note of document.querySelectorAll('[data-nsite-note]')) note.hidden = true;
  for (const a of document.querySelectorAll('a[data-same-tab]')) {
    a.addEventListener('click', (e) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      if (Object.values(loadSwaps()).some((s) => !FINISHED.includes(s.state))) return;
      e.preventDefault();
      location.href = a.href;
    });
  }
}

// A published page pins its WebAssembly's hash in index.html (client/stamp.mjs), and nothing runs on other bytes. A copy served
// straight from the repository has no pin.
async function loadWasm() {
  const want = document.querySelector('meta[name="wasm-sha256"]')?.content;
  if (!want) return init();
  // At an address carrying its hash, so a copy cached from an earlier build is never used.
  const bytes = await (await fetch(new URL(`../wasm/liq2any_client_wasm_bg.wasm?v=${want.slice(0, 16)}`, import.meta.url))).arrayBuffer();
  const got = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
  if (got !== want) throw new Error('This page\'s WebAssembly doesn\'t match its build, so nothing was run. Reload, or use a checked copy of the page.');
  return init({ module_or_path: bytes });
}

// Neither GitHub Pages nor the nsite gateways send X-Frame-Options, and a meta CSP can't set frame-ancestors. So the page won't run
// inside another page, where an overlay could steer the user's clicks (clickjacking), and offers itself in its own tab instead.
function framed() {
  try { return window.top !== window.self; } catch { return true; }
}

async function main() {
  if (framed()) {
    $('view').replaceChildren(h('div', { class: 'card' },
      h('p', {}, 'This page does not run inside another page.'),
      h('p', {}, h('a', { href: location.href, target: '_blank', rel: 'noopener noreferrer' }, 'Open it in its own tab'))));
    return;
  }
  navMenu();
  // The deploy stamps the build. A copy served straight from the repo says so instead of showing the placeholder.
  const build = $('build');
  if (build.textContent.startsWith('__')) {
    build.textContent = 'local';
    build.href = 'https://github.com/SwapMarket/liq2any';
  }
  captureConsole();
  log('info', `started, build ${document.querySelector('#build')?.textContent ?? ''}, ${navigator.userAgent}`);
  await loadWasm();
  if (NETWORK.regtest) W.use_regtest(NETWORK.usdt, NETWORK.lbtc);
  else if (NETWORK.name === 'mainnet') W.use_mainnet();
  endpoints();
  resumeTrade();
  // Only test networks are labelled: mainnet is the default, and needs no badge.
  $('net').textContent = NETWORK.label;
  $('net').hidden = NETWORK.name === 'mainnet';
  document.documentElement.dataset.network = NETWORK.name;
  document.querySelector('.tab[data-tab="faucet"]').hidden = !NETWORK.faucet;
  // SwapMarket's bridges, for the next hop once funds are on mainnet.
  for (const a of document.querySelectorAll('.mainnet-only')) a.hidden = NETWORK.name !== 'mainnet';
  engine = new Engine({
    esplora, polygon, secondPolygon, getWallet: () => wallet, relays: null,
    onChange: () => { if (ui.openOrder) render(); },
    allowOneEndpoint: () => !!settings.allowOneEndpoint,
    oneLiquidSource: () => !!settings.oneLiquidSource,
  });
  startRelays();
  loadOneclick();
  const open = Object.values(loadSwaps()).filter((s) => !FINISHED.includes(s.state)).sort((a, b) => b.created_at - a.created_at)[0];
  if (open) ui.openOrder = open.order ?? open.id;
  const going = !open && Object.values(loadDirect()).filter((d) => legSent(loadOnward(d.id)) && !legFinished(loadOnward(d.id))).sort((a, b) => b.created_at - a.created_at)[0];
  if (going) ui.openOrder = going.id;
  // A deposit not yet closed, if no swap is open.
  const pending = Object.values(loadInbound()).filter((r) => !r.closed).sort((a, b) => b.created_at - a.created_at)[0];
  if (!open && !going && pending && onward.ready) ui.inbound = pending.id;
  window.addEventListener('hashchange', render);
  render();
  restoreWallet();
  try {
    checkGenesis(NETWORK, await esplora[0].genesis(), await polygon.chainId());
  } catch (e) {
    relays.close();
    fail(e);
    engine = null;
    return;
  }
  setInterval(() => tickAll(), NETWORK.pollMs);
  // A claim the key can't pay yet is tried again every 5 seconds, between the checks above: the gas price moves, and the key claims as
  // soon as its POL covers it. Only the key: the page never asks a wallet by itself.
  const retryClaims = () => {
    for (const s of Object.values(loadSwaps())) {
      if (s.state !== 'ready_claim' || !s.claim_topup || s.claim_hash || !s.secrets.claim_key || ticking.has(s.id)) continue;
      ticking.add(s.id);
      withSwap(s.id, (fresh) => engine.claimOnPolygon(fresh, { auto: true }))
        .catch((e) => console.warn('claim retry', e.message))
        .finally(() => { ticking.delete(s.id); render(); });
    }
  };
  // Once at once, so the shortfall shows as soon as the page is open, then every 5 seconds.
  retryClaims();
  setInterval(retryClaims, 5000);
  // The current step's timer, between redraws.
  setInterval(() => {
    for (const el of document.querySelectorAll('.step-time.live')) el.textContent = duration(now() - Number(el.dataset.since));
    const left = document.getElementById('quote-left');
    if (left) {
      const secs = Number(left.dataset.until) - now();
      if (secs > 0) left.textContent = `${secs} s`;
      else render();
    }
  }, 1000);
  tickAll();
  // Wallet extensions can register after load, and offers can expire.
  setInterval(() => {
    if (form.el.isConnected) updateForm();
    else if (location.hash === '#history') render();
  }, 5000);
}

main().catch((e) => {
  // Don't leave it spinning as if it were still loading.
  document.querySelector('.page-loading')?.remove();
  fail(e);
});
