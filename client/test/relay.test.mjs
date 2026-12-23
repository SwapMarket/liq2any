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

// ---- Following a deposit address. Items with the fields GET /requests/v3's reference documents; a filled answer is UNVERIFIED. ----
const DADDR = 'TV6MuMXfmLbBqPZvBHdwFsDnQeVfnmiuSi';
const QID = `0x${'11'.repeat(32)}`;
const FID = `0x${'22'.repeat(32)}`;
const item = (id, status, extra = {}) => ({ id, status, depositAddress: { address: DADDR, type: 'strict' }, data: { outTxs: [] }, ...extra });

test('of the requests at a deposit address, a fill counts over one in progress, a refund and waiting', () => {
  assert.equal(RL.depositStatus([], DADDR, QID), null);
  assert.equal(RL.depositStatus(undefined, DADDR, QID), null);
  const filled = RL.depositStatus([item(QID, 'waiting'), item(FID, 'success', { data: { outTxs: [{ txHash: '0xfill' }] } })], DADDR, QID);
  assert.deepEqual(filled, { status: 'success', requestId: FID, txHashes: ['0xfill'], refundFailReason: null });
  assert.equal(RL.statusState(filled).state, 'delivered');
  assert.equal(RL.statusState(filled).destTx, '0xfill');
  // A later deposit refunded doesn't hide the first one still filling.
  assert.equal(RL.depositStatus([item(FID, 'refund'), item(QID, 'pending')], DADDR, QID).status, 'pending');
  assert.equal(RL.depositStatus([item(QID, 'refund')], DADDR, QID).status, 'refund');
  // On a tie, the quote's own request.
  assert.equal(RL.depositStatus([item(FID, 'pending'), item(QID, 'depositing')], DADDR, QID).requestId, QID);
  const stuck = RL.depositStatus([item(QID, 'failure', { data: { refundFailReason: 'MANUAL_ACTION_REQUIRED' } })], DADDR, QID);
  assert.equal(RL.statusState(stuck).state, 'problem');
});

