// Where the taker's USDT0 can go after the atomic swap, and how (docs/design.md section 6.7, decisions P11–P14). Mainnet only: USDT0
// and NEAR Intents exist only there. Each target lists its routes: USDT0's own bridge (`eid`, one hop from the Polygon OFT) and NEAR
// Intents 1Click (`oneclick`, its asset id, pinned with the token's contract and checked against 1Click's live list).
// Sources: USDT0's deployments API and the Polygon OFT's peers and quotes (docs/assumptions.md sections 5 and 10, 2026-11-25 and -28);
// 1Click's token list, GET /v0/tokens, 2026-11-28.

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
  ].map(([chain, name, format, id, contract, decimals]) => ({ id: `usdc-${chain}`, token: 'USDC', chain, name, format, oneclick: { id, contract, decimals } })),
];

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

// NEAR Intents, quoted dry: nothing is created. `refundTo` is the taker's Polygon wallet, where an unfilled deposit returns.
export async function quoteOneclick(t, amount, recipient, refundTo, { oneclick }) {
  const req = oneclick.request({ origin: POLYGON_USDT0_ONECLICK, destination: t.oneclick.id, amount, recipient, refundTo, dry: true });
  const { quote } = await oneclick.quote(req);
  return { route: 'oneclick', out: BigInt(quote.amountOut), decimals: t.oneclick.decimals, feeWei: 0n, secs: Number(quote.timeEstimate) || null };
}

// Every route's quote for sending `amount` (USDT0 units) to `recipient` on `t`, best first: the most arriving, counted in cents, and
// for equal payouts the one costing less POL. A route that can't quote now is left out, with why.
export async function quoteLeg(t, amount, recipient, refundTo, deps) {
  const tries = [];
  if (t.eid) tries.push(quoteBridge(t, amount, recipient, deps));
  if (t.oneclick && refundTo && deps.oneclickUsable && !deps.oneclickBad?.includes(t.id)) tries.push(quoteOneclick(t, amount, recipient, refundTo, deps));
  const settled = await Promise.allSettled(tries);
  const ok = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const errors = settled.filter((r) => r.status === 'rejected').map((r) => r.reason?.message ?? String(r.reason));
  if (t.oneclick && !refundTo) errors.push('Connect your Polygon wallet to quote NEAR Intents: it needs your address for a refund');
  // Compared as dollars: amounts in their own decimals, POL at `polUsd` when known, else ignored beyond breaking ties.
  const worth = (o) => Number(o.out) / 10 ** o.decimals - (deps.polUsd ? Number(o.feeWei) / 1e18 * deps.polUsd : 0);
  ok.sort((a, b) => worth(b) - worth(a) || Number(a.feeWei - b.feeWei));
  return { options: ok, errors };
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

export const ROUTE_NAMES = { usdt0: 'USDT0 bridge', oneclick: 'NEAR Intents' };

// Who each route trusts, as the page says it before anything is sent (design section 6.2).
export const TRUST = {
  usdt0: 'Sent through USDT0\'s bridge from your Polygon wallet. It trusts Tether\'s USDT0 contracts and the three verifiers that approve every transfer. Once sent it can\'t be cancelled; if it gets stuck, only USDT0\'s operators can release it. The maker isn\'t involved.',
  oneclick: 'Sent through NEAR Intents from your Polygon wallet: you pay a one-time deposit address, and its solvers pay you on the other chain. Its quote is a promise, not enforced on chain; if it isn\'t filled by the deadline, the deposit comes back to your Polygon wallet. The maker isn\'t involved.',
};
