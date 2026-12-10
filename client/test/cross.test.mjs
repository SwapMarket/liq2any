// node --test client/test/cross.test.mjs
// Any to any (design section 6.8): which routes are asked for a pair, and how they rank, with every chain and NEAR Intents stood in for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SOURCES, target } from '../site/js/routes.js';
import { cctpFee, cctpStraight, crossRoutes, peersCall, quoteCross, quoteCctpStraight, quoteSameChain, rankCross, sameChain } from '../site/js/cross.js';

const src = (id) => SOURCES.find((t) => t.id === id);
const arb = src('usdt0-arb');
const tron = src('usdt-tron');
const op = target('usdt0-op');
const sol = target('usdt-sol');
const OWNER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const W = { build_oft_quote_call: (eid, to, amount) => `quote|${eid}|${to}|${amount}` };

// `peer`: whether the source OFT has one for the target. `fee`: the LayerZero fee in wei. `near`: NEAR Intents' amount out, or an error.
function deps({ peer = true, fee = 10n ** 14n, near = 99_000_000n, into, out } = {}) {
  const seen = { calls: [], near: [] };
  return {
    seen,
    W,
    polUsd: 0.1,
    oneclickUsable: true,
    oneclickBad: [],
    reader: () => ({
      call: async (to, data) => {
        seen.calls.push(data);
        if (data.startsWith('0xbb0b6a53')) return `0x${(peer ? '1' : '0').padStart(64, '0')}`;
        return `0x${fee.toString(16).padStart(64, '0')}${'0'.repeat(64)}`;
      },
    }),
    oneclick: {
      request: (r) => r,
      quote: async (r) => {
        seen.near.push(r);
        if (typeof near === 'string') throw new Error(near);
        return { quote: { amountOut: near.toString(), timeEstimate: 30 } };
      },
    },
    quoteInbound: async () => into ?? { options: [{ route: 'usdt0-in', out: 100_000_000n, secs: 1200 }], errors: [] },
    quoteLeg: async () => out ?? { options: [{ route: 'usdt0', out: 100_000_000n, feeWei: 10n ** 17n, secs: 1200 }], errors: [] },
  };
}

test('peers(eid) is the selector and the endpoint id as one word', () => {
  assert.equal(peersCall(30111), `0xbb0b6a53${'0'.repeat(59)}0759f`);
});

test('between two USDT0 chains: straight first, then two legs, then NEAR Intents', async () => {
  const d = deps({ near: 100_500_000n });
  const { options } = await quoteCross(arb, op, 100_000_000n, { owner: OWNER, recipient: OWNER, refundTo: OWNER }, d);
  assert.deepEqual(options.map((o) => o.route), ['straight', 'two', 'oneclick-cross'], 'custodial last, even paying more');
  assert.equal(options[0].out, 100_000_000n);
  assert.equal(options[0].nativeFee, 10n ** 14n);
  assert.ok(d.seen.calls.includes(peersCall(op.eid)), 'the peer is read before the quote');
  assert.equal(d.seen.near[0].origin, arb.oneclick.id);
  assert.equal(d.seen.near[0].destination, op.oneclick.id);
});

test('no peer on the target: no straight route, and the others still quote', async () => {
  const { options, errors } = await quoteCross(arb, op, 100_000_000n, { owner: OWNER, recipient: OWNER, refundTo: OWNER }, deps({ peer: false }));
  assert.deepEqual(options.map((o) => o.route), ['two', 'oneclick-cross']);
  assert.match(errors.join(), /no route straight/);
});