test('requests for another address, or without an id or status, are ignored', () => {
  assert.equal(RL.depositStatus([item(FID, 'success', { depositAddress: { address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' } })], DADDR, QID), null);
  assert.equal(RL.depositStatus([item(FID, 'success', { depositAddress: { address: DADDR.toLowerCase() } })], DADDR, QID), null, 'base58 is case-sensitive');
  assert.equal(RL.depositStatus([item(FID, 'success', { depositAddress: undefined })], DADDR, QID), null);
  assert.equal(RL.depositStatus([item('x', 'success')], DADDR, QID), null);
  assert.equal(RL.depositStatus([{ ...item(FID, 'success'), status: undefined }], DADDR, QID), null);
  const evm = '0xe42445f3a8f05e3311beba77c260b51527b1c141';
  assert.equal(RL.depositStatus([item(FID, 'success', { depositAddress: { address: evm.toUpperCase().replace('0X', '0x') } })], evm, QID).status, 'success');
});

// Before the key is refused for the module's life, below.
test('a deposit is followed by its address with the key, and by the quote\'s id when nothing is listed or the read fails', async (t) => {
  let answer = { requests: [item(QID, 'waiting'), item(FID, 'success', { data: { outTxs: [{ txHash: '0xfill' }] } })] };
  let fail = false;
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const u = new URL(url);
    asked.push([u.pathname, u.searchParams.get('depositAddress') ?? u.searchParams.get('requestId'), init.headers?.['x-api-key'] ?? null]);
    if (u.pathname === '/requests/v3') return fail ? new Response('{"message":"oops"}', { status: 500 }) : new Response(JSON.stringify(answer));
    return new Response('{"status":"waiting"}');
  });
  const s = await RL.trackDeposit(DADDR, QID);
  assert.equal(s.status, 'success');
  assert.equal(s.requestId, FID);
  assert.deepEqual(asked, [['/requests/v3', DADDR, RL.API_KEY]]);
  answer = { requests: [] };
  assert.deepEqual(await RL.trackDeposit(DADDR, QID), { status: 'waiting', requestId: QID });
  fail = true;
  assert.deepEqual(await RL.trackDeposit(DADDR, QID), { status: 'waiting', requestId: QID });
  assert.deepEqual(asked.slice(1).map((a) => a.slice(0, 2)), [['/requests/v3', DADDR], ['/intents/status/v3', QID], ['/requests/v3', DADDR], ['/intents/status/v3', QID]]);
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

// After the test above: the key is refused here, so quotes go to the keyless /quote.
test('once the keyless /quote is throttled too, Relay is left alone for a minute, then asked again', async (t) => {
  let throttled = true;
  t.mock.method(globalThis, 'fetch', async () => (throttled ? new Response('{"message":"You reached the rate limit"}', { status: 429 }) : new Response('{"steps":[]}')));
  let clock = 1_000_000;
  const now = () => clock;
  await assert.rejects(RL.quote(req(), now), (e) => e.message === RL.BUSY);
  assert.equal(globalThis.fetch.mock.calls.length, 1);
  throttled = false;
  clock += RL.BUSY_MS - 1;
  await assert.rejects(RL.quote(req(), now), (e) => e.message === RL.BUSY);
  assert.equal(globalThis.fetch.mock.calls.length, 1, 'not asked while busy');
  clock += 1;
  await RL.quote(req(), now);
  assert.equal(globalThis.fetch.mock.calls.length, 2);
});

// ---- Deposit addresses, from Tron and Solana: a real strict quote, 1,000 USDT on Tron to USDT0 on Arbitrum, read 2026-12-23 ----
const DEP = JSON.parse(readFileSync(new URL('./fixtures/relay-deposit-quote.json', import.meta.url)));
const TRON_USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const TRON_REFUND = 'TV6MuMXfmLbBqPZvBHdwFsDnQeVfnmiuSi';
const DEP_TO = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'; // whom the real quote pays
const depReq = () => RL.depositRequest({ originChainId: 728126428, originCurrency: TRON_USDT, destinationChainId: 42161, destinationCurrency: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', amount: 1000000000n, user: TRON_REFUND, recipient: DEP_TO, refundTo: TRON_REFUND });
const depNow = (Number(DEP.protocol.v2.orderData.output.deadline) - 3600) * 1000;
const depCheck = (resp, opts = {}) => RL.checkDepositQuote(resp, depReq(), { minOut: 990_000_000n, addressOk: (a) => /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a), now: depNow, ...opts });

test('a deposit-address request asks a single-use address with the refund address', () => {
  const r = depReq();
  assert.equal(r.useDepositAddress, true);
  assert.equal(r.strict, true);
  assert.equal(r.refundTo, TRON_REFUND);
  assert.equal(r.tradeType, 'EXACT_INPUT');
});

test('a real deposit-address quote checks, and gives the address, request and amounts', () => {
  const q = depCheck(DEP);
  assert.equal(q.deposit, DEP.steps[0].depositAddress.address);
  assert.equal(q.requestId, DEP.requestId);
  assert.equal(q.out, 997622028n);
  assert.ok(q.minOut <= q.out);
});

test('a deposit-address quote that differs from the request is refused', () => {
  const alter = (f) => { const r = structuredClone(DEP); f(r); return r; };
  const od = (r) => r.protocol.v2.orderData;
  const cases = [
    [(r) => { r.steps[0].depositAddress.type = 'open'; }, /single-use/],
    [(r) => { r.steps[0].depositAddress.address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'; }, /deposit address/],
    [(r) => { r.steps.push({ id: 'approve' }); }, /steps/],
    [(r) => { od(r).inputs[0].payment.amount = '1'; }, /payment/],
    [(r) => { od(r).inputs[0].payment.currency = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf'; }, /payment/],
    [(r) => { od(r).inputs[0].refunds[0].recipient = 'TXLAQ63Xg1NAzckPwKHvzw7CSEmLMEqcdj'; }, /refund/],
    [(r) => { od(r).inputs[0].refunds = []; }, /refund/],
    [(r) => { od(r).output.payments[0].recipient = '0x000000000000000000000000000000000000dEaD'; }, /recipient/],
    [(r) => { od(r).output.payments[0].currency = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'; }, /token/],
    [(r) => { od(r).output.payments.push({ ...od(r).output.payments[0] }); }, /output/],
    [(r) => { od(r).output.calls = [{ to: USER }]; }, /output/],
    [(r) => { od(r).output.payments[0].minimumAmount = '1'; }, /minimum out/],
    [(r) => { od(r).output.deadline = String(depNow / 1000 + 60); }, /deadline/],
    [(r) => { r.requestId = 'x'; }, /request id/],
  ];
  for (const [f, re] of cases) assert.throws(() => depCheck(alter(f)), re);
});

// Last: the key is refused for the module's life by a test above, so a deposit address isn't asked for at all.
test('without the key, deposit addresses aren\'t asked for, and say why', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{"steps":[]}'));
  await assert.rejects(RL.quoteDeposit(depReq()), (e) => e.message === RL.NO_DEPOSIT);
  assert.equal(globalThis.fetch.mock.calls.length, 0);
});

test('without the key, a deposit is followed by the quote\'s request id alone', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(new URL(url).pathname, '/intents/status/v3');
    return new Response('{"status":"success","txHashes":["0xa"]}');
  });
  const s = await RL.trackDeposit(DADDR, QID);
  assert.equal(RL.statusState(s).state, 'delivered');
  assert.equal(s.requestId, QID);
  assert.equal(globalThis.fetch.mock.calls.length, 1);
});
