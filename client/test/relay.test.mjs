// node --test client/test/relay.test.mjs
// Relay (relayapi.js): a real quote of 2026-12-22, 1000 USDT0 from Polygon to Base's bridged USDT, accepted as it came, and refused
// when any part of it is changed; its statuses; and where the routes offer it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as RL from '../site/js/relayapi.js';
import { SOURCES, TARGETS, label, quoteInbound, quoteLeg, relayInFrom, target } from '../site/js/routes.js';
import { crossRoutes, isCustodial, quoteRelayCross, quoteTwo } from '../site/js/cross.js';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/relay-quote.json', import.meta.url)));
const USER = '0x1111111111111111111111111111111111111111';
const USDT0 = '0xc2132D05D31c914a87C6611C10748AEb04B58e8F';
const BASE_USDT = '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2';
const req = () => RL.request({ originChainId: 137, originCurrency: USDT0, destinationChainId: 8453, destinationCurrency: BASE_USDT, amount: 1000000000n, user: USER, recipient: USER });
// The quote's order runs until 1798554946; checked well before that.
const NOW = 1797950000000;
const check = (resp, opts = {}) => RL.checkQuote(resp, req(), { minOut: 970000000n, now: NOW, ...opts });
const copy = () => structuredClone(FIXTURE);

test('a real quote is accepted, with an exact approval and the deposit for its order', () => {
  const q = check(copy());
  assert.equal(q.calls.length, 2);
  assert.equal(q.calls[0].to, USDT0.toLowerCase());
  assert.equal(q.calls[0].data, RL.approveData(RL.DEPOSITORY, 1000000000n));
  assert.equal(q.calls[1].to, RL.DEPOSITORY);
  assert.equal(q.calls[1].data, RL.depositData(USER, USDT0, 1000000000n, FIXTURE.protocol.v2.orderId));
  assert.equal(q.out, 999879454n);
  assert.equal(q.minOut, 979881865n);
  assert.match(q.requestId, /^0x[0-9a-f]{64}$/);
});

test('with an approval already in place, the deposit alone is accepted', () => {
  const r = copy();
  r.steps = r.steps.slice(1);
  assert.equal(check(r).calls.length, 1);
});

