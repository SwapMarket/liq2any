// node --test client/test/mesh.test.mjs
// The two-hop route to the Legacy Mesh: recipients as hop 2's 32 bytes, and how a sent leg is followed, including a hop 2 that
// failed and is held by the composer, with LayerZero Scan and Arbitrum stood in for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { COMPOSER, meshRecipient, meshRescueCall, meshState, target, tonHash } from '../site/js/routes.js';

const tron = target('usdt-tron');
const sol = target('usdt-sol');
const ton = target('usdt-ton');

test('TON addresses: both forms give the account hash, checked', () => {
  // Tether's USDT jetton master, which a delivered TON send's jetton wallet named (2026-11-30).
  const usdt = 'b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe';
  assert.equal(tonHash('EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs'), usdt);
  assert.equal(tonHash(`0:${usdt.toUpperCase()}`), usdt);
  assert.throws(() => tonHash('EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDt'), /checksum/);
  assert.throws(() => tonHash('-1:' + usdt), /TON address/);
  assert.throws(() => tonHash('EQCxE6mU'), /TON address/);
  // The masterchain, with a valid checksum, is refused: the mesh pays the base workchain.
  const b = Uint8Array.from(atob('EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id/sDs'), (c) => c.charCodeAt(0));
  b[1] = 0xff;
  let crc = 0;
  for (const x of b.slice(0, 34)) {
    crc ^= x << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  b[34] = crc >> 8;
  b[35] = crc & 0xff;
  assert.throws(() => tonHash(btoa(String.fromCharCode(...b))), /base workchain/);
});

test('recipients as 32 bytes: a Tron address left-padded, a Solana wallet key, a TON hash', async () => {
  assert.equal(await meshRecipient(tron, 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'), `0x${'0'.repeat(24)}a614f803b6fd780986a42c78ec9c7f77e6ded13c`);
  await assert.rejects(meshRecipient(tron, 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u'), /checksum/);
  assert.equal(await meshRecipient(sol, '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'), '0x7e8c088760bfde1dddcf32c17f209b8242ee52aaf131facd88d0ea2c6d0b06f2');
  // A derived account (here an associated token account) is off the curve: never a wallet, so refused.
  await assert.rejects(meshRecipient(sol, 'TB5FCqbNsnuLQgEjUuPaT9qtVPTT4U1A8rvi7qzEj2M'), /wallet address/);
  assert.equal(await meshRecipient(ton, 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs'), '0xb113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe');
});

// ---- Following, against stand-ins ----

const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const GUID = `0x${'ab'.repeat(32)}`;
const COMPOSE_TX = `0x${'c0'.repeat(32)}`;
const HASH = `0x${'01'.repeat(32)}`;
const TOPIC = { sent: '0x694312179c29178a99acf06670f5965230682449c6800c13d8a41928b1494ba3', failed: '0xf541998e7eedd92b9bdf229af34c5948d21a53ea0d6096e0a7129534dbc679e5' };
const W = { build_mesh_call: (what, arg) => `${what}:${arg}`, build_oft_quote_call: () => 'oft-quote', build_mesh_quote_call: () => 'mesh-quote' };

// Scan's messages by source transaction; Arbitrum's receipts and calls.
function world({ messages = {}, events = [], failed = null, quotes = {} }) {
  globalThis.fetch = async (url) => {
    const hash = url.split('/').pop();
    const m = messages[hash];
    return m ? { ok: true, status: 200, json: async () => ({ data: [m] }) } : { ok: false, status: 404 };
  };
  const arb = {
    rpc: async (method, [hash]) => (method === 'eth_getTransactionReceipt' && hash === COMPOSE_TX ? { logs: events.map((e) => ({ address: COMPOSER.toLowerCase(), topics: [TOPIC[e]] })) } : null),
    call: async (to, data) => {
      if (data === `failed:${GUID}`) return failed ? `0x${word(failed.oft)}${word(0x80)}${word(failed.refundOft)}${word(0x100)}${word(failed.msgValue)}` : `0x${word(0)}${word(0x80)}${word(0)}${word(0x100)}${word(0)}`;
      if (quotes[data] !== undefined) return `0x${word(quotes[data])}${word(0)}`;
      throw new Error(`unexpected call ${data}`);
    },
  };
  return { reader: () => arb, W };
}
const delivered = (extra = {}) => ({ guid: GUID, status: { name: 'DELIVERED' }, verification: { dvn: { dvns: {} } }, destination: { tx: { txHash: '0xdest' } }, ...extra });
const leg = { route: 'mesh', hash: HASH, amount: '1000000000', mesh: { to: `0x${'0'.repeat(24)}${'11'.repeat(20)}`, options: '0x', hop2Fee: '1' } };

test('following: waiting for Scan, then hop 1, then the composer', async () => {
  assert.equal((await meshState(leg, tron, world({}))).state, 'waiting');
  const inflight = { guid: GUID, status: { name: 'INFLIGHT' }, verification: { dvn: { dvns: { a: { status: 'SUCCEEDED' } } } } };
  const s = await meshState(leg, tron, world({ messages: { [HASH]: inflight } }));
  assert.equal(s.state, 'verifying');
  assert.match(s.text, /^Hop 1, Polygon to Arbitrum/);
  assert.equal(s.hop1, false);
  const arrived = await meshState(leg, tron, world({ messages: { [HASH]: delivered({ destination: { lzCompose: { status: 'WAITING' } } }) } }));
  assert.match(arrived.text, /Hop 1 reached Arbitrum/);
  assert.equal(arrived.hop1, true);
});

test('following: hop 2 delivered, by the message the compose sent', async () => {
  const m1 = delivered({ destination: { lzCompose: { status: 'SUCCEEDED', txs: [{ txHash: COMPOSE_TX }] } } });
  const s = await meshState(leg, tron, world({ messages: { [HASH]: m1, [COMPOSE_TX]: delivered({ destination: { tx: { txHash: '0xtron' } } }) }, events: ['sent'] }));
  assert.deepEqual([s.state, s.destTx, s.guid, s.text], ['delivered', '0xtron', GUID, 'Delivered on Tron.']);
  // Sent, but Scan hasn't seen hop 2 yet: still waiting, nothing to rescue.
  const lag = await meshState(leg, tron, world({ messages: { [HASH]: m1 }, events: ['sent'] }));
  assert.equal(lag.state, 'verifying');
});

test('following: hop 2 failed, held by the composer, retryable or refund only; or already rescued by someone', async () => {
  const m1 = delivered({ destination: { lzCompose: { status: 'SUCCEEDED', txs: [{ txHash: COMPOSE_TX }] } } });
  const held = await meshState(leg, tron, world({ messages: { [HASH]: m1 }, events: ['failed'], failed: { oft: 0x77, refundOft: 0x14, msgValue: 5n } }));
  assert.equal(held.state, 'stuck');
  assert.deepEqual(held.stuck, { retryable: true, msgValue: '5' });
  assert.match(held.text, /holding the 1,000\.00 USDT0/);
  const refundOnly = await meshState(leg, tron, world({ messages: { [HASH]: m1 }, events: ['failed'], failed: { oft: 0, refundOft: 0x14, msgValue: 5n } }));
  assert.deepEqual([refundOnly.state, refundOnly.stuck.retryable], ['stuck', false]);
  const gone = await meshState(leg, tron, world({ messages: { [HASH]: m1 }, events: ['failed'] }));
  assert.equal(gone.state, 'problem');
  assert.match(gone.text, /someone has since retried or refunded/);
});

test('following: a refund until it is back on Polygon, and a retry by its own message', async () => {
  const refunding = { ...leg, guid: GUID, refund_hash: '0xref' };
  assert.equal((await meshState(refunding, tron, world({}))).state, 'refunding');
  const back = await meshState(refunding, tron, world({ messages: { '0xref': delivered() } }));
  assert.deepEqual([back.state, back.text], ['refunded', 'Returned to your wallet on Polygon.']);
  const m1 = delivered({ destination: { lzCompose: { status: 'SUCCEEDED', txs: [{ txHash: COMPOSE_TX }] } } });
  const retried = { ...leg, guid: GUID, retry_hash: '0xretry' };
  assert.equal((await meshState(retried, tron, world({ messages: { [HASH]: m1 } }))).state, 'verifying');
  assert.equal((await meshState(retried, tron, world({ messages: { [HASH]: m1, '0xretry': delivered() } }))).state, 'delivered');
});

test('a rescue adds only what the kept ETH falls short of, with a tenth more, and refuses once nothing is held', async () => {
  const stuck = { ...leg, guid: GUID };
  const owner = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const enough = await meshRescueCall('refund', stuck, tron, owner, world({ failed: { oft: 0x77, refundOft: 0x14, msgValue: 500n }, quotes: { 'oft-quote': 400n } }));
  assert.deepEqual([enough.to, enough.data, enough.value, enough.extra], [COMPOSER, `refund:${GUID}`, '0x0', 0n]);
  const short = await meshRescueCall('retry', stuck, tron, owner, world({ failed: { oft: 0x77, refundOft: 0x14, msgValue: 500n }, quotes: { 'mesh-quote': 600n } }));
  assert.deepEqual([short.data, short.extra, short.value], [`retry:${GUID}`, 110n, '0x6e']);
  await assert.rejects(meshRescueCall('refund', stuck, tron, owner, world({})), /no longer holds/);
});

test('legs rank cheapest first: what arrives less the POL fee in dollars, custody or not', async () => {
  const { rankLegs } = await import('../site/js/routes.js');
  const mesh = (out) => ({ route: 'mesh', out: BigInt(out) * 1000000n, decimals: 6, feeWei: 159n * 10n ** 18n });
  const near = (out) => ({ route: 'oneclick', out: BigInt(out) * 1000000n, decimals: 6, feeWei: 0n });
  // 159 POL at $0.08 is $12.72: the mesh's $1,000 is worth $987.28, less than NEAR Intents' $999.
  assert.deepEqual(rankLegs([mesh(1000), near(999)], 0.08).map((o) => o.route), ['oneclick', 'mesh']);
  assert.deepEqual(rankLegs([near(980), mesh(1000)], 0.08).map((o) => o.route), ['mesh', 'oneclick']);
  // A cheap enough POL keeps the fee small.
  assert.deepEqual(rankLegs([near(999), mesh(1000)], 0.0001).map((o) => o.route), ['mesh', 'oneclick']);
  // Without a POL price the fee can't count.
  assert.deepEqual(rankLegs([near(999), mesh(1000)], null).map((o) => o.route), ['mesh', 'oneclick']);
  // Where equal, the one without custody first.
  const free = (out) => ({ route: 'usdt0', out: BigInt(out) * 1000000n, decimals: 6, feeWei: 0n });
  assert.deepEqual(rankLegs([near(1000), free(1000)], 0.08).map((o) => o.route), ['usdt0', 'oneclick']);
  // Another fee in dollars counts too.
  assert.deepEqual(rankLegs([{ ...free(1000), feeUsd: 2 }, near(999)], 0.08).map((o) => o.route), ['oneclick', 'usdt0']);
});

test('a verified one-hop message is offered for delivery only while its endpoint still holds exactly its hash', async () => {
  const { undeliveredCall } = await import('../site/js/routes.js');
  const endpoint = '0x1a44076050125825900e736c501f859c50fe728c';
  const W2 = { build_inbound_hash_call: (r, eid, s, n) => `stored:${r}:${eid}:${s}:${n}`, lz_payload_hash: (g, m) => `0x${'aa'.repeat(32)}`, build_lz_receive_call: (...a) => `deliver:${a.join(':')}` };
  const reader = (stored) => ({ call: async (to, data) => (data === '0x5e280f11' ? `0x${'0'.repeat(24)}${endpoint.slice(2)}` : data.startsWith('stored:') && to === endpoint ? stored : (() => { throw new Error(`unexpected ${to} ${data}`); })()) });
  const m = { guid: GUID, status: { name: 'INFLIGHT' }, source: { tx: { payload: '0x1234' } }, pathway: { srcEid: 30110, nonce: 10922, sender: { address: `0x${'14'.repeat(20)}` }, receiver: { address: `0x${'6b'.repeat(20)}` } } };
  const call = await undeliveredCall(m, reader(`0x${'aa'.repeat(32)}`), W2);
  assert.equal(call.to, endpoint);
  assert.equal(call.data, `deliver:30110:0x${'0'.repeat(24)}${'14'.repeat(20)}:10922:0x${'6b'.repeat(20)}:${GUID}:0x1234`);
  // Delivered already (the hash cleared), or never verified, or verified for other bytes: nothing to offer.
  assert.equal(await undeliveredCall(m, reader(`0x${'0'.repeat(64)}`), W2), null);
  assert.equal(await undeliveredCall(m, reader(`0x${'bb'.repeat(32)}`), W2), null);
  assert.equal(await undeliveredCall({ ...m, status: { name: 'DELIVERED' } }, reader(`0x${'aa'.repeat(32)}`), W2), null);
  // A sender that isn't an EVM address (Solana, Tron as Scan names them) isn't rebuilt here.
  assert.equal(await undeliveredCall({ ...m, pathway: { ...m.pathway, sender: { address: 'HyXJcgYpURfDhgzuyRL7zxP4FhLg7LZQMeDrR4MXZcMN' } } }, reader(`0x${'aa'.repeat(32)}`), W2), null);
});
