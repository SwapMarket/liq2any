// node --test client/test/p2l.test.mjs
// P→L: the claim on Liquid reveals the secret with which the maker collects our Polygon lock. So the page builds it only while the
// maker can still collect that lock, and stops sending a saved one once the lock has come back to us, which would pay us twice
// (the audit's P2L-01, 2026-12-10). A lock the maker collected is no reason to stop: the claim is how we are paid.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';

// swap.js imports the WebAssembly's module, which CI's test job hasn't built: an empty stand-in. Nothing here gets as far as
// calling it, except a claim that is allowed, which stops at the stand-in's missing function, after the checks under test.
const wasm = new URL('../site/wasm/liq2any_client_wasm.js', import.meta.url);
if (!existsSync(wasm)) {
  mkdirSync(new URL('.', wasm), { recursive: true });
  writeFileSync(wasm, 'export default async function init() {}\n');
}
const memory = new Map();
globalThis.localStorage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v), removeItem: (k) => memory.delete(k) };
const { Engine } = await import('../site/js/swap.js');

const NOW = 1_800_000_000;
const BLOCK = { time: NOW, number: 50_000_000 };
const BLOCK_MS = 2000;
// A long leg: claimable while either clock is open. `secs` and `blocks` are what each clock has left.
const lockWith = (state, secs, blocks) => ({ state, long_leg: true, deadline_time: NOW + secs, deadline_block: BLOCK.number + blocks });
const HOURS = 3600;

function engine({ lock, confirmed = false, tip = 1_000 }) {
  const seen = { broadcasts: 0, built: 0 };
  const chain = { lock };
  const e = new Engine({
    esplora: [{
      tip: async () => tip,
      status: async () => ({ confirmed }),
      broadcast: async () => { seen.broadcasts += 1; },
      // Asked for the claim's parents only once the checks have passed and the claim is being built.
      parentsOf: async () => { seen.built += 1; return []; },
    }],
    polygon: { block: async () => BLOCK, lock: async () => chain.lock, blockMs: async () => BLOCK_MS },
    onChange: () => {},
  });
  return { e, seen, chain };
}

const swap = (fields = {}) => ({
  id: `p2l-${Math.random().toString(16).slice(2)}`, direction: 'P2L', lock_id: '0x01', terms: { lock_height: 2_000, h_accept: 900 },
  secrets: {}, signed: { tx: '00' }, maker_share: 'share', state: 'signing', ...fields,
});

async function finish(lock) {
  const { e, seen } = engine({ lock });
  const s = swap();
  await e.finishClaim(s).catch(() => {}); // a claim that passes stops at the stand-in WebAssembly
  return { s, seen };
}

test('an open long-leg lock with both clocks run out gets no claim', async () => {
  const { s, seen } = await finish(lockWith('open', -60, -30));
  assert.equal(seen.built, 0);
  assert.equal(s.state, 'refund_wait');
  assert.equal(s.claim_tx, undefined);
});

test('a long leg with one clock still open for hours is claimable, as the escrow counts it', async () => {
  assert.equal((await finish(lockWith('open', -60, 3 * HOURS / 2))).seen.built, 1, 'time out, blocks open');
  assert.equal((await finish(lockWith('open', 3 * HOURS, -30))).seen.built, 1, 'blocks out, time open');
});

test('a lock claimable for less than the margin gets no claim', async () => {
  const { s, seen } = await finish(lockWith('open', 10 * 60, 10 * 60 / 2));
  assert.equal(seen.built, 0);
  assert.equal(s.state, 'refund_wait');
});

test('a lock that is no longer open gets no claim', async () => {
  for (const state of ['refunded', 'claimed']) assert.equal((await finish(lockWith(state, 3 * HOURS, 5_000))).seen.built, 0, state);
  assert.equal((await finish(null)).seen.built, 0, 'no lock');
});

const claiming = () => swap({ state: 'claiming', claim_tx: 'aa', claim_txid: 'bb' });

test('a saved claim is no longer sent once our lock was refunded, from another device, say', async () => {
  const { e, seen } = engine({ lock: lockWith('refunded', -60, -30) });
  const s = claiming();
  await e.tickP2L(s, 1_000);
  assert.equal(seen.broadcasts, 0);
  assert.equal(s.state, 'refunded');
});