// Each change is one a dishonest or broken API could make to take more, or pay someone else.
const tampered = {
  'approval to another spender': (r) => { r.steps[0].items[0].data.data = RL.approveData('0x2222222222222222222222222222222222222222', 1000000000n); },
  'approval for more': (r) => { r.steps[0].items[0].data.data = RL.approveData(RL.DEPOSITORY, 2000000000n); },
  'approval of another token': (r) => { r.steps[0].items[0].data.to = BASE_USDT; },
  'deposit to another contract': (r) => { r.steps[1].items[0].data.to = '0x2222222222222222222222222222222222222222'; },
  'deposit of more': (r) => { r.steps[1].items[0].data.data = RL.depositData(USER, USDT0, 2000000000n, FIXTURE.protocol.v2.orderId); },
  'deposit for another order': (r) => { r.steps[1].items[0].data.data = RL.depositData(USER, USDT0, 1000000000n, `0x${'ab'.repeat(32)}`); },
  'deposit credited to someone else': (r) => { r.steps[1].items[0].data.data = RL.depositData('0x2222222222222222222222222222222222222222', USDT0, 1000000000n, FIXTURE.protocol.v2.orderId); },
  'coins sent along': (r) => { r.steps[1].items[0].data.value = '1'; },
  'another chain': (r) => { r.steps[1].items[0].data.chainId = 1; },
  'an extra step': (r) => { r.steps.unshift(structuredClone(r.steps[0])); },
  'a signature step': (r) => { r.steps[1].kind = 'signature'; },
  'paid to someone else': (r) => { r.protocol.v2.orderData.output.payments[0].recipient = '0x2222222222222222222222222222222222222222'; },
  'paid in another token': (r) => { r.protocol.v2.orderData.output.payments[0].currency = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'; },
  'a second payment': (r) => { r.protocol.v2.orderData.output.payments.push(structuredClone(r.protocol.v2.orderData.output.payments[0])); },
  'a call on the other chain': (r) => { r.protocol.v2.orderData.output.calls = [{ to: USER, data: '0x' }]; },
  'too little at least': (r) => { r.protocol.v2.orderData.output.payments[0].minimumAmount = '900000000'; },
  'refunded to someone else': (r) => { r.protocol.v2.orderData.inputs[0].refunds[0].recipient = '0x2222222222222222222222222222222222222222'; },
  'a payment of another amount': (r) => { r.protocol.v2.paymentDetails.amount = '1'; },
  'no order': (r) => { delete r.protocol; },
};
for (const [what, change] of Object.entries(tampered)) {
  test(`a quote is refused: ${what}`, () => {
    const r = copy();
    change(r);
    assert.throws(() => check(r), /doesn't match the request/);
  });
}

test('a quote is refused when its deadline is near', () => {
  assert.throws(() => check(copy(), { now: (1798554946 - 60) * 1000 }), /deadline too near/);
});

test('a quote paying less than the page showed is refused', () => {
  assert.throws(() => check(copy(), { minOut: 990000000n }), /minimum out/);
});

test('statuses: only success and refund are final, and a failure with no refund coming is a problem', () => {
  assert.equal(RL.statusState({ status: 'waiting' }).state, 'waiting');
  assert.equal(RL.statusState({ status: 'pending' }).state, 'processing');
  assert.equal(RL.statusState({ status: 'failure' }).state, 'processing');
  assert.equal(RL.statusState({ status: 'failure', refundFailReason: 'MANUAL_ACTION_REQUIRED' }).state, 'problem');
  const done = RL.statusState({ status: 'success', txHashes: ['0xabc'] });
  assert.deepEqual([done.state, done.destTx], ['delivered', '0xabc']);
  assert.equal(RL.statusState({ status: 'refund' }).state, 'refunded');
});

test('Base\'s bridged USDT: a target and a source, reached only through Relay', () => {
  const t = target('usdt-base');
  assert.equal(label(t), 'USDT · Base');
  assert.deepEqual(t.relay, { chainId: 8453, currency: BASE_USDT, decimals: 6 });
  assert.ok(SOURCES.includes(t));
  assert.equal(relayInFrom(t).token, BASE_USDT);
  assert.ok(!t.oneclick && !t.eid && !t.cctpIn);
});

test('Relay pays out to Tron and Solana, but takes in only from EVM chains', () => {
  assert.ok(target('usdt-tron').relay && target('usdt-sol').relay);
  assert.equal(relayInFrom(SOURCES.find((s) => s.id === 'usdt-tron')), null);
  assert.equal(relayInFrom(SOURCES.find((s) => s.id === 'usdt-eth')).token, '0xdAC17F958D2ee523a2206206994597C13D831ec7');
  assert.ok(!TARGETS.some((t) => t.token === 'EURC' && t.relay));
});

// A stand-in Relay: what it was asked, and what arrives.
const relay = (out = 999_000_000n) => {
  const asked = [];
  return { asked, request: RL.request, estimate: RL.estimate, quote: async (r) => { asked.push(r); return { details: { currencyOut: { amount: String(out) }, timeEstimate: 2 } }; } };
};

test('out of Polygon, Relay is quoted from the wallet that sends, and ranks with the custodial routes', async () => {
  const r = relay();
  const { options } = await quoteLeg(target('usdt-base'), 1_000_000_000n, USER, USER, { relay: r });
  assert.deepEqual(options.map((o) => [o.route, o.out]), [['relay', 999_000_000n]]);
  assert.equal(r.asked[0].originChainId, 137);
  assert.equal(r.asked[0].user, USER);
  assert.equal(r.asked[0].destinationCurrency, BASE_USDT);
});

test('into Polygon from Base\'s USDT, Relay pays the same wallet', async () => {
  const r = relay();
  const { options } = await quoteInbound(target('usdt-base'), '1000000000', USER, null, { relay: r });
  assert.deepEqual(options.map((o) => o.route), ['relay-in']);
  assert.deepEqual([r.asked[0].originChainId, r.asked[0].destinationChainId, r.asked[0].recipient], [8453, 137, USER]);
});

test('Base\'s USDT on to another chain: two legs, both through Relay, marked custodial', async () => {
  const src = target('usdt-base');
  const t = target('usdt-tron');
  assert.ok(crossRoutes(src, t, { oneclickUsable: false }).includes('two'));
  const twos = await quoteTwo(src, t, 1_000_000_000n, USER, 'TV6MuMXfmLbBqPZvBHdwFsDnQeVfnmiuSi', { relay: relay() });
  assert.deepEqual(twos.map((o) => [o.first.route, o.then.route, o.custodial]), [['relay-in', 'relay', true]]);
});

test('Relay in one hop: from an EVM wallet straight to the target, custodial, offered beside two legs', async () => {
  const r = relay();
  const src = target('usdt-base');
  const t = target('usdt-tron');
  assert.ok(crossRoutes(src, t, { oneclickUsable: false }).includes('relay-cross'));
  assert.ok(!crossRoutes(target('usdt-tron'), target('usdt-sol'), { oneclickUsable: false }).includes('relay-cross'), 'no deposit from Tron\'s wallet');
  const o = await quoteRelayCross(src, t, 1_000_000_000n, USER, 'TV6MuMXfmLbBqPZvBHdwFsDnQeVfnmiuSi', { relay: r });
  assert.equal(o.route, 'relay-cross');
  assert.ok(isCustodial(o));
  const asked = r.asked[r.asked.length - 1];
  assert.deepEqual([asked.originChainId, asked.originCurrency.toLowerCase(), asked.destinationChainId, asked.destinationCurrency, asked.user, asked.recipient],
    [8453, BASE_USDT.toLowerCase(), RL.CHAIN_IDS.tron, t.relay.currency, USER, 'TV6MuMXfmLbBqPZvBHdwFsDnQeVfnmiuSi']);
});

// /quote/v3, with SwapMarket's key: a real quote of 2026-12-22, the same request. The transactions sit in each step's data, and the
// request id on the quote.
const V3 = JSON.parse(readFileSync(new URL('./fixtures/relay-quote-v3.json', import.meta.url)));

test('a real /quote/v3 quote is accepted, with the same calls a /quote one gives', () => {
  const q = check(structuredClone(V3));
  assert.equal(q.calls[0].data, RL.approveData(RL.DEPOSITORY, 1000000000n));
  assert.equal(q.calls[1].data, RL.depositData(USER, USDT0, 1000000000n, V3.protocol.v2.orderId));
  assert.equal(q.requestId, V3.requestId);
  assert.equal(q.out, 999879379n);
  assert.equal(q.minOut, 994879983n);
});

test('a /quote/v3 quote is refused when its parts disagree', () => {
  const twoIds = structuredClone(V3);
  twoIds.steps[1].requestId = '0x' + '22'.repeat(32);
  assert.throws(() => check(twoIds), /request id/);
  const both = structuredClone(V3);
  both.steps[1].items = [{ data: both.steps[1].data }];
  assert.throws(() => check(both), /deposit step/);
  const otherDeposit = structuredClone(V3);
  otherDeposit.steps[1].data.to = USER;
  assert.throws(() => check(otherDeposit), /deposit/);
});

test('a quote goes without the key when the key\'s limit is spent, and the next asks with it again', async (t) => {
  const asked = [];
  let spent = true;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    asked.push([new URL(url).pathname, init.headers['x-api-key'] ?? null]);
    if (spent && init.headers['x-api-key']) { spent = false; return new Response('{"message":"Rate limit"}', { status: 429 }); }
    return new Response('{"steps":[]}');
  });
  await RL.quote(req());
  await RL.quote(req());
  assert.deepEqual(asked, [['/quote/v3', RL.API_KEY], ['/quote', null], ['/quote/v3', RL.API_KEY]]);
});

// Before the next test, which leaves the key refused for the rest of the module's life.
test('a refusal other than of the key is not retried without it', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{"message":"Amount too low"}', { status: 400 }));
  await assert.rejects(RL.quote(req()), /Amount too low/);
  assert.equal(globalThis.fetch.mock.calls.length, 1);
});

test('quotes ask /quote/v3 with the key, and the keyless /quote for good once the key is refused', async (t) => {
  const asked = [];
  let refuse = false;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    asked.push([new URL(url).pathname, init.headers['x-api-key'] ?? null]);
    if (refuse && init.headers['x-api-key']) return new Response('{"message":"Unauthorized"}', { status: 401 });
    return new Response('{"steps":[]}');
  });
  await RL.quote(req());
  assert.deepEqual(asked, [['/quote/v3', RL.API_KEY]]);
  refuse = true;
  await RL.quote(req());
  await RL.quote(req());
  assert.deepEqual(asked.slice(1), [['/quote/v3', RL.API_KEY], ['/quote', null], ['/quote', null]]);
});
