// Where the taker's USDT0 can go after the atomic swap, and how (docs/design.md section 6.7, decisions P11–P14). Mainnet only: USDT0
// and NEAR Intents exist only there. Each target lists its routes: USDT0's own bridge (`eid`, one hop from the Polygon OFT) and NEAR
// Intents 1Click (`oneclick`, its asset id, pinned with the token's contract and checked against 1Click's live list).
// Sources: USDT0's deployments API and the Polygon OFT's peers and quotes (docs/assumptions.md sections 5 and 10, 2026-11-25 and -28);
// 1Click's token list, GET /v0/tokens, 2026-11-28.

import * as NE from './nonevm.js';
import * as SM from './solmesh.js';
import { CHAIN_IDS as RELAY_CHAINS } from './relayapi.js';

export const POLYGON_OFT = '0x6BA10300f0DC58B7a1e4c0e41f5daBb7D7829e13';
export const POLYGON_USDT0_ONECLICK = 'nep141:pol-0xc2132d05d31c914a87c6611c10748aeb04b58e8f.omdep.near';

// How an address on each chain looks. Only a first check: 1Click checks the recipient again when it quotes.
const FORMATS = {
  evm: { hint: '0x…', re: /^0x[0-9a-fA-F]{40}$/ },
  tron: { hint: 'T…', re: /^T[1-9A-HJ-NP-Za-km-z]{33}$/ },
  solana: { hint: 'a Solana wallet address', re: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ },
  ton: { hint: 'UQ… or EQ…', re: /^(?:[UE]Q[A-Za-z0-9_-]{46}|-?\d:[0-9a-fA-F]{64})$/ },
  aptos: { hint: '0x… (64 hex digits)', re: /^0x[0-9a-fA-F]{1,64}$/ },
  sui: { hint: '0x… (64 hex digits)', re: /^0x[0-9a-fA-F]{64}$/ },
  near: { hint: 'name.near, or 64 hex digits', re: /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.(?:near|tg)|[0-9a-f]{64})$/ },
  stellar: { hint: 'G…', re: /^G[A-Z2-7]{55}$/ },
};

// CCTP domains with Circle's forwarding service, which mints at the destination with no gas from anyone, for the USDC targets above
// that are EVM chains (developers.circle.com/cctp/cctp-supported-blockchains, 2026-11-28; forwarding fees read from each).
// USDC on Polygon itself needs no transfer at all: only the Uniswap swap.
const CCTP_DOMAINS = { eth: 0, avax: 1, op: 2, arb: 3, base: 6, monad: 15, hyperevm: 19, xlayer: 37 };

// USDT0 by its bridge, one hop: endpoint ids from USDT0's deployments list, each with a peer on the Polygon OFT.
const usdt0 = (chain, name, eid, oneclick) => ({ id: `usdt0-${chain}`, token: 'USDT0', chain, name, format: 'evm', eid, oneclick });

