// node --test client/test/cross.test.mjs
// Any to any (design section 6.8): which routes are asked for a pair, and how they rank, with every chain and NEAR Intents stood in for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SOURCES, target } from '../site/js/routes.js';
import { BASE_BRIDGE, CCTP_STANDARD, MINT_GRACE_SECS, POLYGON_MINT, SOURCE_GAS, addSourceGas, attestedFields, mintChain, mintGas, baseDepositData, checkMintMessage, readCctpMessage, receiveMessageData, sourceGasUnits, cctpFee, cctpStandard, cctpStraight, crossRoutes, dropBeaten, findBaseMint, peersCall, quoteBaseBridge, quoteCross, quoteCctpStraight, quoteSameChain, quoteTwo, rankCross, routeId, sameChain } from '../site/js/cross.js';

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

test('between two USDT0 chains: cheapest first, NEAR Intents paying more ahead of straight', async () => {
  const d = deps({ near: 100_500_000n });
  const { options } = await quoteCross(arb, op, 100_000_000n, { owner: OWNER, recipient: OWNER, refundTo: OWNER }, d);
  assert.deepEqual(options.map((o) => o.route), ['oneclick-cross', 'straight'], 'cheapest first, custody or not; two legs paying no more than straight left out');
  assert.equal(options[1].out, 100_000_000n);
  assert.equal(options[1].nativeFee, 10n ** 14n);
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

test('two legs rank by what arrives less their fees in dollars', () => {
  const two = { route: 'two', out: 1_000_000n, decimals: 6, first: {}, then: { feeWei: 20n * 10n ** 18n } };
  const near = { route: 'oneclick-cross', out: 900_000n, decimals: 6 };
  // $2 of POL to deliver $1: worth -$1 against NEAR Intents' $0.90.
  assert.deepEqual(rankCross([two, near], 0.1).map((o) => o.route), ['oneclick-cross', 'two']);
  // The way in's own fee counts too: $1.50 of TRX on $1.
  const mesh = { route: 'two', out: 1_000_000n, decimals: 6, first: { feeUsd: 1.5 }, then: { feeWei: 0n } };
  assert.deepEqual(rankCross([mesh, near], 0.1).map((o) => o.route), ['oneclick-cross', 'two']);
  // Without a POL price that fee can't count.
  assert.deepEqual(rankCross([near, two], null).map((o) => o.route), ['two', 'oneclick-cross']);
});

test('before an amount, the routes a pair has', () => {
  const near = { oneclickUsable: true };
  assert.deepEqual(crossRoutes(arb, op, near), ['straight', 'two', 'relay-cross', 'oneclick-cross']);
  assert.deepEqual(crossRoutes(tron, sol, near), ['two', 'relay-dep-cross', 'oneclick-cross']);
  assert.deepEqual(crossRoutes(tron, sol, { oneclickUsable: false }), ['two', 'relay-dep-cross']);
  assert.deepEqual(crossRoutes(tron, sol, { oneclickUsable: true, oneclickBad: ['usdt-tron'] }), ['two', 'relay-dep-cross']);
  // A source only NEAR Intents takes in: no way in without custody, so no two legs.
  assert.deepEqual(crossRoutes(src('usdt-aptos'), sol, near), ['oneclick-cross']);
});

// Circle's fees as its API gives them: 1 bp fast from Ethereum, and 0.052519 USDC of forwarding ("high").
// Standard: no basis points, the same forwarding fee (as read 2026-12-23).
const circle = async (url) => ({ ok: true, json: async () => (url.includes('/fees/0/6') ? [{ finalityThreshold: 1000, minimumFee: 1, forwardFee: { low: 52390, med: 52417, high: 52519 } }, { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 52390, med: 52417, high: 52519 } }] : []) });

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
  assert.deepEqual(crossRoutes(src('usdt-eth'), target('usdc-base'), { oneclickUsable: true }), ['cctp-straight', 'cctp-standard', 'two', 'relay-cross', 'oneclick-cross']);
});