test('from Tron to Solana: no straight route asked for, two legs and NEAR Intents', async () => {
  const d = deps();
  const { options } = await quoteCross(tron, sol, 200_000_000n, { owner: OWNER, recipient: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', refundTo: 'TV6MuMXfmLbBqPZvBHdwFsDnQeVfnmiuSi' }, d);
  assert.deepEqual(options.map((o) => o.route), ['two', 'oneclick-cross']);
  assert.equal(d.seen.calls.length, 0, 'no USDT0 OFT is read on Tron');
});

test('two legs need a way in without custody; a custodial way out makes them custodial', async () => {
  const noWayIn = deps({ into: { options: [{ route: 'oneclick', out: 1n }], errors: [] } });
  const a = await quoteCross(tron, sol, 200_000_000n, { owner: OWNER, recipient: 'x', refundTo: 'y' }, noWayIn);
  assert.deepEqual(a.options.map((o) => o.route), ['oneclick-cross']);
  const custodialOut = deps({ near: 150_000_000n, out: { options: [{ route: 'oneclick', out: 190_000_000n, secs: 60 }], errors: [] } });
  const b = await quoteCross(tron, sol, 200_000_000n, { owner: OWNER, recipient: 'x', refundTo: 'y' }, custodialOut);
  assert.deepEqual(b.options.map((o) => o.route), ['two', 'oneclick-cross'], 'both custodial: by what arrives');
  assert.equal(b.options[0].custodial, true);
});

test('without a refund address, or with NEAR Intents unusable, it isn\'t asked', async () => {
  const d = deps();
  await quoteCross(arb, op, 1n, { owner: OWNER, recipient: OWNER, refundTo: '' }, d);
  await quoteCross(arb, op, 1n, { owner: OWNER, recipient: OWNER, refundTo: OWNER }, { ...d, oneclickUsable: false });
  assert.equal(d.seen.near.length, 0);
});

test('two legs whose POL fee is more than arrives rank with the custodial routes', () => {
  const two = { route: 'two', out: 1_000_000n, decimals: 6, first: {}, then: { feeWei: 20n * 10n ** 18n } };
  const near = { route: 'oneclick-cross', out: 900_000n, decimals: 6 };
  // $2 of POL to deliver $1: worth -$1 against NEAR Intents' $0.90.
  assert.deepEqual(rankCross([two, near], 0.1).map((o) => o.route), ['oneclick-cross', 'two']);
  // The way in's own fee counts too: $1.50 of TRX on $1.
  const mesh = { route: 'two', out: 1_000_000n, decimals: 6, first: { feeUsd: 1.5 }, then: { feeWei: 0n } };
  assert.deepEqual(rankCross([mesh, near], 0.1).map((o) => o.route), ['oneclick-cross', 'two']);
  // Without a POL price the rule can't apply, and no custody comes first.
  assert.deepEqual(rankCross([near, two], null).map((o) => o.route), ['two', 'oneclick-cross']);
});

test('before an amount, the routes a pair has', () => {
  const near = { oneclickUsable: true };
  assert.deepEqual(crossRoutes(arb, op, near), ['straight', 'two', 'oneclick-cross']);
  assert.deepEqual(crossRoutes(tron, sol, near), ['two', 'oneclick-cross']);
  assert.deepEqual(crossRoutes(tron, sol, { oneclickUsable: false }), ['two']);
  assert.deepEqual(crossRoutes(tron, sol, { oneclickUsable: true, oneclickBad: ['usdt-tron'] }), ['two']);
  // A source only NEAR Intents takes in: no way in without custody, so no two legs.
  assert.deepEqual(crossRoutes(src('usdt-aptos'), sol, near), ['oneclick-cross']);
});

// Circle's fees as its API gives them: 1 bp fast from Ethereum, and 0.052519 USDC of forwarding ("high").
const circle = async (url) => ({ ok: true, json: async () => (url.includes('/fees/0/6') ? [{ finalityThreshold: 1000, minimumFee: 1, forwardFee: { low: 52390, med: 52417, high: 52519 } }] : []) });

test('straight through CCTP: which pairs', () => {
  const base = target('usdc-base');
  assert.ok(cctpStraight(src('usdt-eth'), base), 'USDT on Ethereum, swapped first');
  assert.ok(cctpStraight(src('usdc-arb'), base), 'USDC on Arbitrum, no swap');
  assert.ok(!cctpStraight(src('usdc-base'), base), 'not to its own chain');
  assert.ok(!cctpStraight(src('usdt0-op'), base), 'no usable pool on Optimism');
  assert.ok(!cctpStraight(src('usdt-eth'), target('usdt-sol')), 'only to USDC');
  assert.ok(!cctpStraight(src('usdt-tron'), base), 'not from a chain without CCTP');
});

test('Circle\'s fee: its basis points rounded up, and the forwarding fee', async () => {
  assert.equal(await cctpFee(1_000_000_000n, 0, 6, circle), 100_000n + 52_519n);
});

test('USDT on Ethereum to USDC on Base: the swap, then Circle\'s fee, and what it keeps', async () => {
  const seen = [];
  const deps = {
    W: { build_uni_quote_call: (a, b, amount, fee) => { seen.push([a, b, amount, fee]); return 'q'; } },
    reader: () => ({ call: async () => `0x${(999_508_616n).toString(16).padStart(64, '0')}` }),
    fetch: circle,
  };
  const o = await quoteCctpStraight(src('usdt-eth'), target('usdc-base'), 1_000_000_000n, deps);
  assert.equal(o.route, 'cctp-straight');
  assert.equal(o.usdc, 999_508_616n);
  // Circle's 1 bp is of the USDC burned: 99,950.86, rounded up.
  assert.equal(o.out, 999_508_616n - 99_951n - 52_519n);
  assert.equal(o.kept.units, 1_000_000_000n - o.out);
  assert.deepEqual(seen[0].slice(2), ['1000000000', 100]);
  assert.deepEqual(crossRoutes(src('usdt-eth'), target('usdc-base'), { oneclickUsable: true }), ['cctp-straight', 'two', 'oneclick-cross']);
});

test('straight through CCTP ranks with straight USDT0, ahead of two legs', () => {
  const ranked = rankCross([{ route: 'two', out: 999n, first: {}, then: { feeWei: 0n } }, { route: 'cctp-straight', out: 998n }], 0.1);
  assert.deepEqual(ranked.map((o) => o.route), ['cctp-straight', 'two']);
});

test('straight through CCTP with EURC: sold first, bought last, or both', () => {
  assert.ok(cctpStraight(src('usdt-eth'), target('eurc-base')), 'to EURC on Base');
  assert.ok(cctpStraight(src('eurc-base'), target('usdc-arb')), 'from EURC on Base to USDC elsewhere');
  assert.ok(cctpStraight(src('eurc-base'), target('eurc-eth')), 'EURC to EURC on another chain');
  assert.ok(!cctpStraight(src('eurc-base'), target('eurc-base')), 'not to its own chain');
  assert.ok(!cctpStraight(src('usdc-base'), target('eurc-base')), 'not a swap on one chain');
  assert.ok(!cctpStraight(src('eurc-eth'), target('usdt-sol')), 'only to USDC or EURC');
});

// Circle's fee from Base (domain 6) to Ethereum (0) or Arbitrum (3): 1 bp and a flat forwarding fee.
const circleFromBase = async () => ({ ok: true, json: async () => [{ finalityThreshold: 1000, minimumFee: 1, forwardFee: { high: 200_000 } }] });

test('EURC on Base to EURC on Ethereum: CoW sells it for USDC, Circle moves it, CoW buys EURC for the recipient', async () => {
  const cow = [];
  const RECIPIENT = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
  const deps = {
    fetch: circleFromBase,
    reader: () => ({}),
    quoteCow: async (dest, owner, receiver, amount, appData, sell = dest.usdc, buy = dest.eurc) => {
      cow.push({ chain: dest.name, owner, receiver, amount, sell, buy });
      return { quote: { buyAmount: (cow.length === 1 ? 1_085_000_000n : 919_000_000n).toString() } };
    },
  };
  const o = await quoteCctpStraight(src('eurc-base'), target('eurc-eth'), 1_000_000_000n, deps, { owner: OWNER, recipient: RECIPIENT });
  const base = src('eurc-base').cctpFrom.chain;
  const eth = target('eurc-eth').eurc;
  // The sale on Base: EURC for USDC, to the taker's own wallet.
  assert.deepEqual(cow[0], { chain: base.name, owner: OWNER, receiver: OWNER, amount: 1_000_000_000n, sell: base.eurc, buy: base.usdc });
  assert.equal(o.usdc, 1_085_000_000n);
  assert.equal(o.cctpFee, 108_500n + 200_000n);
  // The purchase on Ethereum, no Aerodrome there: what Circle mints, USDC for EURC, to the recipient.
  assert.equal(o.minted, 1_085_000_000n - 308_500n);
  assert.deepEqual(cow[1], { chain: eth.name, owner: OWNER, receiver: RECIPIENT, amount: o.minted, sell: eth.usdc, buy: eth.eurc });
  assert.equal(o.out, 919_000_000n);
  assert.equal(o.gasless, true);
  assert.equal(o.kept, undefined, 'nothing kept in dollars when euros are on either side');
});

test('EURC on Base to USDC on Arbitrum: what arrives is Circle\'s mint', async () => {
  const deps = { fetch: circleFromBase, reader: () => ({}), quoteCow: async () => ({ quote: { buyAmount: '1085000000' } }) };
  const o = await quoteCctpStraight(src('eurc-base'), target('usdc-arb'), 1_000_000_000n, deps, { owner: OWNER, recipient: OWNER });
  assert.equal(o.out, 1_085_000_000n - 108_500n - 200_000n);
  assert.equal(o.sell, true);
  assert.equal(o.kept, undefined);
});

test('a swap on one chain: both tokens where CoW runs, with a permit for USDC and EURC, an approval for USDT', () => {
  const eth = src('usdt-eth').cctpFrom.chain;
  const s = sameChain(src('usdt-eth'), target('eurc-eth'));
  assert.equal(s.chain, eth);
  assert.equal(s.sell, '0xdAC17F958D2ee523a2206206994597C13D831ec7');
  assert.equal(s.buy, eth.eurc);
  assert.equal(s.permit, undefined, 'USDT has no permit: an approval first');
  assert.equal(s.clearFirst, true, 'and Tether\'s allowance cleared first');
  assert.equal(sameChain(src('usdc-base'), target('eurc-base')).permit, 'USD Coin');
  assert.equal(sameChain(src('eurc-avax'), target('usdt-avax')).permit, 'Euro Coin');
  assert.ok(sameChain(src('usdt0-arb'), target('usdc-arb')), 'Arbitrum');
  assert.equal(sameChain(src('usdc-op'), target('usdt0-op')), null, 'no CoW on Optimism');
  assert.equal(sameChain(src('usdt-eth'), target('eurc-base')), null, 'not across chains');
  assert.equal(sameChain(src('usdc-eth'), target('usdc-eth')), null, 'not a token for itself');
  assert.deepEqual(crossRoutes(src('usdt-eth'), target('eurc-eth'), { oneclickUsable: false }), ['cow-same', 'two']);
});

test('a swap on one chain: the quote asks CoW for the pair, paid to the recipient, with no hook for USDT', async () => {
  const RECIPIENT = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
  const seen = [];
  const deps = { quoteCow: async (chain, owner, receiver, amount, appData, sell, buy) => { seen.push({ chain: chain.name, owner, receiver, amount, appData, sell, buy }); return { quote: { buyAmount: '921419025' } }; } };
  const o = await quoteSameChain(src('usdt-eth'), target('eurc-eth'), 1_000_000_000n, deps, { owner: OWNER, recipient: RECIPIENT });
  assert.equal(o.route, 'cow-same');
  assert.equal(o.out, 921_419_025n);
  assert.equal(o.permit, false);
  assert.equal(seen[0].receiver, RECIPIENT);
  assert.equal(seen[0].sell, '0xdAC17F958D2ee523a2206206994597C13D831ec7');
  assert.ok(!seen[0].appData.includes('hooks'), 'no permit hook');
  const g = await quoteSameChain(src('usdc-base'), target('eurc-base'), 1_000_000_000n, deps, { owner: OWNER, recipient: RECIPIENT });
  assert.equal(g.permit, true);
  assert.ok(seen[1].appData.includes('0xd505accf'), 'a permit hook, stood in for the quote');
  // Ranked with the straight routes, ahead of two legs that pay more.
  assert.deepEqual(rankCross([{ route: 'two', out: 1000n, first: {}, then: { feeWei: 0n } }, o], 0.1).map((x) => x.route), ['cow-same', 'two']);
});
