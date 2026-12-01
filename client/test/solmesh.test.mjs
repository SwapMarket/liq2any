// node --test client/test/solmesh.test.mjs
// The Solana way in through the Legacy Mesh: its quote and send, built and compiled by the page, against the same transactions as
// @solana/web3.js 1.95 compiled them on 2026-12-01 from the live route on mainnet (fixtures/solmesh.json: the route as loaded then,
// the WASM crate's parts for 100 USDT to a Polygon wallet, and web3.js's v0 messages).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as SM from '../site/js/solmesh.js';

const fx = JSON.parse(readFileSync(new URL('./fixtures/solmesh.json', import.meta.url)));
const hex = (b) => Buffer.from(b).toString('hex');
const amount = 100_000_000n, min = 99_970_000n;

test('the quote compiles byte for byte as web3.js compiles it', () => {
  const ixs = [...SM.computeBudget(1_400_000, 0n), SM.quoteSendIx(fx.route, fx.parts, amount, min)];
  assert.equal(hex(SM.compileV0(SM.QUOTE_PAYER, ixs, fx.blockhash, fx.route.lookupTables)), fx.quote);
});

test('the send compiles byte for byte as web3.js compiles it, its arguments in place', async () => {
  const owner = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
  const send = await SM.sendIx(fx.route, owner, fx.parts, amount, min, 2_100_000n);
  assert.equal(hex(SM.compileV0(owner, [...SM.computeBudget(400_000, 50_000n), send], fx.blockhash, fx.route.lookupTables)), fx.send);
  // send's discriminator, then dst_eid 30110, the composer, the amounts, the options, Some(compose), the fee in lamports, 0.
  const d = Uint8Array.from(send.data);
  const v = new DataView(d.buffer);
  assert.equal(hex(d.subarray(0, 8)), '66fb14bb414b0c45');
  assert.equal(v.getUint32(8, true), 30110);
  assert.equal(hex(d.subarray(12, 44)), fx.parts.to.slice(2));
  assert.equal(v.getBigUint64(44, true), amount);
  assert.equal(v.getBigUint64(52, true), min);
  const optLen = v.getUint32(60, true);
  assert.equal(hex(d.subarray(64, 64 + optLen)), fx.parts.options.slice(2));
  assert.equal(d[64 + optLen], 1);
  const composeLen = v.getUint32(65 + optLen, true);
  assert.equal(hex(d.subarray(69 + optLen, 69 + optLen + composeLen)), fx.parts.compose.slice(2));
  assert.equal(v.getBigUint64(69 + optLen + composeLen, true), 2_100_000n);
  assert.equal(v.getBigUint64(77 + optLen + composeLen, true), 0n);
  assert.equal(d.length, 85 + optLen + composeLen);
});

test('a key no instruction or table names is refused', () => {
  assert.throws(() => SM.compileV0('not-a-key', [], fx.blockhash), /bad key|base58/);
});