test('standard through CCTP: no basis points, only the forwarding fee, about 19 minutes from Ethereum, and to USDC only', async () => {
  assert.equal(await cctpFee(1_000_000_000n, 0, 6, circle, CCTP_STANDARD), 52_519n);
  const deps = { reader: () => ({}), fetch: circle };
  const o = await quoteCctpStraight(src('usdc-eth'), target('usdc-base'), 1_000_000_000n, deps, { finality: CCTP_STANDARD });
  assert.equal(o.route, 'cctp-standard');
  assert.equal(o.finality, CCTP_STANDARD);
  assert.equal(o.out, 1_000_000_000n - 52_519n);
  assert.equal(o.secs, 19 * 60);
  const fast = await quoteCctpStraight(src('usdc-eth'), target('usdc-base'), 1_000_000_000n, deps);
  assert.equal(fast.finality, 1000);
  assert.equal(fast.out, 1_000_000_000n - 100_000n - 52_519n);
  assert.ok(cctpStandard(src('usdc-eth'), target('usdc-base')));
  assert.ok(!cctpStandard(src('usdc-base'), target('eurc-eth')), 'not to EURC');
  await assert.rejects(quoteCctpStraight(src('usdc-base'), target('eurc-eth'), 1_000_000_000n, deps, { finality: CCTP_STANDARD }), /No route/);
  // Where Circle asks no more for fast, standard is only slower: left out. Where it saves, both stay.
  assert.deepEqual(dropBeaten([fast, o], 0.1).map((x) => x.route), ['cctp-straight', 'cctp-standard']);
  assert.deepEqual(dropBeaten([{ ...fast, out: o.out }, o], 0.1).map((x) => x.route), ['cctp-straight']);
});

test('cheapest first, whatever the kind: two legs paying more go ahead of straight through CCTP; where equal, one leg first', () => {
  const ranked = rankCross([{ route: 'cctp-straight', out: 998n }, { route: 'two', out: 999n, first: {}, then: { feeWei: 0n } }], 0.1);
  assert.deepEqual(ranked.map((o) => o.route), ['two', 'cctp-straight']);
  const equal = rankCross([{ route: 'two', out: 998n, first: {}, then: { feeWei: 0n } }, { route: 'cctp-straight', out: 998n }], 0.1);
  assert.deepEqual(equal.map((o) => o.route), ['cctp-straight', 'two']);
  const custody = rankCross([{ route: 'relay-cross', out: 998n, custodial: true }, { route: 'two', out: 998n, first: {}, then: { feeWei: 0n } }], 0.1);
  assert.deepEqual(custody.map((o) => o.route), ['two', 'relay-cross'], 'where equal, without custody first');
});

test('a fee paid in the source chain\'s gas counts in dollars where its price is known', () => {
  const straight = { route: 'straight', out: 1_000_000_000n, decimals: 6, feeUsd: 2.5 };
  const relay = { route: 'relay-cross', out: 998_000_000n, decimals: 6, custodial: true };
  assert.deepEqual(rankCross([straight, relay], 0.1).map((o) => o.route), ['relay-cross', 'straight'], '$997.50 against $998');
  assert.deepEqual(rankCross([{ ...straight, feeUsd: undefined }, relay], 0.1).map((o) => o.route), ['straight', 'relay-cross']);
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
  // Cheapest first: ahead of two legs that pay less.
  assert.deepEqual(rankCross([{ route: 'two', out: 1000n, first: {}, then: { feeWei: 0n } }, o], 0.1).map((x) => x.route), ['cow-same', 'two']);
});