test('a refund between two sends stops the next one', async () => {
  const { e, seen, chain } = engine({ lock: lockWith('open', 3 * HOURS, 5_000) });
  const s = claiming();
  await e.tickP2L(s, 1_000);
  assert.equal(seen.broadcasts, 1);
  chain.lock = lockWith('refunded', -60, -30);
  await e.tickP2L(s, 1_000);
  assert.equal(seen.broadcasts, 1);
  assert.equal(s.state, 'refunded');
});

test('a lock the maker collected is no reason to stop: the claim is how we are paid', async () => {
  const { e, seen } = engine({ lock: lockWith('claimed', -60, -30) });
  const s = claiming();
  await e.tickP2L(s, 1_000);
  assert.equal(seen.broadcasts, 1);
  assert.equal(s.state, 'claiming');
});

test('a claim that confirmed is done, whatever the lock says after', async () => {
  const { e, seen } = engine({ lock: lockWith('refunded', -60, -30), confirmed: true });
  const s = claiming();
  await e.tickP2L(s, 1_000);
  assert.equal(seen.broadcasts, 0);
  assert.equal(s.state, 'done');
});

test('a swap restored from its file, whose lock was refunded, is refunded: the file holds no claim to send', async () => {
  const { e, seen } = engine({ lock: lockWith('refunded', -60, -30) });
  const s = swap({ state: 'restored', signed: undefined, maker_share: undefined });
  await e.tickRestored(s, 1_000);
  assert.equal(s.state, 'refunded');
  assert.equal(seen.broadcasts + seen.built, 0);
});

// The follow-up review (2026-12-10): a lock still open but past both of its clocks can no longer be collected by the maker either.
test('a saved claim is no longer sent once our open lock is past both of its clocks, and the lock is ours to refund', async () => {
  const { e, seen } = engine({ lock: lockWith('open', -60, -30) });
  const s = claiming();
  await e.tickP2L(s, 1_000);
  assert.equal(seen.broadcasts, 0);
  assert.equal(s.state, 'refund_ready');
});

test('a saved claim is still sent while one clock of the long leg is open', async () => {
  for (const [secs, blocks] of [[-60, 5_000], [3 * HOURS, -30]]) {
    const { e, seen } = engine({ lock: lockWith('open', secs, blocks) });
    const s = claiming();
    await e.tickP2L(s, 1_000);
    assert.equal(seen.broadcasts, 1, `${secs} s, ${blocks} blocks`);
    assert.equal(s.state, 'claiming');
  }
});

test('past its clocks on one tick, refunded on the next: never sent', async () => {
  const { e, seen, chain } = engine({ lock: lockWith('open', -60, -30) });
  const s = claiming();
  await e.tickP2L(s, 1_000);
  chain.lock = lockWith('refunded', -60, -30);
  await e.tickP2L(s, 1_000);
  assert.equal(seen.broadcasts, 0);
  assert.equal(s.state, 'refunded');
});

test('a claim saved in this browser and picked up again after a reload is not sent past the clocks', async () => {
  const saved = JSON.parse(JSON.stringify(claiming()));
  const { e, seen } = engine({ lock: lockWith('open', -60, -30) });
  await e.tick(saved);
  assert.equal(seen.broadcasts, 0);
  assert.equal(saved.state, 'refund_ready');
});

test('a refund sent past the clocks is not undone while it confirms', async () => {
  const { e, seen } = engine({ lock: lockWith('open', -60, -30) });
  const s = { ...claiming(), state: 'refunding' };
  await e.tickP2L(s, 1_000);
  assert.equal(seen.broadcasts, 0);
  assert.equal(s.state, 'refunding');
});

test('with a claim published, the page offers the refund only once the lock is past its clocks', async () => {
  const { e } = engine({ lock: lockWith('open', 3 * HOURS, 5_000) });
  e.getWallet = () => ({ address: '0x0000000000000000000000000000000000000001', send: async () => '0xhash' });
  await assert.rejects(e.refundOnPolygon(claiming()), /claim was published/);
  // Past the guard, the stand-in WebAssembly stops it: a different error.
  await assert.rejects(e.refundOnPolygon({ ...claiming(), state: 'refund_ready' }), (err) => !/claim was published/.test(err.message));
});
