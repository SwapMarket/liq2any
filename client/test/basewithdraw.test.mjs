// node --test client/test/basewithdraw.test.mjs
// Base's own bridge, back: the hashing and calls checked against real withdrawals (fixtures/base-withdraw.json), the proof's checks
// refusing what doesn't match, the game search, and the route offered only from Base's USDT to Ethereum's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { keccak256 } from '../site/js/keccak.js';
import * as B from '../site/js/basewithdraw.js';
import { SOURCES, target } from '../site/js/routes.js';
import { baseWithdraw, crossRoutes, quoteBaseWithdraw } from '../site/js/cross.js';

const fix = JSON.parse(readFileSync(new URL('./fixtures/base-withdraw.json', import.meta.url), 'utf8'));
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const src = (id) => SOURCES.find((t) => t.id === id);

test('keccak-256 matches known vectors', () => {
  assert.equal(hex(keccak256(new Uint8Array())), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(hex(keccak256(new TextEncoder().encode('abc'))), '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  // Longer than one block (136 bytes), as cast keccak gives it.
  assert.equal(hex(keccak256(new Uint8Array(200).fill(0xab))), '8ca353cee0a5c5b999a0916e88da37a16293cf14a73c735d6b5197b50c3d6656');
});

test('a real withdrawal: its log parses, and hashes to what Base logged', () => {
  const tx = B.parseMessagePassed(fix.superbridge.log);
  assert.equal(tx.sender.toLowerCase(), B.WITHDRAW.l2Messenger.toLowerCase());
  assert.equal(tx.target.toLowerCase(), B.WITHDRAW.l1Messenger.toLowerCase());
  assert.equal(B.withdrawalHash(tx), tx.withdrawalHash);
  assert.match(tx.withdrawalHash, /^0x2317e880/);
  assert.throws(() => B.parseMessagePassed({ ...fix.superbridge.log, address: '0x4200000000000000000000000000000000000010' }), /Not a MessagePassed/);
  assert.throws(() => B.parseMessagePassed({ ...fix.superbridge.log, topics: ['0x00', ...fix.superbridge.log.topics.slice(1)] }), /Not a MessagePassed/);
});

test('the calls are byte for byte those sent or built by cast', () => {
  const s = fix.superbridge;
  const tx = B.parseMessagePassed(s.log);
  assert.equal(B.proveData(tx, s.gameIndex, s.root, s.proof), s.proveInput.toLowerCase());
  assert.equal(B.finalizeData(tx), s.finalizeInput.toLowerCase());
  assert.equal(B.withdrawToData(fix.withdrawTo.to, fix.withdrawTo.amount), fix.withdrawTo.input.toLowerCase());
});

const live = () => {
  const l = fix.live;
  return { tx: B.parseMessagePassed(l.log), block: { ...l.block }, proof: structuredClone(l.proof), rootClaim: l.game.rootClaim };
};

test('a live proof checks against its game\'s claim', () => {
  const { root, nodes } = B.checkProof(live());
  assert.equal(B.outputRoot(root.stateRoot, root.storageRoot, root.blockHash), fix.live.game.rootClaim);
  assert.deepEqual(nodes, fix.live.proof.storageProof[0].proof);
});

test('a proof that doesn\'t match is refused before anything is sent', () => {
  const flip = (h) => `${h.slice(0, -1)}${h.endsWith('0') ? '1' : '0'}`;
  let x = live(); x.tx = { ...x.tx, value: '1' };
  assert.throws(() => B.checkProof(x), /doesn't hash/);
  x = live(); x.proof.storageProof[0].key = flip(x.proof.storageProof[0].key);
  assert.throws(() => B.checkProof(x), /another slot/);
  x = live(); x.proof.storageProof[0].value = '0x0';
  assert.throws(() => B.checkProof(x), /isn't stored/);
  x = live(); x.block.withdrawalsRoot = flip(x.block.withdrawalsRoot);
  assert.throws(() => B.checkProof(x), /doesn't match the block/);
  x = live(); x.block.stateRoot = flip(x.block.stateRoot);
  assert.throws(() => B.checkProof(x), /dispute game's claim/);
  x = live(); x.rootClaim = flip(x.rootClaim);
  assert.throws(() => B.checkProof(x), /dispute game's claim/);
  x = live(); x.proof.storageProof = [];
  assert.throws(() => B.checkProof(x), /another slot/);
});

test('the storage key: the withdrawal\'s slot in the message passer', () => {
  assert.equal(B.storageKey(B.parseMessagePassed(fix.live.log).withdrawalHash), fix.live.proof.storageProof[0].key);
});

// A factory and games stood in for: `games` newest last, each { type, block, status }.
function ethWith(games) {
  const word = (v) => BigInt(v).toString(16).padStart(64, '0');
  const proxy = (i) => `0x${(0x1000 + i).toString(16).padStart(40, '0')}`;
  return {
    call: async (to, data) => {
      if (to === B.WITHDRAW.factory && data === B.SEL.gameCount) return `0x${word(games.length)}`;
      if (to === B.WITHDRAW.factory && data.startsWith(B.SEL.gameAtIndex)) {
        const i = Number(BigInt(`0x${data.slice(10)}`));
        return `0x${word(games[i].type)}${word(0)}${proxy(i).slice(2).padStart(64, '0')}`;
      }
      const i = parseInt(to.slice(2), 16) - 0x1000;
      if (data === B.SEL.l2SequenceNumber) return `0x${word(games[i].block)}`;
      if (data === B.SEL.status) return `0x${word(games[i].status ?? 0)}`;
      if (data === B.SEL.rootClaim) return `0x${word(0xc1a1 + i)}`;
      throw new Error(`unexpected call ${to} ${data}`);
    },
  };
}

test('the game: the newest of type 621 at or after the burn, never one the challenger won', async () => {
  const games = [{ type: 621, block: 100 }, { type: 621, block: 6100 }, { type: 1, block: 99999 }, { type: 621, block: 12100, status: 1 }];
  assert.equal((await B.findGame(ethWith(games), 6000)).index, 1);
  assert.equal((await B.findGame(ethWith(games), 6100)).block, 6100);
  assert.equal(await B.findGame(ethWith(games), 6101), null);
  assert.equal(await B.findGame(ethWith([]), 1), null);
  assert.equal(await B.findGame(ethWith([{ type: 1, block: 10 ** 9 }]), 1), null);
});

test('the release: a day after the proof, and not before the game resolves', () => {
  assert.equal(B.releaseAt(1000, 0), 1000 + 86400 + 1);
  assert.equal(B.releaseAt(1000, 500000), 500000);
});

test('the route is offered only from Base\'s USDT to Ethereum\'s, and refused while paused', async () => {
  assert.equal(baseWithdraw(src('usdt-base'), target('usdt-eth')), true);
  assert.equal(baseWithdraw(src('usdt-eth'), target('usdt-base')), false);
  assert.equal(baseWithdraw(src('usdt-base'), target('usdt0-arb')), false);
  assert.ok(crossRoutes(src('usdt-base'), target('usdt-eth'), { oneclickUsable: false }).includes('base-withdraw'));
  assert.ok(!crossRoutes(src('usdt-base'), target('usdt0-arb'), { oneclickUsable: false }).includes('base-withdraw'));
  const reader = (paused) => () => ({ call: async () => `0x${(paused ? '1' : '0').padStart(64, '0')}`, rpc: async () => '0x3b9aca00' });
  const o = await quoteBaseWithdraw(src('usdt-base'), target('usdt-eth'), 5_000_000n, { reader: reader(false), gasUsd: { ETH: 2000 } });
  assert.equal(o.route, 'base-withdraw');
  assert.equal(o.out, 5_000_000n);
  // (414,479 + 293,282) gas at 1 gwei, at $2,000 an ETH.
  assert.equal(o.feeWeiEth, 707761n * 10n ** 9n);
  assert.ok(Math.abs(o.feeUsd - 1.415522) < 1e-9);
  assert.ok(o.secs > 5 * 86400);
  await assert.rejects(quoteBaseWithdraw(src('usdt-base'), target('usdt-eth'), 5_000_000n, { reader: reader(true), gasUsd: {} }), /paused/);
  await assert.rejects(quoteBaseWithdraw(src('usdt-eth'), target('usdt-base'), 5_000_000n, { reader: reader(false), gasUsd: {} }), /Not Base/);
});