test('two legs: every way in the wallet sends, each with every way out, each named for choosing', async () => {
  const d = deps({
    into: { options: [{ route: 'usdt0-in', out: 100_000_000n, secs: 1200 }, { route: 'relay-in', out: 99_900_000n, secs: 10 }, { route: 'oneclick', out: 99_950_000n }], errors: [] },
  });
  const legs = [];
  d.quoteLeg = async (t, amount) => {
    legs.push(amount);
    return { options: [{ route: 'usdt0', out: amount, feeWei: 0n, secs: 1200 }, { route: 'oneclick', out: amount - 1n, feeWei: 0n, secs: 60 }], errors: [] };
  };
  const twos = await quoteTwo(tron, sol, 100_000_000n, OWNER, 'x', d);
  assert.deepEqual(legs, [100_000_000n, 99_900_000n], 'the way out quoted on what each way in delivers; NEAR Intents\' deposit isn\'t a way in here');
  assert.deepEqual(twos.map(routeId), ['two:usdt0-in:usdt0', 'two:usdt0-in:oneclick', 'two:relay-in:usdt0', 'two:relay-in:oneclick']);
  assert.deepEqual(twos.map((o) => o.custodial), [false, true, true, true]);
  // Quoted together, none is beaten on every count: the others pay less with more custody, but are faster than USDT0 twice (40
  // minutes); NEAR Intents in one hop has fewer legs.
  const { options } = await quoteCross(tron, sol, 100_000_000n, { owner: OWNER, recipient: 'x', refundTo: 'y' }, d);
  assert.deepEqual(options.map((o) => o.id), ['two:usdt0-in:usdt0', 'two:usdt0-in:oneclick', 'two:relay-in:usdt0', 'two:relay-in:oneclick', 'oneclick-cross']);
});

test('a route beaten on every count is left out: paying no more, with no less custody and no fewer legs', () => {
  const r = (route, out, custodial = false, first = {}, then = { feeWei: 0n }) => ({ route, out, decimals: 6, custodial, ...(route === 'two' ? { first, then } : {}) });
  const relay = r('relay-cross', 9_998_990_000n, true);
  const twoRelay = r('two', 9_998_970_000n, true);
  const bridge = r('base-bridge', 10_000_000_000n);
  assert.deepEqual(dropBeaten(rankCross([twoRelay, relay, bridge], 0.1), 0.1), [bridge], 'the bridge pays most, without custody, in one leg');
  assert.deepEqual(dropBeaten(rankCross([twoRelay, relay], 0.1), 0.1), [relay], 'Relay in one hop beats two legs through Relay');
  const twoFree = r('two', 10_000_000_000n);
  assert.deepEqual(dropBeaten(rankCross([twoFree, relay], 0.1), 0.1), [twoFree, relay], 'two legs without custody stay ahead of a custodial hop; the hop stays, having fewer legs');
  const richer = r('two', 10_005_000_000n, true);
  assert.deepEqual(dropBeaten(rankCross([relay, richer], 0.1), 0.1).map((o) => o.out), [10_005_000_000n, 9_998_990_000n], 'paying more keeps it, whatever its legs');
  assert.deepEqual(dropBeaten([relay, { ...relay }], 0.1).length, 1, 'of equals, the first');
  const timed = (o, secs) => ({ ...o, secs });
  assert.deepEqual(dropBeaten(rankCross([timed(relay, 24), timed(bridge, 180)], 0.1), 0.1).map((o) => o.route), ['base-bridge', 'relay-cross'], 'a faster route stays');
  assert.deepEqual(dropBeaten(rankCross([timed(relay, 24), timed(twoRelay, 1225)], 0.1), 0.1).map((o) => o.route), ['relay-cross'], 'two slower legs through Relay don\'t');
});

test('two legs: a way out that fails for one way in leaves the others', async () => {
  const d = deps({ into: { options: [{ route: 'usdt0-in', out: 100_000_000n }, { route: 'relay-in', out: 99_000_000n }], errors: [] } });
  d.quoteLeg = async (t, amount) => {
    if (amount === 99_000_000n) throw new Error('down');
    return { options: [{ route: 'usdt0', out: amount, feeWei: 0n }], errors: [] };
  };
  const { options } = await quoteCross(tron, sol, 100_000_000n, { owner: OWNER, recipient: 'x', refundTo: 'y' }, d);
  assert.deepEqual(options.filter((o) => o.route === 'two').map((o) => o.id), ['two:usdt0-in:usdt0']);
});

// ---- Base's own bridge, Ethereum's USDT to Base's bridged USDT ----