export const TARGETS = [
  // Tether's own USDT, where it is issued.
  { id: 'usdt-tron', token: 'USDT', chain: 'tron', name: 'Tron', format: 'tron', oneclick: { id: 'nep141:tron-d28a265909efecdcee7c5028585214ea0b96f015.omft.near', contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', decimals: 6 } },
  { id: 'usdt-eth', token: 'USDT', chain: 'eth', name: 'Ethereum', format: 'evm', eid: 30101, oneclick: { id: 'nep141:eth-0xdac17f958d2ee523a2206206994597c13d831ec7.omft.near', contract: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6 } },
  { id: 'usdt-sol', token: 'USDT', chain: 'sol', name: 'Solana', format: 'solana', oneclick: { id: 'nep141:sol-c800a4bd850783ccb82c2b2c7e84175443606352.omft.near', contract: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 } },
  { id: 'usdt-ton', token: 'USDT', chain: 'ton', name: 'TON', format: 'ton', oneclick: { id: 'nep245:v2_1.omni.hot.tg:1117_3tsdfyziyc7EJbP2aULWSKU4toBaAcN4FdTgfm5W1mC4ouR', contract: 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs', decimals: 6 } },
  { id: 'usdt-aptos', token: 'USDT', chain: 'aptos', name: 'Aptos', format: 'aptos', oneclick: { id: 'nep141:aptos-88cb7619440a914fe6400149a12b443c3ac21d59.omft.near', contract: '0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b', decimals: 6 } },
  { id: 'usdt-avax', token: 'USDT', chain: 'avax', name: 'Avalanche', format: 'evm', oneclick: { id: 'nep141:avax-0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7.omdep.near', contract: '0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7', decimals: 6 } },
  { id: 'usdt-near', token: 'USDT', chain: 'near', name: 'Near', format: 'near', oneclick: { id: 'nep141:usdt.tether-token.near', contract: 'usdt.tether-token.near', decimals: 6 } },
  // Base's own bridged copy of Ethereum's USDT, not one Tether issues: read 2026-12-22, "Tether USD", 6 decimals, l1Token() Ethereum's
  // USDT, l2Bridge() Base's standard bridge 0x4200…0010, whose Ethereum side held 25.8M USDT for it against a supply of 25.0M. No
  // permit, not upgradeable. Only Relay reaches it from here (below).
  { id: 'usdt-base', token: 'USDT', bridged: true, chain: 'base', name: 'Base', format: 'evm' },
  // USDT0 on its other chains.
  usdt0('arb', 'Arbitrum', 30110, { id: 'nep141:arb-0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9.omft.near', contract: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', decimals: 6 }),
  usdt0('op', 'Optimism', 30111, { id: 'nep245:v2_1.omni.hot.tg:10_2R1RXDBxCyJTeMEsdXydh7xsHmz', contract: '0x01bff41798a0bcf287b996046ca68b395dbc1071', decimals: 6 }),
  usdt0('plasma', 'Plasma', 30383, { id: 'nep141:plasma-0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb.omft.near', contract: '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb', decimals: 6 }),
  usdt0('bera', 'Berachain', 30362, { id: 'nep141:bera-0x779ded0c9e1022225f8e0630b35a9b54be713736.omft.near', contract: '0x779ded0c9e1022225f8e0630b35a9b54be713736', decimals: 6 }),
  usdt0('monad', 'Monad', 30390, { id: 'nep245:v2_1.omni.hot.tg:143_4EJiJxSALvGoTZbnc8K7Ft9533et', contract: '0xe7cd86e13ac4309349f30b3435a9d337750fc82d', decimals: 6 }),
  usdt0('xlayer', 'X Layer', 30274, { id: 'nep245:v2_1.omni.hot.tg:196_2fezDCvVYRsG8wrK6deJ2VRPiAS1', contract: '0x779ded0c9e1022225f8e0630b35a9b54be713736', decimals: 6 }),
  usdt0('mantle', 'Mantle', 30181),
  usdt0('ink', 'Ink', 30339),
  usdt0('unichain', 'Unichain', 30320),
  usdt0('hyperevm', 'HyperEVM', 30367),
  usdt0('sei', 'Sei', 30280),
  usdt0('flare', 'Flare', 30295),
  usdt0('conflux', 'Conflux eSpace', 30212),
  usdt0('rootstock', 'Rootstock', 30333),
  usdt0('morph', 'Morph', 30322),
  usdt0('megaeth', 'MegaETH', 30398),
  usdt0('stable', 'Stable', 30396),
  usdt0('tempo', 'Tempo', 30410),
  // Circle's USDC, through 1Click. Not BNB Chain's or Gnosis's, which are bridged by others.
  ...[
    ['eth', 'Ethereum', 'evm', 'nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near', '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 6],
    ['pol', 'Polygon', 'evm', 'nep141:pol-0x3c499c542cef5e3811e1192ce70d8cc03d5c3359.omdep.near', '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', 6],
    ['base', 'Base', 'evm', 'nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near', '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 6],
    ['arb', 'Arbitrum', 'evm', 'nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near', '0xaf88d065e77c8cc2239327c5edb3a432268e5831', 6],
    ['op', 'Optimism', 'evm', 'nep245:v2_1.omni.hot.tg:10_A2ewyUyDp6qsue1jqZsGypkCxRJ', '0x0b2c639c533813f4aa9d7837caf62653d097ff85', 6],
    ['avax', 'Avalanche', 'evm', 'nep141:avax-0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e.omdep.near', '0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e', 6],
    ['sol', 'Solana', 'solana', 'nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 6],
    ['monad', 'Monad', 'evm', 'nep245:v2_1.omni.hot.tg:143_2dmLwYWkCQKyTjeUPAsGJuiVLbFx', '0x754704bc059f8c67012fed69bc8a327a5aafb603', 6],
    ['xlayer', 'X Layer', 'evm', 'nep245:v2_1.omni.hot.tg:196_2dK9kLNR7Ekq7su8FxNGiUW3djTw', '0x74b7f16337b8972027f6196a17a631ac6de26d22', 6],
    ['hyperevm', 'HyperEVM', 'evm', '1cs_v1:hypercore:erc20:0xb88339CB7199b77E23DB6E890353E22632Ba630f', '0xB88339CB7199b77E23DB6E890353E22632Ba630f', 6],
    ['aptos', 'Aptos', 'aptos', 'nep141:aptos-34ee497f210c5a511e8d5b53bc56d75b63612bb5.omft.near', '0xbae207659db88bea0cbead6da0ed00aac12edcdda169e591cd41c94180b46f3b', 6],
    ['sui', 'Sui', 'sui', 'nep141:sui-c1b81ecaf27933252d31a963bc5e9458f13c18ce.omft.near', '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC', 6],
    ['near', 'Near', 'near', 'nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1', '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1', 6],
    ['stellar', 'Stellar', 'stellar', 'nep245:v2_1.omni.hot.tg:1100_111bzQBB65GxAPAVoxqmMcgYo5oS3txhqs1Uh1cgahKQUeTUq1TJu', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN', 7],
  ].map(([chain, name, format, id, contract, decimals]) => ({ id: `usdc-${chain}`, token: 'USDC', chain, name, format, oneclick: { id, contract, decimals }, cctp: CCTP_DOMAINS[chain] })),
  // USDC only Circle's CCTP reaches from here, with its forwarding service (Circle's list of domains, 2026-11-28).
  ...[['unichain', 'Unichain', 10], ['linea', 'Linea', 11], ['codex', 'Codex', 12], ['sonic', 'Sonic', 13], ['worldchain', 'World Chain', 14], ['sei', 'Sei', 16],
    ['xdc', 'XDC', 18], ['ink', 'Ink', 21], ['plume', 'Plume', 22], ['arc', 'Arc', 26], ['edge', 'EDGE', 28], ['cronos', 'Cronos', 32], ['plasma', 'Plasma', 33]]
    .map(([chain, name, cctp]) => ({ id: `usdc-${chain}`, token: 'USDC', chain, name, format: 'evm', cctp })),
];

// Stand-in recipients, only to show an estimate before the taker enters an address: a dry quote creates nothing. Each was accepted
// by 1Click's quote on 2026-11-28, EVM and Stellar on 2026-12-01. A Stellar recipient needs a USDC trustline, so its stand-in is an
// account that held one then (found on Horizon; Circle's issuer is refused); if it drops it, Stellar shows no estimate until an
// address is entered, as before.
export const STAND_IN = {
  evm: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', // Foundry's second test account, accepted on 2026-12-01
  tron: 'TV6MuMXfmLbBqPZvBHdwFsDnQeVfnmiuSi',
  solana: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
  ton: 'EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N',
  aptos: '0x0000000000000000000000000000000000000000000000000000000000000001',
  near: 'near',
  sui: '0x0000000000000000000000000000000000000000000000000000000000000005',
  stellar: 'GA2227KIWUQ4WBKNLR53PUFJFX6G5ERZQFMAQWS3FBERXB7QNUEOLCMO',
};
// The refund address for NEAR Intents' dry quotes before a wallet is connected: a dry quote creates nothing, and 1Click refuses a
// burn address (2026-12-01), so Foundry's well-known second test account. A real quote always takes the wallet's own.
export const REFUND_STAND_IN = STAND_IN.evm;
export const RECIPIENT_NOTE = { stellar: 'It needs a trustline for USDC, or NEAR Intents can\'t pay it.' };

// The default: USDT0 on Polygon itself, which the atomic swap pays.
export const HERE = { id: 'here', token: 'USDT0', chain: 'pol', name: 'Polygon', format: 'evm' };

export const target = (id) => (id === HERE.id ? HERE : TARGETS.find((t) => t.id === id) ?? HERE);
export const label = (t) => `${t.token} · ${t.name}`;
export const addressHint = (t) => FORMATS[t.format].hint;

// What is wrong with `address` as a place on `t`'s chain, or ''. EVM addresses go through the shared checksum check.
export function addressProblem(t, address, evmProblem) {
  const a = address.trim();
  if (!a) return '';
  if (t.format === 'evm') return evmProblem(a).replace('Polygon address', `${t.name} address`);
  return FORMATS[t.format].re.test(a) ? '' : `This isn't a ${t.name} address.`;
}

// Units of 10^-decimals, rounded down to cents, as text: what the page promises at most.
export function cents(units, decimals) {
  const u = BigInt(units);
  const scale = 10n ** BigInt(decimals);
  const whole = u / scale;
  const hundredths = decimals >= 2 ? (u % scale) / 10n ** BigInt(decimals - 2) : (u % scale) * 10n ** BigInt(2 - decimals);
  return `${whole.toLocaleString('en-US')}.${hundredths.toString().padStart(2, '0')}`;
}

// The live 1Click list must still say what is pinned here, or the target isn't offered: a changed asset id or contract means the
// page would be sending to something nobody checked.
export function checkOneclickList(list) {
  const bad = [];
  for (const t of TARGETS) {
    if (!t.oneclick) continue;
    const live = list.find((x) => x.assetId === t.oneclick.id);
    if (!live || String(live.contractAddress).toLowerCase() !== t.oneclick.contract.toLowerCase() || live.decimals !== t.oneclick.decimals) bad.push(t.id);
  }
  const src = list.find((x) => x.assetId === POLYGON_USDT0_ONECLICK);
  if (!src || src.contractAddress.toLowerCase() !== '0xc2132d05d31c914a87c6611c10748aeb04b58e8f' || src.decimals !== 6) return { usable: false, bad };
  return { usable: true, bad };
}

// ---- Quoting the onward leg ----

// USDT0's bridge: the LayerZero fee for one hop, in POL wei. The OFT takes nothing from the amount (assumptions section 1.4).
export async function quoteBridge(t, amount, recipient, { polygon, W }) {
  const result = await polygon.call(POLYGON_OFT, W.build_oft_quote_call(t.eid, recipient, amount.toString()));
  const fee = BigInt(`0x${result.slice(2, 66)}`);
  // Measured times (assumptions section 5.3): about a minute, Ethereum up to two.
  return { route: 'usdt0', out: amount, decimals: 6, feeWei: fee, secs: t.chain === 'eth' ? 120 : 60 };
}

// 1Click's errors give amounts in the input token's smallest units ("try at least 1827956"): in that token's own terms instead.
function readable(e, decimals, token) {
  const m = /try at least (\d+)/.exec(e.message);
  if (!m) return e;
  const v = BigInt(m[1]);
  const scale = 10n ** BigInt(decimals);
  const frac = (v % scale).toString().padStart(decimals, '0').slice(0, 2);
  // Rounded up to cents, so the amount shown is enough.
  const up = (v % (scale / 100n || 1n)) > 0n;
  const cents = BigInt(`${v / scale}${frac}`) + (up ? 1n : 0n);
  // The minimum also as an amount (`min`, in the token's own units), for the form's Min.
  return Object.assign(new Error(`Too little for NEAR Intents: at least ${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')} ${token}`), { min: cents * (scale / 100n) });
}

// NEAR Intents, quoted dry: nothing is created. `refundTo` is the taker's Polygon wallet, where an unfilled deposit returns.
export { readable };
export async function quoteOneclick(t, amount, recipient, refundTo, { oneclick }) {
  const req = oneclick.request({ origin: POLYGON_USDT0_ONECLICK, destination: t.oneclick.id, amount, recipient, refundTo, dry: true });
  const { quote } = await oneclick.quote(req).catch((e) => { throw readable(e, 6, 'USDT0'); });
  return { route: 'oneclick', out: BigInt(quote.amountOut), decimals: t.oneclick.decimals, feeWei: 0n, secs: Number(quote.timeEstimate) || null };
}

// Relay, estimated: what arrives and how long. `refundTo` is the Polygon wallet that would send and get any refund; before one is
// connected, the stand-in. Nothing is created by a quote.
async function quoteRelay(t, amount, recipient, refundTo, { relay }) {
  const req = relay.request({ originChainId: RELAY_CHAINS.pol, originCurrency: USDT0, destinationChainId: t.relay.chainId, destinationCurrency: t.relay.currency, amount, user: refundTo || STAND_IN.evm, recipient });
  return { route: 'relay', ...relay.estimate(await relay.quote(req)), decimals: t.relay.decimals, feeWei: 0n };
}

// Every route's quote for sending `amount` (USDT0 units) to `recipient` on `t`, best first: the most arriving, counted in cents, and
// for equal payouts the one costing less POL. A route that can't quote now is left out, with why.
export async function quoteLeg(t, amount, recipient, refundTo, deps) {
  const tries = [];
  if (t.eurc) tries.push(quoteEurc(t, amount, recipient, refundTo, deps));
  if (t.cctp !== undefined) tries.push(quoteCctp(t, amount, deps));
  if (t.token === 'USDC' && t.chain === 'pol') tries.push(quoteUniswap(deps.polygon, deps.W, amount).then((out) => ({ route: 'uniswap', out, decimals: 6, feeWei: 0n, secs: 10, usdc: out })));
  if (t.eid) tries.push(quoteBridge(t, amount, recipient, deps));
  if (t.mesh) tries.push(quoteMesh(t, amount, recipient, deps));
  if (t.oneclick && refundTo && deps.oneclickUsable && !deps.oneclickBad?.includes(t.id)) tries.push(quoteOneclick(t, amount, recipient, refundTo, deps));
  else if (t.oneclick && deps.oneclickDown) tries.push(Promise.reject(new Error(ONECLICK_DOWN)));
  if (t.relay && deps.relay) tries.push(quoteRelay(t, amount, recipient, refundTo, deps));
  const settled = await Promise.allSettled(tries);
  const ok = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const errors = settled.filter((r) => r.status === 'rejected').map((r) => r.reason?.message ?? String(r.reason));
  if (t.oneclick && !refundTo) errors.push('Connect your Polygon wallet to quote NEAR Intents: it needs your address for a refund');
  // The least a refusing route named, if any did: the form shows it as Min.
  const mins = settled.filter((r) => r.status === 'rejected' && r.reason?.min).map((r) => r.reason.min);
  rankLegs(ok, deps.polUsd);
  // What each route keeps of the amount, in USDT0, where what arrives is a dollar coin too (not EURC): the amount less what arrives.
  if (t.token !== 'EURC') for (const o of ok) if ((o.decimals ?? 6) === 6 && BigInt(amount) > o.out) o.kept = { units: BigInt(amount) - o.out, token: 'USDT0' };
  return { options: ok, errors, mins };
}

// A dollar amount in brackets, after a gas amount quoted in its own coin (the user's decision, 2026-12-23), or nothing if unknown.
// Why NEAR Intents isn't quoted while its token list doesn't load: told where it would be offered.
export const ONECLICK_DOWN = 'NEAR Intents: not answering now';
export const usdText = (v) => (v == null || !Number.isFinite(v) ? '' : v < 0.001 ? ' (under $0.001)' : ` (about $${v < 0.01 ? v.toFixed(3) : v.toFixed(2)})`);
// A fee paid in a chain's gas token, in dollars at `gasUsd[symbol]`, or undefined where that price isn't known.
export const gasFeeUsd = (wei, symbol, gasUsd) => (gasUsd?.[symbol] ? (Number(wei) / 1e18) * gasUsd[symbol] : undefined);

// Sorts routes' quotes cheapest first (the user's decision, 2026-12-23, replacing a route without custody first): the most worth in
// dollars, amounts in their own decimals less the fees known in dollars, the POL fee at `polUsd` and any other (`feeUsd`). Where
// equal, one without custody first, then the smaller POL fee.
export function rankLegs(options, polUsd) {
  const feeUsd = (o) => (polUsd ? Number(o.feeWei ?? 0n) / 1e18 * polUsd : 0) + (o.feeUsd ?? 0);
  const worth = (o) => Number(o.out) / 10 ** (o.decimals ?? 6) - feeUsd(o);
  return options.sort((a, b) => worth(b) - worth(a) || Number(CUSTODIAL.has(a.route)) - Number(CUSTODIAL.has(b.route)) || Number((a.feeWei ?? 0n) - (b.feeWei ?? 0n)));
}

// ---- Following a bridge leg: LayerZero Scan, from sol2tron's mesh.js (AGPL-3.0) ----
export const SCAN = 'https://scan.layerzero-api.com/v1';

// The LayerZero message a Polygon transaction sent, or null until Scan has seen it.
export async function scanMessage(hash) {
  const res = await fetch(`${SCAN}/messages/tx/${hash}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`LayerZero Scan: HTTP ${res.status}`);
  return (await res.json()).data?.[0] ?? null;
}

// What a Scan message says: { state: 'waiting' | 'verifying' | 'delivered' | 'problem', text, destTx }.
export function scanState(m) {
  if (!m) return { state: 'waiting', text: 'Waiting for LayerZero to see the transfer…' };
  const name = m.status?.name;
  const dvns = Object.values(m.verification?.dvn?.dvns ?? {});
  const done = dvns.filter((d) => d.status === 'SUCCEEDED').length;
  if (name === 'DELIVERED') return { state: 'delivered', text: 'Delivered.', destTx: m.destination?.tx?.txHash };
  if (['FAILED', 'BLOCKED', 'PAYLOAD_STORED', 'APPLICATION_BURNED', 'APPLICATION_SKIPPED', 'UNRESOLVABLE_COMMAND', 'MALFORMED_COMMAND'].includes(name)) {
    return { state: 'problem', text: `LayerZero reports ${name}${m.status?.message ? `: ${m.status.message}` : ''}.` };
  }
  return { state: 'verifying', text: `Verifying: ${done} of ${dvns.length || 3} verifiers have confirmed.` };
}

// A one-hop message between EVM chains that LayerZero's verifiers approved but its executor hasn't delivered: then the call that
// delivers it, which anyone may send on the destination (EndpointV2's lzReceive has no caller check, assumptions section 5.4), or
// null. Rebuilt from Scan's message alone, and offered only when the destination's endpoint, as the receiving OFT names it, still
// holds exactly that message's hash. `reader` reads the destination chain.
export async function undeliveredCall(m, reader, W) {
  const p = m?.pathway;
  const message = m?.source?.tx?.payload;
  if (!p || !m.guid || !message || m.status?.name === 'DELIVERED' || !/^0x[0-9a-f]{40}$/i.test(p.sender?.address ?? '') || !/^0x[0-9a-f]{40}$/i.test(p.receiver?.address ?? '')) return null;
  const sender = `0x${'0'.repeat(24)}${p.sender.address.slice(2).toLowerCase()}`;
  const endpoint = `0x${(await reader.call(p.receiver.address, '0x5e280f11')).slice(26, 66)}`; // endpoint()
  const stored = await reader.call(endpoint, W.build_inbound_hash_call(p.receiver.address, p.srcEid, sender, String(p.nonce)));
  if (stored.toLowerCase() !== W.lz_payload_hash(m.guid, message).toLowerCase()) return null;
  return { to: endpoint, data: W.build_lz_receive_call(p.srcEid, sender, String(p.nonce), p.receiver.address, m.guid, message) };
}

export const ROUTE_NAMES = { usdt0: 'USDT0 bridge', mesh: 'USDT0 bridge and Legacy Mesh', oneclick: 'NEAR Intents', relay: 'Relay', 'relay-in': 'Relay' };
// Routes where someone else holds the funds in flight. The page marks these in red wherever they appear.
export const CUSTODIAL = new Set(['oneclick', 'relay', 'relay-in']);
// Whether a target can be reached without anyone holding the funds.
export const nonCustodialRoute = (t) => !!t.eid || !!t.mesh || !!t.eurc || t.cctp !== undefined || t.chain === 'pol';

// The least each route without custody takes, so the form's Min is an amount some route answers, with no maker setting one. Out of
// Polygon, in USDT0 units: USDT0's bridge and Uniswap a cent; CCTP Circle's fee and a cent; EURC that and the 1 USDC its swap needs
// on top (quoteEurc), a hundredth more for Uniswap's price. Into Polygon, in the source token's units: CCTP Circle's fee and 0.10
// (quoteCctpIn). Rounded up to cents, and never under 1 (the user's decision, 2026-11-29), which is also the floor where only NEAR
// Intents reaches: its own minimum comes only in a quote's refusal.
const ONE = 1000000n;
const floored = (mins) => {
  const least = mins.length ? mins.reduce((a, b) => (b < a ? b : a)) : ONE;
  const cents = ((least + 9999n) / 10000n) * 10000n;
  return cents < ONE ? ONE : cents;
};
export async function legMin(t) {
  const mins = [];
  if (t.eid || t.mesh || (t.token === 'USDC' && t.chain === 'pol')) mins.push(10000n);
  if (t.cctp !== undefined) mins.push(((await cctpMaxFee(2000000n, t.cctp)) * 101n) / 100n + 10000n);
  if (t.eurc) mins.push(((await cctpMaxFee(3000000n, t.eurc.domain)) + 1000000n) * 101n / 100n + 10000n);
  return floored(mins);
}
export async function inboundMin(src) {
  const mins = [];
  if (src.oftIn || src.uniIn || src.meshIn) mins.push(10000n);
  if (src.cctpIn) mins.push((await cctpInFee(2000000n, src.cctpIn.domain)) + 100000n);
  return floored(mins);
}

// Who each route trusts, as the page says it before anything is sent (design section 6.2).
export const TRUST = {
  usdt0: 'Sent through USDT0\'s bridge from your Polygon wallet. It trusts Tether\'s USDT0 contracts and the three verifiers that approve every transfer. Once sent it can\'t be cancelled; if it gets stuck, only USDT0\'s operators can release it. The maker isn\'t involved.',
  mesh: 'Sent through USDT0\'s bridge from your Polygon wallet, in two hops: to USDT0\'s composer on Arbitrum, then on through Tether\'s Legacy Mesh, which keeps 0.03%. It trusts Tether\'s USDT0 and Legacy Mesh contracts and the verifiers that approve each hop. If the second hop fails, the composer holds the coins until anyone sends them back to your Polygon wallet or tries again; this page offers both, with a little ETH on Arbitrum for gas. The maker isn\'t involved.',
  relay: 'Custodial: Relay holds your funds in flight. Your Polygon wallet approves exactly the amount to Relay\'s depository and deposits it there for this order, and Relay\'s solver pays you on the other chain. Only Relay can release what its depository holds, so its quote, and a refund if it isn\'t filled, are Relay\'s promise, not enforced on chain. The maker isn\'t involved.',
  oneclick: 'Custodial: NEAR Intents holds your funds in flight. You pay a one-time deposit address from your Polygon wallet, and its solvers pay you on the other chain. Its quote is a promise, not enforced on chain; if it isn\'t filled by the deadline, the deposit comes back to your Polygon wallet. The maker isn\'t involved.',
};

// ---- EURC on Base, without custody (design section 6.7): USDT0 to USDC on Uniswap v3 on Polygon, Circle's CCTP V2 to the taker's own
// wallet on Base with Circle's forwarding service (eth2base, sol2base; AGPL-3.0), then USDC to EURC on Aerodrome Slipstream when that
// wallet has ETH for gas, or a gasless CoW Protocol order when it hasn't. Checked 2026-11-28: code at every address below; CCTP's
// Polygon domain from its own transmitter (7); fees from Circle's API; Uniswap's 0.01% pool's quotes; a fork run of swap, approve and
// burn on Polygon; CoW's and USDC's EIP-712 domains against their contracts; EURC against Circle's list.
export const POLYGON_DEX = {
  usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
  uniRouter: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
  uniQuoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
  // The 0.01% USDT0/USDC pool, about 360,000 USDC and 130,000 USDT0 deep.
  fee: 100,
};
export const CCTP = {
  tokenMessenger: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
  polygonDomain: 7,
  baseDomain: 6,
  // Fast transfer. Circle charges no protocol fee from Polygon to Base today, only the forwarding service's.
  finality: 1000,
  iris: 'https://iris-api.circle.com',
};
// Each EURC chain: its CCTP domain, how a wallet is put on it, endpoints (each resolving through Quad9 and allowing a page's calls,
// 2026-11-28), and its USDC, EURC and CoW API. On every one, USDC's permit domain is "USD Coin" version 2 and CoW's settlement domain
// is "Gnosis Protocol" v2, both checked against the contracts. Aerodrome is on Base only.
export const BASE = {
  name: 'Base', domain: 6, chainId: 8453,
  chainParams: { chainId: '0x2105', chainName: 'Base', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://mainnet.base.org'], blockExplorerUrls: ['https://basescan.org'] },
  walletConnectChain: 'eip155:8453',
  rpc: ['https://mainnet.base.org', 'https://base.api.pocket.network', 'https://8453.rpc.thirdweb.com'],
  explorer: (hash) => `https://basescan.org/tx/${hash}`, explorerName: 'Basescan',
  usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  eurc: '0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42',
  cowApi: 'https://api.cow.fi/base/api/v1',
  aero: { router: '0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5', quoter: '0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0', tickSpacings: [1, 50] },
};
export const AVALANCHE = {
  name: 'Avalanche', domain: 1, chainId: 43114,
  chainParams: { chainId: '0xa86a', chainName: 'Avalanche C-Chain', nativeCurrency: { name: 'Avalanche', symbol: 'AVAX', decimals: 18 }, rpcUrls: ['https://api.avax.network/ext/bc/C/rpc'], blockExplorerUrls: ['https://snowtrace.io'] },
  walletConnectChain: 'eip155:43114',
  rpc: ['https://api.avax.network/ext/bc/C/rpc', 'https://avax.api.pocket.network', 'https://43114.rpc.thirdweb.com'],
  explorer: (hash) => `https://snowtrace.io/tx/${hash}`, explorerName: 'Snowtrace',
  usdc: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E',
  eurc: '0xC891EB4cbdEFf6e073e859e987815Ed1505c2ACD',
  cowApi: 'https://api.cow.fi/avalanche/api/v1',
};
export const ETHEREUM = {
  name: 'Ethereum', domain: 0, chainId: 1,
  chainParams: { chainId: '0x1', chainName: 'Ethereum', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://ethereum-rpc.publicnode.com'], blockExplorerUrls: ['https://etherscan.io'] },
  walletConnectChain: 'eip155:1',
  rpc: ['https://ethereum-rpc.publicnode.com', 'https://eth.api.pocket.network', 'https://1.rpc.thirdweb.com'],
  explorer: (hash) => `https://etherscan.io/tx/${hash}`, explorerName: 'Etherscan',
  usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  eurc: '0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c',
  cowApi: 'https://api.cow.fi/mainnet/api/v1',
};
export const COW = {
  settlement: '0x9008D19f58AAbD9eD0D60971565AA8510560ab41',
  vaultRelayer: '0xC92E8bdf79f0507f65a392b0ab4667716BFE0110',
};
for (const dest of [BASE, AVALANCHE, ETHEREUM]) {
  TARGETS.push({ id: `eurc-${dest === BASE ? 'base' : dest === AVALANCHE ? 'avax' : 'eth'}`, token: 'EURC', chain: dest === BASE ? 'base' : dest === AVALANCHE ? 'avax' : 'eth', name: dest.name, format: 'evm', eurc: dest });
}
// Approve and swap on Aerodrome, about 280k gas together (sol2base): three times that at today's price, or the swap goes through CoW.
export const SWAP_GAS = 400000n;
export const SLIPPAGE_BPS = 50n;
export const minOut = (amount) => amount - (amount * SLIPPAGE_BPS) / 10000n;

const word0 = (hex) => BigInt(`0x${hex.slice(2, 66)}`);

// USDT0 to USDC on Polygon, on the 0.01% pool.
export async function quoteUniswap(polygon, W, amount) {
  return word0(await polygon.call(POLYGON_DEX.uniQuoter, W.build_uni_quote_call(TOKEN_POLYGON_USDT0, POLYGON_DEX.usdc, amount.toString(), POLYGON_DEX.fee)));
}
const TOKEN_POLYGON_USDT0 = '0xc2132D05D31c914a87C6611C10748AEb04B58e8F';
export const USDT0 = TOKEN_POLYGON_USDT0;

// The most Circle may keep for a transfer from Polygon to Base: its protocol fee in basis points, rounded up, and the forwarding
// service's "high" tier, as eth2base and sol2base allow. Circle charges the full amount when it forwards.
export async function cctpMaxFee(amount, domain = CCTP.baseDomain) {
  const res = await fetch(`${CCTP.iris}/v2/burn/USDC/fees/${CCTP.polygonDomain}/${domain}?forward=true`);
  if (!res.ok) throw new Error(`Circle's fees: HTTP ${res.status}`);
  const f = (await res.json()).find((x) => x.finalityThreshold === CCTP.finality);
  if (!f?.forwardFee) throw new Error('Circle gave no forwarding fee');
  return (amount * BigInt(Math.ceil(f.minimumFee * 100)) + 999999n) / 1000000n + BigInt(f.forwardFee.high);
}

// The best Aerodrome pool for `amountIn` USDC: { out, tickSpacing }.
export async function quoteAero(base, W, amountIn) {
  const tries = await Promise.allSettled(BASE.aero.tickSpacings.map(async (tickSpacing) => ({
    out: word0(await base.call(BASE.aero.quoter, W.build_aero_quote_call(BASE.usdc, BASE.eurc, amountIn.toString(), tickSpacing))), tickSpacing,
  })));
  const ok = tries.filter((x) => x.status === 'fulfilled').map((x) => x.value);
  if (!ok.length) throw new Error('No Aerodrome pool quotes USDC to EURC now');
  return ok.reduce((a, b) => (b.out > a.out ? b : a));
}

// CoW Protocol's quote on `dest` for selling `amountIn` USDC for EURC to `receiver`, from `owner`, with `appData` (its exact JSON text).
export async function quoteCow(dest, owner, receiver, amountIn, appData, sellToken = dest.usdc, buyToken = dest.eurc) {
  const res = await fetch(`${dest.cowApi}/quote`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sellToken, buyToken, from: owner, receiver, kind: 'sell', sellAmountBeforeFee: amountIn.toString(), signingScheme: 'eip712', onchainOrder: false, appData, partiallyFillable: false }),
  });
  const j = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`CoW: ${j?.description ?? j?.errorType ?? `HTTP ${res.status}`}`);
  return j;
}

// Whether `owner`'s ETH on Base covers the Aerodrome swap three times over at today's gas price. If not, CoW does it gaslessly.
export async function baseGasShort(base, owner) {
  const [eth, price] = await Promise.all([base.balance(owner), base.rpc('eth_gasPrice').then(BigInt)]);
  return eth < SWAP_GAS * price * 3n;
}

// The app data of a gasless CoW order: a pre-hook that runs the taker's USDC permit for CoW's vault relayer. Hook schema 0.2.0,
// app data 1.6.0 (cowprotocol/app-data). The text is hashed as it is, so it is built the same way every time.
export const cowAppData = (dest, permitCall, token = dest.usdc) => JSON.stringify({ appCode: 'liq2any', metadata: { hooks: { pre: [{ callData: permitCall, gasLimit: '80000', target: token }], version: '0.2.0' } }, version: '1.6.0' });
// An order with no hook, for a token the wallet approved on chain instead (USDT has no permit).
export const plainAppData = JSON.stringify({ appCode: 'liq2any', metadata: {}, version: '1.6.0' });
// For quoting, before the permit is signed: a hook of the same shape and gas, with a stand-in call.
export const quoteAppData = (dest, token = dest.usdc) => cowAppData(dest, `0xd505accf${'00'.repeat(224)}`, token);

// The whole EURC route for `amount` USDT0: Uniswap, CCTP and the Base swap. `owner` is the taker's wallet, which swaps and receives
// the USDC on Base; the EURC goes to `recipient`.
export async function quoteEurc(t, amount, recipient, owner, deps) {
  const dest = t.eurc;
  if (!owner) throw new Error(`Connect your Polygon wallet to quote EURC: the same wallet swaps on ${dest.name}`);
  const usdc = await quoteUniswap(deps.polygon, deps.W, amount);
  const fee = await cctpMaxFee(usdc, dest.domain);
  if (usdc <= fee + 1000000n) throw new Error(`Too little for EURC on ${dest.name}: Circle keeps up to ${(Number(fee) / 1e6).toFixed(2)} USDC`);
  const onDest = usdc - fee;
  // Aerodrome, with the wallet's own gas, only on Base; elsewhere, or without gas, a gasless CoW order.
  const gasless = !dest.aero || (await baseGasShort(deps.reader(dest), owner));
  const out = gasless ? BigInt((await quoteCow(dest, owner, recipient, onDest, quoteAppData(dest))).quote.buyAmount) : (await quoteAero(deps.reader(dest), deps.W, onDest)).out;
  return { route: 'eurc', out, decimals: 6, feeWei: 0n, secs: gasless ? 120 : 90, usdc, cctpFee: fee, onDest, gasless, dest: dest.name };
}

ROUTE_NAMES.eurc = 'Uniswap, Circle\'s CCTP, then a swap there';
TRUST.eurc = 'Without custody: your Polygon wallet swaps USDT0 for USDC on Uniswap, then burns it with Circle\'s CCTP, and Circle mints it to the same wallet on the other chain, keeping a fee. Then that wallet swaps it for EURC, with at most 0.5% slippage: on Base on Aerodrome if it has ETH for gas, otherwise through a CoW Protocol order you sign, which solvers settle without your gas. Nobody holds your funds; CCTP trusts Circle\'s attestation. The maker isn\'t involved.';

// USDC on another chain without custody: Uniswap to USDC on Polygon, then CCTP with forwarding straight to the recipient. Circle keeps
// at most its forwarding fee; it charges it in full.
export async function quoteCctp(t, amount, deps) {
  const usdc = await quoteUniswap(deps.polygon, deps.W, amount);
  const fee = await cctpMaxFee(usdc, t.cctp);
  if (usdc <= fee) throw new Error(`Too little for Circle's fee to ${t.name}, ${(Number(fee) / 1e6).toFixed(2)} USDC`);
  return { route: 'cctp', out: usdc - fee, decimals: 6, feeWei: 0n, secs: 60, usdc, cctpFee: fee };
}

ROUTE_NAMES.cctp = 'Uniswap, then Circle\'s CCTP';
ROUTE_NAMES.uniswap = 'Uniswap on Polygon';
TRUST.cctp = 'Without custody: your Polygon wallet swaps USDT0 for USDC on Uniswap, then burns it with Circle\'s CCTP, and Circle mints it to the recipient on the other chain, keeping a fee. Nobody holds your funds; CCTP trusts Circle\'s attestation. The maker isn\'t involved.';
TRUST.uniswap = 'Without custody: your Polygon wallet swaps USDT0 for USDC on Uniswap and pays it to the recipient, in one transaction with a minimum. The maker isn\'t involved.';

// ---- Into Polygon, before a P→L swap (design section 6.7, decision P13) ----

// EURC's permit domain names its token differently by chain, each checked against its DOMAIN_SEPARATOR (2026-11-29).
BASE.eurcPermitName = 'EURC';
AVALANCHE.eurcPermitName = 'Euro Coin';
ETHEREUM.eurcPermitName = 'Euro Coin';
// Without custody, from USDC and EURC on these chains: EURC sold for USDC through a gasless CoW order, then CCTP to Polygon, then
// Uniswap to USDT0. The burn on the source chain needs a little of its own gas.
// Arbitrum and OP Mainnet, only as sources. Checked 2026-11-29 on each: native USDC, "USD Coin" version 2 with 6 decimals, and
// CCTP's TokenMessengerV2 at the same address; Circle's fast fee to Polygon 1.4 and 1.3 bps, plus 0.058 USDC forwarding; and each
// endpoint resolving through Quad9 and allowing a page's calls.
export const ARBITRUM = {
  name: 'Arbitrum', domain: 3, chainId: 42161,
  chainParams: { chainId: '0xa4b1', chainName: 'Arbitrum One', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://arb1.arbitrum.io/rpc'], blockExplorerUrls: ['https://arbiscan.io'] },
  walletConnectChain: 'eip155:42161',
  rpc: ['https://arb1.arbitrum.io/rpc', 'https://arb-one.api.pocket.network', 'https://42161.rpc.thirdweb.com'],
  explorer: (hash) => `https://arbiscan.io/tx/${hash}`, explorerName: 'Arbiscan',
  usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  // For a swap on Arbitrum itself. Checked 2026-12-10: CoW's settlement has code here, its vault relayer is the same address, and
  // USDC's permit domain is "USD Coin" version 2.
  cowApi: 'https://api.cow.fi/arbitrum_one/api/v1',
};
export const OPTIMISM = {
  name: 'Optimism', domain: 2, chainId: 10,
  chainParams: { chainId: '0xa', chainName: 'OP Mainnet', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://mainnet.optimism.io'], blockExplorerUrls: ['https://optimistic.etherscan.io'] },
  walletConnectChain: 'eip155:10',
  rpc: ['https://mainnet.optimism.io', 'https://op.api.pocket.network', 'https://10.rpc.thirdweb.com'],
  explorer: (hash) => `https://optimistic.etherscan.io/tx/${hash}`, explorerName: 'Optimistic Etherscan',
  usdc: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
};
const CCTP_IN = { base: BASE, avax: AVALANCHE, eth: ETHEREUM, arb: ARBITRUM, op: OPTIMISM };
for (const t of TARGETS) if ((t.token === 'USDC' || t.token === 'EURC') && CCTP_IN[t.chain]) t.cctpIn = CCTP_IN[t.chain];
// Base's bridged USDT, sent by the taker's own wallet on Base, through Relay.
TARGETS.find((t) => t.id === 'usdt-base').relayFrom = BASE;
// USDC already on Polygon needs only the swap to USDT0, by the taker's own wallet.
TARGETS.find((t) => t.id === 'usdc-pol').uniIn = true;

// What a P→L swap can start from: USDT0 on Polygon itself, a token a route without custody brings in, or one NEAR Intents takes in.
// NEAR Intents pays out to these but takes nothing in from them (2026-12-01): HyperEVM's USDC "is not supported as origin asset", and
// Stellar's wants a deposit with a memo, which the page refuses (oneclick.js checkQuote).
export const ONECLICK_PAYS_ONLY = new Set(['usdc-hyperevm', 'usdc-stellar']);
export const SOURCES = TARGETS.filter((t) => (t.oneclick && !ONECLICK_PAYS_ONLY.has(t.id)) || t.cctpIn || t.uniIn || t.relayFrom);
export const nonCustodialSource = (t) => !!t.cctpIn || !!t.oftIn || !!t.uniIn || !!t.meshIn;

// CCTP from `domain` to Polygon, fast: Circle's fee in basis points, rounded up, and the forwarding service's "high" tier.
export async function cctpInFee(amount, domain) {
  const res = await fetch(`${CCTP.iris}/v2/burn/USDC/fees/${domain}/${CCTP.polygonDomain}?forward=true`);
  if (!res.ok) throw new Error(`Circle's fees: HTTP ${res.status}`);
  const f = (await res.json()).find((x) => x.finalityThreshold === CCTP.finality);
  if (!f?.forwardFee) throw new Error('Circle gave no forwarding fee');
  return (amount * BigInt(Math.ceil(f.minimumFee * 100)) + 999999n) / 1000000n + BigInt(f.forwardFee.high);
}

// USDC to USDT0 on Polygon, on the same 0.01% pool.
export async function quoteUsdcToUsdt0(polygon, W, amount) {
  return word0(await polygon.call(POLYGON_DEX.uniQuoter, W.build_uni_quote_call(POLYGON_DEX.usdc, USDT0, amount.toString(), POLYGON_DEX.fee)));
}

async function quoteCctpIn(src, amount, owner, deps) {
  const dest = src.cctpIn;
  if (!owner) throw new Error('Connect your Polygon wallet: the same wallet sends on the other chain');
  const usdc = src.token === 'EURC' ? BigInt((await quoteCow(dest, owner, owner, amount, quoteAppData(dest, dest.eurc), dest.eurc, dest.usdc)).quote.buyAmount) : amount;
  const fee = await cctpInFee(usdc, dest.domain);
  if (usdc <= fee + 100000n) throw new Error(`Too little for Circle's fee from ${dest.name}, ${(Number(fee) / 1e6).toFixed(2)} USDC`);
  const out = await quoteUsdcToUsdt0(deps.polygon, deps.W, usdc - fee);
  return { route: 'cctp-in', out, secs: src.token === 'EURC' ? 240 : 120, usdc, cctpFee: fee };
}

// A dry 1Click quote: `amount` of `src` in (its own units), USDT0 to `recipient` on Polygon, any refund to `refundTo` on src's chain.
async function quoteOneclickIn(src, amount, recipient, refundTo, { oneclick }) {
  const req = oneclick.request({ origin: src.oneclick.id, destination: POLYGON_USDT0_ONECLICK, amount, recipient, refundTo, dry: true });
  const { quote } = await oneclick.quote(req).catch((e) => { throw readable(e, src.oneclick.decimals, src.token); });
  return { route: 'oneclick', out: BigInt(quote.amountOut), secs: Number(quote.timeEstimate) || null };
}

// Relay in, estimated: `amount` of `src` from the taker's own wallet on its chain, USDT0 to `recipient` on Polygon. The same EVM
// wallet sends there and gets any refund; before one is connected, the stand-in.
async function quoteRelayIn(src, amount, recipient, { relay }) {
  const from = relayInFrom(src);
  const req = relay.request({ originChainId: src.relay.chainId, originCurrency: from.token, destinationChainId: RELAY_CHAINS.pol, destinationCurrency: USDT0, amount, user: recipient || STAND_IN.evm, recipient: recipient || STAND_IN.evm });
  return { route: 'relay-in', ...relay.estimate(await relay.quote(req)) };
}

// Every route's quote into Polygon, cheapest first.
export async function quoteInbound(src, amount, recipient, refundTo, deps) {
  const tries = [];
  if (src.cctpIn) tries.push(quoteCctpIn(src, BigInt(amount), recipient, deps));
  if (src.uniIn) tries.push(quoteUsdcToUsdt0(deps.polygon, deps.W, BigInt(amount)).then((out) => ({ route: 'uniswap-in', out, secs: 10 })));
  if (src.oftIn) tries.push(quoteUsdt0In(src, amount, recipient, deps));
  if (src.meshIn) tries.push(quoteMeshIn(src, amount, recipient, deps));
  if (src.oneclick && refundTo && deps.oneclickUsable && !deps.oneclickBad?.includes(src.id)) tries.push(quoteOneclickIn(src, amount, recipient, refundTo, deps));
  else if (src.oneclick && deps.oneclickDown) tries.push(Promise.reject(new Error(ONECLICK_DOWN)));
  if (relayInFrom(src) && deps.relay) tries.push(quoteRelayIn(src, amount, recipient, deps));
  if (relayDepositFrom(src) && deps.relay) tries.push(quoteRelayDepIn(src, amount, recipient, refundTo || STAND_IN[src.format], deps));
  const settled = await Promise.allSettled(tries);
  const options = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const errors = settled.filter((r) => r.status === 'rejected').map((r) => r.reason?.message ?? String(r.reason));
  // As for a leg out: cheapest first, by what arrives less its fee in dollars where known; where equal, one without custody first.
  const worth = (o) => Number(o.out) / 1e6 - (o.feeUsd ?? 0);
  options.sort((a, b) => worth(b) - worth(a) || Number(CUSTODIAL.has(a.route)) - Number(CUSTODIAL.has(b.route)));
  // What each route keeps, in the token sent, where it is a dollar coin (not EURC) with USDT0's six decimals.
  if (src.token !== 'EURC' && (src.oneclick?.decimals ?? 6) === 6) for (const o of options) if (BigInt(amount) > o.out) o.kept = { units: BigInt(amount) - o.out, token: src.token };
  return { options, errors, mins: settled.filter((r) => r.status === 'rejected' && r.reason?.min).map((r) => r.reason.min) };
}

ROUTE_NAMES['cctp-in'] = 'Circle\'s CCTP, then Uniswap';
TRUST.inbound = 'Custodial: NEAR Intents holds your funds in flight. You pay a one-time deposit address from any wallet on the other chain, and its solvers pay USDT0 to your Polygon wallet. Its quote is a promise, not enforced on chain; if it isn\'t filled by the deadline, the deposit goes back to your refund address there. Then the swap to Liquid is atomic, as always.';
TRUST['cctp-in'] = 'Without custody: your wallet sells EURC for USDC through a gasless CoW order if you send EURC, burns the USDC with Circle\'s CCTP, and Circle mints it to the same wallet on Polygon, keeping a fee. Then it swaps the USDC for USDT0 on Uniswap. The burn needs a little gas on the other chain. Then the swap to Liquid is atomic, as always.';

// ---- In through USDT0's own bridge, without custody: the taker's wallet sends USDT0 from its chain (or USDT from Ethereum, through
// Tether's adapter) to its own address on Polygon, paying LayerZero in that chain's gas. Checked 2026-11-29 on each chain, through
// thirdweb's endpoint (resolving through Quad9, allowing a page's calls): the chain id, the OFT's peer for Polygon (30109), whether it
// needs an approval (only Ethereum's adapter, of USDT), and a quote for 1 USDT0. OFTs from USDT0's deployments list; gas tokens
// and explorers from chainid.network, but HyperEVM's (chain 999), which that list gives to another chain. Left out: Conflux, whose
// endpoint failed, and Stable and Tempo, which pay gas in stablecoins. Arriving takes 15 to 22 minutes from Arbitrum and Ethereum
// (assumptions section 5.3); from the others, by their own confirmations, it is UNVERIFIED.
const OFT_IN = [
  ['usdt-eth', 1, 'Ethereum', 'ETH', 'https://etherscan.io', '0x6C96dE32CEa08842dcc4058c14d3aaAD7Fa41dee', '0xdAC17F958D2ee523a2206206994597C13D831ec7', true],
  ['usdt0-arb', 42161, 'Arbitrum One', 'ETH', 'https://arbiscan.io', '0x14E4A1B13bf7F943c8ff7C51fb60FA964A298D92', '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9'],
  ['usdt0-op', 10, 'OP Mainnet', 'ETH', 'https://optimistic.etherscan.io', '0xF03b4d9AC1D5d1E7c4cEf54C2A313b9fe051A0aD', '0x01bFF41798a0BcF287b996046Ca68b395DbC1071'],
  ['usdt0-plasma', 9745, 'Plasma', 'XPL', 'https://plasmascan.to', '0x02ca37966753bDdDf11216B73B16C1dE756A7CF9', '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb'],
  ['usdt0-bera', 80094, 'Berachain', 'BERA', 'https://berascan.com', '0x3Dc96399109df5ceb2C226664A086140bD0379cB', '0x779Ded0c9e1022225f8E0630b35a9b54bE713736'],
  ['usdt0-monad', 143, 'Monad', 'MON', 'https://monadvision.com', '0x9151434b16b9763660705744891fA906F660EcC5', '0xe7cd86e13AC4309349F30B3435a9d337750fC82D'],
  ['usdt0-xlayer', 196, 'X Layer', 'OKB', 'https://www.oklink.com/xlayer', '0x94bcca6bdfd6a61817ab0e960bfede4984505554', '0x779Ded0c9e1022225f8E0630b35a9b54bE713736'],
  ['usdt0-mantle', 5000, 'Mantle', 'MNT', 'https://mantlescan.xyz', '0xcb768e263FB1C62214E7cab4AA8d036D76dc59CC', '0x779Ded0c9e1022225f8E0630b35a9b54bE713736'],
  ['usdt0-ink', 57073, 'Ink', 'ETH', 'https://explorer.inkonchain.com', '0x1cB6De532588fCA4a21B7209DE7C456AF8434A65', '0x0200C29006150606B650577BBE7B6248F58470c1'],
  ['usdt0-unichain', 130, 'Unichain', 'ETH', 'https://uniscan.xyz', '0xc07bE8994D035631c36fb4a89C918CeFB2f03EC3', '0x9151434b16b9763660705744891fA906F660EcC5'],
  ['usdt0-hyperevm', 999, 'HyperEVM', 'HYPE', null, '0x904861a24F30EC96ea7CFC3bE9EA4B476d237e98', '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb'],
  ['usdt0-sei', 1329, 'Sei', 'SEI', 'https://seiscan.io', '0x56Fe74A2e3b484b921c447357203431a3485CC60', '0x9151434b16b9763660705744891fA906F660EcC5'],
  ['usdt0-flare', 14, 'Flare', 'FLR', 'https://flare-explorer.flare.network', '0x567287d2A9829215a37e3B88843d32f9221E7588', '0xe7cd86e13AC4309349F30B3435a9d337750fC82D'],
  ['usdt0-rootstock', 30, 'Rootstock', 'RBTC', 'https://explorer.rsk.co', '0x1a594d5d5d1c426281C1064B07f23F57B2716B61', '0x779dED0C9e1022225F8e0630b35A9B54Be713736'],
  ['usdt0-morph', 2818, 'Morph', 'ETH', 'https://explorer.morph.network', '0xcb768e263FB1C62214E7cab4AA8d036D76dc59CC', '0xe7cd86e13AC4309349F30B3435a9d337750fC82D'],
  ['usdt0-megaeth', 4326, 'MegaETH', 'ETH', 'https://mega.etherscan.io', '0x9151434b16b9763660705744891fa906f660ecc5', '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb'],
];
const POLYGON_EID = 30109;
for (const [id, chainId, chainName, symbol, explorer, oft, token, approval] of OFT_IN) {
  const t = TARGETS.find((x) => x.id === id);
  const rpc = `https://${chainId}.rpc.thirdweb.com`;
  t.oftIn = {
    name: t.name, chainId, oft, token, approval: !!approval, symbol,
    chainParams: { chainId: `0x${chainId.toString(16)}`, chainName, nativeCurrency: { name: symbol, symbol, decimals: 18 }, rpcUrls: [rpc], ...(explorer ? { blockExplorerUrls: [explorer] } : {}) },
    walletConnectChain: `eip155:${chainId}`,
    rpc: [rpc],
  };
  if (!SOURCES.includes(t)) SOURCES.push(t);
}
export const OFT_IN_CHAINS = OFT_IN.map(([, chainId]) => `eip155:${chainId}`);

// The LayerZero fee for sending `amount` from `src`'s chain to `owner` on Polygon, in that chain's gas, read on that chain.
export async function quoteUsdt0In(src, amount, owner, deps) {
  if (!owner) throw new Error('Connect your Polygon wallet: the same wallet sends on the other chain');
  const r = await deps.reader(src.oftIn).call(src.oftIn.oft, deps.W.build_oft_quote_call(POLYGON_EID, owner, amount.toString()));
  const fee = word0(r);
  const feeText = `${(Number(fee) / 1e18).toPrecision(3)} ${src.oftIn.symbol}${usdText(gasFeeUsd(fee, src.oftIn.symbol, deps.gasUsd))} for the bridge`;
  return { route: 'usdt0-in', out: BigInt(amount), secs: 1200, nativeFee: fee, feeText, feeUsd: gasFeeUsd(fee, src.oftIn.symbol, deps.gasUsd) };
}
export { POLYGON_EID };

ROUTE_NAMES['usdt0-in'] = 'USDT0 bridge';
ROUTE_NAMES['uniswap-in'] = 'Uniswap';
TRUST['uniswap-in'] = 'Without custody: your Polygon wallet swaps the USDC for USDT0 on Uniswap, in one transaction with a minimum. Then the swap to Liquid is atomic, as always.';
TRUST['usdt0-in'] = 'Without custody: your wallet sends it through USDT0\'s own bridge to the same wallet on Polygon, paying LayerZero in that chain\'s gas. It trusts Tether\'s USDT0 contracts and the three verifiers that approve every transfer, and takes about 15 to 20 minutes to arrive. Then the swap to Liquid is atomic, as always.';

// ---- The Legacy Mesh: USDT on Tron, Solana and TON, in two hops through Arbitrum (design section 6.7, decision P1) ----
// No peer joins the Polygon OFT to these chains, so hop 1 goes to USDT0's MultiHop Composer on Arbitrum with hop 2 inside it,
// and the composer sends hop 2 through the mesh's Arbitrum adapter, which keeps 0.03% (docs/assumptions.md sections 5.1 and 5.3).
// Checked 2026-11-30: the composer's source on Sourcify; its ADAPTER_MESH and OFT_MESH; endpoint ids from LayerZero's deployments
// list; recipients from delivered sends (a Tron address's 20 bytes, a Solana wallet's key, a TON wallet's account hash, whose
// USDT jetton wallet was paid); and a two-hop send to Tron on a fork of Polygon mainnet.
export const COMPOSER = '0x759BA420bF1ded1765F18C2DC3Fc57A1964A2Ad1';
export const MESH_ADAPTER = '0x77652D5aba086137b595875263FC200182919B92';
// USDT0's own OFT on Arbitrum, which a refund goes back to Polygon through.
const ARBITRUM_OFT = '0x14E4A1B13bf7F943c8ff7C51fb60FA964A298D92';
const MESH_EIDS = { tron: 30420, sol: 30168, ton: 30343 };
for (const t of TARGETS) if (t.token === 'USDT' && MESH_EIDS[t.chain]) t.mesh = MESH_EIDS[t.chain];
// Hop 2's fee is paid on Polygon, at hop 1, as ETH the composer forwards: too little and hop 2 fails (then retry or refund, below);
// too much goes to LayerZero's executor, not back to the taker. Tron's quote was the same in all 21 sends seen (0.0059998 ETH), so
// none is added there; Solana's and TON's move with gas, so 10%. Measured times: Solana 71–73 s, Tron 107 s, TON unseen.
const MESH_MARGIN = { tron: 0n, sol: 10n, ton: 10n };
const MESH_SECS = { tron: 110, sol: 75, ton: 90 };
// Hop 2 to a Solana wallet with no USDT account carries its rent, for the executor to open one: LayerZero's executor option type 1,
// gas 0, value 2,039,280 lamports, as sol2tron sends it and as every Solana-bound two-hop send seen carried it.
const SOLANA_RENT_OPTION = `0x000301002101${'0'.repeat(32)}${NE.TOKEN_ACCOUNT_RENT.toString(16).padStart(32, '0')}`;
const SOLANA_USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

const hexOf = (bytes) => Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');
const wordAt = (hex, i) => BigInt(`0x${hex.slice(2 + 64 * i, 66 + 64 * i) || '0'}`);

// A TON address, either form, as its workchain-0 account hash. User-friendly ones are 36 bytes of base64: a tag, the workchain,
// the hash and a CRC-16 (XMODEM) of the first 34.
export function tonHash(address) {
  const a = address.trim();
  const raw = /^0:([0-9a-fA-F]{64})$/.exec(a);
  if (raw) return raw[1].toLowerCase();
  if (!/^[A-Za-z0-9_+/-]{48}$/.test(a)) throw new Error('This isn\'t a TON address.');
  const b = Uint8Array.from(atob(a.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  let crc = 0;
  for (const x of b.slice(0, 34)) {
    crc ^= x << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  if (((b[34] << 8) | b[35]) !== crc) throw new Error('This TON address has a typo (its checksum is wrong).');
  if (b[1] !== 0) throw new Error('Only TON\'s base workchain is paid.');
  return hexOf(b.slice(2, 34));
}

// The recipient as hop 2's 32 bytes, after each chain's own check.
export async function meshRecipient(t, address) {
  const a = address.trim();
  if (t.chain === 'tron') return `0x${hexOf(await NE.tronBody(a)).padStart(64, '0')}`;
  if (t.chain === 'ton') return `0x${tonHash(a)}`;
  const key = NE.base58Decode(a);
  // The program pays the owner's associated USDT account and opens it if missing, so a token account given here would be paid
  // into an account owned by that token account, out of anyone's reach (sol2tron's assumptions, section 1.3).
  if (key.length !== 32 || !NE.onCurve(key)) throw new Error('This isn\'t a Solana wallet address.');
  return `0x${hexOf(key)}`;
}

// Hop 2's own options: for Solana, the rent of a USDT account where the wallet has none. A token account as the recipient is refused.
async function meshOptions(t, address, fetcher = fetch) {
  if (t.chain !== 'sol') return '0x';
  const ata = await NE.associatedTokenAccount(address.trim(), SOLANA_USDT);
  const { value: [self, usdt] } = await NE.solanaRpc('getMultipleAccounts', [[address.trim(), ata], { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }], fetcher);
  if (self?.owner === SPL_TOKEN) throw new Error('This is a token account, not a wallet. Give the wallet address it belongs to.');
  return usdt ? '0x' : SOLANA_RENT_OPTION;
}

// Both hops quoted: what arrives (the mesh's 0.03% off), what the mesh can pay out there now, hop 2 in ETH with its margin, and
// the whole fee in POL. `mesh` keeps what the send must repeat exactly.
export async function quoteMesh(t, amount, recipient, { polygon, W, reader }) {
  const [to, options] = await Promise.all([meshRecipient(t, recipient), meshOptions(t, recipient)]);
  const arb = reader(ARBITRUM);
  const [credits, fee2, oft] = await Promise.all([
    arb.call(MESH_ADAPTER, W.build_mesh_call('credits', String(t.mesh))),
    arb.call(MESH_ADAPTER, W.build_mesh_quote_call(t.mesh, to, amount.toString(), options)),
    arb.call(MESH_ADAPTER, W.build_mesh_oft_quote_call(t.mesh, to, amount.toString())),
  ]);
  // Over this, hop 2 would fail on Arbitrum and wait there for a retry or a refund.
  if (BigInt(amount) > wordAt(credits, 0)) throw new Error(`USDT0's Legacy Mesh can pay out at most ${cents(wordAt(credits, 0), 6)} USDT on ${t.name} now`);
  const hop2Fee = (wordAt(fee2, 0) * (100n + MESH_MARGIN[t.chain])) / 100n;
  const total = await polygon.call(POLYGON_OFT, W.build_two_hop_quote_call(t.mesh, to, amount.toString(), options, hop2Fee.toString()));
  return { route: 'mesh', out: wordAt(oft, 4), decimals: 6, feeWei: wordAt(total, 0), secs: MESH_SECS[t.chain], mesh: { to, options, hop2Fee: hop2Fee.toString() } };
}

// The composer's events, in the receipt of the transaction that ran hop 1's compose on Arbitrum.
const COMPOSER_EVENTS = {
  '0x694312179c29178a99acf06670f5965230682449c6800c13d8a41928b1494ba3': 'sent',
  '0xf541998e7eedd92b9bdf229af34c5948d21a53ea0d6096e0a7129534dbc679e5': 'failed',
  '0xbc772e673f79f215a678a2c670fb005499e971d3b0a9b9c26b12e4bdce15d6c3': 'failed',
};

// How far a two-hop leg got: { state, text, destTx, guid, stuck: { retryable, msgValue } }. States as scanState's, and 'stuck' when
// the composer holds the coins after hop 2 failed, 'refunded' once they are back where they came from. `from` and `to` name the
// chains at either end, for the words shown.
async function meshFollow(leg, { from, to }, { reader, W }) {
  if (leg.refund_hash) {
    const s = scanState(await scanMessage(leg.refund_hash));
    return s.state === 'delivered' ? { state: 'refunded', text: `Returned to your wallet on ${from}.`, destTx: s.destTx }
      : { ...s, state: s.state === 'problem' ? 'problem' : 'refunding', text: `Going back to ${from}. ${s.text}` };
  }
  const m1 = await scanMessage(leg.hash);
  const s1 = scanState(m1);
  if (!m1 || s1.state === 'problem') return s1;
  const compose = m1.destination?.lzCompose;
  const composeTx = compose?.txs?.[0]?.txHash;
  if (s1.state !== 'delivered' || compose?.status !== 'SUCCEEDED' || !composeTx) {
    return { state: 'verifying', guid: m1.guid, hop1: s1.state === 'delivered', text: s1.state === 'delivered' ? 'Hop 1 reached Arbitrum. Waiting for the composer to send hop 2…' : `Hop 1, ${from} to Arbitrum. ${s1.text}` };
  }
  // A retried hop 2 is its own message, sent by the retry.
  const m2 = await scanMessage(leg.retry_hash ?? composeTx);
  if (m2) {
    const s2 = scanState(m2);
    return { ...s2, guid: m1.guid, hop1: true, text: s2.state === 'delivered' ? `Delivered on ${to}.` : `Hop 2, Arbitrum to ${to}. ${s2.text}` };
  }
  if (leg.retry_hash) return { state: 'verifying', guid: m1.guid, hop1: true, text: `Hop 2 sent again. Waiting for LayerZero to see it…` };
  const arb = reader(ARBITRUM);
  const r = await arb.rpc('eth_getTransactionReceipt', [composeTx]);
  const events = (r?.logs ?? []).filter((l) => l.address.toLowerCase() === COMPOSER.toLowerCase()).map((l) => COMPOSER_EVENTS[l.topics[0]]);
  if (!events.includes('failed')) return { state: 'verifying', guid: m1.guid, hop1: true, text: `Hop 2 sent from Arbitrum. Waiting for LayerZero to see it…` };
  const f = await arb.call(COMPOSER, W.build_mesh_call('failed', m1.guid));
  if (wordAt(f, 2) === 0n) {
    // Failed, and no longer held: someone (anyone may) has already retried or refunded it.
    return { state: 'problem', guid: m1.guid, hop1: true, text: `Hop 2 failed on Arbitrum, and someone has since retried or refunded it. Check your wallet on ${from} and on ${to}, and LayerZero Scan.` };
  }
  const retryable = wordAt(f, 0) !== 0n;
  return {
    state: 'stuck', guid: m1.guid, hop1: true, stuck: { retryable, msgValue: wordAt(f, 4).toString() },
    text: `Hop 2 failed on Arbitrum, so USDT0's composer is holding the ${cents(BigInt(leg.amount), 6)} ${from === 'Polygon' ? 'USDT0' : 'USDT'} for you. Nothing is lost: send it back to your wallet on ${from}${retryable ? `, or try hop 2 to ${to} again` : ''}. Either needs a little ETH on Arbitrum for gas.`,
  };
}

// A leg out of Polygon to `t`.
export const meshState = (leg, t, deps) => meshFollow(leg, { from: 'Polygon', to: t.name }, deps);

// A held leg's way out, as a call from any Arbitrum wallet: `refund` sends it back through USDT0's Arbitrum OFT to the Polygon
// address that sent it, `retry` sends hop 2 again. Each pays LayerZero from the ETH the composer kept from hop 1, and the caller
// adds what that falls short of today's quote, with a tenth more.
export async function meshRescueCall(kind, leg, t, owner, { reader, W }) {
  const arb = reader(ARBITRUM);
  const f = await arb.call(COMPOSER, W.build_mesh_call('failed', leg.guid));
  if (wordAt(f, 2) === 0n) throw new Error('The composer no longer holds this transfer: it has been retried or refunded already.');
  const kept = wordAt(f, 4);
  const amount = BigInt(leg.amount);
  const quote = kind === 'refund'
    ? await arb.call(ARBITRUM_OFT, W.build_oft_quote_call(POLYGON_EID, owner, amount.toString()))
    : await arb.call(MESH_ADAPTER, W.build_mesh_quote_call(t.mesh, leg.mesh.to, amount.toString(), leg.mesh.options));
  const need = wordAt(quote, 0);
  const value = need > kept ? ((need - kept) * 11n) / 10n : 0n;
  return { to: COMPOSER, data: W.build_mesh_call(kind, leg.guid), value: `0x${value.toString(16)}`, chain: ARBITRUM, extra: value };
}

// ---- Into Polygon through the Legacy Mesh: USDT on Tron (Solana and TON to follow), in two hops through Arbitrum ----
// The taker's wallet there sends to USDT0's composer on Arbitrum, with hop 2 to its own Polygon wallet as the compose message; the
// composer sends that on through USDT0's Arbitrum OFT (its lzCompose routes from the mesh adapter to OFT_MESH). Checked 2026-12-01:
// Tron and TON sends of this kind on LayerZero Scan, delivered on Polygon, whose Tron call the page rebuilds byte for byte (the WASM
// crate's tests), and live quotes on both chains. A hop 2 that fails waits in the composer, as for a leg out, and its refund goes
// back to the sender on the source chain.
export const TRON_MESH_OFT = '413a08f76772e200653bb55c2a92998daca62e0e97'; // TFG4wBaDQ8sHWWP1ACeSGnoNR6RRzevLPt, the Legacy Mesh's OFT
export const TRON_USDT = '41a614f803b6fd780986a42c78ec9c7f77e6ded13c'; // TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t
export const TRON_MESH_OFT_B58 = 'TFG4wBaDQ8sHWWP1ACeSGnoNR6RRzevLPt';
export const TRON_USDT_B58 = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const COMPOSER_WORD = `0x${'0'.repeat(24)}${COMPOSER.slice(2).toLowerCase()}`;
const HOP2_IN_OPTIONS = '0x0003';
// Hop 2's fee, carried as hop 1's compose value: the sends seen carried exactly twice the quote, so the page does the same. What
// isn't used goes to LayerZero's executor, a few cents at most.
const HOP2_IN_MARGIN = 2n;
// Energy a Tron send and an approval burn, measured: the send of 2026-12-01 used 247,439 (with its penalty), sol2tron's approval
// 99,764. Used only to say what it costs before the wallet's own estimate.
export const TRON_ENERGY = { approve: 99_764n, send: 250_000n };
for (const t of TARGETS) if (t.id === 'usdt-tron') t.meshIn = { eid: 30420, chain: 'tron' };
for (const t of TARGETS) if (t.id === 'usdt-sol') t.meshIn = { eid: 30168, chain: 'sol' };

const padWord = (evmAddress) => `0x${'0'.repeat(24)}${evmAddress.slice(2).toLowerCase()}`;

// What arrives on Polygon (the mesh's 0.03% off at hop 1; hop 2 through USDT0 takes nothing), hop 2's fee in ETH, and both hops'
// fee in the source chain's coin. `wallet` is the Polygon wallet it goes to.
export async function quoteMeshIn(src, amount, wallet, deps) {
  return src.meshIn.chain === 'sol' ? quoteMeshInSolana(src, amount, wallet, deps) : quoteMeshInTron(src, amount, wallet, deps);
}

// Hop 2's fee in ETH on Arbitrum, to `wallet` on Polygon, with the margin real sends carry.
async function hop2InFee(arb, W, wallet, min) {
  return wordAt(await arb.call(ARBITRUM_OFT, W.build_mesh_quote_call(POLYGON_EID, padWord(wallet), min.toString(), HOP2_IN_OPTIONS)), 0) * HOP2_IN_MARGIN;
}

// From Solana: the mesh's own accounts read and checked, its share (fee_bps, 3 now) taken as the program takes it, and the fee
// in lamports from simulating `quote_send` with a funded stand-in payer. `route` and `parts` are kept for the send.
async function quoteMeshInSolana(src, amount, wallet, { W, reader, solUsd }) {
  const route = await SM.loadRoute();
  const units = BigInt(amount);
  if (units > route.credit) throw new Error(`USDT0's Legacy Mesh can take at most ${cents(route.credit, 6)} USDT from Solana now`);
  const min = units - (units * route.store.feeBps) / 10_000n;
  const hop2Fee = await hop2InFee(reader(ARBITRUM), W, wallet, min);
  const parts = JSON.parse(W.mesh_in_parts(wallet, units.toString(), min.toString(), hop2Fee.toString(), false));
  const { value: { blockhash } } = await NE.solanaRpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const message = SM.compileV0(SM.QUOTE_PAYER, [...SM.computeBudget(1_400_000, 0n), SM.quoteSendIx(route, parts, units, min)], blockhash, route.lookupTables);
  const sim = await NE.solanaRpc('simulateTransaction', [NE.b64(NE.withSignature(message)), { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' }]);
  if (sim.value?.err) throw new Error(`Solana's Legacy Mesh refused the quote (${JSON.stringify(sim.value.err)})`);
  const nativeFee = SM.decodeQuoteReturn(SM.returnDataOf(sim.value)).nativeFee;
  // The send's own fee: a base fee and a priority fee for its compute, at most this.
  const all = nativeFee + SOLANA_SEND_FEE;
  const feeUsd = solUsd ? (Number(all) / 1e9) * solUsd : undefined;
  return {
    route: 'mesh-in', out: min, secs: 1500, nativeFee, hop2Fee, min, feeUsd,
    feeText: `about ${(Number(all) / 1e9).toFixed(4)} SOL for both hops${feeUsd ? ` (about $${feeUsd.toFixed(2)})` : ''}`,
  };
}
// The send's compute: 283,000 units in the real send of this kind, so 400,000 at 50,000 micro-lamports each, and the base fee.
export const SOLANA_SEND_CU = 400_000;
export const SOLANA_SEND_PRIORITY = 50_000n;
export const SOLANA_SEND_FEE = 5_000n + (BigInt(SOLANA_SEND_CU) * SOLANA_SEND_PRIORITY) / 1_000_000n;

async function quoteMeshInTron(src, amount, wallet, { W, reader, trxUsd }) {
  const arb = reader(ARBITRUM);
  const call = (data) => NE.tronConstant(TRON_MESH_OFT, data, TRON_MESH_OFT);
  const [credits, oft] = await Promise.all([call(W.build_mesh_call('credits', '30110')), call(W.build_mesh_oft_quote_call(30110, COMPOSER_WORD, amount.toString()))]);
  if (BigInt(amount) > wordAt(`0x${credits.out}`, 0)) throw new Error(`USDT0's Legacy Mesh can take at most ${cents(wordAt(`0x${credits.out}`, 0), 6)} USDT from Tron now`);
  const min = wordAt(`0x${oft.out}`, 4);
  const hop2Fee = await hop2InFee(arb, W, wallet, min);
  const total = await call(W.build_mesh_in_quote_call(wallet, amount.toString(), min.toString(), hop2Fee.toString()));
  const nativeFee = wordAt(`0x${total.out}`, 0);
  // In dollars, where NEAR Intents' price list gave TRX's: the fee and a send's energy, burned at Tron's 100 sun each.
  const feeUsd = trxUsd ? (Number(nativeFee + TRON_ENERGY.send * 100n) / 1e6) * trxUsd : undefined;
  return {
    route: 'mesh-in', out: min, secs: 1500, nativeFee, hop2Fee, min, feeUsd,
    feeText: `about ${(Number(nativeFee + TRON_ENERGY.send * 100n) / 1e6).toFixed(0)} TRX for both hops and the energy${feeUsd ? ` (about $${feeUsd.toFixed(2)})` : ''}`,
  };
}

// A way in through the mesh, followed: hop 1 from the source chain by its transaction, then the composer, then hop 2 to Polygon.
export const meshInState = (rec, src, deps) => meshFollow(rec, { from: src.name, to: 'Polygon' }, deps);

// A held way in's rescue, from any Arbitrum wallet: `refund` sends it back through the mesh adapter to the address that sent it on
// the source chain, `retry` sends hop 2 to Polygon again. As for a leg out, the caller adds what the kept ETH falls short of.
export async function meshInRescueCall(kind, rec, src, { reader, W }) {
  const arb = reader(ARBITRUM);
  const f = await arb.call(COMPOSER, W.build_mesh_call('failed', rec.guid));
  if (wordAt(f, 2) === 0n) throw new Error('The composer no longer holds this transfer: it has been retried or refunded already.');
  const kept = wordAt(f, 4);
  const amount = BigInt(rec.min ?? rec.amount);
  const quote = kind === 'refund'
    ? await arb.call(MESH_ADAPTER, W.build_mesh_quote_call(src.meshIn.eid, rec.from_word, amount.toString(), '0x'))
    : await arb.call(ARBITRUM_OFT, W.build_mesh_quote_call(POLYGON_EID, padWord(rec.owner), amount.toString(), HOP2_IN_OPTIONS));
  const need = wordAt(quote, 0);
  const value = need > kept ? ((need - kept) * 11n) / 10n : 0n;
  return { to: COMPOSER, data: W.build_mesh_call(kind, rec.guid), value: `0x${value.toString(16)}`, chain: ARBITRUM, extra: value };
}

ROUTE_NAMES['mesh-in'] = 'USDT0 bridge and Legacy Mesh';
TRUST['mesh-in'] = 'Without custody: your wallet on the other chain sends the USDT through Tether\'s Legacy Mesh to USDT0\'s composer on Arbitrum, which sends it on through USDT0\'s own bridge to your Polygon wallet. The mesh keeps 0.03%. It trusts Tether\'s USDT0 and Legacy Mesh contracts and the verifiers that approve each hop, and takes about 20 to 25 minutes. If the second hop fails, the composer holds the coins, and anyone can send them back to you there. Then the swap to Liquid is atomic, as always.';

// ---- Relay, custodial (relayapi.js): wherever it serves the chain and the page has pinned the token, as 1Click's list or USDT0's
// bridge pins it, or Base's bridged USDT above. Out of Polygon to any of these; in only from an EVM chain the page can send on, since
// without an API key Relay pays out to any chain but takes deposits only as calls from the sender's own wallet.
const BASE_USDT = '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2';
for (const t of TARGETS) {
  const chainId = RELAY_CHAINS[t.chain];
  const currency = t.id === 'usdt-base' ? BASE_USDT : t.oftIn?.token ?? t.oneclick?.contract;
  if (chainId && currency && ['evm', 'tron', 'solana'].includes(t.format) && t.token !== 'EURC') t.relay = { chainId, currency, decimals: t.oneclick?.decimals ?? 6 };
}
// The chain and token Relay takes `src` from: the chain the page already sends on there, with the token its wallet holds.
export function relayInFrom(src) {
  if (!src.relay || src.format !== 'evm' || src.token === 'EURC') return null;
  if (src.relayFrom) return { chain: src.relayFrom, token: src.relay.currency };
  if (src.oftIn) return { chain: src.oftIn, token: src.oftIn.token };
  if (src.cctpIn) return { chain: src.cctpIn, token: src.cctpIn.usdc };
  return null;
}
// Tron and Solana, where the page's wallet can't call Relay's depository: a single-use deposit address instead (relayapi.js), paid
// from the wallet or from anywhere, so it needs the key (swapmarket.github.io only).
export const relayDepositFrom = (src) => (src.relay && ['tron', 'solana'].includes(src.format) && src.oneclick?.contract ? src.relay : null);
async function quoteRelayDepIn(src, amount, recipient, refundTo, { relay }) {
  const req = relay.depositRequest({ originChainId: src.relay.chainId, originCurrency: src.relay.currency, destinationChainId: RELAY_CHAINS.pol, destinationCurrency: USDT0, amount, user: refundTo, recipient: recipient || STAND_IN.evm, refundTo });
  return { route: 'relay-dep-in', ...relay.estimate(await relay.quoteDeposit(req)) };
}
ROUTE_NAMES['relay-dep-in'] = 'Relay';
CUSTODIAL.add('relay-dep-in');
TRUST['relay-dep-in'] = 'Custodial: Relay holds your funds in flight. You pay a single-use deposit address Relay gives for this order, from your wallet or any other, and Relay\'s solver pays USDT0 to your Polygon wallet, at the rate when your deposit arrives. Its quote is a promise, not enforced on chain; if it isn\'t filled, Relay refunds the deposit to your refund address there, less the refund\'s gas. Send only this token on this chain: anything else may be lost. Then the swap to Liquid is atomic, as always.';
TRUST['relay-in'] = 'Custodial: Relay holds your funds in flight. Your wallet on the other chain approves exactly the amount to Relay\'s depository there and deposits it for this order, and Relay\'s solver pays USDT0 to your Polygon wallet. Only Relay can release what its depository holds, so its quote, and a refund if it isn\'t filled, are Relay\'s promise, not enforced on chain. Then the swap to Liquid is atomic, as always.';