test('Base\'s bridge: offered only from Ethereum\'s USDT to Base\'s, and ranked by what arrives', () => {
  assert.deepEqual(crossRoutes(src('usdt-eth'), target('usdt-base'), { oneclickUsable: true }), ['base-bridge', 'two', 'relay-cross']);
  assert.ok(!crossRoutes(src('usdt-base'), target('usdt-eth'), { oneclickUsable: true }).includes('base-bridge'), 'the way back is a withdrawal of a day or more: not offered');
  assert.ok(!crossRoutes(src('usdc-eth'), target('usdt-base'), { oneclickUsable: true }).includes('base-bridge'));
  const ranked = rankCross([{ route: 'relay-cross', out: 999_900_000n, custodial: true }, { route: 'two', out: 999_950_000n, first: {}, then: { feeWei: 0n } }, { route: 'base-bridge', out: 999_000_000n }], 0.1);
  assert.deepEqual(ranked.map((o) => o.route), ['two', 'relay-cross', 'base-bridge']);
});

test('Base\'s bridge: the deposit is depositERC20To byte for byte, as cast encodes it', () => {
  // cast calldata 'depositERC20To(address,address,address,uint256,uint32,bytes)' <USDT> <Base USDT> 0x1111…1111 1000000000 200000 0x
  assert.equal(baseDepositData('0x1111111111111111111111111111111111111111', 1_000_000_000n),
    '0x838b2520000000000000000000000000dac17f958d2ee523a2206206994597c13d831ec7000000000000000000000000fde4c96c8593536e31f229ea8f37b2ada2699bb2'
    + '0000000000000000000000001111111111111111111111111111111111111111000000000000000000000000000000000000000000000000000000003b9aca00'
    + '0000000000000000000000000000000000000000000000000000000000030d4000000000000000000000000000000000000000000000000000000000000000c0'
    + '0000000000000000000000000000000000000000000000000000000000000000');
});

test('Base\'s bridge: quoted at the amount itself, and refused while the bridge is paused', async () => {
  const reader = (paused) => () => ({ call: async (to, data) => { assert.equal([to, data].join(), [BASE_BRIDGE.l1, '0x5c975abb'].join()); return `0x${String(paused ? 1 : 0).padStart(64, '0')}`; } });
  const o = await quoteBaseBridge(src('usdt-eth'), target('usdt-base'), 1_000_000_000n, { reader: reader(false) });
  assert.deepEqual([o.route, o.out, o.decimals], ['base-bridge', 1_000_000_000n, 6]);
  await assert.rejects(quoteBaseBridge(src('usdt-eth'), target('usdt-base'), 1_000_000_000n, { reader: reader(true) }), /paused/);
});

// A real mint on Base, block 73935082 (2026-12-22): 10,009.395969 USDT from 0x4a6e…80a4 on Ethereum to 0x8dec…60c9, beside an ETH one.
const MINTS = [
  { topics: ['0xb0444523268717a02698be47d0803aa7468c00acbed2f8bd93a0459cde61dd89', '0x000000000000000000000000dac17f958d2ee523a2206206994597c13d831ec7', '0x000000000000000000000000fde4c96c8593536e31f229ea8f37b2ada2699bb2', '0x0000000000000000000000004a6e3ee1fbe0f4524dbf823fe8a7d5448da480a4'],
    data: '0x0000000000000000000000008dec0465fa6107720358c4457e2505ade0eb60c900000000000000000000000000000000000000000000000000000002549b430100000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000000',
    transactionHash: '0x1e1e5870fc9d1db5affd403dee53b85fd3e44608bbe60a72e0a04281e5c567d9' },
  { topics: ['0xb0444523268717a02698be47d0803aa7468c00acbed2f8bd93a0459cde61dd89', '0x0000000000000000000000000000000000000000000000000000000000000000', '0x000000000000000000000000deaddeaddeaddeaddeaddeaddeaddeaddead0000', '0x00000000000000000000000080a62305328c48f0d55cb5eed570b7ead5cacde3'],
    data: '0x00000000000000000000000080a62305328c48f0d55cb5eed570b7ead5cacde300000000000000000000000000000000000000000000000000005af3107a400000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000000',
    transactionHash: '0x97215e5171d6e549ad312c9846b981be4bf9cd434aac6a82c981611263cfa199' },
];

test('Base\'s bridge: the mint is found by sender, recipient and amount, and nothing else is taken for it', () => {
  const from = '0x4A6E3Ee1fbE0F4524dbf823Fe8a7D5448da480a4';
  const to = '0x8DEc0465fa6107720358C4457e2505Ade0eB60c9';
  assert.equal(findBaseMint(MINTS, from, to, 10_009_395_969n)?.transactionHash, MINTS[0].transactionHash);
  assert.equal(findBaseMint(MINTS, from, to, 10_009_395_968n), null, 'another amount');
  assert.equal(findBaseMint(MINTS, from, from, 10_009_395_969n), null, 'another recipient');
  assert.equal(findBaseMint(MINTS, to, to, 10_009_395_969n), null, 'another sender');
  assert.equal(findBaseMint(MINTS, '0x80a62305328c48f0d55cb5eed570b7ead5cacde3', '0x80a62305328c48f0d55cb5eed570b7ead5cacde3', 100_000_000_000_000n), null, 'ETH, not USDT');
});

// ---- Gas the wallet's own transactions take on the source chain ----
test('the wallet\'s gas on the source chain counts in the ranking, by route, in dollars where its coin\'s price is known', () => {
  const g = { price: 1_000_000_000n, symbol: 'ETH', name: 'Ethereum', usd: 2000 };
  const cctp = { route: 'cctp-straight', out: 999_900_000n, decimals: 6 };
  const near = { route: 'oneclick-cross', out: 999_800_000n, decimals: 6, custodial: true };
  const cow = { route: 'cow-same', out: 999_000_000n, decimals: 6, permit: true };
  const two = { route: 'two', out: 999_000_000n, first: { route: 'usdt0-in' }, then: { feeWei: 0n } };
  const straight = { route: 'straight', out: 999_000_000n };
  addSourceGas([cctp, near, cow, two, straight], g);
  assert.equal(cctp.srcGas.wei, 500_000n * 1_000_000_000n);
  assert.ok(Math.abs(cctp.srcGas.usd - 1) < 1e-9);
  assert.equal(near.srcGas.wei, 80_000n * 1_000_000_000n, 'a transfer to the deposit address');
  assert.equal(cow.srcGas.wei, 0n, 'a permit: no gas');
  assert.equal(two.srcGas.wei, 350_000n * 1_000_000_000n, 'the first leg\'s');
  assert.equal(straight.srcGas.wei, 350_000n * 1_000_000_000n);
  // $999.90 less $1 of gas against $999.80 less $0.16: NEAR Intents first.
  assert.deepEqual(rankCross([cctp, near], 0.1).map((o) => o.route), ['oneclick-cross', 'cctp-straight']);
  const unpriced = addSourceGas([{ route: 'cctp-straight', out: 1n }], { ...g, usd: null })[0];
  assert.equal(unpriced.srcGas.usd, null, 'no dollars, so no part in the ranking');
  assert.equal(addSourceGas([{ route: 'mystery', out: 1n }], g)[0].srcGas, undefined);
  assert.equal(sourceGasUnits({ route: 'cow-same', permit: false }), SOURCE_GAS['cow-same']);
});

test('quoteCross counts the source chain\'s gas when it can read it, and quotes without it when it can\'t', async () => {
  const base = { reader: () => ({}), fetch: circle, polUsd: 0.1, oneclickUsable: false, quoteInbound: async () => ({ options: [], errors: [] }), quoteLeg: async () => ({ options: [], errors: [] }) };
  const withGas = await quoteCross(src('usdc-eth'), target('usdc-base'), 1_000_000_000n, { owner: OWNER, recipient: OWNER }, { ...base, sourceGas: async () => ({ price: 10n ** 9n, symbol: 'ETH', name: 'Ethereum', usd: 2000 }) });
  assert.ok(withGas.options.length > 0 && withGas.options.every((o) => Math.abs(o.srcGas?.usd - 1) < 1e-9));
  const without = await quoteCross(src('usdc-eth'), target('usdc-base'), 1_000_000_000n, { owner: OWNER, recipient: OWNER }, { ...base, sourceGas: async () => { throw new Error('no RPC'); } });
  assert.ok(without.options.length > 0 && without.options.every((o) => o.srcGas === undefined));
});

// ---- Minting a CCTP transfer yourself, from a real attested message (fixtures/cctp-message.json) ----
const MSG = JSON.parse(readFileSync(new URL('./fixtures/cctp-message.json', import.meta.url)));

test('receiveMessage is encoded byte for byte as cast does, and the message says where it mints', () => {
  assert.equal(receiveMessageData(MSG.message, MSG.attestation), MSG.calldata);
  const m = readCctpMessage(MSG.message);
  assert.deepEqual({ ...m, amount: m.amount.toString() }, { sourceDomain: 0, destinationDomain: 6, nonce: MSG.nonce, destinationCaller: `0x${'0'.repeat(64)}`, mintRecipient: MSG.mintRecipient, amount: MSG.amount });
  assert.equal(checkMintMessage(MSG.message, { from: 0, to: 6, recipient: MSG.mintRecipient.toUpperCase().replace('0X', '0x') }).name, 'Base');
});

test('a message for another route, recipient or caller, or to a chain the page can\'t send on, isn\'t minted', () => {
  const ok = { from: 0, to: 6, recipient: MSG.mintRecipient };
  assert.throws(() => checkMintMessage(MSG.message, { ...ok, from: 3 }), /another route/);
  assert.throws(() => checkMintMessage(MSG.message, { ...ok, to: 3 }), /another route/);
  assert.throws(() => checkMintMessage(MSG.message, { ...ok, recipient: OWNER }), /someone else/);
  const hex = MSG.message.slice(2);
  const caller = `0x${hex.slice(0, 216)}${'11'.repeat(32)}${hex.slice(280)}`;
  assert.throws(() => checkMintMessage(caller, ok), /another caller/);
  const toMonad = `0x${hex.slice(0, 16)}0000000f${hex.slice(24)}`;
  assert.throws(() => checkMintMessage(toMonad, { ...ok, to: 15 }), /can't send on that chain/);
  assert.throws(() => readCctpMessage('0x1234'), /too short/);
  assert.throws(() => receiveMessageData('0x', MSG.attestation), /no message/);
  assert.throws(() => receiveMessageData(MSG.message, 'PENDING'), /no message/);
});

test('an attested burn left unminted: noted when first seen, then offered to the wallet ten minutes on', () => {
  const m = { status: 'complete', attestation: '0xab' };
  assert.deepEqual(attestedFields({}, m, 1000), { attested_at: 1000 });
  assert.equal(attestedFields({ attested_at: 1000 }, m, 1000 + MINT_GRACE_SECS), null, 'not before ten minutes');
  assert.deepEqual(attestedFields({ attested_at: 1000 }, m, 1001 + MINT_GRACE_SECS), { mint_offered: true });
  assert.equal(attestedFields({ attested_at: 1000, mint_offered: true }, m, 9999), null);
  assert.equal(attestedFields({}, { ...m, forwardTxHash: '0x1' }, 1000), null, 'minted by Circle');
  assert.equal(attestedFields({}, { status: 'pending_confirmations', attestation: 'PENDING' }, 1000), null);
  assert.equal(attestedFields({}, { ...m, attestation: 'PENDING' }, 1000), null);
  assert.equal(attestedFields({}, null, 1000), null);
});

test('a message to Polygon is minted on Polygon, with POL for gas; one to a chain without CCTP here is not', () => {
  const hex = MSG.message.slice(2);
  const toPolygon = `0x${hex.slice(0, 16)}00000007${hex.slice(24)}`;
  const chain = checkMintMessage(toPolygon, { from: 0, to: 7, recipient: MSG.mintRecipient });
  assert.equal(chain, POLYGON_MINT);
  assert.equal(mintGas(chain), 'POL');
  assert.equal(mintGas(mintChain(6)), 'ETH');
  assert.equal(mintGas(mintChain(1)), 'AVAX');
  assert.equal(mintChain(15), undefined);
});
